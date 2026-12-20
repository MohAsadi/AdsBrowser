/**
 * "Move to another PC" container format ("ABXM" v1). See docs/MIGRATION.md for the full specification.
 *
 *   header := "ABXM"(4) | version(1)=1 | kdf(1)=1 (argon2id) | m(u32 LE, KiB) | t(u8) | p(u8) | salt(16) | fileId(16)   = 44 bytes
 *   chunk  := final(1) | ctLen(u32 LE) | iv(12) | tag(16) | ciphertext                     (same design as the vault's ABXV)
 *   body   := chunk* ; the plaintext of all chunks, concatenated, is a DEFLATE stream of the move archive (moveArchive.ts)
 *
 * key = HMAC-SHA256(Argon2id(NFKC(passphrase), salt, m, t, p), "abxm-enc-v1")
 * AAD of every chunk = header | chunkIndex(u32 LE) | final(1): chunks cannot be reordered, dropped, duplicated, moved to another
 * file or truncated (the last chunk must carry final=1), and the KDF parameters in the header are authenticated as well.
 * Plaintext is released only after the chunk that carries it authenticated.
 *
 * Everything after the magic/version that fails to authenticate collapses into ONE generic error (MoveError 'auth-failed'),
 * so a wrong passphrase and a damaged/tampered file are indistinguishable.
 *
 * Import-light on purpose: the Electron main process loads this through import() without the rest of the backend.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { argon2id } from 'hash-wasm';
import { Reader } from '../vault/archive.js';

export type MoveErrorCode =
  | 'bad-format' | 'unsupported-version' | 'auth-failed' | 'too-large' | 'bad-path' | 'bad-input'
  | 'not-found' | 'busy' | 'exists' | 'io' | 'aborted' | 'target-not-empty' | 'unavailable';

/** Message is always safe to show (never contains secrets, file contents or machine paths). */
export class MoveError extends Error {
  constructor(public readonly code: MoveErrorCode, message: string) { super(message); this.name = 'MoveError'; }
}
export const GENERIC_OPEN_ERROR = 'Cannot open the move file: wrong passphrase, or the file is damaged.';
export const genericOpenError = () => new MoveError('auth-failed', GENERIC_OPEN_ERROR);

export const MOVE_MAGIC = Buffer.from('ABXM');
export const MOVE_VERSION = 1;
export const MOVE_EXT = '.abxmove';
export const HEADER_LEN = 44;
export const CHUNK = 256 * 1024;

export interface MoveKdf { m: number; t: number; p: number }
/** Floor: the stored parameters can never be weaker than this (downgrade protection). Ceiling: stops a memory/CPU DoS by a hostile file. */
export const KDF_MIN: MoveKdf = { m: 128 * 1024, t: 3, p: 1 };
export const KDF_MAX: MoveKdf = { m: 1024 * 1024, t: 10, p: 4 };
export const KDF_DEFAULT: MoveKdf = { m: 128 * 1024, t: 3, p: 1 };

export const PASSPHRASE_MIN = 12;
const PASSPHRASE_MAX = 512;

/** Throws bad-input when the passphrase is unacceptable for a NEW file. */
export function checkNewPassphrase(p: unknown): string {
  if (typeof p !== 'string' || p.length < PASSPHRASE_MIN) throw new MoveError('bad-input', `The passphrase must be at least ${PASSPHRASE_MIN} characters.`);
  if (p.length > PASSPHRASE_MAX) throw new MoveError('bad-input', 'The passphrase is too long.');
  if (/^(.)\1+$/.test(p)) throw new MoveError('bad-input', 'The passphrase is too weak.');
  return p;
}

/** Rough strength hint for the UI: 0 (weak) .. 4 (strong). Not a security boundary. */
export function passphraseStrength(p: string): { score: 0 | 1 | 2 | 3 | 4; label: 'weak' | 'fair' | 'good' | 'strong' | 'excellent' } {
  if (!p) return { score: 0, label: 'weak' };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^A-Za-z0-9]/.test(p)) pool += 33;
  const uniq = new Set(p).size;
  const bits = Math.log2(Math.max(pool, 2)) * Math.min(p.length, uniq * 2);
  const score = p.length < PASSPHRASE_MIN ? 0 : bits < 50 ? 1 : bits < 70 ? 2 : bits < 95 ? 3 : 4;
  return { score: score as 0 | 1 | 2 | 3 | 4, label: (['weak', 'fair', 'good', 'strong', 'excellent'] as const)[score]! };
}

export function checkKdf(k: MoveKdf): MoveKdf {
  const ok = Number.isInteger(k.m) && Number.isInteger(k.t) && Number.isInteger(k.p);
  if (!ok || k.m < KDF_MIN.m || k.t < KDF_MIN.t || k.p < KDF_MIN.p) throw genericOpenError(); // below the floor: treated like a damaged file
  if (k.m > KDF_MAX.m || k.t > KDF_MAX.t || k.p > KDF_MAX.p) throw new MoveError('bad-format', 'The move file asks for more memory/CPU than allowed.');
  return k;
}

