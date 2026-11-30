import { createCipheriv, createDecipheriv, randomBytes, scrypt, scryptSync } from 'node:crypto';
import { argon2id } from 'hash-wasm';

/** Legacy / bundle KDF: scrypt (built into Node). Synchronous; kept for old stores, bundles and api-state. */
export function deriveKey(password: string, salt: Buffer): Buffer {
  return scryptSync(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
}

const SCRYPT_PARAMS = { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

/** Non-blocking scrypt (libuv threadpool); same params and output as deriveKey(). */
export function deriveKeyScryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((res, rej) => scrypt(password, salt, 32, SCRYPT_PARAMS, (e, k) => (e ? rej(e) : res(k))));
}

/** Argon2id parameters as stored in the store's `kdf` meta row. m is in KiB. */
export interface Argon2Params { alg: 'argon2id'; v: 19; m: number; t: number; p: number }
export const ARGON2_DEFAULT: Argon2Params = { alg: 'argon2id', v: 19, m: 64 * 1024, t: 3, p: 1 };
/** Floor stops a tampered meta row from silently downgrading the KDF; ceiling stops a memory/CPU DoS. */
export const ARGON2_MIN = { m: 64 * 1024, t: 3, p: 1 } as const;
export const ARGON2_MAX = { m: 1024 * 1024, t: 12, p: 8 } as const;

export class KdfParamError extends Error { constructor(m: string) { super(m); this.name = 'KdfParamError'; } }

/** Parse + validate the stored kdf marker. Throws KdfParamError on anything unexpected or out of bounds. */
export function parseKdfParams(raw: Uint8Array | string): Argon2Params {
  let o: any;
  try { o = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { throw new KdfParamError('Corrupt KDF parameters'); }
  if (!o || typeof o !== 'object' || o.alg !== 'argon2id' || o.v !== 19) throw new KdfParamError('Unsupported KDF');
  const keys = Object.keys(o).sort().join(',');
  if (keys !== 'alg,m,p,t,v') throw new KdfParamError('Corrupt KDF parameters');
  for (const k of ['m', 't', 'p'] as const) if (!Number.isInteger(o[k])) throw new KdfParamError('Corrupt KDF parameters');
  if (o.m < ARGON2_MIN.m || o.t < ARGON2_MIN.t || o.p < ARGON2_MIN.p) throw new KdfParamError('KDF parameters are below the minimum (store tampered or downgraded)');
  if (o.m > ARGON2_MAX.m || o.t > ARGON2_MAX.t || o.p > ARGON2_MAX.p) throw new KdfParamError('KDF parameters exceed the allowed maximum');
  return { alg: 'argon2id', v: 19, m: o.m, t: o.t, p: o.p };
}

export function serializeKdfParams(p: Argon2Params): Buffer {
  return Buffer.from(JSON.stringify({ alg: p.alg, v: p.v, m: p.m, t: p.t, p: p.p }), 'utf8');
}

/** Async Argon2id (hash-wasm, pure WASM) -> 32-byte key. */
export async function deriveKeyArgon2id(password: string, salt: Buffer, params: Argon2Params = ARGON2_DEFAULT): Promise<Buffer> {
  const out = await argon2id({
    password, salt, parallelism: params.p, iterations: params.t, memorySize: params.m, hashLength: 32, outputType: 'binary',
  });
  return Buffer.from(out);
}

/** Async entry point: Argon2id when params are given, otherwise legacy scrypt. */
export async function deriveKeyAsync(password: string, salt: Buffer, params?: Argon2Params): Promise<Buffer> {
  return params ? deriveKeyArgon2id(password, salt, params) : deriveKeyScryptAsync(password, salt);
}

export function encrypt(key: Buffer, plaintext: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function decrypt(key: Buffer, blob: Buffer): string {
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8');
}
