/**
 * Minimal directory archive. It only ever lives inside the deflated + sealed stream, so it has no magic of its own.
 *
 *   entry := type(1) | pathLen(u16 LE) | path(utf8, '/'-separated, relative) | [size(u64 LE) | data] (files only)
 *   type  := 0 end | 1 directory | 2 regular file
 *
 * Packing streams file data in small reads (never a whole file in memory). Symlinks / sockets / devices are skipped,
 * never followed. Unpacking validates every path lexically (zip-slip: no "..", absolute, drive, backslash, ADS ':' etc.),
 * double-checks containment after resolve(), refuses duplicates and enforces size/entry limits while streaming.
 */
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, lstat, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { VaultError } from './errors.js';

export interface ArchiveLimits {
  /** Max total bytes of file data (uncompressed). */
  maxBytes: number;
  maxEntries: number;
}
export const DEFAULT_LIMITS: ArchiveLimits = { maxBytes: 8 * 1024 ** 3, maxEntries: 500_000 };

/** Browser caches: regenerable, large, and pointless to seal or ship. */
export const CACHE_EXCLUDES = ['Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache', 'Service Worker/CacheStorage', 'Crashpad'];

/** Build an exclude predicate from directory names / segment paths (case-insensitive, at any depth). */
export function excludeDirs(names: readonly string[]): (rel: string, isDir: boolean) => boolean {
  const pats = names.map((n) => n.toLowerCase().split('/'));
  return (rel) => {
    const segs = rel.toLowerCase().split('/');
    return pats.some((p) => {
      for (let i = 0; i + p.length <= segs.length; i++) if (p.every((s, j) => segs[i + j] === s)) return true;
      return false;
    });
  };
}

const MAX_PATH_BYTES = 1024;
const WIN_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Throws VaultError('bad-path') unless `p` is a safe relative '/'-separated path. */
export function validateEntryPath(p: string): void {
  const bad = (why: string): never => { throw new VaultError('bad-path', `Unsafe path in archive (${why})`); };
  if (!p) bad('empty');
  if (Buffer.byteLength(p) > MAX_PATH_BYTES) bad('too long');
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0') || /^[a-zA-Z]:/.test(p)) bad('absolute or invalid');
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') bad('traversal');
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) bad('invalid character');
    if (/[. ]$/.test(seg)) bad('trailing dot or space');
    if (WIN_RESERVED.test(seg)) bad('reserved name');
  }
}

// ---------------------------------------------------------------- byte reader

/** Pulls exact byte counts out of an async iterable of Buffers without O(n^2) concatenation. */
export class Reader {
  private it: AsyncIterator<Buffer>;
  private cur: Buffer = Buffer.alloc(0);
  private off = 0;
  constructor(src: AsyncIterable<Buffer>) { this.it = src[Symbol.asyncIterator](); }
  private async fill(): Promise<boolean> {
    for (;;) {
      const r = await this.it.next();
      if (r.done) return false;
      const b = Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value as Uint8Array);
      if (b.length) { this.cur = b; this.off = 0; return true; }
    }
  }
  /** True when no more bytes are available. */
  async eof(): Promise<boolean> {
    if (this.off < this.cur.length) return false;
    return !(await this.fill());
  }
  async read(n: number, what = 'archive'): Promise<Buffer> {
    if (this.cur.length - this.off >= n) { const o = this.cur.subarray(this.off, this.off + n); this.off += n; return o; }
    const parts: Buffer[] = []; let have = 0;
    while (have < n) {
      if (this.off >= this.cur.length && !(await this.fill())) throw new VaultError('bad-format', `Truncated ${what}`);
      const take = Math.min(n - have, this.cur.length - this.off);
      parts.push(this.cur.subarray(this.off, this.off + take)); this.off += take; have += take;
    }
    return Buffer.concat(parts);
  }
  /** Up to `max` bytes (at least 1) or undefined at EOF. */
  async readSome(max: number): Promise<Buffer | undefined> {
    if (this.off >= this.cur.length && !(await this.fill())) return undefined;
    const take = Math.min(max, this.cur.length - this.off);
    const o = this.cur.subarray(this.off, this.off + take); this.off += take; return o;
  }
}

// ---------------------------------------------------------------- pack

export interface PackOptions extends Partial<ArchiveLimits> {
  exclude?: (relPath: string, isDir: boolean) => boolean;
}

const READ_CHUNK = 64 * 1024;

export async function* packDir(root: string, opts: PackOptions = {}): AsyncGenerator<Buffer> {
  const lim = { ...DEFAULT_LIMITS, ...opts };
  let total = 0, entries = 0;
  const head = (type: number, path: string, size?: bigint): Buffer => {
    const pb = Buffer.from(path, 'utf8');
    const h = Buffer.alloc(3 + pb.length + (size === undefined ? 0 : 8));
    h[0] = type; h.writeUInt16LE(pb.length, 1); pb.copy(h, 3);
    if (size !== undefined) h.writeBigUInt64LE(size, 3 + pb.length);
    return h;
  };
  async function* walk(dirAbs: string, rel: string): AsyncGenerator<Buffer> {
    const names = (await readdir(dirAbs, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of names) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      const abs = join(dirAbs, d.name);
      const isDir = d.isDirectory();
      if (!isDir && !d.isFile()) continue; // symlink, socket, device...: never followed
      if (opts.exclude?.(r, isDir)) continue;
      validateEntryPath(r);
      if (++entries > lim.maxEntries) throw new VaultError('too-large', 'Too many files');
      if (isDir) { yield head(1, r); yield* walk(abs, r); continue; }
      const fh = await open(abs, 'r');
      try {
        const st = await fh.stat();
        if (!st.isFile()) continue;
        total += st.size;
        if (total > lim.maxBytes) throw new VaultError('too-large', 'Data exceeds the size limit');
        yield head(2, r, BigInt(st.size));
        let left = st.size;
        while (left > 0) {
          const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, left));
          const { bytesRead } = await fh.read(buf, 0, buf.length, null);
          if (bytesRead === 0) throw new VaultError('io', 'File changed while being read');
          left -= bytesRead;
          yield buf.subarray(0, bytesRead);
        }
      } finally { await fh.close(); }
    }
  }
  yield* walk(root, '');
  yield Buffer.from([0]);
}

