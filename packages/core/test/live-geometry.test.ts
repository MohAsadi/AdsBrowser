/**
 * Display geometry coherence (what CreepJS' "Screen" and "screen query" compare): window.screen (incl. avail*), innerWidth/Height,
 * outerWidth/Height, screenX/Y, devicePixelRatio, visualViewport, and CSS media queries (device-width/height, width/height, resolution,
 * orientation, aspect ratios) must all agree with the profile preset in the first page, a new tab, a popup, a same-origin iframe and a
 * cross-site iframe, measured at PARSE time of each context (before its first paint) and after load. Workers have no screen/matchMedia.
 *
 * Runs on every available engine: fingerprint-chromium from .env (partial emulation) and stock Chrome/Edge (full emulation); skipped
 * without a browser. Headful variant only with ABX_LIVE_HEADFUL=1 (opens a visible window for a few seconds per profile).
 *
 * ROOT CAUSE this guards: CreepJS marks Screen / "screen query" red when `screen.width > 800 && availWidth/availHeight == width/height`
 * (a "no taskbar" display = headless tell), and for a same/cross-frame screen mismatch. The CDP metrics override resets avail* to the
 * screen size and never reaches cross-site iframes, so the headless virtual display itself is now replaced at launch (--screen-info) and
 * via Emulation.updateScreen, and the window is sized so the natural viewport already equals the profile viewport.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildEmulationCommands, emulationLimitations, geometryLaunchArgs, nativeWindowBounds, screenGeometryFor, updateScreenParams, windowBoundsFor,
} from '../src/engine/cdpEmulation.js';
import { generateFingerprint } from '../src/fingerprint/index.js';
import { availableEngines, measureProfile, probeServer, type Measured, type Probe } from './live-geometry-support.js';

const engines = availableEngines();

describe('screen geometry (pure)', () => {
  const win = () => generateFingerprint({ seed: 2, os: 'windows' }); // 1920x1080 @1, avail 1920x1040, viewport 1880x905
  it('availScreen is never the full screen; insets reflect the OS (Windows taskbar bottom, macOS menu bar top)', () => {
    const g = screenGeometryFor(win())!;
    expect(g.avail).toEqual({ width: 1920, height: 1040 });
    expect(g.insets).toEqual({ top: 0, left: 0, bottom: 40, right: 0 });
    const m = screenGeometryFor(generateFingerprint({ seed: 2, os: 'macos' }))!;
    expect(m.insets.top).toBeGreaterThan(0); expect(m.insets.bottom).toBe(0);
    expect(m.window.top).toBeGreaterThanOrEqual(m.insets.top);
    // a legacy profile without availScreen, and one that claims avail == screen, still get a taskbar
    const noAvail: any = { ...win() }; delete noAvail.availScreen;
    expect(screenGeometryFor(noAvail)!.avail.height).toBe(1040);
    expect(screenGeometryFor({ ...win(), availScreen: { width: 1920, height: 1080 } })!.avail.height).toBe(1040);
    expect(screenGeometryFor({} as any)).toBeNull();
  });
  it('windowBoundsFor stays inside the available area (headful) while nativeWindowBounds = viewport + non-client area (headless)', () => {
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) for (const os of ['windows', 'macos'] as const) {
      const fp = generateFingerprint({ seed, os }); const g = screenGeometryFor(fp)!;
      const w = windowBoundsFor(fp)!;
      expect(w.width).toBeGreaterThanOrEqual(fp.viewport.width); expect(w.height).toBeGreaterThanOrEqual(fp.viewport.height);
      expect(w.width).toBeLessThanOrEqual(Math.max(g.avail.width, fp.viewport.width)); expect(w.height).toBeLessThanOrEqual(Math.max(g.avail.height, fp.viewport.height));
      const n = nativeWindowBounds(g, { w: 18, h: 96 });
      expect(n).toMatchObject({ width: fp.viewport.width + 18, height: fp.viewport.height + 96 });
      expect(n.left).toBeGreaterThanOrEqual(0); expect(n.top).toBeGreaterThanOrEqual(g.insets.top);
    }
  });
  it('launch args: headless = window + physical-px --screen-info with work area (no --force-device-scale-factor); headful = window + scale factor', () => {
    const fp = generateFingerprint({ seed: 1, os: 'windows' }); // 2560x1440 @1.25, avail 2560x1400
    const h = geometryLaunchArgs(fp, true);
    expect(h.find((a) => a.startsWith('--screen-info='))).toBe('--screen-info={3200x1800 devicePixelRatio=1.25 colorDepth=24 workAreaBottom=50}');
    expect(h.some((a) => a.startsWith('--force-device-scale-factor'))).toBe(false);
    expect(h).toContain(`--window-size=${fp.viewport.width + 18},${fp.viewport.height + 130}`);
    const f = geometryLaunchArgs(fp, false);
    expect(f).toContain('--force-device-scale-factor=1.25');
    expect(f.some((a) => a.startsWith('--screen-info'))).toBe(false);
    expect(geometryLaunchArgs(generateFingerprint({ seed: 2, os: 'windows' }), false)).toContain('--force-device-scale-factor=1');
    expect(geometryLaunchArgs({ platform: 'Win32' }, true)).toEqual([]); // no screen/viewport: nothing
  });
  it('updateScreen params are physical px; native mode keeps availWidth/Height (only a visible-size corrector)', () => {
    const fp = generateFingerprint({ seed: 1, os: 'windows' });
    expect(updateScreenParams(screenGeometryFor(fp)!, '1')).toEqual({ screenId: '1', left: 0, top: 0, width: 3200, height: 1800, devicePixelRatio: 1.25, workAreaInsets: { top: 0, left: 0, bottom: 50, right: 0 } });
    const legacy = buildEmulationCommands(fp as any, 'full');
    expect(legacy.find((c) => c.method === 'Emulation.setDeviceMetricsOverride')!.params).toMatchObject({ screenWidth: 2560, screenHeight: 1440 });
    const native = buildEmulationCommands(fp as any, 'full', { nativeScreen: true });
    expect(native.find((c) => c.method === 'Emulation.setDeviceMetricsOverride')).toBeUndefined();
    const vs = native.find((c) => c.method === 'Emulation.setVisibleSize')!;
    expect(vs.params).toEqual({ width: fp.viewport.width, height: fp.viewport.height });
    expect(vs.fallback!.method).toBe('Emulation.setDeviceMetricsOverride'); expect(vs.fallback!.params).not.toHaveProperty('screenWidth');
    expect(emulationLimitations(fp as any, 'full', { nativeScreen: true })).not.toContain('availScreen');
    expect(emulationLimitations(fp as any, 'full')).toContain('availScreen');
  });
});

/** Presets: Windows 1920x1080 @1, Windows 2560x1440 @1.25 (fractional physical viewport), Windows 2560x1440 @1.5, macOS retina 1440x900 @2. */
const CASES: Array<{ seed: number; os: 'windows' | 'macos'; label: string }> = [
  { seed: 2, os: 'windows', label: 'Windows 1920x1080 DPR1' },
  { seed: 1, os: 'windows', label: 'Windows 2560x1440 DPR1.25' },
  { seed: 3, os: 'windows', label: 'Windows 2560x1440 DPR1.5' },
  { seed: 2, os: 'macos', label: 'macOS 1440x900 DPR2 (retina)' },
];

