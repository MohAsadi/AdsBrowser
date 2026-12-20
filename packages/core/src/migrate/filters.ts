/**
 * What does NOT travel inside a profile's user-data-dir, and the small sanitisers applied to what does.
 * Caches are regenerable, lock files/crash dumps are machine-bound, and `Network/Cookies*` + `Login Data*` travel through the
 * secrets adapter instead (re-encrypted for the new PC). `os_crypt` (the DPAPI-wrapped key) is useless elsewhere and is stripped
 * from `Local State`.
 */
import { readFile, stat } from 'node:fs/promises';

const DIR_EXCLUDES = ['cache', 'code cache', 'gpucache', 'grshadercache', 'shadercache', 'dawncache', 'dawngraphitecache', 'dawnwebgpucache', 'crashpad', 'service worker/cachestorage'].map((s) => s.split('/'));
const LOCK_FILES = new Set(['singletonlock', 'singletoncookie', 'singletonsocket', 'lockfile', 'lock', 'devtoolsactiveport']);

/** Exclusion predicate for a profile user-data-dir (rel = '/'-separated path inside it). */
export function profileExclude(opts: { secrets: boolean } = { secrets: true }): (rel: string, isDir: boolean) => boolean {
  return (rel, isDir) => {
    const segs = rel.toLowerCase().split('/');
    for (const p of DIR_EXCLUDES) {
      for (let i = 0; i + p.length <= segs.length; i++) if (p.every((s, j) => segs[i + j] === s)) return true;
    }
    if (isDir) return false;
    const base = segs[segs.length - 1]!;
    const parent = segs.length > 1 ? segs[segs.length - 2]! : '';
    if (LOCK_FILES.has(base) || base.endsWith('.lock') || base.endsWith('.tmp')) return true;
    // cookies + saved passwords: carried by the secrets adapter (or intentionally not at all)
    if (/^cookies(-journal)?$/.test(base) && (parent === 'network' || segs.length <= 2)) return true;
    if (base.startsWith('cookies') && parent === 'network') return true;
    if (base.startsWith('login data')) return true;
    void opts;
    return false;
  };
}

/** `Local State` without os_crypt. Returns null (= leave the file out) if it cannot be parsed or is unreasonably large. */
export async function sanitizeLocalState(abs: string): Promise<Buffer | null> {
  try {
    if ((await stat(abs)).size > 16 * 1024 * 1024) return null;
    const j = JSON.parse((await readFile(abs, 'utf8')).replace(/^\uFEFF/, ''));
    if (!j || typeof j !== 'object') return null;
    delete j.os_crypt;
    return Buffer.from(JSON.stringify(j), 'utf8');
  } catch { return null; }
}

/** `override` hook for MoveWriter.addTree: only the root `Local State` is rewritten. */
export function profileOverride(): (rel: string, abs: string) => Promise<Buffer | null | undefined> {
  return async (rel, abs) => (rel === 'Local State' ? sanitizeLocalState(abs) : undefined);
}

const ABS_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/;
/** engine-config.json without any absolute machine path (recursively drops string values that look like paths and path-ish keys). */
export function sanitizeEngineConfig(json: string): Buffer | null {
  let j: unknown;
  try { j = JSON.parse(json); } catch { return null; }
  const clean = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.filter((x) => !(typeof x === 'string' && ABS_PATH.test(x))).map(clean);
    if (v && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        if (/path|exe|binary|dir$/i.test(k)) continue;
        if (typeof x === 'string' && ABS_PATH.test(x)) continue;
        o[k] = clean(x);
      }
      return o;
    }
    return v;
  };
  return Buffer.from(JSON.stringify(clean(j), null, 2) + '\n', 'utf8');
}

/** Files of the data dir that travel (allowlist). Everything else (run/, exports/, engines/, *.corrupt-*, scrypt backups, pending files) never does. */
export const DATA_FILES = {
  state: ['api-state.bin', 'profiles-meta.bin', 'diagnostics.bin', 'statuses.json'],
  accounts: ['accounts.bin'],
  audit: ['audit.log.jsonl', 'audit.anchor'],
} as const;
