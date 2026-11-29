/**
 * Profile data vault: a profile's user-data-dir is kept ENCRYPTED at rest (<dataDir>/vault/<id>.abxv) and exists in
 * plaintext only while the profile runs, inside <dataDir>/run/<id>.
 *
 * Lifecycle (hooks for the launcher):
 *   beforeStart(id) -> path to use as --user-data-dir (decrypts into a fresh dir; first use migrates the plaintext dir)
 *   afterStop(id)   -> re-seals run/<id> atomically, then best-effort overwrite + delete of the plaintext
 * Crash recovery: recover() (call once at startup, before profiles can start) re-seals any leftover run/<id>. A leftover
 * that cannot be sealed is KEPT and reported in status().needsAttention; it is never deleted unsealed.
 * run/<id>.opening dirs are half-finished decryptions of an intact sealed file and are discarded.
 */
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { decrypt, encrypt } from '../store/crypto.js';
import { CACHE_EXCLUDES, DEFAULT_LIMITS, excludeDirs, secureRemove, tmpSibling } from './archive.js';
import { sealDirToFile, unsealFileToDir } from './seal.js';
import { VaultError } from './errors.js';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface VaultOptions {
  dataDir: string;
  /** 32-byte key, e.g. store.deriveSubKey('vault'). Wrong key => config/sealed files fail authentication. */
  key: Buffer;
  /** Where the profile's plain user-data-dir lives when NOT vaulted (store.userDataDir). */
  plainDir: (id: string) => string;
  /** Initial value of the global setting when no config exists yet (e.g. ABX_VAULT=1). */
  defaultGlobal?: boolean;
  /** Refuse to vault ephemeral/quick profiles etc. Returning false makes beforeStart return the plain dir. */
  eligible?: (id: string) => boolean;
  isRunning?: (id: string) => boolean;
  /** Directory names (or "A/B" segment paths) not sealed. Default: browser caches. */
  exclude?: readonly string[];
  maxBytes?: number;
  /** Overwrite plaintext before deleting (default true). Tests may disable for speed. */
  overwrite?: boolean;
  audit?: { record(action: string, detail?: Record<string, unknown> & { profileId?: string }): void };
}

export interface SealResult { sealed: boolean; plaintextRemoved: boolean; bytes: number }
export interface VaultProfileStatus { id: string; enabled: boolean; explicit: boolean | null; sealed: boolean; sealedBytes: number; open: boolean }
export interface RecoverReport { resealed: string[]; failed: Array<{ id: string; error: string }>; discarded: string[] }

interface Config { v: 1; global: boolean; profiles: Record<string, boolean> }

export class Vault {
  private readonly vdir: string;
  private readonly rdir: string;
  private readonly cfgFile: string;
  private cfg: Config;
  private readonly open_ = new Set<string>();
  private readonly flagged = new Map<string, string>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly excl: (rel: string, isDir: boolean) => boolean;

  constructor(private readonly o: VaultOptions) {
    if (o.key.length !== 32) throw new VaultError('io', 'Vault key must be 32 bytes');
    this.vdir = join(o.dataDir, 'vault');
    this.rdir = join(o.dataDir, 'run');
    this.cfgFile = join(this.vdir, 'config.bin');
    mkdirSync(this.vdir, { recursive: true });
    mkdirSync(this.rdir, { recursive: true });
    this.excl = excludeDirs(o.exclude ?? CACHE_EXCLUDES);
    this.cfg = this.loadConfig();
  }

  // ------------------------------------------------------------ paths / keys

  private checkId(id: string): string {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new VaultError('bad-id', 'Invalid profile id');
    return id;
  }
  sealedPath(id: string) { return join(this.vdir, `${this.checkId(id)}.abxv`); }
  runPath(id: string) { return join(this.rdir, this.checkId(id)); }
  private profileKey(id: string): Buffer { return createHmac('sha256', this.o.key).update(`abx-vault-profile-v1|${id}`).digest(); }
  private ctx(id: string) { return `vault|${id}`; }
  private limits() { return { maxBytes: this.o.maxBytes ?? DEFAULT_LIMITS.maxBytes }; }
  private audit(action: string, id: string, extra: Record<string, unknown> = {}) { try { this.o.audit?.record(action, { profileId: id, ...extra }); } catch { /* never fatal */ } }

  // ------------------------------------------------------------ config

