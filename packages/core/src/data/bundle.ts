import { randomBytes } from 'node:crypto';
import { decrypt, deriveKey, deriveKeyScryptAsync, encrypt } from '../store/crypto.js';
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

function sealBundle(salt: Buffer, key: Buffer, profiles: Profile[], extras: Record<string, BundleExtras>, now: number): Buffer {
  const payload = JSON.stringify({ format: 1, exportedAt: now, profiles, extras });
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), salt, encrypt(key, payload)]);
}

function checkHeader(buf: Buffer, password: string): Buffer {
  if (buf.length < HEADER + 12 + 16 || !buf.subarray(0, 4).equals(MAGIC)) throw new BundleError('bad-format', 'Not an ABX bundle');
  if (buf[4] !== VERSION) throw new BundleError('unsupported-version', `Unsupported bundle version ${buf[4]}`);
  if (!password) throw new BundleError('bad-password', 'Password required');
  return buf.subarray(5, HEADER);
}

function openBundle(buf: Buffer, key: Buffer): BundleContents {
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

/** Synchronous (blocks the event loop for the scrypt derivation); request handlers should use exportBundleAsync. */
export function exportBundle(profiles: Profile[], password: string, extras: Record<string, BundleExtras> = {}, now: number = Date.now()): Buffer {
  if (!password) throw new BundleError('bad-password', 'Password required');
  const salt = randomBytes(16);
  return sealBundle(salt, deriveKey(password, salt), profiles, extras, now);
}

/** Non-blocking export; output format is identical to exportBundle(). */
export async function exportBundleAsync(profiles: Profile[], password: string, extras: Record<string, BundleExtras> = {}, now: number = Date.now()): Promise<Buffer> {
  if (!password) throw new BundleError('bad-password', 'Password required');
  const salt = randomBytes(16);
  return sealBundle(salt, await deriveKeyScryptAsync(password, salt), profiles, extras, now);
}

export function importBundle(buf: Buffer, password: string): BundleContents {
  const salt = checkHeader(buf, password);
  return openBundle(buf, deriveKey(password, salt));
}

/** Non-blocking import; accepts exactly what importBundle() accepts. */
export async function importBundleAsync(buf: Buffer, password: string): Promise<BundleContents> {
  const salt = checkHeader(buf, password);
  return openBundle(buf, await deriveKeyScryptAsync(password, Buffer.from(salt)));
}
