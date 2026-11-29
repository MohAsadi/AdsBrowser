import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** Stored (inside the encrypted profile record) as `lock`. */
export interface PasswordLock { salt: string; hash: string }

const params = { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function hashPassword(pw: string): PasswordLock {
  if (typeof pw !== 'string' || pw.length === 0) throw new Error('Password must be a non-empty string');
  const salt = randomBytes(16);
  return { salt: salt.toString('hex'), hash: scryptSync(pw, salt, 32, params).toString('hex') };
}

export function checkPassword(lock: PasswordLock, pw: unknown): boolean {
  if (typeof pw !== 'string') return false;
  const want = Buffer.from(lock.hash, 'hex');
  const got = scryptSync(pw, Buffer.from(lock.salt, 'hex'), want.length, params);
  return timingSafeEqual(want, got);
}
