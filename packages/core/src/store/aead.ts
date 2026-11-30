import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { decrypt } from './crypto.js';

/**
 * AES-256-GCM with additional authenticated data (binds a blob to its row so it cannot be swapped between rows).
 * Format v2: [0x02][iv 12][tag 16][ct]; AAD = "abx-row-v2|" + context. Legacy (no AAD) blobs are [iv][tag][ct].
 * Legacy blobs are still readable (decryptCompat) - callers re-encrypt them on first write. Note: accepting legacy
 * blobs means an attacker with db write access could still downgrade a row to an old legacy copy; that is the price of
 * backward compatibility and is bounded to previously valid ciphertexts of that same key.
 */
const VERSION = 0x02;

function aad(ctx: string): Buffer { return Buffer.from('abx-row-v2|' + ctx, 'utf8'); }

export function encryptAad(key: Buffer, plaintext: string, ctx: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad(ctx));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), ct]);
}

function decryptAad(key: Buffer, blob: Buffer, ctx: string): string {
  const iv = blob.subarray(1, 13);
  const tag = blob.subarray(13, 29);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(aad(ctx));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(blob.subarray(29)), d.final()]).toString('utf8');
}

/** Decrypt a v2 (AAD) blob, falling back to the legacy format. `legacy` tells the caller to re-encrypt. */
export function decryptCompat(key: Buffer, blob: Buffer, ctx: string): { plain: string; legacy: boolean } {
  if (blob.length > 29 && blob[0] === VERSION) {
    try { return { plain: decryptAad(key, blob, ctx), legacy: false }; } catch { /* maybe a legacy blob whose IV starts with 0x02 */ }
  }
  return { plain: decrypt(key, blob), legacy: true };
}
