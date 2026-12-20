/**
 * exportMoveFile(): ONE encrypted .abxmove with everything needed to continue on another PC (format: docs/MIGRATION.md).
 * All live objects (store, vault, adapters, state) are reached through the injected ExportDeps so this is unit-testable with fakes.
 * Profiles must be STOPPED; vaulted profiles are read through the vault's scratch decryption (never staged on disk by us).
 * Plaintext secrets exist only in memory and inside the encrypted envelope.
 */
import { createWriteStream, constants as fsc } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createDeflate } from 'node:zlib';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Profile } from '../store/profileStore.js';
import { secureRemove, tmpSibling } from '../vault/archive.js';
import { KDF_DEFAULT, MoveError, buildHeader, checkNewPassphrase, deriveMoveKey, encryptStream, type MoveKdf } from './format.js';
import { MANIFEST_FORMAT, summarize, type Manifest, type ManifestProfile } from './manifest.js';
import { MOVE_LIMITS, MoveWriter, createChannel, measureTree } from './moveArchive.js';
import { DATA_FILES, profileExclude, profileOverride, sanitizeEngineConfig } from './filters.js';
import { filterSnapshot } from './snapshot.js';
import type { SecretsAdapter, SecretsPayload } from './secrets-contract.js';
import type { MoveProgress } from './progress.js';

export class BusyError extends MoveError {
  constructor(public readonly ids: string[]) { super('busy', 'Some profiles are running. Stop them first.'); }
}

export interface PortableState {
  accounts: unknown[];
  templates: unknown[];
  workflows: unknown[];
  schedules: unknown[];
  proxyLibrary: unknown[];
  folders: unknown[]; tagColors: Record<string, string>; statusColors: Record<string, string>; views: unknown[];
  statuses: string[];
  extensions: Array<{ id: string; name: string; version: string; treeSha256: string }>;
}

export interface ExportDeps {
  appVersion: string;
  dataDir: string;
  /** Scratch dir for the store snapshot (random-named sub dir, removed at the end). */
  scratchDir: string;
  /** Selected profiles (already resolved; trash policy already applied by the caller). */
  profiles: Profile[];
  allProfiles: boolean;
  isBusy(id: string): boolean;
  snapshotStore(dest: string): void;
  /** Plaintext view of a STOPPED profile's data dir (vault.withData / plain dir). */
  withData(id: string, fn: (dir: string) => Promise<void>): Promise<void>;
  isVaulted(id: string): boolean;
  sealedPath?(id: string): string;
  /** Vault config.bin re-encrypted with only `ids` (or undefined when there is no vault). */
  vaultConfigFor?(ids: string[]): Promise<Buffer | undefined> | Buffer | undefined;
  engineOf(p: Profile): Promise<{ binary?: string; engineId?: string; version?: string; kind?: string }>;
  adapter?: SecretsAdapter;
  flushState(): void;
  portable(ids: string[]): PortableState;
  /** <dataDir>/extensions (carried when includeState). */
  extensionsDir?: string;
  /** purpose subkey 'move-pending-secrets-v1' (travels in the envelope so restore can queue secrets without the master password). */
  pendingKey?: Buffer;
  /** Records WITHOUT secrets. */
  audit?(action: string, detail: Record<string, unknown>): void;
}

export interface ExportOptions {
  passphrase: string;
  outFile: string;
  includeSecrets?: boolean;
  includeState?: boolean;
  includeAudit?: boolean;
  /** Uncompressed data cap (default 20 GiB). */
  maxBytes?: number;
  overwrite?: boolean;
  signal?: AbortSignal;
  progress?: MoveProgress;
  /** Test hooks: pre-derived key + the header's KDF params (still validated against the floor). */
  key?: Buffer; kdf?: MoveKdf;
}

