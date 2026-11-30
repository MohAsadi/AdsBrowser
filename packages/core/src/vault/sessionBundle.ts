/**
 * Session-carrying export bundle ("ABXX" v1): wraps the existing profile bundle (data/bundle.ts, ABXB) and optionally
 * appends each profile's browser data dir (cookies, local storage, ... minus caches), sealed with the same chunked
 * AES-256-GCM format as the vault, keyed from the bundle password.
 *
 *   "ABXX"(4) | version(1) | dataSalt(16) | baseLen(u32) | base (ABXB bundle, own scrypt salt)
 *   | count(u32) | count x { idLen(u16) | id | sealedLen(u64) | sealed (ABXV stream) }
 *   | HMAC-SHA256(32) over every preceding byte
 *
 * Verification order on import: header/table structure -> ABXB decrypt (wrong password / tampered metadata stop here)
 * -> HMAC over the whole file (any flipped byte anywhere stops here, before a single file is written) -> per-section
 * sealed-stream verification while extracting into scratch dirs. Each section is also bound (AAD) to its profile id and
 * to the base bundle's digest, so sections cannot be swapped between ids or bundles.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants as fsc } from 'node:fs';
import { copyFile, link, mkdir, open, rm, stat, unlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { exportBundleAsync, importBundleAsync, BundleError, type BundleContents } from '../data/bundle.js';
import { deriveKeyScryptAsync } from '../store/crypto.js';
import type { Profile } from '../store/profileStore.js';
import { CACHE_EXCLUDES, excludeDirs, secureRemove, tmpSibling } from './archive.js';
import { sealDirToFile, unsealFileToDir } from './seal.js';
import { VaultError } from './errors.js';

const MAGIC = Buffer.from('ABXX');
const VERSION = 1;
const MAX_PROFILES = 1000;
const MAX_BASE = 64 * 1024 * 1024;

/** How the bundle code reaches a (stopped) profile's data directory. Vault#dataIO() / plainDataIO() implement it. */
export interface SessionDataIO {
  /** Run fn with a plaintext dir holding the profile's data. */
  read(id: string, fn: (dir: string) => Promise<void>): Promise<void>;
  /** Replace the profile's data with what `fill` writes into a fresh scratch dir. */
  write(id: string, fill: (dir: string) => Promise<void>): Promise<void>;
}

export interface SessionExportOptions {
  includeData?: boolean;                 // default true
  /** Cap on uncompressed data per profile (default 256 MiB). */
  maxBytesPerProfile?: number;
  /** Cap on the sum over all profiles (default 1 GiB). */
  maxTotalBytes?: number;
  /** What to do when a profile exceeds the cap: fail the export (default) or ship it without data. */
  oversize?: 'error' | 'skip';
  /** false = never replace an existing output file (created exclusively: link/COPYFILE_EXCL, no check-then-rename race). Default true. */
  overwrite?: boolean;
  /** Directory names to leave out. Default: browser caches. */
  exclude?: readonly string[];
  now?: number;
}
export interface SessionExportResult { path: string; profiles: number; withData: string[]; skipped: Array<{ id: string; reason: string }>; bytes: number }

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

async function keys(password: string, salt: Buffer) {
  const dk = await deriveKeyScryptAsync(password, salt);
  return {
    data: createHmac('sha256', dk).update('abxx-data-v1').digest(),
    mac: createHmac('sha256', dk).update('abxx-mac-v1').digest(),
  };
}
const sectionCtx = (id: string, baseDigest: Buffer) => `abxx|${id}|${baseDigest.toString('hex')}`;