// ---------------------------------------------------------------- unpack

/** Extract an archive stream into `dest` (a fresh directory you own). Returns counts. */
export async function unpackToDir(dest: string, src: AsyncIterable<Buffer>, opts: Partial<ArchiveLimits> = {}): Promise<{ files: number; bytes: number }> {
  const lim = { ...DEFAULT_LIMITS, ...opts };
  const rd = new Reader(src);
  const base = resolve(dest);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const seen = new Set<string>();
  let entries = 0, bytes = 0, files = 0;
  for (;;) {
    const type = (await rd.read(1))[0];
    if (type === 0) break;
    if (type !== 1 && type !== 2) throw new VaultError('bad-format', 'Unknown archive entry');
    if (++entries > lim.maxEntries) throw new VaultError('too-large', 'Too many files');
    const plen = (await rd.read(2)).readUInt16LE(0);
    const rel = (await rd.read(plen)).toString('utf8');
    validateEntryPath(rel);
    const key = rel.toLowerCase();
    if (seen.has(key)) throw new VaultError('bad-format', 'Duplicate entry in archive');
    seen.add(key);
    const abs = resolve(base, ...rel.split('/'));
    if (!abs.startsWith(base + sep)) throw new VaultError('bad-path', 'Unsafe path in archive (escapes target)');
    if (type === 1) { await mkdir(abs, { recursive: true, mode: 0o700 }); continue; }
    const sizeBig = (await rd.read(8)).readBigUInt64LE(0);
    if (sizeBig > BigInt(lim.maxBytes - bytes)) throw new VaultError('too-large', 'Data exceeds the size limit');
    let left = Number(sizeBig);
    bytes += left; files++;
    await mkdir(dirname(abs), { recursive: true, mode: 0o700 });
    const fh = await open(abs, 'wx', 0o600);
    try {
      while (left > 0) {
        const c = await rd.readSome(Math.min(left, 1024 * 1024));
        if (!c) throw new VaultError('bad-format', 'Truncated archive');
        left -= c.length;
        await fh.write(c);
      }
    } finally { await fh.close(); }
  }
  if (!(await rd.eof())) throw new VaultError('bad-format', 'Trailing data after archive end');
  return { files, bytes };
}

// ---------------------------------------------------------------- removal

/**
 * Best-effort secure removal: the path is first RENAMED to a sibling "<path>.rm-<rand>" (atomic; fails cleanly, touching
 * nothing, if something holds it open), and only the renamed tree is overwritten with random bytes, fsynced, truncated and
 * deleted. A half-shredded tree therefore never sits under the original name (a later open()/seal() cannot mistake truncated
 * files for live data); stray ".rm-*" siblings are discarded by Vault.recover().
 * On SSDs / journaling or copy-on-write filesystems an overwrite does not guarantee the old blocks are gone; this is
 * hygiene, not forensic erasure (use full-disk encryption for that). Never throws; returns true if the path is gone.
 * If the rename fails the original is left fully intact and false is returned.
 */
export async function secureRemove(path: string, opts: { overwrite?: boolean } = {}): Promise<boolean> {
  const noise = opts.overwrite === false ? undefined : randomBytes(64 * 1024);
  async function shred(file: string): Promise<void> {
    if (!noise) return;
    try {
      const fh = await open(file, 'r+');
      try {
        const size = (await fh.stat()).size;
        for (let pos = 0; pos < size; pos += noise.length) await fh.write(noise, 0, Math.min(noise.length, size - pos), pos);
        await fh.sync();
        await fh.truncate(0);
      } finally { await fh.close(); }
    } catch { /* locked/readonly: fall through to delete */ }
  }
  async function scrub(p: string): Promise<void> {
    let ents;
    try { ents = await readdir(p, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const a = join(p, e.name);
      if (e.isDirectory()) await scrub(a);
      else if (e.isFile()) await shred(a); // symlinks are unlinked by rm below, never followed
    }
  }
  const st = await lstat(path).catch(() => undefined);
  if (!st) return true;
  const doomed = tmpSibling(path, 'rm');
  try { await rename(path, doomed); } catch { return !existsSync(path); } // locked: nothing was touched
  try {
    if (st.isDirectory()) await scrub(doomed); else if (st.isFile()) await shred(doomed);
  } catch { /* ignore */ }
  try { await rm(doomed, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
  return !existsSync(doomed) && !existsSync(path);
}

/** Unique sibling temp path, e.g. "<p>.tmp-ab12cd34". */
export function tmpSibling(p: string, tag = 'tmp'): string { return `${p}.${tag}-${randomBytes(4).toString('hex')}`; }
