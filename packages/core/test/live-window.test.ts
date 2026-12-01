/**
 * LIVE (installed Chrome/Edge): window geometry coherent with the emulated metrics, and the limitations report.
 * outerWidth/Height >= innerWidth/Height, screen >= outer, screenX/Y plausible, matchMedia/visualViewport agree - for the first
 * page and for a popup. Headful variant only with ABX_LIVE_HEADFUL=1 (opens a visible window briefly). Skipped without a browser.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { windowBoundsFor, emulationLimitations } from '../src/engine/cdpEmulation.js';
import { generateFingerprint } from '../src/fingerprint/index.js';
import { browserBin, ev, goto, html, openPage, site, sleep, startStack, until, type PageHandle, type Site, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

describe('windowBoundsFor / emulationLimitations (pure)', () => {
  it('adds OS chrome, stays on screen, outer >= viewport', () => {
    for (const os of ['windows', 'macos', 'linux'] as const) {
      const fp = generateFingerprint({ seed: 3, os }) as any;
      const b = windowBoundsFor(fp)!;
      expect(b.width).toBeGreaterThanOrEqual(fp.viewport.width);
      expect(b.height).toBeGreaterThanOrEqual(fp.viewport.height);
      expect(b.left).toBeGreaterThanOrEqual(0);
      expect(b.top).toBeGreaterThanOrEqual(0);
      expect(b.width).toBeLessThanOrEqual(Math.max(fp.screen.width, fp.viewport.width));
    }
    const w = windowBoundsFor({ platform: 'Win32', screen: { width: 1920, height: 1080 }, viewport: { width: 1296, height: 588 } })!;
    expect(w).toMatchObject({ width: 1312, height: 675 });
    // viewport == screen: outer must still not shrink below inner
    expect(windowBoundsFor({ platform: 'Win32', screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 768 } })).toMatchObject({ width: 1366, height: 768, left: 0, top: 0 });
  });
  it('limitations name the unapplied fields', () => {
    expect(emulationLimitations({ deviceMemory: 8, screen: { width: 1, height: 1 } } as any)).toEqual(['deviceMemory', 'availScreen', 'crossSiteIframeScreen']);
    expect(emulationLimitations({})).toEqual([]);
  });
});

const GEOM = `JSON.stringify({ i: [innerWidth, innerHeight], o: [outerWidth, outerHeight], pos: [screenX, screenY], sc: [screen.width, screen.height],
  mq: matchMedia('(width:' + innerWidth + 'px) and (height:' + innerHeight + 'px)').matches,
  mqs: matchMedia('(device-width:' + screen.width + 'px)').matches, vv: [visualViewport.width, visualViewport.height] })`;

/** Allowed overshoot of the outer window beyond the screen (headless non-client width; 16-18 px on Windows). */
const SLACK = 24;

