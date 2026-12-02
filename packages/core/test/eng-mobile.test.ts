import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateFingerprint } from '../src/fingerprint/generate.js';
import { PRESETS, describePresets, describeAllPresets, pickPreset } from '../src/fingerprint/presets.js';
import { MOBILE_LIMITATIONS, MOBILE_PRESETS, describeMobilePresets, getMobileDevice, mobilePresetIds } from '../src/fingerprint/mobilePresets.js';
import { applyMobileOverlay, deviceGeometry, mobileEmulationCommands, mobileProblems, mobileUserAgent } from '../src/engine/mobile.js';
import { applyEmulation, buildEmulationCommands, type EmulationClient } from '../src/engine/cdpEmulation.js';
import { closeStack, mkStack, type Stack } from './eng-support.js';

const EXPECTED = ['Android_Pixel_8', 'Android_Pixel_7', 'Android_Galaxy_S23', 'Android_Galaxy_A54', 'iOS_iPhone_15', 'iOS_iPhone_14', 'iOS_iPhone_SE', 'iOS_iPad_Air'];
const base = (id: string) => generateFingerprint({ seed: 42, preset: getMobileDevice(id)!.basePreset, chromeMajor: 148 });

describe('mobile presets are an overlay, not part of the desktop catalogue', () => {
  it('has exactly the requested devices', () => {
    expect(mobilePresetIds()).toEqual(EXPECTED);
    expect(mobilePresetIds('android')).toHaveLength(4); expect(mobilePresetIds('ios')).toHaveLength(4);
    for (const id of EXPECTED) expect(PRESETS[id]).toBeUndefined();
  });
  it('desktop catalogue and seeded selection are untouched', () => {
    expect(describePresets()).toHaveLength(Object.keys(PRESETS).length);
    expect(describePresets().every((p) => ['windows', 'macos', 'linux'].includes(p.family))).toBe(true);
    expect(pickPreset(0.5).id).toBe(pickPreset(0.5).id);
    const all = describeAllPresets();
    expect(all).toHaveLength(Object.keys(PRESETS).length + 8);
    expect(describeAllPresets({ family: 'ios' }).map((p) => p.id)).toEqual(EXPECTED.filter((i) => i.startsWith('iOS')));
    expect(describeAllPresets({ family: 'linux' }).every((p) => (p as any).mobile === undefined)).toBe(true);
  });
  it('catalogue entries carry family, mobile:true, form and the device numbers', () => {
    for (const p of describeMobilePresets()) {
      expect(p.mobile).toBe(true); expect(['android', 'ios']).toContain(p.family); expect(p.os).toBe(p.family);
      expect(p.screen.width).toBeLessThan(p.screen.height); expect(p.dpr).toBeGreaterThanOrEqual(2); expect(p.touch).toBeGreaterThan(0);
    }
    expect(describeMobilePresets().find((p) => p.id === 'iOS_iPad_Air')!.form).toBe('tablet');
    expect(new Set(describeMobilePresets().map((p) => p.label)).size).toBe(8);
  });
  it('lists honest limitations', () => {
    const keys = MOBILE_LIMITATIONS.map((l) => l.key);
    expect(keys).toEqual(expect.arrayContaining(['consistency-only', 'no-sensors', 'no-camera-sms-appstore', 'ios-emulation-only', 'engine-gpu-canvas', 'emulated-window-only']));
    expect(MOBILE_LIMITATIONS.find((l) => l.key === 'ios-emulation-only')!.text).toMatch(/no WebKit/);
  });
});

