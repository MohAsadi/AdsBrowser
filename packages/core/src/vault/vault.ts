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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, fsyncSync, closeSync, chmodSync, createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdir, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { decrypt, encrypt } from '../store/crypto.js';
import { CACHE_EXCLUDES, DEFAULT_LIMITS, excludeDirs, secureRemove, tmpSibling } from './archive.js';
import { decryptChunks, sealDirToFile, unsealFileToDir } from './seal.js';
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
  /**
   * True if the launcher is running OR starting this profile. Checked (under the per-profile lock) by setProfileEnabled,
   * withData/replaceData so a start that has been requested but has not reached beforeStart yet cannot race a migration.
   * NOT consulted by open()/beforeStart (the launcher's own start is "busy" by definition).
   */
  isBusy?: (id: string) => boolean;
  /**
   * recover() only: true if a live process still uses this run dir (e.g. a browser that survived a server restart).
   * Such a dir is flagged and left untouched (never sealed or shredded under a live browser). Should fail closed (true on doubt).
   */
  isLive?: (runPath: string, id: string) => boolean | Promise<boolean>;
  /** Directory names (or "A/B" segment paths) not sealed. Default: browser caches. */
  exclude?: readonly string[];
  maxBytes?: number;
  /** Overwrite plaintext before deleting (default true). Tests may disable for speed. */
  overwrite?: boolean;
  audit?: { record(action: string, detail?: Record<string, unknown> & { profileId?: string }): void };
}

export interface SealResult { sealed: boolean; plaintextRemoved: boolean; bytes: number }
export interface VaultProfileStatus { id: string; enabled: boolean; explicit: boolean | null; sealed: boolean; sealedBytes: number; open: boolean }
export interface RecoverReport { resealed: string[]; failed: Array<{ id: string; error: string }>; discarded: string[]; live: string[]; migrations: string[] }

interface Config { v: 1; global: boolean; profiles: Record<string, boolean> }

export class Vault {
  private readonly vdir: string;
  private readonly rdir: string;
  private readonly cfgFile: string;
  private cfg: Config;
  private readonly open_ = new Set<string>();
  private readonly flagged = new Map<string, string>();
  /** run dirs recover() found in use by a live process: never sealed/removed/opened until the process is gone. */
  private readonly live = new Set<string>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly excl: (rel: string, isDir: boolean) => boolean;

  constructor(private readonly o: VaultOptions) {
    if (o.key.length !== 32) throw new VaultError('io', 'Vault key must be 32 bytes');
    this.vdir = join(o.dataDir, 'vault');
    this.rdir = join(o.dataDir, 'run');
    this.cfgFile = join(this.vdir, 'config.bin');
    mkdirSync(this.vdir, { recursive: true, mode: 0o700 });
    mkdirSync(this.rdir, { recursive: true, mode: 0o700 });
    for (const d of [this.vdir, this.rdir]) { try { chmodSync(d, 0o700); } catch { /* best effort (Windows ignores modes) */ } }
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
    return this.lock(id, () => this.openLocked(id));
  }

  private async openLocked(id: string): Promise<string> {
    const run = this.runPath(id);
    if (this.live.has(id)) {
      if (await this.probeLive(id)) throw new VaultError('busy', "A browser process is still using this profile's data from an earlier run");
      this.live.delete(id); this.flagged.delete(id);
    }
    if (this.open_.has(id) && !this.flagged.has(id)) return run;
    if (this.o.isRunning?.(id)) throw new VaultError('busy', 'Profile is running');
    // Crash leftover, or a run dir whose removal was flagged as incomplete: re-seal it (never hand it out as-is, never overwrite it).
    if (existsSync(run)) {
      await this.sealLocked(id, true);
      if (existsSync(run)) throw new VaultError('leftover', 'Plaintext leftover from an earlier run could not be sealed or removed');
    }
    const opening = `${run}.opening`;
    await this.rm(opening);
    if (!this.sealedExists(id)) await this.migrateLocked(id);
    if (this.sealedExists(id)) {
      await this.unsealTo(id, opening); // throws (and cleans up) on wrong key / tamper: the profile must not silently start empty
      await rename(opening, run);
    } else await mkdir(run, { recursive: true, mode: 0o700 });
    this.open_.add(id); this.flagged.delete(id);
    this.audit('vault.open', id);
    return run;
  }

  private async probeLive(id: string): Promise<boolean> {
    if (!this.o.isLive) return false;
    try { return await this.o.isLive(this.runPath(id), id); } catch { return true; } // fail closed
  }

  /** Re-seal run/<id> and remove the plaintext. No-op (sealed:false) if the profile is not open. */
  seal(id: string): Promise<SealResult> {
    this.checkId(id);
    return this.lock(id, () => this.sealLocked(id, false));
  }

