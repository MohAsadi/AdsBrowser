import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { basename, dirname } from 'node:path';
import type { EngineAdapter } from '../engine/adapter.js';
import type { EngineFingerprint } from '../store/profileStore.js';

/** Engine binary fingerprint used for pinning. `binary` is the located path (never stored in profiles; audit only logs the basename). */
export interface EngineInfo extends EngineFingerprint { binary: string }

interface Cached { mtimeMs: number; size: number; sha256: string }
const hashCache = new Map<string, Cached>();
const inflight = new Map<string, Promise<string>>();
/** Number of full-file hashes actually computed (observable by tests: proves cache hits / invalidation). */
export const engineHashStats = { computed: 0 };

export function clearEngineHashCache(): void { hashCache.clear(); inflight.clear(); }

function streamSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = createReadStream(path);
    s.on('data', (c) => h.update(c));
    s.once('error', reject);
    s.once('end', () => { engineHashStats.computed++; resolve(h.digest('hex')); });
  });
}

/**
 * SHA-256 of a file (streamed), cached by path + mtime + size. RESIDUAL RISK: a swap that preserves both size and mtime
 * (within filesystem timestamp granularity) is not noticed until the cache is cleared; there is also a short window between
 * hashing and the browser process actually opening the binary (TOCTOU). The pin is drift detection, not a sandbox.
 */
export async function hashFileCached(path: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const st = await stat(path);
    const hit = hashCache.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.sha256;
    const key = `${path}|${st.mtimeMs}|${st.size}`;
    let p = inflight.get(key);
    if (!p) { p = streamSha256(path).finally(() => inflight.delete(key)); inflight.set(key, p); }
    const sha256 = await p;
    const after = await stat(path);
    if (after.mtimeMs === st.mtimeMs && after.size === st.size) { hashCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, sha256 }); return sha256; }
    // file changed while hashing: try again
  }
  throw new Error('engine binary keeps changing while being hashed');
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('timeout')), ms); p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); }); });

/** Branded Chrome/Edge on Windows keep a `<major.minor.build.patch>` directory next to the executable: read it (no process is run). */
function versionFromDir(binary: string): string | undefined {
  try {
    const vs = readdirSync(dirname(binary)).filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n));
    vs.sort((a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return 0; });
    return vs.at(-1);
  } catch { return undefined; }
}

/** `<binary> --version` without a shell, with a short timeout and a minimal environment. Only used for the stock adapter on non-Windows. */
function runVersion(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/', LANG: 'C' };
    execFile(binary, ['--version'], { timeout: 3000, windowsHide: true, env, maxBuffer: 64 * 1024, shell: false }, (err, out) => {
      if (err) return reject(err);
      const m = /(\d+\.\d+\.\d+\.\d+)/.exec(String(out));
      m ? resolve(m[1]!) : reject(new Error('no version in output'));
    });
  });
}

/**
 * Version string of an engine. `--version` is executed ONLY for the stock adapter (installed Chrome/Edge, non-Windows) where it is
 * known to be a pure print-and-exit; every other adapter supplies its own version() (a patched engine must not be executed just to
 * ask its version). Never throws: 'unknown' on failure.
 */
export async function engineVersion(adapter: EngineAdapter, binary: string): Promise<string> {
  try {
    if (adapter.id === 'stock-chromium') {
      const d = versionFromDir(binary);
      if (d) return d;
      if (process.platform !== 'win32') return await runVersion(binary);
    }
    const v = await withTimeout(Promise.resolve(adapter.version(binary)), 5000);
    return typeof v === 'string' && v ? v.slice(0, 64) : 'unknown';
  } catch { return 'unknown'; }
}

/** Computes the current engine fingerprint (sha256 + version + adapter id) for an adapter; cheap after the first call. */
export class EnginePinner {
  private versions = new Map<string, { key: string; version: string }>();
  constructor(private readonly adapter: EngineAdapter) {}

  /** undefined when the engine is not installed. Throws if the binary cannot be read. */
  async info(): Promise<EngineInfo | undefined> {
    const binary = await this.adapter.locate();
    if (!binary) return undefined;
    return this.infoFor(binary);
  }

  async infoFor(binary: string): Promise<EngineInfo> {
    const sha256 = await hashFileCached(binary);
    const st = await stat(binary);
    const key = `${st.mtimeMs}|${st.size}`;
    let v = this.versions.get(binary);
    if (!v || v.key !== key) { v = { key, version: await engineVersion(this.adapter, binary) }; this.versions.set(binary, v); }
    return { sha256, version: v.version, id: this.adapter.id, binary };
  }

  /** Cached info if the file is unchanged since the last info() (no I/O beyond a stat); otherwise undefined. */
  infoSync(binary: string): EngineInfo | undefined {
    try {
      const st = statSync(binary);
      const h = hashCache.get(binary); const v = this.versions.get(binary);
      if (!h || !v || h.mtimeMs !== st.mtimeMs || h.size !== st.size || v.key !== `${st.mtimeMs}|${st.size}`) return undefined;
      return { sha256: h.sha256, version: v.version, id: this.adapter.id, binary };
    } catch { return undefined; }
  }

  /**
   * Provider for ProfileStore: synchronous (instant, from cache) when the engine was already measured, async otherwise.
   * Call `await pinner.info()` once at startup to warm the cache so profile creation pins immediately.
   */
  provider(): () => Promise<EngineFingerprint | undefined> | EngineFingerprint | undefined {
    let last: string | undefined;
    return () => {
      if (last) { const c = this.infoSync(last); if (c) return c; }
      return this.info().then((i) => { last = i?.binary; return i; }, () => undefined);
    };
  }
}

export const binaryBasename = (p: string): string => basename(p);
