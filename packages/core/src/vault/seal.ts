/**
 * Sealed stream format ("ABXV"): chunked AES-256-GCM over a deflated directory archive.
 *
 *   header := "ABXV"(4) | version(1) | fileId(16 random)
 *   chunk  := final(1) | ctLen(u32 LE) | iv(12) | tag(16) | ciphertext
 *
 * Every chunk is authenticated with AAD = header | len-prefixed context | chunkIndex(u32) | final flag, so chunks cannot be
 * reordered, dropped, duplicated, truncated (the last chunk must carry final=1), or moved to another file/profile
 * (the context binds the stream to e.g. "vault|<profileId>"). Plaintext is released chunk by chunk only after that
 * chunk authenticates; callers extract into a scratch dir that is discarded on any error.
 * Memory use is O(chunk), independent of the data size.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, stat, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createDeflate, createInflate } from 'node:zlib';
import { Reader, packDir, tmpSibling, unpackToDir, secureRemove, type ArchiveLimits, type PackOptions } from './archive.js';
import { VaultError } from './errors.js';

const MAGIC = Buffer.from('ABXV');
const VERSION = 1;
const HEADER_LEN = 4 + 1 + 16;
export const CHUNK = 256 * 1024;

function aadFor(header: Buffer, context: string, index: number, final: boolean): Buffer {
  const c = Buffer.from(context, 'utf8');
  const tail = Buffer.alloc(5);
  tail.writeUInt32LE(index, 0); tail[4] = final ? 1 : 0;
  const len = Buffer.alloc(2); len.writeUInt16LE(c.length, 0);
  return Buffer.concat([header, len, c, tail]);
}

export async function* encryptChunks(src: AsyncIterable<Buffer>, key: Buffer, context: string): AsyncGenerator<Buffer> {
  if (key.length !== 32) throw new VaultError('io', 'Key must be 32 bytes');
  const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), randomBytes(16)]);
  yield header;
  let index = 0;
  const enc = (plain: Buffer, final: boolean): Buffer => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(aadFor(header, context, index++, final));
    const ct = Buffer.concat([c.update(plain), c.final()]);
    const fr = Buffer.alloc(5);
    fr[0] = final ? 1 : 0; fr.writeUInt32LE(ct.length, 1);
    return Buffer.concat([fr, iv, c.getAuthTag(), ct]);
  };
  let parts: Buffer[] = []; let len = 0;
  for await (const c of src) {
    parts.push(c); len += c.length;
    while (len > CHUNK) { // strictly more than a chunk, so the last chunk is always held back and can be flagged final
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      yield enc(all.subarray(0, CHUNK), false);
      const rest = all.subarray(CHUNK);
      parts = rest.length ? [rest] : []; len = rest.length;
    }
  }
  yield enc(parts.length === 1 ? parts[0] : Buffer.concat(parts), true);
}

export async function* decryptChunks(src: AsyncIterable<Buffer>, key: Buffer, context: string): AsyncGenerator<Buffer> {
  const rd = new Reader(src);
  const header = await rd.read(HEADER_LEN, 'sealed header');
  if (!header.subarray(0, 4).equals(MAGIC)) throw new VaultError('bad-format', 'Not a sealed vault file');
  if (header[4] !== VERSION) throw new VaultError('unsupported-version', `Unsupported vault version ${header[4]}`);
  const hdr = Buffer.from(header);
  for (let index = 0; ; index++) {
    if (await rd.eof()) throw new VaultError('auth-failed', 'Sealed data is truncated');
    const fr = await rd.read(5, 'chunk header');
    const final = fr[0] === 1;
    if (fr[0] > 1) throw new VaultError('bad-format', 'Corrupt chunk header');
    const ctLen = fr.readUInt32LE(1);
    if (ctLen > CHUNK) throw new VaultError('bad-format', 'Corrupt chunk length');
    const iv = await rd.read(12, 'chunk'); const tag = await rd.read(16, 'chunk');
    const ct = await rd.read(ctLen, 'chunk');
    let plain: Buffer;
    try {
      const d = createDecipheriv('aes-256-gcm', key, iv);
      d.setAAD(aadFor(hdr, context, index, final));
      d.setAuthTag(tag);
      plain = Buffer.concat([d.update(ct), d.final()]);
    } catch { throw new VaultError('auth-failed', 'Wrong key or sealed data was modified'); }
    if (plain.length) yield plain;
    if (final) {
      if (!(await rd.eof())) throw new VaultError('bad-format', 'Trailing data after sealed stream');
      return;
    }
  }
}

export interface SealedFile { bytes: number }

/** Atomically write a sealed archive of `srcDir` to `destFile` (temp + fsync + rename). */
export async function sealDirToFile(srcDir: string, destFile: string, key: Buffer, context: string, opts: PackOptions & { level?: number } = {}): Promise<SealedFile> {
  const tmp = tmpSibling(destFile, 'tmp');
  try {
    await pipeline(
      Readable.from(packDir(srcDir, opts), { objectMode: false }),
      createDeflate({ level: opts.level ?? 6 }),
      (s: AsyncIterable<Buffer>) => encryptChunks(s, key, context),
      createWriteStream(tmp, { flags: 'wx' }),
    );
    const fh = await open(tmp, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    await rename(tmp, destFile);
    return { bytes: (await stat(destFile)).size };
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/**
 * Verify and extract a sealed file (or byte range of one) into `destDir`. On ANY failure destDir is securely removed,
 * so partially decrypted plaintext is never left behind.
 */
export async function unsealFileToDir(file: string, destDir: string, key: Buffer, context: string, opts: Partial<ArchiveLimits> & { start?: number; end?: number } = {}): Promise<{ files: number; bytes: number }> {
  let out = { files: 0, bytes: 0 };
  try {
    await pipeline(
      createReadStream(file, { start: opts.start, end: opts.end, highWaterMark: 256 * 1024 }),
      (s: AsyncIterable<Buffer>) => decryptChunks(s, key, context),
      createInflate(),
      async (s: AsyncIterable<Buffer>) => { out = await unpackToDir(destDir, s, opts); },
    );
    return out;
  } catch (e) {
    await secureRemove(destDir);
    if (e instanceof VaultError) throw e;
    if ((e as NodeJS.ErrnoException)?.code?.startsWith('Z_') || /incorrect header|invalid (stored|block|distance|code)|unexpected end/i.test((e as Error)?.message ?? '')) {
      throw new VaultError('bad-format', 'Corrupt sealed data');
    }
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') throw new VaultError('not-found', 'Sealed file not found');
    throw new VaultError('io', 'Could not read sealed data');
  }
}
