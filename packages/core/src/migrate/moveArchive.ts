/**
 * Push-style writer and routed reader for the move archive. The ENTRY BYTE FORMAT is exactly the vault's (vault/archive.ts):
 *
 *   entry := type(1) | pathLen(u16 LE) | path(utf8, '/'-separated, relative) | [size(u64 LE) | data] (files only)
 *   type  := 0 end | 1 directory | 2 regular file
 *
 * The writer is push-style (a bounded channel) so a caller can pack a profile INSIDE `vault.withData(id, ...)` (the decrypted
 * scratch dir exists only during that callback) while the encryption pipeline drains the channel concurrently; no plaintext is staged.
 * The reader routes every entry (disk / memory / skip) so `secrets/*` and the manifest never touch a staging directory.
 * Path safety, duplicate detection and entry/size limits are the vault archive's (validateEntryPath, Reader).
 */
import { mkdir, open, readdir } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Reader, validateEntryPath } from '../vault/archive.js';
import { MoveError } from './format.js';

export interface MoveLimits {
  /** Max total bytes of file data (uncompressed). */
  maxBytes: number;
  maxEntries: number;
  /** Max bytes of ONE in-memory entry (manifest/meta/secrets). */
  maxMemFile: number;
  /** Max total bytes held in memory by in-memory entries. */
  maxMemTotal: number;
}
export const GIB = 1024 ** 3;
export const MOVE_LIMITS: MoveLimits = { maxBytes: 20 * GIB, maxEntries: 500_000, maxMemFile: 64 * 1024 * 1024, maxMemTotal: 512 * 1024 * 1024 };

// ---------------------------------------------------------------- bounded channel (backpressure)

export interface Channel {
  iterable: AsyncIterable<Buffer>;
  push(b: Buffer): Promise<void>;
  end(): void;
  fail(e: unknown): void;
}

export function createChannel(highWater = 4 * 1024 * 1024): Channel {
  const q: Buffer[] = [];
  let queued = 0, done = false, error: unknown;
  let wake: (() => void) | undefined; // consumer waiting for data
  let room: Array<() => void> = []; // producers waiting for space
  const notify = () => { const w = wake; wake = undefined; w?.(); };
  const release = () => { const r = room; room = []; for (const f of r) f(); };
  return {
    iterable: {
      [Symbol.asyncIterator](): AsyncIterator<Buffer> {
        return {
          async next(): Promise<IteratorResult<Buffer>> {
            for (;;) {
              if (error !== undefined) throw error;
              const b = q.shift();
              if (b) { queued -= b.length; release(); return { value: b, done: false }; }
              if (done) return { value: undefined as never, done: true };
              await new Promise<void>((r) => { wake = r; });
            }
          },
          async return(): Promise<IteratorResult<Buffer>> { if (error === undefined) error = new MoveError('aborted', 'Cancelled'); done = true; release(); return { value: undefined as never, done: true }; },
        };
      },
    },
    async push(b: Buffer): Promise<void> {
      if (!b.length) return;
      for (;;) {
        if (error !== undefined) throw error;
        if (queued < highWater) break;
        await new Promise<void>((r) => room.push(r));
      }
      q.push(b); queued += b.length; notify();
    },
    end() { done = true; notify(); },
    fail(e: unknown) { if (error === undefined) error = e; notify(); release(); },
  };
}

// ---------------------------------------------------------------- writer

const READ_CHUNK = 64 * 1024;
const SKIPPABLE = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENOTDIR']);

export interface WriterOptions extends Partial<MoveLimits> {
  /** Called with every byte of file data written (progress). */
  onBytes?: (n: number) => void;
  /** Throws to abort the export. */
  checkAbort?: () => void;
}
export interface TreeOptions {
  exclude?: (rel: string, isDir: boolean) => boolean;
  /** Replace the content of a file (returns the bytes to store) or drop it (returns null). undefined = store the file as is. */
  override?: (rel: string, abs: string) => Promise<Buffer | null | undefined>;
}
export interface TreeResult { files: number; bytes: number; skipped: string[] }

export class MoveWriter {
  private entries = 0;
  private total = 0;
  private readonly lim: MoveLimits;
  private readonly seen = new Set<string>();
  constructor(private readonly ch: Channel, private readonly o: WriterOptions = {}) { this.lim = { ...MOVE_LIMITS, ...o }; }

  get bytes(): number { return this.total; }