  private loadConfig(): Config {
    if (!existsSync(this.cfgFile)) return { v: 1, global: this.o.defaultGlobal === true, profiles: {} };
    try {
      const c = JSON.parse(decrypt(this.o.key, readFileSync(this.cfgFile)));
      if (!c || c.v !== 1 || typeof c.global !== 'boolean' || typeof c.profiles !== 'object' || !c.profiles) throw new Error('shape');
      return c as Config;
    } catch { throw new VaultError('auth-failed', 'Vault configuration cannot be read (wrong key or modified)'); }
  }
  private saveConfig() {
    const tmp = tmpSibling(this.cfgFile);
    writeFileSync(tmp, encrypt(this.o.key, JSON.stringify(this.cfg)), { flag: 'wx' });
    const fd = openSync(tmp, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, this.cfgFile);
  }

  get global(): boolean { return this.cfg.global; }
  setGlobal(enabled: boolean): void { this.cfg.global = enabled === true; this.saveConfig(); }

  sealedExists(id: string): boolean { return existsSync(this.sealedPath(id)); }
  /** Effective setting: explicit per-profile value, else "already sealed" (never strand data), else the global default. */
  isVaulted(id: string): boolean {
    if (this.o.eligible && !this.o.eligible(id)) return false;
    const e = this.cfg.profiles[id];
    return e !== undefined ? e : (this.sealedExists(id) || this.cfg.global);
  }

  // ------------------------------------------------------------ serialisation

