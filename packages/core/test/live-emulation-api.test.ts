/**
 * LIVE end-to-end emulation THROUGH THE API: a profile created with POST /v1/profiles carrying timezone / languages /
 * geolocation / screen overrides is started with POST /v1/profiles/:id/start on the stock engine, then attached to from
 * the outside with Playwright (connectOverCDP) and checked in the first page, a NEW tab, an iframe and a worker.
 * Skipped when no browser is installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright-core';
import { browserBin, html, site, startStack, type Site, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

const probe = `(async () => {
  const o = { lang: navigator.language, langs: [...navigator.languages], tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sw: screen.width, sh: screen.height, aw: screen.availWidth, ah: screen.availHeight, iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, hc: navigator.hardwareConcurrency };
  try { o.geo = await new Promise((res, rej) => navigator.geolocation.getCurrentPosition((p) => res([p.coords.latitude, p.coords.longitude, p.coords.accuracy]), (e) => rej(e.message), { timeout: 8000 })); } catch (e) { o.geo = 'ERR ' + e; }
  return o;
})()`;

d('live: emulation through the API (stock engine)', () => {
  let s: Stack; let A: Site; let B: Site;
  beforeAll(async () => {
    s = await startStack();
    A = await site((_q, r) => html(r, '<html><body>emu</body></html>'));
    B = await site((_q, r) => html(r, '<html><body>iframe</body></html>'));
  }, 60000);
  afterAll(async () => { await s?.close(); await A?.close(); await B?.close(); }, 60000);

  it('timezone/languages/geolocation/screen overrides are visible in page, new tab, about:blank + cross-site iframe and a worker', async () => {
    const real = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const tz = real === 'Pacific/Auckland' ? 'America/Sao_Paulo' : 'Pacific/Auckland';
    const want = {
      timezone: tz, languages: ['fr-CA', 'fr'], geolocation: { lat: -36.8485, lon: 174.7633, accuracy: 30 },
      screen: { width: 1920, height: 1080 }, availScreen: { width: 1920, height: 1040 }, viewport: { width: 1880, height: 960 }, devicePixelRatio: 1.5,
    };
    const created = await s.call('POST', '/profiles', { name: 'emu-api', tags: [], fingerprint: { seed: 77, os: 'windows', ...want }, startPages: [`${A.origin}/`] });
    expect(created.s, JSON.stringify(created.j)).toBe(201);
    const id = created.j.id as string;
    const info = await s.start(id);

    // The launcher may still be finishing its one-time timezone re-navigation of the start page: retry on context loss.
    const evalStable = async (p: Page) => { for (let i = 0; ; i++) { try { await p.waitForLoadState('load'); return await p.evaluate(probe); } catch (e) { if (i >= 5 || !/context was destroyed|navigation/i.test(String(e))) throw e; await new Promise((r) => setTimeout(r, 200)); } } };
    let browser: Browser | undefined;
    try {
      browser = await chromium.connectOverCDP(info.wsEndpoint);
      const ctx = browser.contexts()[0]!;
      const check = (o: any, geo = true) => {
        expect(o.tz).toBe(tz); expect(o.tz).not.toBe(real);
        expect(o.langs).toEqual(['fr-CA', 'fr']); expect(o.lang).toBe('fr-CA');
        expect([o.sw, o.sh]).toEqual([1920, 1080]);
        if (geo) expect(o.geo).toEqual([-36.8485, 174.7633, 30]);
      };
      // 1) the start page opened by the launcher
      let p1: Page | undefined;
      for (let i = 0; i < 50 && !p1; i++) { p1 = ctx.pages().find((p) => p.url().startsWith(A.origin)); if (!p1) await new Promise((r) => setTimeout(r, 100)); }
      expect(p1, 'start page present').toBeTruthy();
      const o1 = await evalStable(p1!);
      check(o1);
      // headless: the virtual display itself carries the profile's availScreen (1920x1040: a taskbar exists). Headful cannot do this (avail = screen).
      expect([o1.dpr, o1.iw, o1.ih, o1.aw, o1.ah]).toEqual([1.5, 1880, 960, 1920, 1040]);
      // 2) a brand-new tab created by the driver
      const p2 = await ctx.newPage();
      await p2.goto(`${A.origin}/new`);
      const o2 = await evalStable(p2);
      check(o2); expect(o2.dpr).toBe(1.5);
      // 3) iframes
      await p2.evaluate(`new Promise((res) => { const f = document.createElement('iframe'); f.src = 'about:blank'; f.onload = () => res(1); document.body.appendChild(f); })`);
      const same = await p2.evaluate(() => { const w = (document.querySelector('iframe') as HTMLIFrameElement).contentWindow as any; return { lang: w.navigator.language, langs: [...w.navigator.languages], tz: w.Intl.DateTimeFormat().resolvedOptions().timeZone, sw: w.screen.width, sh: w.screen.height }; });
      check(same, false);
      await p2.evaluate(`new Promise((res) => { const f = document.createElement('iframe'); f.src = ${JSON.stringify(`http://localhost:${B.port}/`)}; f.onload = () => res(1); document.body.appendChild(f); })`);
      const fr = p2.frames().find((f) => f.url().includes(`localhost:${B.port}`));
      expect(fr, 'cross-site iframe frame').toBeTruthy();
      const cross = await fr!.evaluate(() => ({ lang: navigator.language, langs: [...navigator.languages], tz: Intl.DateTimeFormat().resolvedOptions().timeZone, sw: screen.width, sh: screen.height }));
      // headless: the virtual display is replaced natively (--screen-info + Emulation.updateScreen), so even a cross-site (separate process)
      // iframe reports the profile screen. (Headful: the real monitor shows through there; see test/live-geometry.test.ts.)
      expect(cross.tz).toBe(tz); expect(cross.langs).toEqual(['fr-CA', 'fr']); expect(cross.lang).toBe('fr-CA');
      expect([cross.sw, cross.sh]).toEqual([1920, 1080]);
      // 4) dedicated worker
      const w = await p2.evaluate(`new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage({lang:navigator.language,langs:[...navigator.languages],tz:Intl.DateTimeFormat().resolvedOptions().timeZone})'], {type:'text/javascript'}))); w.onmessage = (e) => res(e.data); setTimeout(() => res('TIMEOUT'), 8000); })`) as any;
      expect(w.tz).toBe(tz); expect(w.langs).toEqual(['fr-CA', 'fr']);
      // 5) Date offset follows the emulated zone (computed independently in node from the same IANA id)
      const wantOff = await p2.evaluate((zone) => { const d = new Date(Date.UTC(2024, 0, 15, 12, 0, 0)); const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', day: '2-digit' }).formatToParts(d); const h = Number(f.find((x) => x.type === 'hour')!.value); const day = Number(f.find((x) => x.type === 'day')!.value); return -(((day - 15) * 24 + h - 12) * 60); }, tz);
      expect(await p2.evaluate(() => new Date(Date.UTC(2024, 0, 15, 12, 0, 0)).getTimezoneOffset())).toBe(wantOff);
    } finally {
      await browser?.close().catch(() => undefined);
      await s.call('POST', `/profiles/${id}/stop`, {});
    }
  }, 120000);
});