describe('overlay coherence (UA vs client hints vs platform vs geometry)', () => {
  for (const id of EXPECTED) {
    it(`${id}`, () => {
      const d = MOBILE_PRESETS[id]!;
      const b = base(id); const before = JSON.stringify(b);
      const fp = applyMobileOverlay(b, d);
      expect(JSON.stringify(b), 'the desktop fingerprint is not mutated').toBe(before);
      const major = String(fp.chromeMajor);
      expect(fp.clientHints.mobile).toBe(true); expect(fp.clientHints.secChUaMobile).toBe('?1');
      expect(fp.platform).toBe(d.navigatorPlatform);
      expect(fp.clientHints.model).toBe(d.model);
      expect(fp.clientHints.platformVersion).toBe(d.platformVersion);
      expect(fp.clientHints.brands.some((x) => x.brand === 'Chromium' && x.version === major)).toBe(true);
      expect(fp.screen).toEqual(d.screen); expect(fp.availScreen).toEqual(d.screen); expect(fp.viewport).toEqual(d.viewport); expect(fp.devicePixelRatio).toBe(d.dpr);
      expect(fp.viewport.width).toBeLessThanOrEqual(fp.screen.width); expect(fp.viewport.height).toBeLessThan(fp.screen.height);
      expect(fp.mobile).toEqual({ device: id, family: d.family, orientation: 'portrait', maxTouchPoints: 5 });
      if (d.family === 'android') {
        expect(fp.userAgent).toBe(`Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`); // reduced UA: no model in the string
        expect(fp.userAgent).not.toContain(d.model);
        expect(fp.clientHints.platform).toBe('Android'); expect(fp.clientHints.secChUaPlatform).toBe('"Android"'); expect(fp.platform).toMatch(/^Linux arm/);
      } else {
        expect(fp.userAgent).toMatch(new RegExp(`^Mozilla/5\\.0 \\((iPhone; CPU iPhone OS|iPad; CPU OS) 17_5 like Mac OS X\\) AppleWebKit/605\\.1\\.15 \\(KHTML, like Gecko\\) CriOS/${major}\\.`));
        expect(fp.userAgent).toMatch(/Mobile\/15E148 Safari\/604\.1$/);
        expect(fp.userAgent).not.toMatch(/Chrome\//); // CriOS, never a desktop/Android "Chrome/" token and never a plain Safari (WebKit) claim
        expect(fp.clientHints.platform).toBe('iOS'); expect(fp.platform).toBe(d.form === 'tablet' ? 'iPad' : 'iPhone');
      }
      expect(fp.userAgent).not.toMatch(/Windows|Macintosh; Intel|X11/);
    });
  }
  it('Android tablets would drop the Mobile token (phones keep it) and landscape swaps the geometry', () => {
    const d = MOBILE_PRESETS.Android_Pixel_8!;
    expect(mobileUserAgent({ ...d, form: 'tablet' }, '148.0.1.1')).not.toContain(' Mobile ');
    const g = deviceGeometry(d, 'landscape');
    expect(g.screen).toEqual({ width: 915, height: 412 }); expect(g.angle).toBe(90); expect(g.orientationType).toBe('landscapePrimary');
    expect(g.viewport.width).toBe(915); expect(g.viewport.height).toBeLessThan(412);
    const fp = applyMobileOverlay(base('Android_Pixel_8'), d, 'landscape');
    expect(fp.screen).toEqual({ width: 915, height: 412 }); expect(fp.mobile!.orientation).toBe('landscape');
  });
});

describe('CDP commands', () => {
  const fp = applyMobileOverlay(base('Android_Pixel_8'), MOBILE_PRESETS.Android_Pixel_8!);
  it('page-only metrics with mobile:true, screen, orientation; touch on; mouse emits touch', () => {
    const c = mobileEmulationCommands(fp);
    expect(c.map((x) => x.method)).toEqual(['Emulation.setDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled', 'Emulation.setEmitTouchEventsForMouse']);
    expect(c.every((x) => x.types.length === 1 && x.types[0] === 'page')).toBe(true);
    expect(c[0]!.params).toMatchObject({ width: 412, height: 780, deviceScaleFactor: 2.625, mobile: true, screenWidth: 412, screenHeight: 915, screenOrientation: { type: 'portraitPrimary', angle: 0 } });
    expect(c[1]!.params).toEqual({ enabled: true, maxTouchPoints: 5 });
    expect(c[2]!.params).toEqual({ enabled: true, configuration: 'mobile' });
    expect(mobileEmulationCommands(base('Android_Pixel_8'))).toEqual([]); // no overlay: nothing
  });
  it('full scope: UA override carries mobile client hints; never the headless setVisibleSize corrector; never touch-off', () => {
    const cmds = buildEmulationCommands(fp, 'full', { nativeScreen: true });
    const ua = cmds.find((x) => x.method === 'Emulation.setUserAgentOverride')!;
    expect(ua.params.platform).toBe('Linux armv81');
    expect((ua.params.userAgentMetadata as any)).toMatchObject({ mobile: true, platform: 'Android', model: 'Pixel 8', platformVersion: '14.0.0' });
    expect(cmds.some((x) => x.method === 'Emulation.setVisibleSize')).toBe(false);
    expect(cmds.some((x) => x.method === 'Emulation.setTouchEmulationEnabled' && (x.params as any).enabled === false)).toBe(false);
    expect(cmds.find((x) => x.method === 'Emulation.setDeviceMetricsOverride')!.params.mobile).toBe(true);
  });
  it('a natural window gets NO mobile commands (cannot lock the viewport); a patched engine needs uaOverride for the UA', () => {
    expect(buildEmulationCommands(fp, 'full', { natural: true }).some((x) => x.method === 'Emulation.setDeviceMetricsOverride')).toBe(false);
    const partial = buildEmulationCommands(fp, 'partial', { uaOverride: true });
    expect(partial.some((x) => x.method === 'Emulation.setUserAgentOverride')).toBe(true);
    expect(partial.find((x) => x.method === 'Emulation.setDeviceMetricsOverride')!.params.mobile).toBe(true);
    expect(buildEmulationCommands(fp, 'partial').some((x) => x.method === 'Emulation.setUserAgentOverride')).toBe(false);
    // desktop fingerprints are untouched by the mobile branch
    const desk = buildEmulationCommands(base('Android_Pixel_8'), 'full', {});
    expect(desk.find((x) => x.method === 'Emulation.setDeviceMetricsOverride')!.params.mobile).toBe(false);
    expect(desk.some((x) => x.method === 'Emulation.setTouchEmulationEnabled' && (x.params as any).enabled === false)).toBe(true);
  });
  it('the emulation handle lists the mobile limitations', async () => {
    const client: EmulationClient = { send: async () => ({}) as any, on: () => () => undefined };
    const h = await applyEmulation(client, fp, { scope: 'full' });
    expect(h.limitations).toEqual(expect.arrayContaining(['mobile:no-sensors', 'mobile:ios-emulation-only', 'mobile:engine-gpu-canvas', 'mobile:consistency-only']));
    expect(h.nativeScreen).toBe(false);
    h.dispose();
  });
});

describe('coherence rules', () => {
  it('forbids desktop-only overrides and warns for a natural window', () => {
    const ok = mobileProblems({ mobile: { device: 'Android_Pixel_8' }, windowMode: 'emulated' });
    expect(ok).toEqual({ problems: [], warnings: [] });
    const bad = mobileProblems({ mobile: { device: 'Android_Pixel_8' }, windowMode: 'natural', fingerprintOverrides: { screen: { mode: 'custom' }, userAgent: { mode: 'custom' } } });
    expect(bad.problems).toHaveLength(2); expect(bad.problems[0]).toMatch(/custom desktop screen/); expect(bad.warnings[0]).toMatch(/NOT applied in a natural window/);
    expect(mobileProblems({ mobile: { device: 'Android_Pixel_8' } }, { headless: true }).warnings).toEqual([]);
    expect(mobileProblems({ mobile: { device: 'nope' } }).problems[0]).toMatch(/unknown mobile device/);
    expect(mobileProblems({}).problems).toEqual([]);
  });
});

describe('API: mobile profiles and catalogue', () => {
  let s: Stack;
  beforeAll(async () => { s = await mkStack(); });
  afterAll(() => closeStack(s));

  it('GET /v1/presets stays desktop-only; ?mobile=1 and /v1/presets/mobile add the devices', async () => {
    const d = await s.call('GET', '/v1/presets');
    expect(d.j.presets).toHaveLength(Object.keys(PRESETS).length);
    const all = await s.call('GET', '/v1/presets?mobile=1');
    expect(all.j.presets).toHaveLength(Object.keys(PRESETS).length + 8);
    expect(all.j.presets.filter((p: any) => p.mobile).map((p: any) => p.family).sort()).toEqual(['android', 'android', 'android', 'android', 'ios', 'ios', 'ios', 'ios']);
    const m = await s.call('GET', '/v1/presets/mobile');
    expect(m.s).toBe(200); expect(m.j.presets).toHaveLength(8); expect(m.j.limitations.length).toBe(MOBILE_LIMITATIONS.length);
    expect((await s.call('GET', '/v1/presets/mobile?family=ios')).j.presets).toHaveLength(4);
    expect((await s.call('GET', '/v1/presets/mobile?family=symbian')).s).toBe(400);
    expect((await s.call('POST', '/v1/presets/mobile', {})).s).toBe(405);
    expect((await fetch(`${s.base}/v1/presets/mobile`)).status).toBe(401);
  });

  it('creating with a device id as the preset makes a mobile, emulated-window profile on the base desktop preset', async () => {
    const r = await s.call('POST', '/v1/profiles', { name: 'pixel', preset: 'Android_Pixel_8' });
    expect(r.s, JSON.stringify(r.j)).toBe(201);
    expect(r.j).toMatchObject({ mobile: { device: 'Android_Pixel_8' }, windowMode: 'emulated' });
    expect(r.j.fingerprint.preset).toBe(MOBILE_PRESETS.Android_Pixel_8!.basePreset);
    const n = await s.call('POST', '/v1/profiles', { name: 'natural', preset: 'iOS_iPhone_15', windowMode: 'natural' });
    expect(n.j.windowMode).toBe('natural'); // an explicit choice is respected (the launch then warns)
  });

  it('mobile can be set/cleared explicitly and is validated', async () => {
    const id = (await s.call('POST', '/v1/profiles', { name: 'desk', preset: 'Win11_Nvidia_RTX3060' })).j.id;
    expect((await s.call('GET', `/v1/profiles/${id}`)).j.mobile).toBeUndefined();
    const p = await s.call('PATCH', `/v1/profiles/${id}`, { mobile: { device: 'iOS_iPad_Air', orientation: 'landscape' } });
    expect(p.j.mobile).toEqual({ device: 'iOS_iPad_Air', orientation: 'landscape' });
    expect((await s.call('PATCH', `/v1/profiles/${id}`, { mobile: { device: 'Pixel_99' } })).s).toBe(400);
    expect((await s.call('PATCH', `/v1/profiles/${id}`, { mobile: { device: 'iOS_iPad_Air', orientation: 'diagonal' } })).s).toBe(400);
    expect((await s.call('PATCH', `/v1/profiles/${id}`, { mobile: { device: 'iOS_iPad_Air', extra: 1 } })).s).toBe(400);
    expect((await s.call('PATCH', `/v1/profiles/${id}`, { mobile: null })).j.mobile).toBeUndefined();
    expect((await s.call('POST', '/v1/profiles', { name: 'x', preset: 'Win11_Nvidia_RTX3060', mobile: { device: 'nope' } })).s).toBe(400);
  });

  it('a mobile profile with a custom desktop screen or UA refuses to launch (incoherent); a natural window runs un-mobilised with a warning', async () => {
    const id = (await s.call('POST', '/v1/profiles', { name: 'incoherent', preset: 'Android_Pixel_7' })).j.id;
    s.store.update(id, { fingerprintOverrides: { screen: { mode: 'custom', width: 1280, height: 720 } } as never });
    const r = await s.call('POST', `/v1/profiles/${id}/start`, { headless: true });
    expect(r.s).toBe(502); expect(r.j.error).toMatch(/Incoherent mobile profile.*custom desktop screen/);
    s.store.update(id, { fingerprintOverrides: undefined });
    s.store.update(id, { windowMode: 'natural' });
    const ok = await s.call('POST', `/v1/profiles/${id}/start`, {});
    expect(ok.s, JSON.stringify(ok.j)).toBe(200);
    expect(ok.j.warnings.map((w: any) => w.code)).toContain('mobile_not_applied');
    expect(s.launcher.status(id)).toMatchObject({ running: true, mobile: { device: 'Android_Pixel_7', applied: false } });
    await s.launcher.stop(id);
  }, 60000);
});
