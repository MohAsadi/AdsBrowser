/**
 * restoreMoveFile(): unpack a move file into a FRESH data dir (no backend, no master password needed). The ORIGINAL master password
 * then opens the restored store on the new PC. Pure function; import-light so the Electron main process can load it.
 *
 * Safety: everything is extracted into a sibling staging dir first; the data dir only changes in the final commit step, where
 * store.db (the thing that makes it "an installation") is moved LAST. On any failure nothing is left behind.
 * Secrets (cookies + passwords) are never written in plaintext: they go to pending-secrets.bin encrypted with the purpose subkey
 * that travelled inside the envelope (see pendingSecrets.ts), and are applied on the profile's first start.
 * NOT carried (device-bound): the remembered master password (DPAPI) and the desktop API key.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { secureRemove } from '../vault/archive.js';
import { MoveError } from './format.js';
import { parseManifest, summarize, type Manifest } from './manifest.js';
import { MOVE_LIMITS, insideRoot } from './moveArchive.js';
import { readMove } from './reader.js';
import { PendingSecrets } from './pendingSecrets.js';
import type { SecretsPayload } from './secrets-contract.js';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATA_TOP = new Set(['store.db', 'api-state.bin', 'profiles-meta.bin', 'diagnostics.bin', 'statuses.json', 'accounts.bin', 'audit.log.jsonl', 'audit.anchor', 'engine-config.json']);

export interface RestoreOptions {
  /** Explicit permission to replace an existing installation (it is moved to <dataDir>/restore-backup-<time>, not deleted). */
  replace?: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
  /** progress: encrypted bytes read / total, current phase. Secret-free. */
  onProgress?: (p: { phase: 'reading' | 'committing'; read: number; total: number }) => void;
  /** Test hook: pre-derived key (skips Argon2). */
  key?: Buffer;
}
export interface RestoreResult {
  dataDir: string; profiles: number; files: number; bytes: number;
  pendingSecrets: { profiles: number; cookies: number; passwords: number };
  secretsSkipped: boolean;
  backupDir?: string;
  manifest: ReturnType<typeof summarize>;
  warnings: string[];
  /** Fixed notes about what is not carried. */
  notCarried: string[];
}

export const NOT_CARRIED = [
  'The remembered master password (Windows DPAPI) is not carried: type your ORIGINAL master password on the first start.',
  'The desktop API key is not carried: a new one is created on this PC.',
  'The browser engine itself is not included: install the same engine on this PC.',
];