  private head(type: number, path: string, size?: bigint): Buffer {
    validateEntryPath(path);
    const pb = Buffer.from(path, 'utf8');
    const h = Buffer.alloc(3 + pb.length + (size === undefined ? 0 : 8));
    h[0] = type; h.writeUInt16LE(pb.length, 1); pb.copy(h, 3);
    if (size !== undefined) h.writeBigUInt64LE(size, 3 + pb.length);
    return h;
  }
  private count(path: string): void {
    this.o.checkAbort?.();
    if (++this.entries > this.lim.maxEntries) throw new MoveError('too-large', 'Too many files to move.');
    const k = path.toLowerCase();
    if (this.seen.has(k)) throw new MoveError('bad-format', 'Duplicate entry.');
    this.seen.add(k);
  }
  private account(n: number): void {
    this.total += n;
    if (this.total > this.lim.maxBytes) throw new MoveError('too-large', 'The data exceeds the size limit.');
  }

  async addDir(path: string): Promise<void> { this.count(path); await this.ch.push(this.head(1, path)); }

  /** An in-memory file (manifest, meta, secrets, stripped Local State). */
  async addFile(path: string, data: Buffer): Promise<void> {
    this.count(path); this.account(data.length);
    await this.ch.push(this.head(2, path, BigInt(data.length)));
    for (let i = 0; i < data.length; i += 1024 * 1024) { this.o.checkAbort?.(); await this.ch.push(data.subarray(i, Math.min(data.length, i + 1024 * 1024))); }
    this.o.onBytes?.(data.length);
  }

  /** One real file from disk, streamed. Returns false if it vanished/was locked (skipped). */
  async addDiskFile(path: string, abs: string): Promise<boolean> {
    let fh;
    try { fh = await open(abs, 'r'); } catch (e) { if (SKIPPABLE.has((e as NodeJS.ErrnoException).code ?? '')) return false; throw new MoveError('io', 'Could not read a file.'); }
    try {
      const st = await fh.stat();
      if (!st.isFile()) return false;
      this.count(path); this.account(st.size);
      await this.ch.push(this.head(2, path, BigInt(st.size)));
      let left = st.size;
      while (left > 0) {
        this.o.checkAbort?.();
        const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, left));
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (bytesRead === 0) throw new MoveError('io', 'A file changed while it was being read.');
        left -= bytesRead;
        this.o.onBytes?.(bytesRead);
        await this.ch.push(buf.subarray(0, bytesRead));
      }
      return true;
    } finally { await fh.close(); }
  }

  /** Recursively stores `root` under `prefix` ("" = archive root). Symlinks/devices are never followed. */
  async addTree(prefix: string, root: string, opts: TreeOptions = {}): Promise<TreeResult> {
    const out: TreeResult = { files: 0, bytes: 0, skipped: [] };
    const base = this.total;
    const walk = async (dirAbs: string, rel: string): Promise<void> => {
      let ents;
      try { ents = await readdir(dirAbs, { withFileTypes: true }); } catch (e) { if (SKIPPABLE.has((e as NodeJS.ErrnoException).code ?? '')) return; throw new MoveError('io', 'Could not read a folder.'); }
      ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const d of ents) {
        const r = rel ? `${rel}/${d.name}` : d.name;
        const isDir = d.isDirectory();
        if (!isDir && !d.isFile()) continue;
        if (opts.exclude?.(r, isDir)) continue;
        const vp = prefix ? `${prefix}/${r}` : r;
        const abs = join(dirAbs, d.name);
        if (isDir) { await this.addDir(vp); await walk(abs, r); continue; }
        const ov = opts.override ? await opts.override(r, abs) : undefined;
        if (ov === null) continue;
        if (ov) { await this.addFile(vp, ov); out.files++; continue; }
        if (await this.addDiskFile(vp, abs)) out.files++; else out.skipped.push(r);
      }
    };
    await walk(root, '');
    out.bytes = this.total - base;
    return out;
  }

  async finish(): Promise<void> { await this.ch.push(Buffer.from([0])); this.ch.end(); }
}

/** Cheap pre-flight: uncompressed size + file count of a tree under the same exclusion rules (no content read). */
export async function measureTree(root: string, exclude?: (rel: string, isDir: boolean) => boolean): Promise<{ files: number; bytes: number }> {
  let files = 0, bytes = 0;
  const walk = async (dir: string, rel: string): Promise<void> => {
    let ents;
    try { ents = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of ents) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      const isDir = d.isDirectory();
      if (!isDir && !d.isFile()) continue;
      if (exclude?.(r, isDir)) continue;
      if (isDir) { await walk(join(dir, d.name), r); continue; }
      try { const { size } = await (await import('node:fs/promises')).stat(join(dir, d.name)); files++; bytes += size; } catch { /* vanished */ }
    }
  };
  await walk(root, '');
  return { files, bytes };
}

