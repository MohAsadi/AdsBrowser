import { inflateRawSync } from 'node:zlib';
import { isAbsolute, normalize, resolve, sep } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ZipEntry { name: string; method: number; compSize: number; size: number; crc: number; offset: number; isDir: boolean }
export interface ZipLimits { maxEntries: number; maxTotalBytes: number; maxFileBytes: number }
export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 5000, maxTotalBytes: 200 * 1024 * 1024, maxFileBytes: 100 * 1024 * 1024 };

export class ZipError extends Error {}

let crcTable: Uint32Array | undefined;
export function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Validate an archive entry name and return the safe, normalized, forward-slash relative path.
 * Rejects absolute paths, drive letters, backslash tricks, NULs and any `..` segment (zip-slip).
 */
export function safeEntryPath(name: string): string {
  if (!name || name.includes('\0')) throw new ZipError(`Unsafe zip entry name`);
  // ':' anywhere is refused: NTFS alternate data streams ("file:stream") and drive letters.
  if (name.includes(':')) throw new ZipError('Unsafe zip entry (colon / alternate data stream)');
  const n = name.replace(/\\/g, '/');
  if (n.startsWith('/') || /^[a-zA-Z]:/.test(n) || isAbsolute(name)) throw new ZipError(`Unsafe zip entry (absolute path): ${name}`);
  const parts = n.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw new ZipError(`Unsafe zip entry (path traversal): ${name}`);
  if (!parts.length) throw new ZipError('Unsafe zip entry name');
  return parts.join('/');
}

/** Minimal zip reader: central-directory parsing, stored/deflate, no zip64, no encryption. */
export function readZipEntries(buf: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipEntry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError('Not a zip file (no end-of-central-directory record)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new ZipError('zip64 archives are not supported');
  if (count > limits.maxEntries) throw new ZipError('Too many entries in archive');
  if (cdOff + cdSize > buf.length) throw new ZipError('Corrupt zip (central directory out of range)');
  const out: ZipEntry[] = [];
  let p = cdOff, total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ZipError('Corrupt zip (bad central directory entry)');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nLen = buf.readUInt16LE(p + 28), xLen = buf.readUInt16LE(p + 30), cLen = buf.readUInt16LE(p + 32);
    const extAttr = buf.readUInt32LE(p + 38);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nLen);
    p += 46 + nLen + xLen + cLen;
    if (flags & 1) throw new ZipError('Encrypted zip entries are not supported');
    if (((extAttr >>> 16) & 0xf000) === 0xa000) throw new ZipError(`Symlink entries are not allowed: ${name}`);
    if (method !== 0 && method !== 8) throw new ZipError(`Unsupported compression method ${method}`);
    if (size > limits.maxFileBytes) throw new ZipError(`Entry too large: ${name}`);
    total += size;
    if (total > limits.maxTotalBytes) throw new ZipError('Archive expands beyond the size limit');
    out.push({ name, method, compSize, size, crc, offset, isDir: name.endsWith('/') || name.endsWith('\\') });
  }
  return out;
}

export function readZipEntryData(buf: Buffer, e: ZipEntry): Buffer {
  const o = e.offset;
  if (o + 30 > buf.length || buf.readUInt32LE(o) !== 0x04034b50) throw new ZipError('Corrupt zip (bad local header)');
  const start = o + 30 + buf.readUInt16LE(o + 26) + buf.readUInt16LE(o + 28);
  if (start + e.compSize > buf.length) throw new ZipError('Corrupt zip (data out of range)');
  const raw = buf.subarray(start, start + e.compSize);
  // maxOutputLength bounds a decompression bomb whose header lies about its size.
  const data = e.method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: e.size + 1 });
  if (data.length !== e.size) throw new ZipError(`Size mismatch for ${e.name}`);
  if (crc32(data) !== e.crc) throw new ZipError(`CRC mismatch for ${e.name}`);
  return data;
}

/** Extract into `dest` (must exist or be creatable). `stripPrefix` removes a leading folder like "ext/". */
export function extractZip(buf: Buffer, dest: string, opts: { stripPrefix?: string; limits?: ZipLimits } = {}): string[] {
  const entries = readZipEntries(buf, opts.limits);
  const root = resolve(dest);
  mkdirSync(root, { recursive: true });
  const written: string[] = [];
  // Validate every name before writing anything.
  const planned = entries.map((e) => {
    let rel = safeEntryPath(e.name);
    if (opts.stripPrefix) {
      if (rel === opts.stripPrefix.replace(/\/$/, '')) return { e, rel: '' };
      if (rel.startsWith(opts.stripPrefix)) rel = rel.slice(opts.stripPrefix.length);
      else throw new ZipError(`Entry outside expected folder: ${e.name}`);
    }
    const target = resolve(root, rel);
    if (rel && target !== root && !target.startsWith(root + sep)) throw new ZipError(`Unsafe zip entry (escapes target): ${e.name}`);
    return { e, rel };
  });
  for (const { e, rel } of planned) {
    if (e.isDir || !rel) continue;
    const target = resolve(root, normalize(rel));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readZipEntryData(buf, e));
    written.push(rel);
  }
  return written;
}
