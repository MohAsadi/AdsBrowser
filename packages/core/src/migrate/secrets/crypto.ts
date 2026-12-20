import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Chromium os_crypt "v10"/"v11" layout: 3-byte prefix, 12-byte nonce, ciphertext, 16-byte GCM tag (AES-256-GCM). */
export const V10 = Buffer.from('v10', 'latin1');
const NONCE = 12;
const TAG = 16;

export type Scheme = 'v10' | 'v11' | 'v20' | 'legacy-dpapi' | 'empty' | 'unknown';

/** Classify an encrypted blob by its prefix only (reads 3 bytes, never the content). */
export function schemeOf(blob: Uint8Array | null | undefined): Scheme {
  if (!blob || blob.length === 0) return 'empty';
  const b = Buffer.from(blob.buffer, blob.byteOffset, Math.min(blob.length, 4));
  if (b.length >= 3) {
    const p = b.subarray(0, 3).toString('latin1');
    if (p === 'v10' || p === 'v11' || p === 'v20') return p;
  }
  // legacy (Chrome < 80) values are a raw DPAPI blob: 01 00 00 00 D0 8C 9D DF
  if (b.length >= 4 && b[0] === 1 && b[1] === 0 && b[2] === 0 && b[3] === 0) return 'legacy-dpapi';
  return 'unknown';
}

/** Zero a buffer (best effort; JS strings made from it cannot be wiped). */
export function zero(...bufs: Array<Uint8Array | null | undefined>): void {
  for (const b of bufs) if (b) b.fill(0);
}

/** Decrypt a v10/v11 blob. Throws a generic Error (no data) when the tag does not verify. */
export function decryptV10(blob: Uint8Array, key: Buffer): Buffer {
  const b = Buffer.from(blob.buffer, blob.byteOffset, blob.length);
  if (b.length < 3 + NONCE + TAG) throw new Error('encrypted value too short');
  const nonce = b.subarray(3, 3 + NONCE);
  const tag = b.subarray(b.length - TAG);
  const ct = b.subarray(3 + NONCE, b.length - TAG);
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(tag);
  const p1 = d.update(ct);
  const p2 = d.final();
  const out = Buffer.concat([p1, p2]);
  zero(p1, p2);
  return out;
}

export function encryptV10(plain: Uint8Array, key: Buffer, nonce: Buffer = randomBytes(NONCE)): Buffer {
  const c = createCipheriv('aes-256-gcm', key, nonce);
  const p1 = c.update(plain);
  const p2 = c.final();
  const out = Buffer.concat([V10, nonce, p1, p2, c.getAuthTag()]);
  zero(p1, p2);
  return out;
}

/** Windows FILETIME-based Chrome epoch: microseconds since 1601-01-01. */
const EPOCH_DELTA_US = 11644473600n * 1000000n;
export function chromeUsToUnixMs(us: number | bigint | null | undefined): number | undefined {
  if (us === null || us === undefined) return undefined;
  const v = BigInt(us);
  if (v <= 0n) return undefined;
  return Number((v - EPOCH_DELTA_US) / 1000n);
}
export function unixMsToChromeUs(ms: number): bigint { return BigInt(Math.trunc(ms)) * 1000n + EPOCH_DELTA_US; }