export async function exportSessionBundle(
  profiles: Profile[], password: string, io: SessionDataIO, outFile: string, opts: SessionExportOptions = {},
): Promise<SessionExportResult> {
  if (!password) throw new BundleError('bad-password', 'Password required');
  if (profiles.length > MAX_PROFILES) throw new VaultError('too-large', 'Too many profiles');
  const perProfile = opts.maxBytesPerProfile ?? 256 * 1024 * 1024;
  const totalCap = opts.maxTotalBytes ?? 1024 * 1024 * 1024;
  const exclude = excludeDirs(opts.exclude ?? CACHE_EXCLUDES);
  const salt = randomBytes(16);
  const k = await keys(password, salt);
  const base = await exportBundleAsync(profiles, password, {}, opts.now);
  const baseDigest = createHash('sha256').update(base).digest();

  const scratch = join(tmpdir(), `abx-sess-${randomBytes(6).toString('hex')}`);
  await mkdir(scratch, { recursive: true });
  const sealed: Array<{ id: string; file: string; size: number }> = [];
  const skipped: SessionExportResult['skipped'] = [];
  let total = 0;
  const tmpOut = tmpSibling(outFile, 'tmp');
  try {
    if (opts.includeData !== false) {
      for (const p of profiles) {
        const file = join(scratch, `${sealed.length}.s`);
        try {
          await io.read(p.id, async (dir) => {
            await sealDirToFile(dir, file, k.data, sectionCtx(p.id, baseDigest), { exclude, maxBytes: perProfile });
          });
        } catch (e) {
          if (e instanceof VaultError && e.code === 'too-large' && opts.oversize === 'skip') { skipped.push({ id: p.id, reason: 'exceeds size limit' }); await unlink(file).catch(() => undefined); continue; }
          throw e;
        }
        const size = (await stat(file).catch(() => undefined))?.size;
        if (size === undefined) continue; // io.read found nothing to export
        total += size;
        if (total > totalCap) {
          if (opts.oversize === 'skip') { skipped.push({ id: p.id, reason: 'bundle total size limit' }); total -= size; await unlink(file).catch(() => undefined); continue; }
          throw new VaultError('too-large', 'Bundle exceeds the total size limit');
        }
        sealed.push({ id: p.id, file, size });
      }
    }
    const mac = createHmac('sha256', k.mac);
    const out = await open(tmpOut, 'wx');
    let written = 0;
    const put = async (b: Buffer) => { mac.update(b); await out.write(b); written += b.length; };
    try {
      await put(Buffer.concat([MAGIC, Buffer.from([VERSION]), salt, u32(base.length), base, u32(sealed.length)]));
      for (const s of sealed) {
        const idb = Buffer.from(s.id, 'utf8');
        await put(Buffer.concat([u16(idb.length), idb, u64(s.size)]));
        for await (const c of createReadStream(s.file)) await put(c as Buffer);
      }
      const tag = mac.digest();
      await out.write(tag); written += tag.length;
      await out.sync();
    } finally { await out.close(); }
    if (opts.overwrite === false) {
      try { await link(tmpOut, outFile); }
      catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw new VaultError('exists', 'Output file already exists');
        // no hard-link support on this filesystem: exclusive copy (fails with EEXIST if the target appeared)
        try { await copyFile(tmpOut, outFile, fsc.COPYFILE_EXCL); }
        catch (e2) { if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') throw new VaultError('exists', 'Output file already exists'); throw e2; }
      }
      await unlink(tmpOut).catch(() => undefined);
    } else await rename(tmpOut, outFile);
    return { path: outFile, profiles: profiles.length, withData: sealed.map((s) => s.id), skipped, bytes: written };
  } catch (e) {
    await unlink(tmpOut).catch(() => undefined);
    throw e;
  } finally { await rm(scratch, { recursive: true, force: true }).catch(() => undefined); }
}

export interface SessionImportOptions {
  /** Create the new profile in the target store from the (untrusted) bundled record; return its new id. */
  createProfile: (src: Profile) => Promise<{ id: string; name?: string }> | { id: string; name?: string };
  io: SessionDataIO;
  /** Per-profile uncompressed cap enforced while extracting (default 256 MiB). */
  maxBytesPerProfile?: number;
  /** Refuse bundle files bigger than this (default 2 GiB). */
  maxFileBytes?: number;
}
export interface SessionImportResult {
  created: Array<{ id: string; name: string; sourceId: string; dataRestored: boolean }>;
  errors: Array<{ sourceId: string; message: string }>;
  exportedAt: number;
}

interface Section { id: string; start: number; len: number }

async function readExact(fh: import('node:fs/promises').FileHandle, pos: number, n: number): Promise<Buffer> {
  const b = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const r = await fh.read(b, got, n - got, pos + got);
    if (r.bytesRead === 0) throw new VaultError('bad-format', 'Truncated session bundle');
    got += r.bytesRead;
  }
  return b;
}

