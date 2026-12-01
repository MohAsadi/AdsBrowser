/**
 * Patched-engine alignment: fingerprint-chromium flag construction (golden), version parsing without executing the binary,
 * chromeMajor propagation into the generated fingerprint, and the PARTIAL CDP emulation scope (pure + LIVE on stock Chrome).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FingerprintChromiumAdapter, engineVersionFromPath } from '../src/engine/fingerprintChromium.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { buildEmulationCommands, emulationLimitations } from '../src/engine/cdpEmulation.js';
import { generateFingerprint } from '../src/fingerprint/index.js';
import type { FullFingerprint } from '../src/fingerprint/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/launcher.js';
import { browserBin, ev, goto, html, openPage, site, sleep } from './live-support.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-ea-')); dirs.push(d); return d; };
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function winFp(): FullFingerprint {
  return { ...generateFingerprint({ seed: 5, os: 'windows', preset: 'Win11_Nvidia_RTX3060' }), timezone: 'Europe/Berlin', languages: ['de-DE', 'de'], hardwareConcurrency: 8 } as FullFingerprint;
}
const base = (fp: FullFingerprint, extra: Partial<LaunchSpec> = {}): LaunchSpec => ({ profileId: 'p', userDataDir: 'D:\\ud', remoteDebuggingPort: 9222, fingerprint: fp, ...extra });

describe('FingerprintChromiumAdapter flags (golden)', () => {
  it('Windows/Win11 preset, no proxy', () => {
    const fp = winFp();
    expect(fp.clientHints.platformVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(new FingerprintChromiumAdapter('x').buildLaunchArgs(base(fp))).toEqual([
      '--user-data-dir=D:\\ud', '--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1',
      '--fingerprint=5', '--fingerprint-platform=windows', '--fingerprint-brand=Chrome',
      '--no-first-run', '--no-default-browser-check',
      `--fingerprint-platform-version=${fp.clientHints.platformVersion}`,
      '--timezone=Europe/Berlin', '--lang=de-DE', '--accept-lang=de-DE,de', '--fingerprint-hardware-concurrency=8',
      // headful geometry: real window bounds (clamped to the screen) + real scale factor
      '--window-size=1920,1036', '--window-position=0,14', '--force-device-scale-factor=1.25',
      'about:blank',
    ]);
  });
  it('with a proxy: documented --disable-non-proxied-udp, credential-free --proxy-server, headless', () => {
    const fp = winFp();
    const args = new FingerprintChromiumAdapter('x').buildLaunchArgs(base(fp, { headless: true, proxy: { type: 'http', host: '127.0.0.1', port: 8080, username: 'u', password: 'secret' } }));
    expect(args).toEqual([
      '--user-data-dir=D:\\ud', '--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1',
      '--fingerprint=5', '--fingerprint-platform=windows', '--fingerprint-brand=Chrome',
      '--no-first-run', '--no-default-browser-check',
      `--fingerprint-platform-version=${fp.clientHints.platformVersion}`,
      '--timezone=Europe/Berlin', '--lang=de-DE', '--accept-lang=de-DE,de', '--fingerprint-hardware-concurrency=8',
      // headless geometry: window = viewport + the window's non-client area; virtual display = PHYSICAL px (css x DPR) incl. the taskbar work area
      '--window-size=1938,1079', '--window-position=0,0', '--screen-info={2400x1350 devicePixelRatio=1.25 colorDepth=24 workAreaBottom=50}',
      '--headless=new', '--proxy-server=http://127.0.0.1:8080', '--disable-non-proxied-udp',
      'about:blank',
    ]);
    expect(args.join(' ')).not.toMatch(/secret|gpu|brand-version/i);
  });
  it('platform-version only when the fingerprint carries client hints; never the removed GPU flags', () => {
    const fp: any = { ...winFp() }; delete fp.clientHints;
    const args = new FingerprintChromiumAdapter('x').buildLaunchArgs(base(fp));
    expect(args.some((a) => a.startsWith('--fingerprint-platform-version'))).toBe(false);
    expect(args.some((a) => /fingerprint-gpu|disable-gpu-fingerprint/.test(a))).toBe(false);
  });
  it('disableSpoofing option maps to --disable-spoofing (diagnostics), sanitised', () => {
    const args = new FingerprintChromiumAdapter('x', { disableSpoofing: ['canvas', 'gpu', 'bad,flag --x'] }).buildLaunchArgs(base(winFp()));
    expect(args).toContain('--disable-spoofing=canvas,gpu');
    expect(new FingerprintChromiumAdapter('x').buildLaunchArgs(base(winFp())).some((a) => a.startsWith('--disable-spoofing'))).toBe(false);
  });
  it("advertises capabilities.cdpEmulation === 'partial'", () => {
    expect(new FingerprintChromiumAdapter('x').capabilities.cdpEmulation).toBe('partial');
  });
});

describe('engine version from the install layout (binary never executed)', () => {
  const layout = (dirsIn: string[], files = ['chrome.exe']) => {
    const root = tmp();
    for (const d of dirsIn) mkdirSync(join(root, d), { recursive: true });
    for (const f of files) writeFileSync(join(root, f), 'not an executable');
    return join(root, files[0]!);
  };
  it('sibling version directory (Chrome layout), highest wins', async () => {
    const bin = layout(['149.0.1.1', '150.0.7871.186', 'Locales']);
    const a = new FingerprintChromiumAdapter(bin);
    expect(await a.version(bin)).toBe('150.0.7871.186');
    expect(a.chromeMajor(bin)).toBe(150);
  });
  it('numeric (not lexicographic) ordering', () => {
    const bin = layout(['99.0.1.1', '150.0.1.1']);
    expect(engineVersionFromPath(bin)).toBe('150.0.1.1');
  });
  it('parent directory name pattern', async () => {
    const root = tmp();
    const dir = join(root, 'ungoogled-chromium_150.0.7871.186_windows_x64'); mkdirSync(dir);
    writeFileSync(join(dir, 'chrome.exe'), 'x');
    const a = new FingerprintChromiumAdapter(join(dir, 'chrome.exe'));
    expect(await a.version(join(dir, 'chrome.exe'))).toBe('150.0.7871.186');
    expect(a.chromeMajor(join(dir, 'chrome.exe'))).toBe(150);
  });
  it("'unknown' / undefined otherwise (also for a missing path)", async () => {
    const bin = layout(['Locales', '1.2.3']);
    const a = new FingerprintChromiumAdapter(bin);
    expect(await a.version(bin)).toBe('unknown');
    expect(a.chromeMajor(bin)).toBeUndefined();
    expect(await a.version(join(tmp(), 'nope', 'chrome.exe'))).toBe('unknown');
  });
});

describe('Launcher: chromeMajor propagation', () => {
  function fake(cap: EngineAdapter['capabilities'], major: number | undefined) {
    const dir = tmp();
    const specs: LaunchSpec[] = [];
    const adapter: EngineAdapter = {
      id: 'fake', capabilities: cap, locate: async () => process.execPath, version: async () => '1.2.3',
      ...(major !== undefined ? { chromeMajor: () => major } : {}),
      buildLaunchArgs: (s) => {
        specs.push(s);
        const p = s.remoteDebuggingPort!;
        return ['-e', `require('http').createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({Browser:'Fake/1',webSocketDebuggerUrl:'ws://127.0.0.1:${p}/devtools/browser/x'}))}).listen(${p},'127.0.0.1');`, '--'];
      },
    };
    const store = new ProfileStore(dir, 'pw');
    const launcher = new Launcher({ store, adapter, startTimeoutMs: 8000, gracefulMs: 500, killSwitch: false, emulation: false });
    closers.push(() => launcher.stopAll().catch(() => undefined), () => store.close());
    return { specs, store, launcher };
  }
  const mkProfile = (store: ProfileStore) => store.create({ name: 'p', tags: [], fingerprint: { seed: 9, os: 'windows', preset: 'Win11_Nvidia_RTX3060' } } as any);

  it('patched engine: generated/validated fingerprint uses the engine major, preset kept, recorded in RunningInfo', async () => {
    const { specs, store, launcher } = fake(undefined, 150);
    const info = await launcher.start(mkProfile(store).id);
    const f = specs[0]!.fingerprint as FullFingerprint;
    expect(f.chromeMajor).toBe(150);
    expect(f.userAgent).toContain('Chrome/150.0.0.0');
    expect(f.clientHints.brands.find((b) => b.brand === 'Google Chrome')!.version).toBe('150');
    expect(f.preset).toBe('Win11_Nvidia_RTX3060');
    expect(info.engineMajor).toBe(150);
  });
  it('unknown engine version: default major, no engineMajor', async () => {
    const { specs, store, launcher } = fake(undefined, undefined);
    const info = await launcher.start(mkProfile(store).id);
    expect((specs[0]!.fingerprint as FullFingerprint).chromeMajor).toBe(generateFingerprint({ seed: 9, os: 'windows' }).chromeMajor);
    expect(info.engineMajor).toBeUndefined();
  });
  it('stock-style (cdpEmulation: true): unchanged even if an adapter offered a major', async () => {
    const { specs, store, launcher } = fake({ cdpEmulation: true }, 150);
    const info = await launcher.start(mkProfile(store).id);
    expect((specs[0]!.fingerprint as FullFingerprint).chromeMajor).not.toBe(150);
    expect(info.engineMajor).toBeUndefined();
  });
});

describe('partial emulation scope (pure)', () => {
  it('applies only geolocation, device metrics, touch off; never UA/hints/tz/locale/cores', () => {
    const fp = winFp();
    const methods = buildEmulationCommands(fp, 'partial').map((c) => c.method);
    expect(methods).toEqual(['Browser.grantPermissions', 'Emulation.setGeolocationOverride', 'Emulation.setDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled']);
    for (const m of ['Emulation.setUserAgentOverride', 'Network.setUserAgentOverride', 'Emulation.setTimezoneOverride', 'Emulation.setLocaleOverride', 'Emulation.setHardwareConcurrencyOverride']) expect(methods).not.toContain(m);
  });
  it('full is the default and unchanged', () => {
    const fp = winFp();
    expect(buildEmulationCommands(fp)).toEqual(buildEmulationCommands(fp, 'full'));
    expect(buildEmulationCommands(fp).map((c) => c.method)).toContain('Emulation.setUserAgentOverride');
  });
  it('limitations: partial adds webglMetadata off Linux; full is unchanged', () => {
    const fp = winFp();
    expect(emulationLimitations(fp)).toEqual(['deviceMemory', 'availScreen', 'crossSiteIframeScreen']);
    expect(emulationLimitations(fp, 'partial')).toEqual(['deviceMemory', 'availScreen', 'crossSiteIframeScreen', 'webglMetadata']);
    const lin = generateFingerprint({ seed: 5, os: 'linux' }) as FullFingerprint;
    expect(emulationLimitations(lin, 'partial')).not.toContain('webglMetadata');
  });
});

/** Stock Chrome forced to behave like a patched engine: capabilities 'partial'. */
class PartialStock extends StockChromiumAdapter {
  override readonly capabilities = { cdpEmulation: 'partial' as unknown as true };
}