export async function restoreMoveFile(file: string, passphrase: string, dataDir: string, opts: RestoreOptions = {}): Promise<RestoreResult> {
  const target = dataDir;
  if (existsSync(join(target, 'store.db')) && opts.replace !== true) throw new MoveError('target-not-empty', 'This PC already has AdsBrowser data. Restore is only for a fresh installation.');
  await mkdir(dirname(target), { recursive: true });
  const stage = `${target}.restore-${randomBytes(4).toString('hex')}`;
  await mkdir(stage, { recursive: true, mode: 0o700 });
  let manifest: Manifest | undefined;
  let pendingKey: Buffer | undefined;
  const secrets = new Map<string, SecretsPayload>();
  const sealed = new Set<string>();
  const known = new Set<string>();
  const withData = new Set<string>();
  const warnings: string[] = [];
  try {
    const r = await readMove(file, passphrase, {
      ...(opts.key ? { key: opts.key } : {}), ...(opts.signal ? { signal: opts.signal } : {}),
      maxBytes: opts.maxBytes ?? MOVE_LIMITS.maxBytes,
      onFileProgress: (read, total) => opts.onProgress?.({ phase: 'reading', read, total }),
      onEntry: (p, _d, i) => { if (i === 0 && p !== 'manifest.json') throw new MoveError('bad-format', 'The move file has no manifest.'); },
      route: (p) => {
        const segs = p.split('/');
        if (p === 'manifest.json' || p === 'meta/pending-key.bin') return { to: 'memory' };
        if (segs[0] === 'secrets' && segs.length === 2 && /^[A-Za-z0-9_-]{1,64}\.json$/.test(segs[1]!)) return { to: 'memory' };
        if (segs[0] === 'data') {
          if (segs.length === 1) return { to: 'skip' };
          const top = segs[1]!;
          if (segs.length === 2 && DATA_TOP.has(top)) return { to: 'disk', abs: insideRoot(stage, top) };
          if (top === 'extensions' && segs.length >= 3) return { to: 'disk', abs: insideRoot(stage, segs.slice(1).join('/')) };
          if (top === 'vault' && segs.length === 3 && (segs[2] === 'config.bin' || /^[A-Za-z0-9_-]{1,64}\.abxv$/.test(segs[2]!))) {
            if (segs[2] !== 'config.bin') sealed.add(segs[2]!.slice(0, -5));
            return { to: 'disk', abs: insideRoot(stage, segs.slice(1).join('/')) };
          }
          if (segs.length === 2 && (top === 'extensions' || top === 'vault')) return { to: 'disk', abs: insideRoot(stage, top) };
          return { to: 'skip' };
        }
        if (segs[0] === 'profiles' && segs.length >= 2) {
          const id = segs[1]!;
          if (!ID_RE.test(id) || !known.has(id)) throw new MoveError('bad-format', 'The move file lists data for an unknown profile.');
          if (sealed.has(id)) return { to: 'skip' }; // the vault-sealed copy travelled as-is: do not leave a plaintext duplicate
          withData.add(id);
          return { to: 'disk', abs: insideRoot(join(stage, 'profiles-data'), segs.slice(1).join('/')) };
        }
        return { to: 'skip' };
      },
      onMemory: (p, data) => {
        if (p === 'manifest.json') { manifest = parseManifest(data); for (const mp of manifest.profiles) known.add(mp.id); return; }
        if (p === 'meta/pending-key.bin') { if (data.length === 32) pendingKey = Buffer.from(data); return; }
        const id = p.slice('secrets/'.length, -'.json'.length);
        if (!known.has(id)) throw new MoveError('bad-format', 'The move file lists secrets for an unknown profile.');
        try { const j = JSON.parse(data.toString('utf8')) as SecretsPayload; if (Array.isArray(j.cookies) && Array.isArray(j.passwords)) secrets.set(id, j); } catch { /* unusable payload: reported below */ }
      },
    });
    if (!manifest) throw new MoveError('bad-format', 'The move file has no manifest.');
    if (!existsSync(join(stage, 'store.db'))) throw new MoveError('bad-format', 'This move file has no application data to restore (it was made for merging).');

    // profile dirs that carried no files still need to exist
    await mkdir(join(stage, 'profiles-data'), { recursive: true });
    for (const mp of manifest.profiles) await mkdir(join(stage, 'profiles-data', mp.id), { recursive: true });

    // pending secrets (encrypted; plaintext never touches disk)
    const pend = { profiles: 0, cookies: 0, passwords: 0 };
    let secretsSkipped = false;
    if (secrets.size) {
      if (!pendingKey) { secretsSkipped = true; warnings.push('Cookies and passwords were not restored (the file carries no key to protect them). Import it again with "Merge" to apply them.'); }
      else {
        const ps = new PendingSecrets({ dir: stage, key: pendingKey });
        for (const [id, p] of secrets) { ps.set(id, p); pend.profiles++; pend.cookies += p.cookies.length; pend.passwords += p.passwords.length; }
      }
    }
    pendingKey = undefined; secrets.clear();

    // ---- commit (store.db last)
    opts.onProgress?.({ phase: 'committing', read: 1, total: 1 });
    let backupDir: string | undefined;
    await mkdir(target, { recursive: true });
    const names = (await readdir(stage)).sort((a, b) => (a === 'store.db' ? 1 : b === 'store.db' ? -1 : 0));
    const moved: Array<{ from: string; to: string }> = [];
    const asideDone: Array<{ from: string; to: string }> = [];
    try {
      for (const n of names) {
        const dst = join(target, n);
        if (existsSync(dst)) {
          const st = await stat(dst);
          const empty = st.isDirectory() && (await readdir(dst)).length === 0;
          if (empty) await rmdir(dst);
          else {
            if (opts.replace !== true) throw new MoveError('target-not-empty', 'The target folder already contains data.');
            backupDir ??= join(target, `restore-backup-${Date.now()}`);
            await mkdir(backupDir, { recursive: true });
            const aside = join(backupDir, n);
            await rename(dst, aside); asideDone.push({ from: dst, to: aside });
          }
        }
        await rename(join(stage, n), dst); moved.push({ from: join(stage, n), to: dst });
      }
    } catch (e) {
      for (const m of moved.reverse()) await rename(m.to, m.from).catch(() => undefined);
      for (const a of asideDone.reverse()) await rename(a.to, a.from).catch(() => undefined);
      throw e instanceof MoveError ? e : new MoveError('io', 'Could not finish the restore.');
    }
    await rmdir(stage).catch(() => undefined);
    const m = manifest as Manifest;
    return {
      dataDir: target, profiles: m.profiles.length, files: r.files, bytes: r.bytes, pendingSecrets: pend, secretsSkipped,
      ...(backupDir ? { backupDir } : {}), manifest: summarize(m), warnings: [...warnings, ...m.warnings], notCarried: NOT_CARRIED,
    };
  } catch (e) {
    await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    void secureRemove; void withData;
    if (e instanceof MoveError) throw e;
    throw new MoveError('io', 'The restore failed; nothing was changed.');
  }
}
