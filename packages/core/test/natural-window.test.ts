/**
 * Headful 'natural' window mode: a normal, freely resizable browser window (no pinned viewport/window/DPR), while everything a patched
 * engine spoofs itself and the CDP geolocation emulation still hold. Unit tests on the arg lists / command lists + a LIVE test on the
 * installed stock Chrome forced to a patched-style adapter (skipped when no browser is installed). Headless is always emulated.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import { buildEmulationCommands, emulationLimitations, geometryLaunchArgs } from '../src/engine/cdpEmulation.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import { generateFingerprint } from '../src/fingerprint/index.js';
import { browserBin, goto, killPid, openPage, ev, processesWith, site, html, sleep, until } from './live-support.js';

const fp = generateFingerprint({ seed: 5, os: 'windows' });
const spec = (o: Partial<LaunchSpec> = {}): LaunchSpec => ({ profileId: 'p', userDataDir: 'D:\\ud', fingerprint: fp, remoteDebuggingPort: 9222, ...o });
const GEOM = /^--(window-size|window-position|screen-info|force-device-scale-factor)/;

describe('natural window mode: launch args', () => {
  it('geometryLaunchArgs: headful natural pins nothing; emulated / unspecified / headless keep today\'s flags', () => {
    expect(geometryLaunchArgs(fp, false, 'natural')).toEqual([]);
    expect(geometryLaunchArgs(fp, undefined, 'natural')).toEqual([]);
    const emulated = geometryLaunchArgs(fp, false, 'emulated');
    expect(emulated.some((a) => a.startsWith('--window-size='))).toBe(true);
    expect(emulated.some((a) => a.startsWith('--force-device-scale-factor='))).toBe(true);
    expect(geometryLaunchArgs(fp, false)).toEqual(emulated);          // legacy callers (no mode) are unchanged
    const headless = geometryLaunchArgs(fp, true);
    expect(headless.some((a) => a.startsWith('--screen-info='))).toBe(true);
    expect(geometryLaunchArgs(fp, true, 'natural')).toEqual(headless); // headless ignores the mode: always emulated
  });
  for (const [name, mk] of [['stock', () => new StockChromiumAdapter('x')], ['fingerprint-chromium', () => new FingerprintChromiumAdapter('x')]] as const) {
    it(`${name} adapter: no window/screen/DPR flags in natural mode; engine-level spoofing flags are kept`, () => {
      const a = mk();
      const nat = a.buildLaunchArgs(spec({ headless: false, windowMode: 'natural', startUrls: ['https://example.com'] }));
      expect(nat.filter((x) => GEOM.test(x))).toEqual([]);
      expect(nat).toContain('--remote-debugging-port=9222');
      expect(nat.at(-1)).toBe('https://example.com');
      const emu = a.buildLaunchArgs(spec({ headless: false, windowMode: 'emulated', startUrls: ['https://example.com'] }));
      expect(emu.filter((x) => GEOM.test(x)).length).toBeGreaterThanOrEqual(3);
      expect(a.buildLaunchArgs(spec({ headless: false, startUrls: ['https://example.com'] }))).toEqual(emu); // unspecified = previous behaviour
      const head = a.buildLaunchArgs(spec({ headless: true, windowMode: 'natural' }));
      expect(head).toContain('--headless=new');
      expect(head.some((x) => x.startsWith('--screen-info='))).toBe(true);
      // everything else is identical between natural and emulated
      expect(nat.filter((x) => !GEOM.test(x))).toEqual(emu.filter((x) => !GEOM.test(x)));
    });
  }
  it('fingerprint-chromium natural keeps UA-level flags, timezone, lang, cores and the proxy forwarder + UDP policy', () => {
    const f = { ...fp, timezone: 'Europe/Paris', languages: ['fr-FR', 'fr'], hardwareConcurrency: 8 };
    const args = new FingerprintChromiumAdapter('x').buildLaunchArgs(spec({ fingerprint: f, headless: false, windowMode: 'natural', proxy: { type: 'http', host: '127.0.0.1', port: 8080 } }));
    for (const want of [`--fingerprint=${f.seed}`, '--fingerprint-platform=windows', '--timezone=Europe/Paris', '--lang=fr-FR', '--accept-lang=fr-FR,fr', '--fingerprint-hardware-concurrency=8', '--proxy-server=http://127.0.0.1:8080', '--disable-non-proxied-udp']) expect(args).toContain(want);
  });
});

describe('natural window mode: emulation commands', () => {
  const g = { ...fp, geolocation: { lat: 48.85, lon: 2.35, accuracy: 50 } };
  const methods = (c: ReturnType<typeof buildEmulationCommands>) => c.map((x) => x.method);
  it("'geo' scope = geolocation + permission only (no metrics, touch, UA, window)", () => {
    expect(methods(buildEmulationCommands(g, 'geo'))).toEqual(['Browser.grantPermissions', 'Emulation.setGeolocationOverride']);
    expect(methods(buildEmulationCommands({ ...g, geolocation: undefined }, 'geo'))).toEqual([]);
  });
  it("'partial' / 'full' keep today's lists; natural drops only the geometry (metrics, touch)", () => {
    expect(methods(buildEmulationCommands(g, 'partial'))).toContain('Emulation.setDeviceMetricsOverride');
    const full = methods(buildEmulationCommands(g, 'full'));
    expect(full).toContain('Emulation.setDeviceMetricsOverride');
    const nat = methods(buildEmulationCommands(g, 'full', { natural: true }));
    expect(nat).not.toContain('Emulation.setDeviceMetricsOverride');
    expect(nat).not.toContain('Emulation.setVisibleSize');
    expect(nat).not.toContain('Emulation.setTouchEmulationEnabled');
    for (const m of ['Emulation.setUserAgentOverride', 'Emulation.setTimezoneOverride', 'Emulation.setGeolocationOverride', 'Emulation.setHardwareConcurrencyOverride']) expect(nat).toContain(m);
  });
  it('limitations are reported honestly: natural = screen/avail/DPR come from the real monitor', () => {
    expect(emulationLimitations(g, 'geo', { natural: true })).toEqual(expect.arrayContaining(['screen', 'availScreen', 'devicePixelRatio']));
    expect(emulationLimitations(g, 'partial', { nativeScreen: true })).not.toContain('screen');
    expect(emulationLimitations({ ...g, deviceMemory: 8 }, 'geo', { natural: true })).toContain('deviceMemory');
  });
});

// ---------------- LIVE ----------------

/** Stock Chrome posing as a patched engine: it sets the UA itself (like fingerprint-chromium does) and asks for the 'partial' CDP scope. */
class PatchedStyleAdapter extends StockChromiumAdapter {
  readonly seen: LaunchSpec[] = [];
  override readonly capabilities = { cdpEmulation: 'partial' as unknown as boolean };
  override buildLaunchArgs(s: LaunchSpec): string[] {
    this.seen.push(s);
    return [...super.buildLaunchArgs(s), `--user-agent=${s.fingerprint.userAgent}`];
  }
}