function checkContext(name: string, r: any, m: Measured, o: { frame: boolean; headless: boolean; parse: boolean }) {
  // Headful: a real OS window can never exceed the real monitor, so a preset whose viewport is larger than this machine's display cannot get
  // outer >= inner (physical limit, reported not asserted). Headless windows are virtual and always fit.
  const windowFits = o.headless || (m.blankWindow.width >= m.fp.viewport.width && m.blankWindow.height >= m.fp.viewport.height);
  const fp = m.fp; const g = screenGeometryFor(fp)!;
  const tag = `${m.engine}/${m.os}#${m.seed} ${name}`;
  const eq = (what: string, a: unknown, b: unknown) => expect(a, `${tag}: ${what}`).toEqual(b);
  // --- display: screen, DPR and the device media queries (what CreepJS cross-checks) ---
  eq('screen', r.screen, [fp.screen.width, fp.screen.height]);
  if (o.headless) eq('avail (taskbar/menu bar exists)', r.avail, [g.avail.width, g.avail.height]);
  expect(Math.abs(r.dpr - fp.devicePixelRatio), `${tag}: dpr ${r.dpr}`).toBeLessThan(1e-6);
  eq('mq device-width/height bisected', [r.mqDeviceW, r.mqDeviceH], [fp.screen.width, fp.screen.height]);
  expect(r.mq.deviceW, `${tag}: (device-width:Npx)`).toBe(true); expect(r.mq.deviceH, `${tag}: (device-height:Npx)`).toBe(true);
  expect(r.mq.deviceAspect, `${tag}: device-aspect-ratio`).toBe(true);
  expect(r.mq.resolution && r.mq.webkitDpr, `${tag}: resolution / -webkit-device-pixel-ratio`).toBe(true);
  expect(r.mqDppxQuarter, `${tag}: dppx`).toBe(fp.devicePixelRatio);
  expect(r.mq.landscape && !r.mq.portrait, `${tag}: orientation`).toBe(true); eq('orientation type', r.orient, 'landscape-primary');
  // prefers-color-scheme follows the host OS theme (not a geometry property): intentionally not asserted
  if (o.frame) return; // iframes have their own (small) viewport
  // --- window / viewport of a top-level page ---
  expect(Math.abs(r.inner[0] - fp.viewport.width), `${tag}: innerWidth ${r.inner[0]} vs ${fp.viewport.width}`).toBeLessThanOrEqual(1);
  expect(Math.abs(r.inner[1] - fp.viewport.height), `${tag}: innerHeight ${r.inner[1]} vs ${fp.viewport.height}`).toBeLessThanOrEqual(1);
  // a viewport that is not a whole number of PHYSICAL pixels (e.g. 1291 css px @1.25 = 1613.75 px) is rounded by the real window: within 1 css px
  const whole = Number.isInteger(+(fp.viewport.width * fp.devicePixelRatio).toFixed(6)) && Number.isInteger(+(fp.viewport.height * fp.devicePixelRatio).toFixed(6));
  expect(Math.abs(r.vv[0] - fp.viewport.width), `${tag}: visualViewport.width ${r.vv[0]}`).toBeLessThan(whole ? 1 : 1.0001);
  expect(Math.abs(r.vv[1] - fp.viewport.height), `${tag}: visualViewport.height ${r.vv[1]}`).toBeLessThan(whole ? 1 : 1.0001);
  expect(Math.abs(r.mqW - fp.viewport.width) <= 1 && Math.abs(r.mqH - fp.viewport.height) <= 1, `${tag}: media-query viewport ${r.mqW}x${r.mqH}`).toBe(true);
  // exact (width:Npx)/(height:Npx) only when the viewport is a whole number of PHYSICAL pixels (a real 125% display is fractional too)
  if (whole) { eq('mq (width/height:Npx) vs profile viewport', [r.mqW, r.mqH], [fp.viewport.width, fp.viewport.height]); expect(r.mq.minmaxW, `${tag}: min/max-width`).toBe(true); }
  // Chromium reports outer 0x0 / screenX 0 for the first document of a freshly navigated headless target (upstream quirk): only judged once painted
  if (!windowFits) console.log(`HEADFUL ${m.engine}#${m.seed}: preset viewport ${m.fp.viewport.width}x${m.fp.viewport.height} exceeds this display; real window ${m.blankWindow.width}x${m.blankWindow.height} (outer/inner not asserted)`);
  else if (!(o.parse && r.outer[0] === 0 && r.outer[1] === 0)) {
    expect(r.outer[0], `${tag}: outerWidth >= innerWidth`).toBeGreaterThanOrEqual(r.inner[0]);
    expect(r.outer[1], `${tag}: outerHeight >= innerHeight`).toBeGreaterThanOrEqual(r.inner[1]);
    expect(r.pos[0]).toBeGreaterThanOrEqual(0); expect(r.pos[1]).toBeGreaterThanOrEqual(0);
    expect(r.outer[0], `${tag}: outer within screen + non-client width`).toBeLessThanOrEqual(fp.screen.width + 24);
    if (o.headless) expect(r.pos[1], `${tag}: window starts below the menu bar`).toBeGreaterThanOrEqual(g.insets.top);
  }
}