function check(g: any, vp: { width: number; height: number }, sc: { width: number; height: number }) {
  // headful on a scaled display (Windows 125%) rounds the emulated viewport by <= 1 css px
  expect(Math.abs(g.i[0] - vp.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(g.i[1] - vp.height)).toBeLessThanOrEqual(1);
  expect(g.o[0]).toBeGreaterThanOrEqual(g.i[0]);
  expect(g.o[1]).toBeGreaterThanOrEqual(g.i[1]);
  expect(g.sc).toEqual([sc.width, sc.height]);
  // headless: the window is viewport + the engine's non-client area so the natural layout viewport IS the profile viewport at first paint;
  // like a maximised real Windows Chrome (outerWidth = screen + 16) the outer window may exceed the screen by that non-client width.
  expect(g.sc[0] + SLACK).toBeGreaterThanOrEqual(g.o[0]);
  expect(g.sc[1] + SLACK).toBeGreaterThanOrEqual(g.o[1]);
  expect(g.pos[0]).toBeGreaterThanOrEqual(0);
  expect(g.pos[1]).toBeGreaterThanOrEqual(0);
  expect(g.pos[0] + g.o[0]).toBeLessThanOrEqual(g.sc[0] + SLACK);
  expect(g.mq || Math.abs(g.vv[1] - g.i[1]) < 1).toBe(true); // fractional visual viewport on scaled displays
  expect(g.mqs).toBe(true);
  expect(Math.abs(g.vv[0] - g.i[0])).toBeLessThan(1);
  expect(Math.abs(g.vv[1] - g.i[1])).toBeLessThan(1);
}

for (const headless of browserBin ? (process.env['ABX_LIVE_HEADFUL'] === '1' ? [true, false] : [true]) : []) {
  d(`live: window geometry coherent with emulated metrics (${headless ? 'headless=new' : 'headful'})`, () => {
    let s: Stack; let web: Site; let h: PageHandle; let fp: any; let info: any;
    beforeAll(async () => {
      s = await startStack();
      web = await site((req, res) => html(res, req.url!.startsWith('/popup') ? '<html><body>popup</body></html>' : '<html><body>main</body></html>'));
      const created = await s.call('POST', '/profiles', { name: 'win', tags: [], fingerprint: { seed: 31, os: 'windows' } });
      expect(created.s, JSON.stringify(created.j)).toBe(201);
      fp = generateFingerprint({ seed: 31, os: 'windows' });
      info = await s.launcher.start(created.j.id, { headless });
      s.pids.add(info.pid);
      h = await openPage(info.wsEndpoint);
      await goto(h.page, web.origin + '/main');
      await sleep(800);
      await goto(h.page, web.origin + '/main');
    }, 120000);
    afterAll(async () => { await h?.close().catch(() => undefined); await s?.close(); await web?.close(); }, 60000);

    it('first page: outer >= inner, screen >= outer, plausible position, matchMedia/visualViewport agree', async () => {
      // The OS window bounds are the source of truth. Chrome reports outer 0x0 / screenX 0 while the window is occluded/hidden
      // (document.visibilityState === 'hidden', happens for headful windows behind others), so the page-side check only applies when visible.
      const w = (await h.client.send('Browser.getWindowForTarget', { targetId: (h.page as any).targetId })).bounds;
      expect(w.width).toBeGreaterThanOrEqual(fp.viewport.width);
      expect(w.height).toBeGreaterThanOrEqual(fp.viewport.height);
      expect(w.width).toBeLessThanOrEqual(fp.screen.width + SLACK);
      expect(w.left).toBeGreaterThanOrEqual(0); expect(w.top).toBeGreaterThanOrEqual(0);
      const read = async () => JSON.parse(await ev<string>(h.page, GEOM));
      const g = await until('window sized', async () => { const x = await read(); return x.o[0] > 0 ? x : undefined; }, headless ? 15000 : 6000).catch(() => undefined);
      if (!g) { console.log('window hidden/occluded: page-side geometry reads 0x0, verified OS bounds only', JSON.stringify(w)); return; }
      console.log('GEOM', headless ? 'headless' : 'headful', JSON.stringify(g));
      check(g, fp.viewport, fp.screen);
    });

    it('popup window is coherent too', async () => {
      const before = new Set((await h.client.getTargets()).map((t) => t.targetId));
      await h.page.send('Runtime.evaluate', { expression: `window.open('${web.origin}/popup','_blank'); 1`, userGesture: true });
      const t = await until('popup', async () => (await h.client.getTargets()).find((x) => !before.has(x.targetId) && x.type === 'page' && x.url.includes('/popup')), 30000);
      const sess = await h.client.attach(t.targetId);
      const g = JSON.parse(await until('popup geom', async () => {
        const r = await sess.send('Runtime.evaluate', { expression: GEOM, returnByValue: true });
        const v = r.result?.value; return v && JSON.parse(v).o[0] > 0 ? v : undefined;
      }, 15000) as string);
      console.log('POPUP', JSON.stringify(g));
      expect(g.o[0]).toBeGreaterThanOrEqual(g.i[0]);
      expect(g.o[1]).toBeGreaterThanOrEqual(g.i[1]);
      expect(g.sc[0] + SLACK).toBeGreaterThanOrEqual(g.o[0]);
      await sess.detach?.().catch?.(() => undefined);
    });

    it('RunningInfo reports what is NOT applied', () => {
      // headless (this test): the virtual display is native, so availScreen is applied; only deviceMemory is not. (Headful keeps 'availScreen'.)
      expect(info.emulationLimitations).toEqual(headless ? ['deviceMemory'] : expect.arrayContaining(['deviceMemory', 'availScreen']));
    });
  });
}
