import { randomBytes } from 'node:crypto';
import { decrypt, deriveKey, encrypt } from '../store/crypto.js';
import type { Profile } from '../store/profileStore.js';
import type { Cookie, LocalStorageEntry } from './cookies.js';

/**
 * Encrypted profile bundle (replaces cloud sync/transfer).
 * Layout: "ABXB"(4) | version(1) | scrypt salt(16) | iv(12) | GCM tag(16) | ciphertext.
 * Magic/version are checked before decryption; salt/iv/tag/ciphertext tampering fails GCM authentication.
 */
const MAGIC = Buffer.from('ABXB');
const VERSION = 1;
const HEADER = MAGIC.length + 1 + 16;

export type BundleErrorCode = 'bad-format' | 'unsupported-version' | 'auth-failed' | 'bad-payload' | 'bad-password';
export class BundleError extends Error {
  constructor(public readonly code: BundleErrorCode, message: string) { super(message); this.name = 'BundleError'; }
}

export interface BundleExtras { cookies?: Cookie[]; localStorage?: LocalStorageEntry[] }
export interface BundleContents {
  profiles: Profile[];
  /** Per-profile-id optional session data. */
  extras: Record<string, BundleExtras>;
  exportedAt: number;
}

export function exportBundle(profiles: Profile[], password: string, extras: Record<string, BundleExtras> = {}, now: number = Date.now()): Buffer {
  if (!password) throw new BundleError('bad-password', 'Password required');
  const salt = randomBytes(16);
  const key = deriveKey(password, salt);
  const payload = JSON.stringify({ format: 1, exportedAt: now, profiles, extras });
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), salt, encrypt(key, payload)]);
}

export function importBundle(buf: Buffer, password: string): BundleContents {
  if (buf.length < HEADER + 12 + 16 || !buf.subarray(0, 4).equals(MAGIC)) throw new BundleError('bad-format', 'Not an ABX bundle');
  if (buf[4] !== VERSION) throw new BundleError('unsupported-version', `Unsupported bundle version ${buf[4]}`);
  if (!password) throw new BundleError('bad-password', 'Password required');
  const key = deriveKey(password, buf.subarray(5, HEADER));
  let text: string;
  try { text = decrypt(key, buf.subarray(HEADER)); }
  catch { throw new BundleError('auth-failed', 'Wrong password or bundle was modified'); }
  let d: any;
  try { d = JSON.parse(text); } catch { throw new BundleError('bad-payload', 'Corrupt bundle payload'); }
  if (!d || d.format !== 1 || !Array.isArray(d.profiles) || typeof d.exportedAt !== 'number') throw new BundleError('bad-payload', 'Corrupt bundle payload');
  for (const p of d.profiles) {
    if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || !Array.isArray(p.tags) || !p.fingerprint) throw new BundleError('bad-payload', 'Malformed profile in bundle');
  }
  return { profiles: d.profiles, extras: d.extras && typeof d.extras === 'object' ? d.extras : {}, exportedAt: d.exportedAt };
}