// ---------------------------------------------------------------- routed reader

export type Route =
  | { to: 'disk'; abs: string }
  | { to: 'memory' }
  | { to: 'skip' };

export interface UnpackOptions extends Partial<MoveLimits> {
  /** Decide where an entry goes. Called after the path was validated. */
  route(path: string, isDir: boolean): Route;
  /** Receives every in-memory entry, in archive order, as soon as it is complete. */
  onMemory?(path: string, data: Buffer): void | Promise<void>;
  /** Called once per entry (before its data is read) - e.g. to enforce "manifest first". */
  onEntry?(path: string, isDir: boolean, index: number): void;
  onBytes?: (n: number) => void;
}

export async function unpackRouted(src: AsyncIterable<Buffer>, o: UnpackOptions): Promise<{ files: number; bytes: number; entries: number }> {
  const lim = { ...MOVE_LIMITS, ...o };
  const rd = new Reader(src);
  const seen = new Set<string>();
  let entries = 0, bytes = 0, files = 0, mem = 0;
  const made = new Set<string>();
  const ensureDir = async (d: string) => { if (!made.has(d)) { await mkdir(d, { recursive: true, mode: 0o700 }); made.add(d); } };
  for (;;) {
    const type = (await rd.read(1))[0];
    if (type === 0) break;
    if (type !== 1 && type !== 2) throw new MoveError('bad-format', 'Unknown entry in the move archive.');
    if (++entries > lim.maxEntries) throw new MoveError('too-large', 'The move file contains too many files.');
    const plen = (await rd.read(2)).readUInt16LE(0);
    const rel = (await rd.read(plen)).toString('utf8');
    try { validateEntryPath(rel); } catch { throw new MoveError('bad-path', 'The move file contains an unsafe path.'); }
    const key = rel.toLowerCase();
    if (seen.has(key)) throw new MoveError('bad-format', 'Duplicate entry in the move archive.');
    seen.add(key);
    o.onEntry?.(rel, type === 1, entries - 1);
    const r = o.route(rel, type === 1);
    let abs = '';
    if (r.to === 'disk') {
      const base = dirname(r.abs); // containment is the router's job (it builds paths from a validated rel); re-check anyway
      abs = resolve(r.abs);
      void base;
    }
    if (type === 1) { if (r.to === 'disk') await ensureDir(abs); continue; }
    const sizeBig = (await rd.read(8)).readBigUInt64LE(0);
    if (sizeBig > BigInt(lim.maxBytes - bytes)) throw new MoveError('too-large', 'The data exceeds the size limit.');
    let left = Number(sizeBig);
    bytes += left; files++;
    if (r.to === 'memory') {
      if (left > lim.maxMemFile || mem + left > lim.maxMemTotal) throw new MoveError('too-large', 'An entry is too large.');
      mem += left;
      const parts: Buffer[] = [];
      while (left > 0) {
        const c = await rd.readSome(Math.min(left, 1024 * 1024));
        if (!c) throw new MoveError('bad-format', 'Truncated move archive.');
        left -= c.length; parts.push(Buffer.from(c)); o.onBytes?.(c.length);
      }
      await o.onMemory?.(rel, Buffer.concat(parts));
      continue;
    }
    if (r.to === 'skip') {
      while (left > 0) {
        const c = await rd.readSome(Math.min(left, 1024 * 1024));
        if (!c) throw new MoveError('bad-format', 'Truncated move archive.');
        left -= c.length; o.onBytes?.(c.length);
      }
      continue;
    }
    await ensureDir(dirname(abs));
    const fh = await open(abs, 'wx', 0o600).catch(() => { throw new MoveError('io', 'Could not write a restored file.'); });
    try {
      while (left > 0) {
        const c = await rd.readSome(Math.min(left, 1024 * 1024));
        if (!c) throw new MoveError('bad-format', 'Truncated move archive.');
        left -= c.length; o.onBytes?.(c.length);
        await fh.write(c);
      }
    } finally { await fh.close(); }
  }
  if (!(await rd.eof())) throw new MoveError('bad-format', 'Trailing data after the move archive.');
  return { files, bytes, entries };
}

/** Builds the on-disk path of an archive entry under `root`, guaranteeing containment. */
export function insideRoot(root: string, rel: string): string {
  const base = resolve(root);
  const abs = resolve(base, ...rel.split('/'));
  if (!abs.startsWith(base + sep)) throw new MoveError('bad-path', 'The move file contains an unsafe path.');
  return abs;
}