  private async sealLocked(id: string, recovering: boolean): Promise<SealResult> {
    const run = this.runPath(id);
    if (this.live.has(id)) throw new VaultError('busy', "A browser process is still using this profile's data; it was not sealed");
    if (!existsSync(run)) { this.open_.delete(id); this.flagged.delete(id); return { sealed: false, plaintextRemoved: true, bytes: 0 }; }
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
    // Evaluated UNDER the per-profile lock: a concurrent setProfileEnabled()/migration cannot flip the decision mid-launch.
    return this.lock(id, async () => (this.isVaulted(id) ? this.openLocked(id) : this.o.plainDir(id)));
  }

  /** Launcher hook: call once the browser process has exited. Never needed for non-vaulted profiles. */
  async afterStop(id: string): Promise<SealResult> {
    this.checkId(id);
    return this.seal(id);
  }

  /**
   * Startup: finish interrupted migrations, discard scratch, and re-seal crashed runs. Call before the launcher can start
   * profiles. A run dir that a live process still uses (isLive) is flagged and left alone.
   */
  async recover(): Promise<RecoverReport> {
    const rep: RecoverReport = { resealed: [], failed: [], discarded: [], live: [], migrations: [] };
    for (const e of await readdir(this.vdir).catch(() => [] as string[])) {
      if (/\.tmp-[0-9a-f]+$/.test(e)) { await unlink(join(this.vdir, e)).catch(() => undefined); rep.discarded.push(`vault/${e}`); } // partial ciphertext
    }
    for (const e of await readdir(this.vdir).catch(() => [] as string[])) {
      const m = /^([A-Za-z0-9_-]{1,64})\.migrating$/.exec(e);
      if (!m) continue;
      const id = m[1]!;
      try { if (await this.lock(id, () => this.finishMigration(id))) rep.migrations.push(id); }
      catch (err) { rep.failed.push({ id, error: (err as Error).message }); }
    }
    for (const e of await readdir(this.rdir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue;
      if (e.name.endsWith('.opening') || /\.(x|rm)-[0-9a-f]+$/.test(e.name)) {
        // partial decryption / export scratch / half-removed tree of an intact sealed file: nothing is lost by discarding it
        const owner = e.name.replace(/\.(opening|(x|rm)-[0-9a-f]+)$/, '');
        if (this.live.has(owner) || (ID_RE.test(owner) && await this.probeLive(owner))) continue;
        await this.rm(join(this.rdir, e.name)); rep.discarded.push(e.name); continue;
      }
      if (!ID_RE.test(e.name) || this.open_.has(e.name)) continue;
      if (await this.probeLive(e.name)) {
        this.live.add(e.name); this.flagged.set(e.name, 'A browser process is still using this data dir; it was left untouched');
        this.audit('vault.recover_live', e.name); rep.live.push(e.name); continue;
      }
      try { await this.lock(e.name, () => this.sealLocked(e.name, true)); rep.resealed.push(e.name); }
      catch (err) { rep.failed.push({ id: e.name, error: (err as Error).message }); }
    }
    return rep;
  }

  /** Authenticate a sealed file without writing any plaintext. */
  private async verifySealed(id: string): Promise<boolean> {
    try {
      await pipeline(createReadStream(this.sealedPath(id)), (s: AsyncIterable<Buffer>) => decryptChunks(s, this.profileKey(id), this.ctx(id)), async (s: AsyncIterable<Buffer>) => { for await (const _ of s) { /* drain */ } });
      return true;
    } catch { return false; }
  }

  private markerPath(id: string) { return join(this.vdir, `${this.checkId(id)}.migrating`); }
  private writeMarker(id: string, kind: 'migrate' | 'unmigrate') {
    const f = this.markerPath(id);
    writeFileSync(f, kind);
    const fd = openSync(f, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  private async clearMarker(id: string) { await unlink(this.markerPath(id)).catch(() => undefined); }

  /** Finish (or undo the harmless half of) a migrate/unmigrate that was interrupted by a crash. Returns true if it did something. */
  private async finishMigration(id: string): Promise<boolean> {
    const kind = (await readFile(this.markerPath(id), 'utf8').catch(() => '')).trim();
    const plain = this.o.plainDir(id);
    const sealed = this.sealedExists(id);
    if (kind === 'migrate') {
      if (!sealed) { await this.clearMarker(id); return false; } // died while sealing: the plain dir is still the only/complete copy
      if (!(await this.verifySealed(id))) throw new VaultError('auth-failed', 'Interrupted migration: sealed file does not authenticate; plaintext kept');
      for (const n of await readdir(plain).catch(() => [] as string[])) await this.rm(join(plain, n));
      if ((await readdir(plain).catch(() => [] as string[])).length) throw new VaultError('io', 'Interrupted migration: plaintext could not be fully removed');
      this.cfg.profiles[id] = true; this.saveConfig();
      await this.clearMarker(id); this.audit('vault.migrate_recovered', id);
      return true;
    }
    if (kind === 'unmigrate') {
      const parent = join(plain, '..');
      const base = plain.slice(parent.length + 1);
      const stages = (await readdir(parent).catch(() => [] as string[])).filter((n) => n.startsWith(`${base}.restoring-`));
      for (const n of stages) await this.rm(join(parent, n)); // died before the swap: the sealed file is still the source of truth
      const left = await readdir(plain).catch(() => [] as string[]);
      if (!stages.length && left.length && sealed) {
        // swap completed, only the sealed file is left over
        if (!(await this.verifySealed(id))) throw new VaultError('auth-failed', 'Interrupted unmigration: sealed file does not authenticate; both copies kept');
        await unlink(this.sealedPath(id));
        this.cfg.profiles[id] = false; this.saveConfig();
        await this.clearMarker(id); this.audit('vault.unmigrate_recovered', id);
        return true;
      }
      await this.clearMarker(id);
      return stages.length > 0;
    }
    await this.clearMarker(id);
    return false;
  }

  // ------------------------------------------------------------ enable / disable per profile

  /** Turn the vault on/off for one profile (null = follow the global setting). Profile must be stopped. */
  setProfileEnabled(id: string, enabled: boolean | null): Promise<void> {
    this.checkId(id);
    return this.lock(id, async () => {
      if (this.open_.has(id) || this.live.has(id) || this.o.isRunning?.(id) || this.o.isBusy?.(id) || existsSync(this.runPath(id))) throw new VaultError('busy', 'Profile is running, starting or has unsealed data; stop it first');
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
    this.writeMarker(id, 'migrate'); // a crash between seal and removal is finished/cleaned by recover()
    try { await this.sealDir(plain, id); } catch (e) { await this.clearMarker(id); throw e; }
    // sealed + fsynced: only now remove the plaintext (keep the empty dir: other code expects it to exist)
    for (const n of names) await this.rm(join(plain, n));
    await this.clearMarker(id);
    this.audit('vault.migrate', id);
  }

  /** Decrypt back into the plain dir and drop the sealed file. */
  private async unmigrateLocked(id: string): Promise<void> {
    if (!this.sealedExists(id)) return;
    const plain = this.o.plainDir(id);
    const stage = tmpSibling(plain, 'restoring');
    this.writeMarker(id, 'unmigrate');
    try { await this.unsealTo(id, stage); } catch (e) { await this.clearMarker(id); throw e; }
    try {
      if (existsSync(plain)) {
        const left = await readdir(plain);
        if (left.length) throw new VaultError('busy', 'Plain data dir is not empty');
        await rm(plain, { recursive: true, force: true });
      }
      await rename(stage, plain);
    } catch (e) { await this.rm(stage); await this.clearMarker(id); throw e; }
    await unlink(this.sealedPath(id));
    await this.clearMarker(id);
    this.audit('vault.unmigrate', id);
  }

  /** Remove the sealed file and any run dir of a profile that was permanently deleted. */
  forget(id: string): Promise<void> {
    this.checkId(id);
    return this.lock(id, async () => {
      await this.rm(this.runPath(id));
      await unlink(this.sealedPath(id)).catch(() => undefined);
      delete this.cfg.profiles[id]; this.open_.delete(id); this.flagged.delete(id); this.live.delete(id);
      await this.clearMarker(id);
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
      if (this.open_.has(id) || this.live.has(id) || this.o.isRunning?.(id) || this.o.isBusy?.(id)) throw new VaultError('busy', 'Profile is running or starting');
      if (existsSync(this.runPath(id))) throw new VaultError('leftover', 'Profile has unsealed data from an earlier run');
      if (!this.sealedExists(id)) {
        const p = this.o.plainDir(id);
        if (!existsSync(p)) { const scratch = tmpSibling(this.runPath(id), 'x'); await mkdir(scratch, { recursive: true, mode: 0o700 }); try { return await fn(scratch); } finally { await this.rm(scratch); } }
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
      if (this.open_.has(id) || this.live.has(id) || this.o.isRunning?.(id) || this.o.isBusy?.(id) || existsSync(this.runPath(id))) throw new VaultError('busy', 'Profile is running, starting or has unsealed data');
      const stage = tmpSibling(this.runPath(id), 'x');
      await mkdir(stage, { recursive: true, mode: 0o700 });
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
