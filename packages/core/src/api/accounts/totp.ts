/**
 * RFC 4226 (HOTP) / RFC 6238 (TOTP) with node:crypto only. SHA1 (default), SHA256 and SHA512; 6-8 digits; any period 10..300 s.
 * Verified against the RFC 6238 Appendix B test vectors (test/acct-totp.test.ts).
 * Strict parsing: base32 secrets and otpauth:// URIs that are malformed are rejected with a FIXED message (the input, which is a
 * secret, is never echoed back).
 */
import { createHmac } from 'node:crypto';

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';
export interface TotpConfig { secret: string; algorithm: TotpAlgorithm; digits: 6 | 7 | 8; period: number; issuer?: string }
export interface TotpCode { code: string; validForSeconds: number; period: number; digits: number; algorithm: TotpAlgorithm }

export class TotpError extends Error { constructor(m: string) { super(m); this.name = 'TotpError'; } }

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_MIN_SECRET_CHARS = 8;
export const TOTP_MAX_SECRET_CHARS = 256;
const ALGOS: readonly TotpAlgorithm[] = ['SHA1', 'SHA256', 'SHA512'];

/** Normalise a user-typed base32 secret: case-insensitive, spaces/hyphens/padding ignored. Throws TotpError when not RFC 4648 base32. */
export function normalizeSecret(raw: string): string {
  if (typeof raw !== 'string') throw new TotpError('Invalid authenticator secret');
  const s = raw.replace(/[\s-]+/g, '').replace(/=+$/, '').toUpperCase();
  if (s.length < TOTP_MIN_SECRET_CHARS || s.length > TOTP_MAX_SECRET_CHARS || !/^[A-Z2-7]+$/.test(s)) throw new TotpError('Invalid authenticator secret (expected base32: letters A-Z and digits 2-7)');
  return s;
}

export function base32Decode(raw: string): Buffer {
  const s = normalizeSecret(raw);
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** RFC 4226 HOTP value for an 8-byte big-endian counter. */
export function hotp(key: Buffer, counter: bigint, digits: number, algorithm: TotpAlgorithm = 'SHA1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt.asUintN(64, counter));
  const h = createHmac(algorithm.toLowerCase(), key).update(msg).digest();
  const off = h[h.length - 1]! & 0x0f;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

/** RFC 6238 TOTP of raw key bytes at unix time `nowSec` (T0 = 0). */
export function totpOfKey(key: Buffer, nowSec: number, o: { algorithm?: TotpAlgorithm; digits?: number; period?: number } = {}): string {
  const period = o.period ?? 30;
  return hotp(key, BigInt(Math.floor(nowSec / period)), o.digits ?? 6, o.algorithm ?? 'SHA1');
}

export function defaultTotp(secret: string): TotpConfig { return { secret: normalizeSecret(secret), algorithm: 'SHA1', digits: 6, period: 30 }; }

/** Current code of a stored config. `nowMs` is injectable for tests. */
export function currentCode(cfg: TotpConfig, nowMs: number = Date.now()): TotpCode {
  const sec = Math.floor(nowMs / 1000);
  const code = totpOfKey(base32Decode(cfg.secret), sec, cfg);
  return { code, validForSeconds: cfg.period - (sec % cfg.period), period: cfg.period, digits: cfg.digits, algorithm: cfg.algorithm };
}

/** Validate an untrusted {secret, algorithm?, digits?, period?} (algorithm/digits/period fall back to the common defaults). */
export function parseTotpConfig(o: { secret?: unknown; algorithm?: unknown; digits?: unknown; period?: unknown; issuer?: unknown }): TotpConfig {
  const secret = normalizeSecret(String(o.secret ?? ''));
  const algorithm = o.algorithm === undefined ? 'SHA1' : (typeof o.algorithm === 'string' ? o.algorithm.toUpperCase() : '');
  if (!(ALGOS as readonly string[]).includes(algorithm)) throw new TotpError('Unsupported algorithm (SHA1, SHA256 or SHA512)');
  const digits = o.digits === undefined ? 6 : o.digits;
  if (digits !== 6 && digits !== 7 && digits !== 8) throw new TotpError('digits must be 6, 7 or 8');
  const period = o.period === undefined ? 30 : o.period;
  if (typeof period !== 'number' || !Number.isInteger(period) || period < 10 || period > 300) throw new TotpError('period must be a whole number between 10 and 300 seconds');
  const cfg: TotpConfig = { secret, algorithm: algorithm as TotpAlgorithm, digits, period };
  if (typeof o.issuer === 'string' && o.issuer.trim()) cfg.issuer = o.issuer.trim().slice(0, 100);
  return cfg;
}

/**
 * Strict otpauth://totp/<label>?secret=...&algorithm=...&digits=...&period=...&issuer=... parser (Google Authenticator key-URI format).
 * Rejected: other schemes, hotp (counter based), missing/duplicate secret, duplicate parameters, bad algorithm/digits/period, > 2048 chars.
 * Unknown parameters (image, lock, ...) are ignored like authenticator apps do.
 */
export function parseOtpauth(uri: string): TotpConfig & { label: string } {
  if (typeof uri !== 'string' || uri.length > 2048 || uri.length < 15) throw new TotpError('Invalid otpauth:// link');
  let u: URL;
  try { u = new URL(uri.trim()); } catch { throw new TotpError('Invalid otpauth:// link'); }
  if (u.protocol !== 'otpauth:') throw new TotpError('Invalid otpauth:// link');
  if (u.hostname.toLowerCase() !== 'totp') throw new TotpError('Only time-based (totp) otpauth links are supported');
  const seen = new Set<string>();
  const q: Record<string, string> = {};
  for (const [k, v] of u.searchParams) {
    const key = k.toLowerCase();
    if (seen.has(key)) throw new TotpError('Invalid otpauth:// link (repeated parameter)');
    seen.add(key); q[key] = v;
  }
  if (!q.secret) throw new TotpError('The otpauth:// link has no secret');
  let label = '';
  try { label = decodeURIComponent(u.pathname.replace(/^\//, '')); } catch { throw new TotpError('Invalid otpauth:// link'); }
  const issuerFromLabel = label.includes(':') ? label.split(':')[0]!.trim() : undefined;
  const digits = q.digits === undefined ? undefined : /^\d+$/.test(q.digits) ? Number(q.digits) : NaN;
  const period = q.period === undefined ? undefined : /^\d+$/.test(q.period) ? Number(q.period) : NaN;
  const cfg = parseTotpConfig({ secret: q.secret, algorithm: q.algorithm, digits, period, issuer: q.issuer ?? issuerFromLabel });
  return { ...cfg, label: label.slice(0, 200) };
}

/** Accepts a bare base32 secret or an otpauth:// link. */
export function parseTotpInput(raw: string): TotpConfig {
  const s = raw.trim();
  if (/^otpauth:/i.test(s)) { const { label: _l, ...cfg } = parseOtpauth(s); return cfg; }
  return defaultTotp(s);
}
