import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { generateFingerprint, validateFingerprint, PRESETS, getPreset, presetIds } from '../src/fingerprint/index.js';
import type { FullFingerprint } from '../src/fingerprint/index.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import type { LaunchSpec } from '../src/engine/adapter.js';
import { validateProfileData } from '../src/api/validate.js';

const OSES = ['windows', 'macos', 'linux'] as const;
const clone = (fp: FullFingerprint): FullFingerprint => structuredClone(fp);
const strict = (fp: FullFingerprint) => validateFingerprint(fp, { strictHardware: true });

describe('preset catalogue', () => {
  it('contains the required presets', () => {
    for (const id of ['Win11_Nvidia_RTX3060', 'Win11_Nvidia_RTX4060', 'Win10_Nvidia_GTX1660', 'Win10_Intel_UHD630', 'Win11_Intel_IrisXe', 'Win10_AMD_RX6600', 'MacOS_M1_AppleGPU', 'MacOS_M2_AppleGPU', 'MacOS_M3_AppleGPU', 'Linux_Intel_Mesa', 'Linux_Nvidia']) {
      expect(getPreset(id), id).toBeDefined();
    }
    expect(getPreset('nope')).toBeUndefined();
    expect(getPreset('__proto__')).toBeUndefined();
    expect(getPreset('constructor')).toBeUndefined();
  });
  it('GPU strings use the exact real-Chrome format per OS', () => {
    for (const p of Object.values(PRESETS)) {
      if (p.os === 'windows') expect(p.gpu.renderer, p.id).toMatch(/^ANGLE \((NVIDIA|AMD|Intel), .+ \(0x[0-9A-F]{8}\) Direct3D11 vs_5_0 ps_5_0, D3D11\)$/);
      if (p.os === 'macos') { expect(p.gpu.vendor).toBe('Google Inc. (Apple)'); expect(p.gpu.renderer, p.id).toMatch(/^ANGLE \(Apple, ANGLE Metal Renderer: Apple M\d( Pro)?, Unspecified Version\)$/); }
      if (p.os === 'linux') expect(p.gpu.renderer, p.id).toMatch(/OpenGL 4\.\d/);
      expect(p.memory.every((m) => m <= 8)).toBe(true);
    }
    expect(getPreset('Win11_Nvidia_RTX3060')!.gpu).toEqual({ vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)' });
  });
  it('Win10 vs Win11 platformVersion and fonts differ', () => {
    const w10 = generateFingerprint({ seed: 1, preset: 'Win10_Intel_UHD630' });
    const w11 = generateFingerprint({ seed: 1, preset: 'Win11_Intel_IrisXe' });
    expect(w10.clientHints.platformVersion).toBe('10.0.0');
    expect(w11.clientHints.platformVersion).not.toBe('10.0.0');
    expect(w10.fonts).not.toContain('Segoe UI Variable');
    expect(w10.userAgent).toBe(w11.userAgent); // both report Windows NT 10.0
  });
});

describe('every preset passes validation', () => {
  for (const id of Object.keys(PRESETS)) {
    it(id, () => {
      for (let seed = 0; seed < 40; seed++) {
        const fp = generateFingerprint({ seed, preset: id });
        expect(fp.preset).toBe(id);
        expect(fp.os).toBe(PRESETS[id]!.os);
        expect(strict(fp), `seed ${seed}`).toEqual([]);
      }
    });
  }
});

describe('500 seeds x 3 OS are coherent', () => {
  for (const os of OSES) {
    it(os, () => {
      const seen = new Set<string>();
      for (let seed = 0; seed < 500; seed++) {
        const fp = generateFingerprint({ seed, os });
        expect(fp.os).toBe(os);
        expect(strict(fp), `seed ${seed}`).toEqual([]);
        expect(getPreset(fp.preset!)!.os).toBe(os);
        seen.add(fp.preset!);
      }
      expect(seen.size).toBeGreaterThanOrEqual(os === 'windows' ? 6 : 3);
    });
  }
  it('no os given: all OS reachable, weighted by market share', () => {
    const counts: Record<string, number> = {};
    for (let seed = 0; seed < 2000; seed++) { const fp = generateFingerprint({ seed }); counts[fp.os] = (counts[fp.os] ?? 0) + 1; expect(strict(fp)).toEqual([]); }
    expect(counts['windows']!).toBeGreaterThan(counts['macos']!);
    expect(counts['macos']!).toBeGreaterThan(counts['linux']!);
  });
});

describe('determinism and constraints', () => {
  it('same seed -> same preset and fingerprint', () => {
    for (const os of OSES) expect(generateFingerprint({ seed: 99, os })).toEqual(generateFingerprint({ seed: 99, os }));
    expect(generateFingerprint({ seed: 5 })).toEqual(generateFingerprint({ seed: 5 }));
  });
  it('explicit preset is honoured; os mismatch and unknown ids throw', () => {
    expect(generateFingerprint({ seed: 3, preset: 'MacOS_M2_AppleGPU' }).gpu.renderer).toContain('Apple M2');
    expect(generateFingerprint({ seed: 3, os: 'macos', preset: 'MacOS_M2_AppleGPU' }).os).toBe('macos');
    expect(() => generateFingerprint({ seed: 3, os: 'windows', preset: 'MacOS_M2_AppleGPU' })).toThrow();
    expect(() => generateFingerprint({ seed: 3, preset: 'bogus' })).toThrow();
    expect(() => generateFingerprint({ seed: 3 })).not.toThrow();
  });
  it('os-specific data: platform, arch, fonts, voices, screens', () => {
    const mac = generateFingerprint({ seed: 4, preset: 'MacOS_M1_AppleGPU' });
    expect(mac.platform).toBe('MacIntel');
    expect(mac.clientHints).toMatchObject({ platform: 'macOS', architecture: 'arm', bitness: '64', model: '', wow64: false });
    expect(mac.fonts).toContain('Helvetica Neue');
    expect(mac.devicePixelRatio).toBe(2);
    expect(mac.speechVoices).toContain('Alex');
    expect(mac.battery).not.toBeNull();
    const lin = generateFingerprint({ seed: 4, preset: 'Linux_Nvidia' });
    expect(lin.platform).toBe('Linux x86_64');
    expect(lin.fonts).toContain('DejaVu Sans');
    const win = generateFingerprint({ seed: 4, preset: 'Win11_Nvidia_RTX3060' });
    expect(win.platform).toBe('Win32');
    expect(win.clientHints).toMatchObject({ platform: 'Windows', architecture: 'x86', wow64: false });
    expect(win.fonts).toContain('Segoe UI');
    expect(win.battery).toEqual({ charging: true, level: 1 }); // desktop
  });
});

describe('cross-preset tamper detection', () => {
  const has = (fp: FullFingerprint, re: RegExp) => validateFingerprint(fp, { strictHardware: true }).some((e) => re.test(e));
  it('GPU from another preset / OS', () => {
    const fp = clone(generateFingerprint({ seed: 1, preset: 'MacOS_M2_AppleGPU' }));
    fp.gpu = clone(generateFingerprint({ seed: 1, preset: 'Win11_Nvidia_RTX3060' })).gpu;
    expect(has(fp, /NVIDIA/)).toBe(true);
    const fp2 = clone(generateFingerprint({ seed: 1, preset: 'Win11_Nvidia_RTX3060' }));
    fp2.gpu = clone(generateFingerprint({ seed: 1, preset: 'Win10_Intel_UHD630' })).gpu; // same OS, other preset
    expect(has(fp2, /GPU vendor\/renderer does not match/)).toBe(true);
  });
  it('macOS font on Windows and Win11-only font on Win10', () => {
    const fp = clone(generateFingerprint({ seed: 1, preset: 'Win11_Intel_IrisXe' }));
    fp.fonts.push('Menlo');
    expect(has(fp, /macos font/)).toBe(true);
    expect(has(fp, /not belonging/)).toBe(true);
    const w10 = clone(generateFingerprint({ seed: 1, preset: 'Win10_Intel_UHD630' }));
    w10.fonts.push('Segoe UI Variable');
    expect(has(w10, /not belonging/)).toBe(true);
  });
  it('platform / UA / client hints / architecture', () => {
    const base = generateFingerprint({ seed: 2, preset: 'Win11_Nvidia_RTX4060' });
    const a = clone(base); a.platform = 'MacIntel'; expect(has(a, /platform/)).toBe(true);
    const b = clone(base); b.clientHints.architecture = 'arm'; expect(has(b, /architecture/)).toBe(true);
    const c = clone(base); c.clientHints.platformVersion = '10.0.0'; expect(has(c, /platformVersion/)).toBe(true);
    const d = clone(base); d.clientHints.wow64 = true; expect(has(d, /wow64/)).toBe(true);
    const e = clone(base); e.userAgent = e.userAgent.replace('Windows NT 10.0; Win64; x64', 'X11; Linux x86_64'); expect(has(e, /UA OS/)).toBe(true);
  });
  it('cores / memory / screen / dpr from another preset', () => {
    const mac = generateFingerprint({ seed: 2, preset: 'MacOS_M3_AppleGPU' });
    const a = clone(mac); a.hardwareConcurrency = 16; expect(has(a, /hardwareConcurrency 16/)).toBe(true);
    const b = clone(mac); b.devicePixelRatio = 1; expect(validateFingerprint(b).length).toBeGreaterThan(0);
    const win = generateFingerprint({ seed: 2, preset: 'Win10_Nvidia_GTX1660' });
    const c = clone(win); c.screen = { width: 1470, height: 956 }; c.availScreen = { width: 1470, height: 920 }; c.viewport = { width: 1400, height: 800 };
    expect(has(c, /screen 1470x956/)).toBe(true);
    const d = clone(win); d.devicePixelRatio = 2; expect(validateFingerprint(d).some((e) => /devicePixelRatio/.test(e))).toBe(true);
  });
  it('WebGL profile, voices, battery, unknown/mismatched preset', () => {
    const win = generateFingerprint({ seed: 2, preset: 'Win11_Nvidia_RTX3060' });
    const a = clone(win); a.webgl = clone(generateFingerprint({ seed: 2, preset: 'MacOS_M1_AppleGPU' })).webgl; expect(has(a, /WebGL/)).toBe(true);
    const b = clone(win); b.speechVoices = ['Alex']; expect(has(b, /speech voice/)).toBe(true);
    const c = clone(win); c.battery = { charging: false, level: 0.5 }; expect(has(c, /desktop/)).toBe(true);
    const d = clone(win); d.preset = 'nope'; expect(has(d, /unknown preset/)).toBe(true);
    const e = clone(win); e.preset = 'MacOS_M1_AppleGPU'; expect(has(e, /is for macos/)).toBe(true);
  });
  it('tolerant default mode accepts user hardware overrides (cores/screen) but still rejects identity leaks', () => {
    const fp = clone(generateFingerprint({ seed: 22, preset: 'Win11_Nvidia_RTX3060' }));
    fp.hardwareConcurrency = 6; fp.screen = { width: 1920, height: 1080 }; fp.availScreen = { width: 1920, height: 1040 }; fp.viewport = { width: 1880, height: 960 }; fp.devicePixelRatio = 1.5;
    expect(validateFingerprint(fp)).toEqual([]);
    expect(strict(fp).length).toBeGreaterThan(0);
  });
});

describe('legacy fingerprints still validate', () => {
  it('objects without preset/webgl/speechVoices/wow64', () => {
    for (const os of OSES) {
      for (let seed = 0; seed < 50; seed++) {
        const fp = clone(generateFingerprint({ seed, os })) as unknown as Record<string, unknown>;
        delete fp['preset']; delete fp['webgl']; delete fp['speechVoices'];
        delete (fp['clientHints'] as Record<string, unknown>)['wow64'];
        expect(validateFingerprint(fp as unknown as FullFingerprint), `${os} ${seed}`).toEqual([]);
      }
    }
  });
  it('old-style hand built windows fingerprint (previous generator data) validates', () => {
    const fp = clone(generateFingerprint({ seed: 8, os: 'windows' })) as unknown as Record<string, any>;
    delete fp.preset; delete fp.webgl; delete fp.speechVoices;
    fp.gpu = { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1050 Ti (0x00001C82) Direct3D11 vs_5_0 ps_5_0, D3D11)' };
    fp.hardwareConcurrency = 4; fp.deviceMemory = 8; fp.clientHints.platformVersion = '19.0.0';
    expect(validateFingerprint(fp as FullFingerprint)).toEqual([]);
  });
});

describe('API whitelist accepts preset', () => {
  const mk = (fingerprint: unknown) => validateProfileData({ name: 'x', fingerprint } as never, false) as { fingerprint: Record<string, unknown> };
  it('known preset kept; unknown, wrong type, wrong os, too long rejected', () => {
    expect(mk({ seed: 1, os: 'windows', preset: 'Win11_Nvidia_RTX3060' }).fingerprint.preset).toBe('Win11_Nvidia_RTX3060');
    expect(() => mk({ seed: 1, os: 'windows', preset: 'nope' })).toThrow();
    expect(() => mk({ seed: 1, os: 'windows', preset: 5 })).toThrow();
    expect(() => mk({ seed: 1, os: 'windows', preset: 'MacOS_M1_AppleGPU' })).toThrow();
    expect(() => mk({ seed: 1, os: 'windows', preset: 'x'.repeat(65) })).toThrow();
    expect(mk({ seed: 1, os: 'macos' }).fingerprint.preset).toBeUndefined();
  });
  it('every preset id is reachable via the API', () => {
    for (const os of OSES) for (const id of presetIds(os)) expect(mk({ seed: 1, os, preset: id }).fingerprint.preset).toBe(id);
  });
});

describe('engine launch args', () => {
  const spec = (over: Partial<LaunchSpec> = {}): LaunchSpec => ({
    profileId: 'p', userDataDir: 'C:\\tmp\\ud', remoteDebuggingPort: 9333,
    fingerprint: { seed: 1, os: 'windows', languages: ['en-US', 'en'], timezone: 'Europe/Berlin', hardwareConcurrency: 8 },
    proxy: { type: 'http', host: '127.0.0.1', port: 8080 }, startUrls: ['https://example.com/'], ...over,
  });
  const adapters = [new StockChromiumAdapter('C:\\x\\chrome.exe'), new FingerprintChromiumAdapter('C:\\x\\chrome.exe')];
  for (const a of adapters) {
    for (const headless of [false, true]) {
      it(`${a.id} headless=${headless}: loopback debugging address + port, no automation-signalling flags`, () => {
        const args = a.buildLaunchArgs(spec({ headless }));
        expect(args).toContain('--remote-debugging-port=9333');
        expect(args).toContain('--remote-debugging-address=127.0.0.1');
        expect(args.some((x) => x.startsWith('--remote-debugging-address=') && x !== '--remote-debugging-address=127.0.0.1')).toBe(false);
        expect(args).not.toContain('--enable-automation');
        expect(args.some((x) => /enable-automation/.test(x))).toBe(false);
        expect(args.some((x) => /AutomationControlled/.test(x))).toBe(false); // changes behaviour detectably; must not be added
        expect(args.some((x) => /^--disable-blink-features/.test(x))).toBe(false);
        for (const x of args) if (/^--headless/.test(x)) expect(x).toBe('--headless=new');
        expect(args.includes('--headless')).toBe(false);
        if (!headless) expect(args.some((x) => /^--headless/.test(x))).toBe(false);
        expect(args.some((x) => /remote-debugging-pipe|--no-sandbox|--disable-web-security|--enable-logging/.test(x))).toBe(false);
        // URLs stay last
        expect(args[args.length - 1]).toBe('https://example.com/');
      });
    }
  }
});

describe('static audit: Runtime.enable', () => {
  const root = join(__dirname, '..', 'src');
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; });
  const hits = (needle: string) => walk(root).filter((f) => readFileSync(f, 'utf8').includes(needle)).map((f) => relative(root, f).split(sep).join('/'));

  // Explicit allow-list. Anything here is a KNOWN leak that must be removed, not a permission. Currently empty:
  // automation/sync.ts now polls an isolated world (Page.createIsolatedWorld + Runtime.evaluate{contextId}) with no Runtime domain enabling.
  const ALLOW: string[] = [];

  it('no src file calls Runtime.enable outside the allow-list', () => {
    const found = hits("'Runtime.enable'").concat(hits('"Runtime.enable"'), hits('`Runtime.enable`'));
    const unexpected = [...new Set(found)].filter((f) => !ALLOW.includes(f));
    expect(unexpected, 'Runtime.enable must not be sent by this codebase').toEqual([]);
  });
  it('any text mention of Runtime.enable outside allow-list is also flagged (comments excepted via allow-list only)', () => {
    const unexpected = hits('Runtime.enable').filter((f) => !ALLOW.includes(f));
    expect(unexpected).toEqual([]);
  });
  it('allow-list stays honest: every entry still contains Runtime.enable', () => {
    for (const f of ALLOW) expect(readFileSync(join(root, f), 'utf8'), `${f} no longer calls Runtime.enable: remove it from ALLOW`).toContain('Runtime.enable');
  });
  it('engine and launcher never use Runtime.enable / Console.enable / Debugger.enable', () => {
    for (const m of ['Runtime.enable', 'Console.enable', 'Debugger.enable', 'Log.enable', 'HeapProfiler.enable']) {
      expect(hits(m).filter((f) => f.startsWith('engine/') || f.startsWith('launcher/') || f.startsWith('api/') || f.startsWith('automation/')), m).toEqual([]);
    }
  });
});