export interface ExportResult {
  path: string; bytes: number; profiles: number;
  secrets: { cookies: number; passwords: number; skippedCookies: number; skippedPasswords: number } | null;
  warnings: string[];
  manifest: ReturnType<typeof summarize>;
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

async function exists(p: string): Promise<boolean> { return stat(p).then(() => true, () => false); }

export async function exportMoveFile(d: ExportDeps, o: ExportOptions): Promise<ExportResult> {
  const prog = o.progress;
  checkNewPassphrase(o.passphrase);
  const includeSecrets = o.includeSecrets !== false;
  const includeState = o.includeState !== false;
  const maxBytes = o.maxBytes ?? MOVE_LIMITS.maxBytes;
  const ids = d.profiles.map((p) => p.id);
  for (const id of ids) if (!ID_RE.test(id)) throw new MoveError('bad-input', 'Unsupported profile id.');
  const busy = ids.filter((id) => d.isBusy(id));
  if (busy.length) throw new BusyError(busy);
  const checkAbort = () => { if (o.signal?.aborted) throw new MoveError('aborted', 'Cancelled'); };

  prog?.set({ phase: 'preparing', profilesTotal: d.profiles.length });
  const kdf = o.kdf ?? KDF_DEFAULT;
  const header = buildHeader(kdf);
  const key = o.key ?? (await deriveMoveKey(o.passphrase, header.subarray(12, 28), kdf));
  checkAbort();

  await mkdir(d.scratchDir, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(d.scratchDir, '.abx-move-'));
  const tmpOut = tmpSibling(o.outFile, 'tmp');
  const warnings: string[] = [];
  try {
    // ---- 1) consistent snapshot of the store (+ only the selected rows)
    d.flushState();
    const snap = join(stage, 'store.db');
    d.snapshotStore(snap);
    filterSnapshot(snap, ids);

    // ---- 2) per profile: measure + collect secrets (in memory) while the data dir is readable
    prog?.set({ phase: 'collecting', profilesDone: 0 });
    const exclude = profileExclude({ secrets: includeSecrets });
    const secretsBuf = new Map<string, Buffer>();
    let secretsMem = 0;
    const mp: ManifestProfile[] = [];
    const engines = new Map<string, { id: string; version?: string; kind?: string }>();
    let anyCookies = false, anyPasswords = false;
    const secretWarnings: string[] = [];
    const acctSet = includeState && includeSecrets ? d.portable(ids).accounts as Array<{ profileId: string }> : [];
    if (includeSecrets && !d.adapter) secretWarnings.push('Cookies and saved passwords could not be exported: the secrets module is not available on this PC.');
    let estimate = 0;
    for (const p of d.profiles) {
      checkAbort();
      prog?.set({ currentProfile: p.name });
      const eng = await d.engineOf(p).catch(() => ({} as { binary?: string }) as { binary?: string; engineId?: string; version?: string; kind?: string });
      if (eng.engineId) engines.set(eng.engineId, { id: eng.engineId, ...(eng.version ? { version: eng.version } : {}), ...(eng.kind ? { kind: eng.kind } : {}) });
      const entry: ManifestProfile = {
        id: p.id, name: p.name, trashed: !!p.deletedAt, vaulted: d.isVaulted(p.id),
        ...(eng.engineId ? { engineId: eng.engineId } : {}), ...(eng.version ? { engineVersion: eng.version } : {}),
        files: 0, bytes: 0, secrets: null, accounts: acctSet.filter((a) => a.profileId === p.id).length, warnings: [],
      };
      await d.withData(p.id, async (dir) => {
        const m = await measureTree(dir, exclude);
        entry.files = m.files; entry.bytes = m.bytes;
        if (includeSecrets && d.adapter) {
          try {
            const payload = await d.adapter.collect({ profileId: p.id, userDataDir: dir, engineBinary: eng.binary ?? '', ...(eng.engineId ? { engineId: eng.engineId } : {}), onProgress: () => checkAbort() });
            const buf = Buffer.from(JSON.stringify(payload), 'utf8');
            secretsMem += buf.length;
            if (secretsMem > MOVE_LIMITS.maxMemTotal) throw new MoveError('too-large', 'Too many cookies and passwords to export.');
            secretsBuf.set(p.id, buf);
            entry.secrets = { ...payload.stats };
            entry.warnings.push(...payload.warnings.slice(0, 20));
            if (payload.stats.cookies > 0) anyCookies = true;
            if (payload.stats.passwords > 0) anyPasswords = true;
          } catch (e) {
            if (e instanceof MoveError) throw e;
            entry.warnings.push('Cookies and passwords of this profile could not be read.');
          }
        }
      });
      estimate += entry.bytes;
      mp.push(entry);
      prog?.add(0);
    }
    if (estimate > maxBytes) throw new MoveError('too-large', 'The data exceeds the size limit.');
    prog?.set({ bytesTotal: estimate });

    // ---- 3) manifest
    const port = includeState ? d.portable(ids) : undefined;
    const sumC = mp.reduce((a, p) => a + (p.secrets?.cookies ?? 0), 0);
    const sumP = mp.reduce((a, p) => a + (p.secrets?.passwords ?? 0), 0);
    const manifest: Manifest = {
      format: MANIFEST_FORMAT, formatVersion: 1, appVersion: d.appVersion, createdAt: new Date().toISOString(),
      platform: { os: process.platform, arch: process.arch },
      options: { includeSecrets, includeTrash: d.profiles.some((p) => !!p.deletedAt), includeState, includeAudit: o.includeAudit === true, allProfiles: d.allProfiles },
      counts: {
        profiles: mp.filter((p) => !p.trashed).length, trashed: mp.filter((p) => p.trashed).length,
        accounts: acctSet.length, templates: port?.templates.length ?? 0, workflows: port?.workflows.length ?? 0, schedules: port?.schedules.length ?? 0,
        proxyLibrary: port?.proxyLibrary.length ?? 0, extensions: port?.extensions.length ?? 0, cookies: sumC, passwords: sumP,
      },
      engines: [...engines.values()],
      profiles: mp,
      secrets: { included: includeSecrets && !!d.adapter, cookies: anyCookies, passwords: anyPasswords, warnings: secretWarnings },
      hasStore: true,
      warnings,
    };

    // ---- 4) write the archive: channel -> deflate -> chunked AES-GCM -> exclusive temp file
    prog?.set({ phase: 'packing', profilesDone: 0, bytes: 0 });
    const ch = createChannel();
    const w = new MoveWriter(ch, { maxBytes, onBytes: (n) => prog?.add(n), checkAbort });
    const pipe = pipeline(ch.iterable, createDeflate({ level: 6 }), (s: AsyncIterable<Buffer>) => encryptStream(s, key, header), createWriteStream(tmpOut, { flags: 'wx', mode: 0o600 }));
    const producer = (async () => {
      try {
        await w.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 1), 'utf8'));
        // portable section (merge mode)
        const records = d.profiles.map((p) => {
          const { id, createdAt, deletedAt, passwordProtected: _pp, engine: _en, ...data } = p as Profile & { engine?: unknown };
          return { id, createdAt, ...(deletedAt ? { deletedAt } : {}), data };
        });
        await w.addDir('meta');
        await w.addFile('meta/profiles.json', Buffer.from(JSON.stringify(records), 'utf8'));
        if (port) {
          const { accounts, ...rest } = port;
          await w.addFile('meta/state.json', Buffer.from(JSON.stringify(rest), 'utf8'));
          if (includeSecrets) await w.addFile('meta/accounts.json', Buffer.from(JSON.stringify(accounts), 'utf8'));
        }
        if (includeSecrets && d.pendingKey && secretsBuf.size) await w.addFile('meta/pending-key.bin', Buffer.from(d.pendingKey));
        // secrets (plaintext, only ever inside the envelope)
        if (secretsBuf.size) {
          await w.addDir('secrets');
          for (const [id, buf] of secretsBuf) await w.addFile(`secrets/${id}.json`, buf);
        }
        // data/ (the source's app data dir; allowlist)
        await w.addDir('data');
        await w.addDiskFile('data/store.db', snap);
        const flat: string[] = includeState ? [...DATA_FILES.state, ...(includeSecrets ? DATA_FILES.accounts : [])] : [];
        if (o.includeAudit) flat.push(...DATA_FILES.audit);
        for (const f of flat) { if (await exists(join(d.dataDir, f))) await w.addDiskFile(`data/${f}`, join(d.dataDir, f)); }
        const ec = join(d.dataDir, 'engine-config.json');
        if (await exists(ec)) { const s = sanitizeEngineConfig(await readFile(ec, 'utf8')); if (s) await w.addFile('data/engine-config.json', s); }
        if (includeState && d.extensionsDir && await exists(d.extensionsDir)) {
          await w.addDir('data/extensions');
          await w.addTree('data/extensions', d.extensionsDir, { exclude: (rel) => rel.split('/')[0]!.startsWith('.') });
        }
        const vcfg = d.vaultConfigFor ? await d.vaultConfigFor(ids) : undefined;
        const sealed = d.sealedPath ? ids.filter((id) => d.isVaulted(id) && d.sealedPath && existsSyncSafe(d.sealedPath(id))) : [];
        if (vcfg || sealed.length) {
          await w.addDir('data/vault');
          if (vcfg) await w.addFile('data/vault/config.bin', vcfg);
          for (const id of sealed) await w.addDiskFile(`data/vault/${id}.abxv`, d.sealedPath!(id));
        }
        // profiles/<id>/
        await w.addDir('profiles');
        let done = 0;
        for (const p of d.profiles) {
          checkAbort();
          prog?.set({ currentProfile: p.name, profilesDone: done });
          await d.withData(p.id, async (dir) => {
            await w.addDir(`profiles/${p.id}`);
            const r = await w.addTree(`profiles/${p.id}`, dir, { exclude, override: profileOverride() });
            if (r.skipped.length) {
              const e = mp.find((x) => x.id === p.id);
              warnings.push(`${r.skipped.length} file(s) of "${p.name}" were locked or vanished and were left out.`);
              void e;
            }
          });
          done++;
        }
        prog?.set({ profilesDone: done });
        await w.finish();
      } catch (e) { ch.fail(e); throw e; }
    })();
    const [pr, pp] = await Promise.allSettled([producer, pipe]);
    prog?.set({ phase: 'sealing' });
    if (pr.status === 'rejected') throw pr.reason;
    if (pp.status === 'rejected') throw new MoveError('io', 'Could not write the move file.');

    // ---- 5) durable + atomic publish
    const fh = await open(tmpOut, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    if (o.overwrite === true) await rename(tmpOut, o.outFile);
    else {
      try { await link(tmpOut, o.outFile); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new MoveError('exists', 'The output file already exists.');
        try { await copyFile(tmpOut, o.outFile, fsc.COPYFILE_EXCL); }
        catch (e2) { if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') throw new MoveError('exists', 'The output file already exists.'); throw new MoveError('io', 'Could not write the move file.'); }
      }
      await unlink(tmpOut).catch(() => undefined);
    }
    const bytes = (await stat(o.outFile)).size;
    d.audit?.('migrate.export', { profiles: mp.length, secrets: manifest.secrets.included, state: includeState, bytes });
    prog?.end('done');
    return {
      path: o.outFile, bytes, profiles: mp.length,
      secrets: manifest.secrets.included ? { cookies: sumC, passwords: sumP, skippedCookies: mp.reduce((a, p) => a + (p.secrets?.skippedCookies ?? 0), 0), skippedPasswords: mp.reduce((a, p) => a + (p.secrets?.skippedPasswords ?? 0), 0) } : null,
      warnings: [...warnings, ...secretWarnings, ...mp.flatMap((p) => p.warnings.map((x) => `${p.name}: ${x}`))],
      manifest: summarize(manifest),
    };
  } catch (e) {
    await unlink(tmpOut).catch(() => undefined);
    const aborted = e instanceof MoveError && e.code === 'aborted';
    prog?.end(aborted ? 'aborted' : 'error', e instanceof MoveError ? e.message : 'Export failed.');
    throw e;
  } finally {
    await secureRemove(stage, { overwrite: false }).catch(() => undefined);
    void randomBytes;
  }
}

import { existsSync } from 'node:fs';
function existsSyncSafe(p: string): boolean { try { return existsSync(p); } catch { return false; } }