export async function importSessionBundle(file: string, password: string, o: SessionImportOptions): Promise<SessionImportResult> {
  const perProfile = o.maxBytesPerProfile ?? 256 * 1024 * 1024;
  const st = await stat(file).catch(() => undefined);
  if (!st || !st.isFile()) throw new VaultError('not-found', 'Bundle file not found');
  if (st.size > (o.maxFileBytes ?? 2 * 1024 ** 3)) throw new VaultError('too-large', 'Bundle file is too large');
  if (!password) throw new BundleError('bad-password', 'Password required');
  const fh = await open(file, 'r');
  let contents: BundleContents;
  const sections: Section[] = [];
  let k: Awaited<ReturnType<typeof keys>>;
  let baseDigest: Buffer;
  try {
    const size = st.size;
    if (size < 4 + 1 + 16 + 4 + 4 + 32) throw new VaultError('bad-format', 'Not a session bundle');
    const head = await readExact(fh, 0, 25);
    if (!head.subarray(0, 4).equals(MAGIC)) throw new VaultError('bad-format', 'Not a session bundle');
    if (head[4] !== VERSION) throw new VaultError('unsupported-version', `Unsupported session bundle version ${head[4]}`);
    const salt = head.subarray(5, 21);
    const baseLen = head.readUInt32LE(21);
    if (baseLen > MAX_BASE || 25 + baseLen + 4 + 32 > size) throw new VaultError('bad-format', 'Corrupt session bundle');
    const base = await readExact(fh, 25, baseLen);
    baseDigest = createHash('sha256').update(base).digest();
    // structure of the section table (bounds only; authenticity is checked by the HMAC below)
    let pos = 25 + baseLen;
    const count = (await readExact(fh, pos, 4)).readUInt32LE(0); pos += 4;
    if (count > MAX_PROFILES) throw new VaultError('bad-format', 'Corrupt session bundle');
    for (let i = 0; i < count; i++) {
      if (pos + 2 > size - 32) throw new VaultError('bad-format', 'Corrupt session bundle');
      const idLen = (await readExact(fh, pos, 2)).readUInt16LE(0); pos += 2;
      if (idLen === 0 || idLen > 128 || pos + idLen + 8 > size - 32) throw new VaultError('bad-format', 'Corrupt session bundle');
      const id = (await readExact(fh, pos, idLen)).toString('utf8'); pos += idLen;
      const len = Number((await readExact(fh, pos, 8)).readBigUInt64LE(0)); pos += 8;
      if (!Number.isSafeInteger(len) || pos + len > size - 32) throw new VaultError('bad-format', 'Corrupt session bundle');
      if (sections.some((s) => s.id === id)) throw new VaultError('bad-format', 'Corrupt session bundle');
      sections.push({ id, start: pos, len }); pos += len;
    }
    if (pos !== size - 32) throw new VaultError('bad-format', 'Corrupt session bundle');
    // 1) wrong password / tampered metadata
    contents = await importBundleAsync(base, password);
    // 2) whole-file MAC before anything is written
    k = await keys(password, salt);
    const mac = createHmac('sha256', k.mac);
    for await (const c of createReadStream(file, { start: 0, end: size - 33 })) mac.update(c as Buffer);
    const tag = await readExact(fh, size - 32, 32);
    const want = mac.digest();
    if (!timingSafeEqual(tag, want)) throw new VaultError('auth-failed', 'Session bundle was modified');
  } finally { await fh.close(); }

  const known = new Set(contents.profiles.map((p) => p.id));
  for (const s of sections) if (!known.has(s.id)) throw new VaultError('bad-format', 'Session data for an unknown profile');

  const result: SessionImportResult = { created: [], errors: [], exportedAt: contents.exportedAt };
  for (const src of contents.profiles) {
    let created: { id: string; name?: string } | undefined;
    try {
      created = await o.createProfile(src);
      const sec = sections.find((s) => s.id === src.id);
      if (sec) {
        await o.io.write(created.id, async (dir) => {
          await unsealFileToDir(file, dir, k.data, sectionCtx(src.id, baseDigest), { start: sec.start, end: sec.start + sec.len - 1, maxBytes: perProfile });
        });
      }
      result.created.push({ id: created.id, name: created.name ?? src.name, sourceId: src.id, dataRestored: !!sec });
    } catch (e) {
      result.errors.push({ sourceId: src.id, message: e instanceof VaultError || e instanceof BundleError ? e.message : 'Could not import profile' });
    }
  }
  return result;
}

/** SessionDataIO over plain (non-vaulted) data dirs. */
export function plainDataIO(plainDir: (id: string) => string): SessionDataIO {
  return {
    async read(id, fn) {
      const d = plainDir(id);
      if (await stat(d).then(() => true, () => false)) return fn(d);
      const scratch = tmpSibling(d, 'x');
      await mkdir(scratch, { recursive: true });
      try { await fn(scratch); } finally { await secureRemove(scratch, { overwrite: false }); }
    },
    async write(id, fill) {
      const d = plainDir(id);
      const stage = tmpSibling(d, 'x');
      await mkdir(stage, { recursive: true });
      try { await fill(stage); await secureRemove(d, { overwrite: false }); await rename(stage, d); }
      catch (e) { await secureRemove(stage); throw e; }
    },
  };
}
