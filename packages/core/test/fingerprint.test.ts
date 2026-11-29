import { describe, it, expect } from 'vitest';
import { generateFingerprint, validateFingerprint, matchToIp, buildUserAgent } from '../src/fingerprint/index.js';
import type { FullFingerprint } from '../src/fingerprint/index.js';

const OSES = ['windows', 'macos', 'linux'] as const;
const gen = (os: (typeof OSES)[number], seed = 1) => generateFingerprint({ seed, os });
const clone = (fp: FullFingerprint): FullFingerprint => structuredClone(fp);

describe('determinism', () => {
  it('same seed gives identical output', () => {
    for (const os of OSES) {
      expect(generateFingerprint({ seed: 42, os, region: 'DE' })).toEqual(generateFingerprint({ seed: 42, os, region: 'DE' }));
    }
  });
  it('different seed differs', () => {
    expect(gen('windows', 1)).not.toEqual(gen('windows', 2));
  });
  it('honours chrome major, region and locale', () => {
    const fp = generateFingerprint({ seed: 5, os: 'linux', region: 'FR', chromeMajor: 150 });
    expect(fp.userAgent).toContain('Chrome/150.0.0.0');
    expect(fp.clientHints.secChUa).toContain('"Google Chrome";v="150"');
    expect(fp.languages[0]).toBe('fr-FR');
    expect(fp.timezone).toBe('Europe/Paris');
    expect(generateFingerprint({ seed: 5, os: 'linux', locale: 'pt-BR' }).languages[0]).toBe('pt-BR');
    expect(gen('windows').chromeMajor).toBe(157);
  });
});

describe('uniqueness over 500 seeds', () => {
  for (const os of OSES) {
    it(`${os}: no collisions, variety`, () => {
      const full = new Set<string>();
      const gpus = new Set<string>();
      const screens = new Set<string>();
      for (let seed = 0; seed < 500; seed++) {
        const fp = gen(os, seed);
        full.add(JSON.stringify(fp));
        gpus.add(fp.gpu.renderer);
        screens.add(`${fp.screen.width}x${fp.screen.height}`);
      }
      expect(full.size).toBe(500);
      expect(gpus.size).toBeGreaterThanOrEqual(5);
      expect(screens.size).toBeGreaterThanOrEqual(5);
    });
  }
});

describe('validator accepts generated fingerprints', () => {
  for (const os of OSES) {
    it(`${os}: 500 seeds across regions`, () => {
      const regions = ['US', 'GB', 'DE', 'JP', 'BR', 'XX'];
      for (let seed = 0; seed < 500; seed++) {
        const fp = generateFingerprint({ seed, os, region: regions[seed % regions.length] });
        expect(validateFingerprint(fp), `seed ${seed}`).toEqual([]);
      }
    });
  }
  it('matchToIp output remains valid', () => {
    const fp = matchToIp({ ip: '1.2.3.4', timezone: 'Asia/Tokyo', country: 'JP', lat: 35.68, lon: 139.69, languages: ['ja-JP'] }, gen('windows', 9));
    expect(validateFingerprint(fp)).toEqual([]);
  });
});

describe('validator rejects impossible combos', () => {
  const has = (fp: FullFingerprint, re: RegExp) => validateFingerprint(fp).some((e) => re.test(e));

  it('macOS + NVIDIA', () => {
    const fp = clone(gen('macos'));
    fp.gpu = { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' };
    expect(has(fp, /NVIDIA/)).toBe(true);
  });
  it('2 cores + 64GB, and 2 cores + wrong memory', () => {
    const fp = clone(gen('windows'));
    fp.hardwareConcurrency = 2;
    fp.deviceMemory = 64;
    expect(has(fp, /deviceMemory 64/)).toBe(true);
    const fp2 = clone(gen('windows'));
    fp2.hardwareConcurrency = 8;
    fp2.deviceMemory = 2;
    expect(has(fp2, /cannot be combined/)).toBe(true);
  });
  it('UA OS != os, platform mismatch, chrome version mismatch', () => {
    const fp = clone(gen('windows'));
    fp.userAgent = buildUserAgent('macos', 157);
    expect(has(fp, /UA OS/)).toBe(true);
    const fp2 = clone(gen('linux'));
    fp2.platform = 'Win32';
    expect(has(fp2, /platform/)).toBe(true);
    const fp3 = clone(gen('linux'));
    fp3.chromeMajor = 140;
    expect(has(fp3, /chromeMajor/)).toBe(true);
    const fp4 = clone(gen('macos'));
    fp4.clientHints.platform = 'Windows';
    expect(has(fp4, /client-hint platform/)).toBe(true);
  });
  it('Windows font on macOS and mac font on windows', () => {
    const fp = clone(gen('macos'));
    fp.fonts.push('Segoe UI');
    expect(has(fp, /windows font/)).toBe(true);
    const fp2 = clone(gen('windows'));
    fp2.fonts.push('Helvetica Neue');
    expect(has(fp2, /macos font/)).toBe(true);
  });
  it('screen smaller than viewport', () => {
    const fp = clone(gen('windows'));
    fp.viewport = { width: fp.screen.width + 100, height: fp.screen.height + 100 };
    expect(has(fp, /viewport width/)).toBe(true);
    expect(has(fp, /viewport height/)).toBe(true);
  });
  it('Windows + Apple/Mesa GPU, Linux + Direct3D', () => {
    const fp = clone(gen('windows'));
    fp.gpu = { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)' };
    expect(validateFingerprint(fp).length).toBeGreaterThan(0);
    const fp2 = clone(gen('linux'));
    fp2.gpu = clone(gen('windows')).gpu;
    expect(has(fp2, /Direct3D/)).toBe(true);
  });
});

describe('matchToIp', () => {
  const ip = { ip: '203.0.113.7', timezone: 'Europe/Berlin', country: 'DE', lat: 52.52, lon: 13.405, languages: ['de-DE'] };
  it('sets timezone, languages, geolocation, webrtc', () => {
    const base = gen('linux', 3);
    const orig = clone(base);
    const fp = matchToIp(ip, base);
    expect(base).toEqual(orig); // pure
    expect(fp.timezone).toBe('Europe/Berlin');
    expect(fp.languages).toEqual(['de-DE', 'de']);
    expect(fp.webrtc).toEqual({ ip: '203.0.113.7' });
    expect(fp.geolocation.lat).not.toBe(52.52);
    expect(Math.abs(fp.geolocation.lat - 52.52)).toBeLessThan(0.05);
    expect(Math.abs(fp.geolocation.lon - 13.405)).toBeLessThan(0.05);
  });
  it('is deterministic', () => {
    expect(matchToIp(ip, gen('linux', 3))).toEqual(matchToIp(ip, gen('linux', 3)));
  });
});