  private lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(id, tail);
    void tail.then(() => { if (this.chains.get(id) === tail) this.chains.delete(id); });
    return next;
  }

  // ------------------------------------------------------------ core: seal / unseal

  private async sealDir(src: string, id: string): Promise<number> {
    let last: unknown;
    for (let i = 0; i < 4; i++) { // a just-exited browser can briefly hold file locks on Windows
      try { return (await sealDirToFile(src, this.sealedPath(id), this.profileKey(id), this.ctx(id), { ...this.limits(), exclude: this.excl })).bytes; }
      catch (e) { last = e; if (e instanceof VaultError && e.code !== 'io') throw e; await new Promise((r) => setTimeout(r, 250)); }
    }
    throw last;
  }
  private rm(p: string) { return secureRemove(p, { overwrite: this.o.overwrite }); }

  /** Decrypt the sealed file into a fresh `dest` (removed again on any failure). */
  private unsealTo(id: string, dest: string) {
    return unsealFileToDir(this.sealedPath(id), dest, this.profileKey(id), this.ctx(id), this.limits());
  }

  // ------------------------------------------------------------ public API

  /** Make the profile's data available in plaintext and return the directory to use as user-data-dir. */
  open(id: string): Promise<string> {
    this.checkId(id);
    return this.lock(id, async () => {
      const run = this.runPath(id);
      if (this.open_.has(id)) return run;
      if (this.o.isRunning?.(id)) throw new VaultError('busy', 'Profile is running');
      if (existsSync(run)) { // crash leftover that recover() has not handled: seal it first, never overwrite it
        await this.sealLocked(id, true);
        if (existsSync(run)) throw new VaultError('leftover', 'Plaintext leftover from an earlier run could not be sealed');
      }
      const opening = `${run}.opening`;
      await this.rm(opening);
      if (!this.sealedExists(id)) await this.migrateLocked(id);
      if (this.sealedExists(id)) {
        await this.unsealTo(id, opening); // throws (and cleans up) on wrong key / tamper: the profile must not silently start empty
        await rename(opening, run);
      } else await mkdir(run, { recursive: true });
      this.open_.add(id); this.flagged.delete(id);
      this.audit('vault.open', id);
      return run;
    });
  }

  /** Re-seal run/<id> and remove the plaintext. No-op (sealed:false) if the profile is not open. */
  seal(id: string): Promise<SealResult> {
    this.checkId(id);
    return this.lock(id, () => this.sealLocked(id, false));
  }

  private async sealLocked(id: string, recovering: boolean): Promise<SealResult> {
    const run = this.runPath(id);
    if (!existsSync(run)) { this.open_.delete(id); return { sealed: false, plaintextRemoved: true, bytes: 0 }; }
    let bytes: number;
    try { bytes = await this.sealDir(run, id); }
    catch (e) {
      this.flagged.set(id, e instanceof VaultError ? e.message : 'Sealing failed');
      this.audit('vault.seal_failed', id, { recovering, error: (e as Error).message });
      throw e instanceof VaultError ? e : new VaultError('io', 'Could not seal profile data (plaintext kept)');
    }
    const gone = await this.rm(run);
    if (gone) { this.open_.delete(id); this.flagged.delete(id); }
    else this.flagged.set(id, 'Sealed, but the plaintext copy could not be fully removed');
    this.audit('vault.seal', id, { bytes, recovering, plaintextRemoved: gone });
    return { sealed: true, plaintextRemoved: gone, bytes };
  }

  /** Launcher hook. Returns the user-data-dir to launch with (plain dir if the profile is not vaulted). */
  async beforeStart(id: string): Promise<string> {
    this.checkId(id);
    if (!this.isVaulted(id)) return this.o.plainDir(id);
    return this.open(id);
  }

  /** Launcher hook: call once the browser process has exited. Never needed for non-vaulted profiles. */
  async afterStop(id: string): Promise<SealResult> {
    this.checkId(id);
    return this.seal(id);
  }

  /** Startup: re-seal crashed runs. Call before the launcher can start profiles. */
  async recover(): Promise<RecoverReport> {
    const rep: RecoverReport = { resealed: [], failed: [], discarded: [] };
    for (const e of await readdir(this.vdir).catch(() => [] as string[])) {
      if (/\.tmp-[0-9a-f]+$/.test(e)) { await unlink(join(this.vdir, e)).catch(() => undefined); rep.discarded.push(`vault/${e}`); } // partial ciphertext
    }
    for (const e of await readdir(this.rdir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue;
      if (e.name.endsWith('.opening') || /\.x-[0-9a-f]+$/.test(e.name)) {
        // partial decryption / export scratch of an intact sealed file: nothing is lost by discarding it
        await this.rm(join(this.rdir, e.name)); rep.discarded.push(e.name); continue;
      }
      if (!ID_RE.test(e.name) || this.open_.has(e.name)) continue;
      try { await this.lock(e.name, () => this.sealLocked(e.name, true)); rep.resealed.push(e.name); }
      catch (err) { rep.failed.push({ id: e.name, error: (err as Error).message }); }
    }
    return rep;
  }

  // ------------------------------------------------------------ enable / disable per profile

  /** Turn the vault on/off for one profile (null = follow the global setting). Profile must be stopped. */
  setProfileEnabled(id: string, enabled: boolean | null): Promise<void> {
    this.checkId(id);
    return this.lock(id, async () => {
      if (this.open_.has(id) || this.o.isRunning?.(id) || existsSync(this.runPath(id))) throw new VaultError('busy', 'Profile is running or has unsealed data; stop it first');
      if (enabled === true) {
        if (this.o.eligible && !this.o.eligible(id)) throw new VaultError('busy', 'This profile cannot use the vault');
        await this.migrateLocked(id);
        this.cfg.profiles[id] = true;
      } else if (enabled === false) {
        await this.unmigrateLocked(id);
        this.cfg.profiles[id] = false;
      } else delete this.cfg.profiles[id];
      this.saveConfig();
      this.audit('vault.profile_setting', id, { enabled });
    });
  }

  /** Seal the existing plaintext dir (if any) and remove it. Idempotent. */
  private async migrateLocked(id: string): Promise<void> {
    const plain = this.o.plainDir(id);
    if (this.sealedExists(id)) return;
    if (!existsSync(plain)) return;
    const names = await readdir(plain).catch(() => []);
    if (!names.length) return;
    await this.sealDir(plain, id);
    // sealed + fsynced: only now remove the plaintext (keep the empty dir: other code expects it to exist)
    for (const n of names) await this.rm(join(plain, n));
    this.audit('vault.migrate', id);
  }

  /** Decrypt back into the plain dir and drop the sealed file. */
  private async unmigrateLocked(id: string): Promise<void> {
    if (!this.sealedExists(id)) return;
    const plain = this.o.plainDir(id);
    const stage = tmpSibling(plain, 'restoring');
    await this.unsealTo(id, stage);
    try {
      if (existsSync(plain)) {
        const left = await readdir(plain);
        if (left.length) throw new VaultError('busy', 'Plain data dir is not empty');
        await rm(plain, { recursive: true, force: true });
      }
      await rename(stage, plain);
    } catch (e) { await this.rm(stage); throw e; }
    await unlink(this.sealedPath(id));
    this.audit('vault.unmigrate', id);
  }

  /** Remove the sealed file and any run dir of a profile that was permanently deleted. */
  forget(id: string): Promise<void> {
    this.checkId(id);
    return this.lock(id, async () => {
      await this.rm(this.runPath(id));
      await unlink(this.sealedPath(id)).catch(() => undefined);
      delete this.cfg.profiles[id]; this.open_.delete(id); this.flagged.delete(id);
      this.saveConfig();
    });
  }

  /** Sealed files whose profile id is not in `knownIds` (candidates for forget()). */
  async orphans(knownIds: Iterable<string>): Promise<string[]> {
    const known = new Set(knownIds);
    return (await readdir(this.vdir).catch(() => [] as string[])).filter((f) => f.endsWith('.abxv')).map((f) => f.slice(0, -5)).filter((i) => !known.has(i));
  }

  // ------------------------------------------------------------ data access for session bundles

  /** Run `fn` with a plaintext view of a STOPPED profile's data dir (a scratch decryption for vaulted profiles). */
  withData<T>(id: string, fn: (dir: string) => Promise<T>): Promise<T> {
    this.checkId(id);
    return this.lock(id, async () => {
      if (this.open_.has(id) || this.o.isRunning?.(id)) throw new VaultError('busy', 'Profile is running');
      if (existsSync(this.runPath(id))) throw new VaultError('leftover', 'Profile has unsealed data from an earlier run');
      if (!this.sealedExists(id)) {
        const p = this.o.plainDir(id);
        if (!existsSync(p)) { const scratch = tmpSibling(this.runPath(id), 'x'); await mkdir(scratch, { recursive: true }); try { return await fn(scratch); } finally { await this.rm(scratch); } }
        return fn(p);
      }
      const scratch = tmpSibling(this.runPath(id), 'x');
      await this.unsealTo(id, scratch);
      try { return await fn(scratch); } finally { await this.rm(scratch); }
    });
  }

  /** Replace a STOPPED profile's data with whatever `fill` writes into a fresh scratch dir (sealed if vaulted). */
  replaceData(id: string, fill: (dir: string) => Promise<void>): Promise<void> {
    this.checkId(id);
    return this.lock(id, async () => {
      if (this.open_.has(id) || this.o.isRunning?.(id) || existsSync(this.runPath(id))) throw new VaultError('busy', 'Profile is running or has unsealed data');
      const stage = tmpSibling(this.runPath(id), 'x');
      await mkdir(stage, { recursive: true });
      try {
        await fill(stage);
        if (this.isVaulted(id)) {
          await this.sealDir(stage, id);
          await this.rm(stage);
        } else {
          const plain = this.o.plainDir(id);
          await this.rm(plain);
          await mkdir(join(plain, '..'), { recursive: true });
          await rename(stage, plain);
        }
      } catch (e) { await this.rm(stage); throw e; }
    });
  }

  /** SessionDataIO (see sessionBundle.ts) that understands vaulted and plain profiles. */
  dataIO(): { read(id: string, fn: (dir: string) => Promise<void>): Promise<void>; write(id: string, fill: (dir: string) => Promise<void>): Promise<void> } {
    return { read: (id, fn) => this.withData(id, fn), write: (id, fill) => this.replaceData(id, fill) };
  }

  // ------------------------------------------------------------ status

  async status(ids: Iterable<string> = Object.keys(this.cfg.profiles)) {
    const profiles: VaultProfileStatus[] = [];
    for (const id of new Set([...ids, ...this.open_])) {
      let sealedBytes = 0;
      try { sealedBytes = (await stat(this.sealedPath(id))).size; } catch { /* not sealed */ }
      profiles.push({ id, enabled: this.isVaulted(id), explicit: this.cfg.profiles[id] ?? null, sealed: sealedBytes > 0, sealedBytes, open: this.open_.has(id) });
    }
    const leftovers = (await readdir(this.rdir).catch(() => [] as string[])).filter((n) => ID_RE.test(n) && !this.open_.has(n));
    const needsAttention = [...new Set([...this.flagged.keys(), ...leftovers])].map((id) => ({ id, reason: this.flagged.get(id) ?? 'Unsealed plaintext leftover from a previous run' }));
    return { global: this.cfg.global, profiles, needsAttention };
  }
}