for (const headless of engines.length ? (process.env['ABX_LIVE_HEADFUL'] === '1' ? [true, false] : [true]) : []) {
  for (const engine of engines) {
    describe(`live: display geometry consistent across contexts - ${engine.name}, ${headless ? 'headless=new' : 'headful'}`, () => {
      let probe: Probe;
      const results = new Map<string, Measured>();
      beforeAll(async () => {
        probe = await probeServer();
        for (const c of CASES) results.set(c.label, await measureProfile(engine, c.seed, c.os, headless, probe));
      }, 600_000);
      afterAll(async () => { await probe?.close(); }, 30_000);

      for (const c of CASES) {
        it(`${c.label}: first page (blank + navigated), new tab, popup, same-origin and cross-site iframe`, () => {
          const m = results.get(c.label)!;
          // The first (about:blank) page right after launch and the navigated first page, at parse and after load
          checkContext('blank-after-launch', m.blank, m, { frame: false, headless, parse: false });
          for (const k of ['main:parse', 'main:late', 'popup:parse', 'popup:late', 'tab:parse', 'tab:late']) {
            expect(m.reports[k], `${k} reported`).toBeTruthy();
            checkContext(k, m.reports[k], m, { frame: false, headless, parse: k.endsWith(':parse') });
          }
          for (const k of ['iframe-same:parse', 'iframe-same:late']) checkContext(k, m.reports[k], m, { frame: true, headless, parse: true });
          // a cross-site (separate process) iframe: only the replaced headless display reaches it; headful shows the real monitor there
          for (const k of ['iframe-cross:parse', 'iframe-cross:late']) {
            expect(m.reports[k], `${k} reported`).toBeTruthy();
            if (headless) checkContext(k, m.reports[k], m, { frame: true, headless, parse: true });
            else console.log('HEADFUL cross-site iframe (real display, not emulated):', JSON.stringify({ screen: m.reports[k].screen, avail: m.reports[k].avail, dpr: m.reports[k].dpr }));
          }
          // The OS window of the first page: real bounds (what window.outerWidth reflects)
          if (headless) { expect(m.blankWindow.width).toBeGreaterThanOrEqual(m.fp.viewport.width); expect(m.blankWindow.height).toBeGreaterThanOrEqual(m.fp.viewport.height); }
          // workers have no screen / matchMedia at all (nothing to emulate); they still get the profile UA
          const w = m.reports['main:worker'];
          expect(w.screen).toBe('undefined'); expect(w.matchMedia).toBe('undefined');
          expect(w.ua).toContain(m.os === 'windows' ? 'Windows NT' : 'Macintosh');
          // headless replaces the virtual display natively: availScreen / cross-site screen are no longer reported as limitations
          if (headless) expect(m.info.emulationLimitations ?? []).not.toContain('availScreen');
          else expect(m.info.emulationLimitations).toContain('availScreen');
        });
      }

      it('a CreepJS-style check: avail != screen in every headless context, so no "no taskbar" low-entropy flag can fire', () => {
        if (!headless) return; // headful: the CDP override resets avail to the screen on page targets (documented residual limitation)
        for (const m of results.values()) for (const [k, r] of Object.entries(m.reports)) {
          if (k.endsWith(':worker')) continue;
          expect(r.screen[0] > 800 && r.screen[0] - r.avail[0] === 0 && r.screen[1] - r.avail[1] === 0, `${m.engine} #${m.seed} ${k}: noTaskbar`).toBe(false);
        }
      });
    });
  }
}