export function buildHeader(kdf: MoveKdf = KDF_DEFAULT, salt: Buffer = randomBytes(16), fileId: Buffer = randomBytes(16)): Buffer {
  checkKdf(kdf);
  const h = Buffer.alloc(HEADER_LEN);
  MOVE_MAGIC.copy(h, 0); h[4] = MOVE_VERSION; h[5] = 1;
  h.writeUInt32LE(kdf.m, 6); h[10] = kdf.t; h[11] = kdf.p;
  salt.copy(h, 12); fileId.copy(h, 28);
  return h;
}

export function parseHeader(h: Buffer): { kdf: MoveKdf; salt: Buffer } {
  if (h.length !== HEADER_LEN || !h.subarray(0, 4).equals(MOVE_MAGIC)) throw new MoveError('bad-format', 'This is not a move file (.abxmove).');
  if (h[4] !== MOVE_VERSION) throw new MoveError('unsupported-version', `Unsupported move file version ${h[4]}. Update the app on this PC.`);
  if (h[5] !== 1) throw genericOpenError();
  const kdf = checkKdf({ m: h.readUInt32LE(6), t: h[10]!, p: h[11]! });
  return { kdf, salt: Buffer.from(h.subarray(12, 28)) };
}

/** Argon2id -> 32-byte encryption key. */
export async function deriveMoveKey(passphrase: string, salt: Buffer, kdf: MoveKdf): Promise<Buffer> {
  const out = await argon2id({
    password: passphrase.normalize('NFKC'), salt, parallelism: kdf.p, iterations: kdf.t, memorySize: kdf.m, hashLength: 32, outputType: 'binary',
  });
  return createHmac('sha256', Buffer.from(out)).update('abxm-enc-v1').digest();
}

function aad(header: Buffer, index: number, final: boolean): Buffer {
  const t = Buffer.alloc(5);
  t.writeUInt32LE(index, 0); t[4] = final ? 1 : 0;
  return Buffer.concat([header, t]);
}

/** Encrypts an async stream of bytes: yields the header, then one chunk per CHUNK bytes (the last held back and flagged final). */
export async function* encryptStream(src: AsyncIterable<Buffer>, key: Buffer, header: Buffer): AsyncGenerator<Buffer> {
  if (key.length !== 32) throw new MoveError('io', 'Bad key');
  yield header;
  let index = 0;
  const enc = (plain: Buffer, final: boolean): Buffer => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(aad(header, index++, final));
    const ct = Buffer.concat([c.update(plain), c.final()]);
    const fr = Buffer.alloc(5);
    fr[0] = final ? 1 : 0; fr.writeUInt32LE(ct.length, 1);
    return Buffer.concat([fr, iv, c.getAuthTag(), ct]);
  };
  let parts: Buffer[] = []; let len = 0;
  for await (const c of src) {
    parts.push(c); len += c.length;
    while (len > CHUNK) {
      const all = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      yield enc(all.subarray(0, CHUNK), false);
      const rest = all.subarray(CHUNK);
      parts = rest.length ? [rest] : []; len = rest.length;
    }
  }
  yield enc(parts.length === 1 ? parts[0]! : Buffer.concat(parts), true);
}

/** Reads + validates the 44-byte header from a Reader. */
export async function readHeader(rd: Reader): Promise<{ header: Buffer; kdf: MoveKdf; salt: Buffer }> {
  let header: Buffer;
  try { header = Buffer.from(await rd.read(HEADER_LEN, 'header')); } catch { throw new MoveError('bad-format', 'This is not a move file (.abxmove).'); }
  const p = parseHeader(header);
  return { header, ...p };
}

/**
 * Decrypts the chunks that follow an already-read header. Any failure (bad tag, truncation, trailing bytes, corrupt lengths)
 * becomes the one generic error.
 */
export async function* decryptBody(rd: Reader, key: Buffer, header: Buffer): AsyncGenerator<Buffer> {
  for (let index = 0; ; index++) {
    let plain: Buffer; let final: boolean;
    try {
      if (await rd.eof()) throw new Error('truncated');
      const fr = await rd.read(5);
      if (fr[0]! > 1) throw new Error('corrupt');
      final = fr[0] === 1;
      const ctLen = fr.readUInt32LE(1);
      if (ctLen > CHUNK) throw new Error('corrupt');
      const iv = await rd.read(12); const tag = await rd.read(16); const ct = await rd.read(ctLen);
      const d = createDecipheriv('aes-256-gcm', key, iv);
      d.setAAD(aad(header, index, final));
      d.setAuthTag(tag);
      plain = Buffer.concat([d.update(ct), d.final()]);
      if (final && !(await rd.eof())) throw new Error('trailing');
    } catch { throw genericOpenError(); }
    if (plain.length) yield plain;
    if (final) return;
  }
}
