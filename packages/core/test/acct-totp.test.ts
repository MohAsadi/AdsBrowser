import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, currentCode, hotp, normalizeSecret, parseOtpauth, parseTotpConfig, parseTotpInput, totpOfKey, TotpError } from '../src/api/accounts/totp.js';

// RFC 6238 Appendix B: the seed differs per algorithm (20 / 32 / 64 ASCII bytes), 8 digits, 30 s step.
const SEEDS = {
  SHA1: Buffer.from('12345678901234567890'),
  SHA256: Buffer.from('12345678901234567890123456789012'),
  SHA512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
} as const;
const VECTORS: Array<[number, string, string, string]> = [
  // time, SHA1, SHA256, SHA512
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

describe('RFC 6238 test vectors', () => {
  for (const [time, s1, s256, s512] of VECTORS) {
    it(`T=${time}`, () => {
      expect(totpOfKey(SEEDS.SHA1, time, { algorithm: 'SHA1', digits: 8 })).toBe(s1);
      expect(totpOfKey(SEEDS.SHA256, time, { algorithm: 'SHA256', digits: 8 })).toBe(s256);
      expect(totpOfKey(SEEDS.SHA512, time, { algorithm: 'SHA512', digits: 8 })).toBe(s512);
    });
  }
  it('currentCode on a stored (base32) config matches the vectors and reports the remaining seconds', () => {
    const secret = base32Encode(SEEDS.SHA1);
    const c = currentCode({ secret, algorithm: 'SHA1', digits: 8, period: 30 }, 59_000);
    expect(c).toEqual({ code: '94287082', validForSeconds: 1, period: 30, digits: 8, algorithm: 'SHA1' });
    expect(currentCode({ secret, algorithm: 'SHA1', digits: 6, period: 30 }, 1111111109_000).code).toBe('081804'); // 6 digits = the same HOTP mod 10^6
    expect(currentCode({ secret, algorithm: 'SHA1', digits: 6, period: 30 }, 60_000).validForSeconds).toBe(30);
  });
  it('RFC 4226 HOTP vectors (Appendix D)', () => {
    const k = SEEDS.SHA1;
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((e, i) => expect(hotp(k, BigInt(i), 6)).toBe(e));
  });
});

describe('base32', () => {
  it('round-trips and ignores case, spaces, hyphens and padding', () => {
    const b = Buffer.from('hello world, totp!');
    const enc = base32Encode(b);
    expect(base32Decode(enc).equals(b)).toBe(true);
    expect(base32Decode(enc.toLowerCase().replace(/(.{4})/g, '$1 ').trim() + '====').equals(b)).toBe(true);
    expect(normalizeSecret('jbsw y3dp-ehpk 3pxp')).toBe('JBSWY3DPEHPK3PXP');
  });
  it('rejects anything that is not base32, with a message that does not echo the input', () => {
    for (const bad of ['', 'short', '1111111111111111', 'JBSWY3DPEHPK3PX!', 'JBSWY3DP EHPK3PXP\u0000', 'A'.repeat(300)]) {
      let msg = '';
      try { normalizeSecret(bad); } catch (e) { expect(e).toBeInstanceOf(TotpError); msg = (e as Error).message; }
      expect(msg, JSON.stringify(bad.slice(0, 20))).not.toBe('');
      if (bad.length > 4) expect(msg).not.toContain(bad);
    }
  });
});

describe('otpauth:// import (strict)', () => {
  const S = 'JBSWY3DPEHPK3PXP';
  it('parses a normal Google Authenticator link', () => {
    const c = parseOtpauth(`otpauth://totp/Example:alice%40example.com?secret=${S}&issuer=Example`);
    expect(c).toMatchObject({ secret: S, algorithm: 'SHA1', digits: 6, period: 30, issuer: 'Example', label: 'Example:alice@example.com' });
  });
  it('reads algorithm, digits and period', () => {
    expect(parseOtpauth(`otpauth://totp/x?secret=${S.toLowerCase()}&algorithm=sha256&digits=8&period=60`)).toMatchObject({ secret: S, algorithm: 'SHA256', digits: 8, period: 60 });
    expect(parseOtpauth(`otpauth://totp/x?secret=${S}&algorithm=SHA512`).algorithm).toBe('SHA512');
  });
  it('rejects hotp, other schemes, missing/duplicate params and bad values', () => {
    const bad = [
      `otpauth://hotp/x?secret=${S}&counter=1`, `https://totp/x?secret=${S}`, 'otpauth://totp/x', `otpauth://totp/x?secret=${S}&secret=${S}`,
      `otpauth://totp/x?secret=${S}&algorithm=MD5`, `otpauth://totp/x?secret=${S}&digits=9`, `otpauth://totp/x?secret=${S}&digits=abc`, `otpauth://totp/x?secret=${S}&period=0`,
      `otpauth://totp/x?secret=${S}&period=9999`, `otpauth://totp/x?secret=!!!!!!!!!!!!`, 'otpauth://', 'x'.repeat(3000),
    ];
    for (const u of bad) expect(() => parseOtpauth(u), u.slice(0, 50)).toThrow(TotpError);
  });
  it('parseTotpInput takes a bare secret or a link', () => {
    expect(parseTotpInput(S)).toEqual({ secret: S, algorithm: 'SHA1', digits: 6, period: 30 });
    expect(parseTotpInput(`otpauth://totp/x?secret=${S}&digits=7`).digits).toBe(7);
  });
  it('parseTotpConfig validates object input', () => {
    expect(() => parseTotpConfig({ secret: S, algorithm: 'SHA3' })).toThrow(TotpError);
    expect(() => parseTotpConfig({ secret: S, digits: 5 })).toThrow(TotpError);
    expect(() => parseTotpConfig({ secret: S, period: 5 })).toThrow(TotpError);
    expect(parseTotpConfig({ secret: S, period: 45 }).period).toBe(45);
  });
});