const dirs: string[] = [];
afterAll(async () => { for (const d of dirs) { for (const p of await processesWith(d)) await killPid(p.pid); for (let i = 0; i < 25; i++) { try { rmSync(d, { recursive: true, force: true }); break; } catch { await sleep(400); } } } });

async function resizeAndMeasure(ws: string, w: number, h: number, targetId: string) {
  const { client } = await openPage(ws);
  try {
    const win = await client.send('Browser.getWindowForTarget', { targetId });
    await client.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } }).catch(() => undefined);
    await client.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { left: 20, top: 20, width: w, height: h } });
  } finally { await client.close(); }
}

describe.skipIf(!browserBin)('natural window mode: LIVE on stock Chrome with a patched-style adapter scope', () => {
  async function run(windowMode: 'natural' | 'emulated' | undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'abx-natural-')); dirs.push(dir);
    const store = new ProfileStore(dir, 'pw');
    const adapter = new PatchedStyleAdapter(browserBin);
    const launcher = new Launcher({ store, adapter: adapter as unknown as EngineAdapter, startTimeoutMs: 60000 });
    const srv = await site((_req, res) => html(res, '<!doctype html><title>t</title><body>natural'));
    try {
      const p = store.create({ name: 'n', tags: [], ...(windowMode ? { windowMode } : {}), fingerprint: { seed: 5, os: 'windows', geolocation: { lat: 48.8566, lon: 2.3522, accuracy: 25 } } });
      const info = await launcher.start(p.id, { headless: false });
      const sent = adapter.seen.at(-1)!;
      const { client, page } = await openPage(info.wsEndpoint);
      try {
        await goto(page, `${srv.origin}/`);
        const metrics = async () => ev<{ iw: number; ih: number; ua: string }>(page, 'JSON.stringify({ iw: innerWidth, ih: innerHeight, ua: navigator.userAgent })').then((s) => JSON.parse(s as unknown as string));
        const geo = await ev<string>(page, `new Promise((ok, no) => navigator.geolocation.getCurrentPosition((p) => ok(JSON.stringify([p.coords.latitude, p.coords.longitude])), (e) => no(new Error(String(e.message))), { timeout: 8000 })).then((x) => x)`);
        const ws = info.wsEndpoint;
        const first = await metrics();
        await resizeAndMeasure(ws, 900, 700, page.targetId);
        const small = await until('window resized (small)', async () => { const m = await metrics(); return m.iw !== first.iw ? m : undefined; }, 4000, 150).catch(() => undefined);
        const afterSmall = await metrics();
        await resizeAndMeasure(ws, 1250, 820, page.targetId);
        await sleep(600);
        const afterBig = await metrics();
        return { info, sent, first, small, afterSmall, afterBig, geo: JSON.parse(geo) as number[], viewport: (sent.fingerprint as unknown as { viewport: { width: number; height: number } }).viewport };
      } finally { await client.close(); }
    } finally {
      try { await launcher.stopAll(); } catch { /* best effort */ }
      for (const x of await processesWith(dir)) await killPid(x.pid);
      await srv.close();
      try { store.close(); } catch { /* closed */ }
    }
  }

  it('natural (the default): nothing pinned; the viewport follows the window; UA and geolocation hold', async () => {
    const r = await run(undefined);
    expect(r.info.windowMode).toBe('natural');
    expect(r.info.emulationLimitations).toEqual(expect.arrayContaining(['screen', 'availScreen', 'devicePixelRatio']));
    expect(r.sent.windowMode).toBe('natural');
    // no fixed window/screen flags were passed
    expect(r.sent.headless).toBe(false);
    // the page's viewport follows real window resizes (a metrics override would freeze it)
    expect(r.small, 'innerWidth must change when the window is resized').toBeDefined();
    expect(r.afterSmall.iw).toBeLessThanOrEqual(900); expect(r.afterSmall.iw).toBeGreaterThan(500);
    expect(r.afterBig.iw).toBeGreaterThan(r.afterSmall.iw + 150);
    expect(r.afterBig.iw).toBeLessThanOrEqual(1250);
    // what the engine spoofs (UA) and the CDP geolocation emulation are intact
    expect(r.first.ua).toBe(r.sent.fingerprint.userAgent);
    expect(r.geo[0]).toBeCloseTo(48.8566, 3); expect(r.geo[1]).toBeCloseTo(2.3522, 3);
  }, 120_000);

  it("emulated: the viewport stays pinned to the preset's while the window is resized (today's behaviour)", async () => {
    const r = await run('emulated');
    expect(r.info.windowMode).toBe('emulated');
    expect(r.afterSmall.iw).toBe(r.viewport.width);
    expect(r.afterBig.iw).toBe(r.viewport.width);
    expect(r.first.ua).toBe(r.sent.fingerprint.userAgent);
    expect(r.geo[0]).toBeCloseTo(48.8566, 3);
  }, 120_000);
});