(browserBin ? describe : describe.skip)('LIVE: partial scope on stock Chrome', () => {
  it('UA/platform/timezone stay the browser own values; geolocation, screen, DPR, window bounds are emulated', async () => {
    const dir = tmp();
    const store = new ProfileStore(dir, 'pw');
    const launcher = new Launcher({ store, adapter: new PartialStock(browserBin), startTimeoutMs: 45000, killSwitch: false });
    const web = await site((_q, r) => html(r, '<html><body>x</body></html>'));
    closers.push(() => web.close(), () => launcher.stopAll().catch(() => undefined), () => store.close());
    const real = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const tz = real === 'Pacific/Auckland' ? 'America/Sao_Paulo' : 'Pacific/Auckland';
    const p = store.create({
      name: 'partial', tags: [],
      fingerprint: { seed: 77, os: 'windows', timezone: tz, geolocation: { lat: -36.8485, lon: 174.7633, accuracy: 30 }, screen: { width: 1920, height: 1080 }, viewport: { width: 1880, height: 960 }, devicePixelRatio: 1.5 },
    } as any);
    const info = await launcher.start(p.id, { headless: true });
    const want = generateFingerprint({ seed: 77, os: 'windows' });
    // headless: the virtual display is replaced natively, so availScreen / cross-site iframe screen are NOT limitations any more
    expect(info.emulationLimitations).toEqual(expect.arrayContaining(['deviceMemory', 'webglMetadata']));
    expect(info.emulationLimitations).not.toContain('availScreen');
    const h = await openPage(info.wsEndpoint);
    try {
      await goto(h.page, web.origin + '/');
      await sleep(500);
      const o = JSON.parse(await ev<string>(h.page, `(async () => JSON.stringify({ ua: navigator.userAgent, plat: navigator.platform, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        sw: screen.width, sh: screen.height, iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio,
        geo: await new Promise((res, rej) => navigator.geolocation.getCurrentPosition((q) => res([q.coords.latitude, q.coords.longitude, q.coords.accuracy]), (e) => rej(e.message), { timeout: 8000 })) }))()`));
      const bv = await h.client.send('Browser.getVersion');
      console.log('PARTIAL', JSON.stringify(o), 'browser UA', bv.userAgent);
      // not overridden: the browser's own values
      expect(o.ua).not.toBe(want.userAgent);
      expect(o.ua.replace('HeadlessChrome', 'Chrome')).toBe(bv.userAgent.replace('HeadlessChrome', 'Chrome'));
      expect(o.tz).toBe(real); expect(o.tz).not.toBe(tz);
      // emulated
      expect([o.sw, o.sh]).toEqual([1920, 1080]);
      expect([o.iw, o.ih]).toEqual([1880, 960]);
      expect(o.dpr).toBe(1.5);
      expect(o.geo).toEqual([-36.8485, 174.7633, 30]);
      const w = (await h.client.send('Browser.getWindowForTarget', { targetId: (h.page as any).targetId })).bounds;
      expect(w.width).toBeGreaterThanOrEqual(1880);
    } finally { await h.close().catch(() => undefined); }
  }, 120000);
});
