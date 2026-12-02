/**
 * LIVE (real browsers; skipped when absent): Batch 5.
 *  A) mobile device presets on installed stock Chrome: navigator.userAgentData.mobile, maxTouchPoints, (pointer: coarse), viewport/DPR/screen,
 *     orientation and touch events dispatched over CDP (Input.dispatchTouchEvent).
 *  B) per-profile engines side by side: fingerprint-chromium 148, 150 (as installed under <repo>/engines) and stock Chrome running at the same time.
 *  C) a mobile preset on the patched engine (148), to see what that engine applies.
 * Real engines are only RUN here (never downloaded or installed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { EngineManager } from '../src/engine/registry.js';
import { browserBin, ev, goto, html, killPid, openPage, processesWith, site, sleep, startStack, until, type Site, type Stack } from './live-support.js';

const REPO_ENGINES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'engines');
const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0"><div id="t" style="width:300px;height:300px">touch me</div></body></html>`;

const probe = `(async () => {
  const hi = navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(['model', 'platformVersion', 'architecture']) : null;
  return {
    ua: navigator.userAgent, platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints,
    uaMobile: navigator.userAgentData ? navigator.userAgentData.mobile : null, uaPlatform: navigator.userAgentData ? navigator.userAgentData.platform : null,
    model: hi && hi.model, platformVersion: hi && hi.platformVersion,
    coarse: matchMedia('(pointer: coarse)').matches, noHover: matchMedia('(hover: none)').matches, anyCoarse: matchMedia('(any-pointer: coarse)').matches,
    iw: innerWidth, ih: innerHeight, sw: screen.width, sh: screen.height, aw: screen.availWidth, ah: screen.availHeight, dpr: Math.round(devicePixelRatio * 1000) / 1000,
    orient: screen.orientation && screen.orientation.type, angle: screen.orientation && screen.orientation.angle, ontouch: 'ontouchstart' in window,
  };
})()`;

const d = browserBin ? describe : describe.skip;

d('live A: mobile presets on stock Chrome', () => {
  let s: Stack; let A: Site;
  beforeAll(async () => { s = await startStack(); A = await site((_q, r) => html(r, PAGE)); }, 60000);
  afterAll(async () => { await s?.close(); await A?.close(); }, 60000);

  const run = async (body: Record<string, unknown>) => {
    // The page is opened by the LAUNCHER (start page): navigator.platform is a per-DevTools-session override, so a document created by a
    // navigation driven through ANOTHER attached session (this test's) would show the desktop platform (documented limitation).
    const created = await s.call('POST', '/profiles', { name: 'mob-' + Math.random().toString(36).slice(2, 7), startPages: [`${A.origin}/`], ...body });
    expect(created.s, JSON.stringify(created.j)).toBe(201);
    const info = await s.start(created.j.id);
    await sleep(2500); // let the launcher's own start-page navigations settle BEFORE any other CDP session attaches (see the note above)
    const h = await openPage(info.wsEndpoint);
    await until('start page loaded', async () => (await ev<string>(h.page, 'location.origin + "|" + document.readyState')) === `${A.origin}|complete`, 20000, 200);
    return { id: created.j.id as string, info, h, o: await ev<any>(h.page, probe) };
  };

  it('Android (Pixel 8): mobile UA + client hints + platform, touch, coarse pointer, phone viewport/DPR/screen', async () => {
    const { id, info, h, o } = await run({ preset: 'Android_Pixel_8' });
    try {
      expect(o.ua).toMatch(/^Mozilla\/5\.0 \(Linux; Android 10; K\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Mobile Safari\/537\.36$/);
      expect(o.uaMobile).toBe(true); expect(o.uaPlatform).toBe('Android'); expect(o.model).toBe('Pixel 8'); expect(o.platformVersion).toBe('14.0.0');
      expect(o.platform).toBe('Linux armv81');
      expect(o.maxTouchPoints).toBe(5); expect(o.ontouch).toBe(true);
      expect(o.coarse).toBe(true); expect(o.anyCoarse).toBe(true); expect(o.noHover).toBe(true);
      expect([o.iw, o.ih]).toEqual([412, 780]); expect([o.sw, o.sh]).toEqual([412, 915]); expect(o.dpr).toBe(2.625);
      expect(o.orient).toBe('portrait-primary'); expect(o.angle).toBe(0);
      // honest reporting from the start response / state
      expect(info).toBeTruthy();
      const st = await s.call('GET', `/profiles/${id}/state`);
      expect(st.j.mobile).toMatchObject({ device: 'Android_Pixel_8', family: 'android', applied: true });
      expect(st.j.emulationLimitations).toEqual(expect.arrayContaining(['mobile:no-sensors', 'mobile:ios-emulation-only']));
      // touch events dispatched over CDP reach the page
      await ev(h.page, `(() => { window.__t = []; for (const t of ['touchstart', 'touchend', 'pointerdown']) document.getElementById('t').addEventListener(t, (e) => window.__t.push(e.type + ':' + (e.touches ? e.touches.length : 0) + ':' + (e.pointerType || '')), { passive: true }); return 1; })()`);
      await h.page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 120, y: 120 }] });
      await h.page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await sleep(150);
      const ev1 = await ev<string[]>(h.page, 'window.__t');
      expect(ev1.some((x) => x.startsWith('touchstart:1')), JSON.stringify(ev1)).toBe(true);
      expect(ev1.some((x) => x.startsWith('touchend'))).toBe(true);
      expect(ev1.some((x) => x === 'pointerdown:0:touch')).toBe(true);
      // NOT asserted: Emulation.setEmitTouchEventsForMouse (mouse -> touch) is per DevTools session, so synthetic mouse events sent by THIS test's
      // session are not converted; it applies to real mouse input in the profile's own window (verified for the command succeeding, not for conversion).
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);

  it('iOS (iPhone 15): CriOS UA, iOS platform, iPhone navigator.platform, 393x680 @3x', async () => {
    const { id, h, o } = await run({ preset: 'iOS_iPhone_15' });
    try {
      expect(o.ua).toMatch(/^Mozilla\/5\.0 \(iPhone; CPU iPhone OS 17_5 like Mac OS X\) AppleWebKit\/605\.1\.15 \(KHTML, like Gecko\) CriOS\/\d+\.\d+\.\d+\.\d+ Mobile\/15E148 Safari\/604\.1$/);
      expect(o.platform).toBe('iPhone'); expect(o.uaMobile).toBe(true); expect(o.uaPlatform).toBe('iOS');
      expect(o.maxTouchPoints).toBe(5); expect(o.coarse).toBe(true);
      expect([o.iw, o.ih, o.sw, o.sh, o.dpr]).toEqual([393, 680, 393, 852, 3]);
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);

  it('landscape tablet (iPad Air): swapped geometry and landscape orientation', async () => {
    const { id, h, o } = await run({ preset: 'Android_Pixel_7', mobile: { device: 'iOS_iPad_Air', orientation: 'landscape' } });
    try {
      expect(o.platform).toBe('iPad');
      expect([o.sw, o.sh]).toEqual([1180, 820]); expect(o.iw).toBe(1180); expect(o.dpr).toBe(2);
      expect(o.orient).toBe('landscape-primary'); expect(o.angle).toBe(90);
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);

  it('a desktop profile on the same engine is unaffected (no touch, fine pointer, desktop UA)', async () => {
    const { id, h, o } = await run({ preset: 'Win11_Nvidia_RTX3060', windowMode: 'emulated' });
    try {
      expect(o.uaMobile).toBe(false); expect(o.maxTouchPoints).toBe(0); expect(o.coarse).toBe(false); expect(o.ua).toMatch(/Windows NT 10\.0/); expect(o.platform).toBe('Win32');
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);
});

d('live A2: navigator.platform without any other CDP client, and a HEADFUL emulated mobile window', () => {
  let s: Stack; let R: Site;
  const reports: Array<Record<string, any>> = [];
  const page = (n: string, next?: string) => `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${n}<script>
    (async () => { const hi = navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(['model']) : null;
      const r = { n: ${JSON.stringify(n)}, platform: navigator.platform, uaMobile: navigator.userAgentData && navigator.userAgentData.mobile, uaPlatform: navigator.userAgentData && navigator.userAgentData.platform, model: hi && hi.model,
        mtp: navigator.maxTouchPoints, coarse: matchMedia('(pointer: coarse)').matches, iw: innerWidth, ih: innerHeight, dpr: Math.round(devicePixelRatio * 1000) / 1000, sw: screen.width, sh: screen.height, ua: navigator.userAgent };
      await fetch('/report', { method: 'POST', body: JSON.stringify(r) });
      ${next ? `setTimeout(() => { location.href = ${JSON.stringify(next)}; }, 300);` : ''} })();</script></body></html>`;
  beforeAll(async () => {
    s = await startStack();
    R = await site((q, r) => {
      if (q.method === 'POST' && q.url === '/report') { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { try { reports.push(JSON.parse(b)); } catch { /* ignore */ } r.writeHead(204).end(); }); return; }
      const m = /^\/(p\d)$/.exec(q.url ?? '');
      html(r, m ? page(m[1]!, m[1] === 'p1' ? '/p2' : undefined) : '<html></html>');
    });
  }, 60000);
  afterAll(async () => { await s?.close(); await R?.close(); }, 60000);
  const waitFor = (n: string) => until(`report ${n}`, () => reports.find((x) => x.n === n), 30000, 200);

  it('headless: the start page AND the page that navigates itself show the mobile platform (no other session attached)', async () => {
    const id = (await s.call('POST', '/profiles', { name: 'self-nav', preset: 'Android_Pixel_8', startPages: [`${R.origin}/p1`] })).j.id as string;
    await s.start(id);
    const p1 = await waitFor('p1'), p2 = await waitFor('p2');
    // eslint-disable-next-line no-console
    console.log('[live A2] self-navigation platform:', JSON.stringify({ p1: p1.platform, p2: p2.platform, uaPlatformP2: p2.uaPlatform }));
    for (const r of [p1, p2]) { expect(r.platform, r.n).toBe('Linux armv81'); expect(r.uaMobile).toBe(true); expect(r.uaPlatform).toBe('Android'); expect(r.model).toBe('Pixel 8'); expect(r.mtp).toBe(5); expect(r.coarse).toBe(true); expect([r.iw, r.dpr, r.sw, r.sh]).toEqual([412, 2.625, 412, 915]); }
    // now ONE external client attaches and drives a navigation: what does that do to navigator.platform?
    await sleep(1500);
    const h = await openPage((await s.call('GET', `/profiles/${id}/state`)).j.wsEndpoint);
    try {
      await h.page.send('Page.navigate', { url: `${R.origin}/p3` });
      const p3 = await waitFor('p3');
      // eslint-disable-next-line no-console
      console.log('[live A2] platform of a document created by an EXTERNAL client navigation:', p3.platform, '| UA still mobile:', p3.uaMobile);
      expect(p3.uaMobile).toBe(true); expect(p3.mtp).toBe(5); // everything but navigator.platform survives (see MOBILE_LIMITATIONS platform-per-session)
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 120000);

  it('HEADFUL emulated window (what the UI creates): device metrics, touch and mobile client hints apply', async () => {
    const id = (await s.call('POST', '/profiles', { name: 'headful', preset: 'Android_Pixel_8', startPages: [`${R.origin}/p5`] })).j.id as string;
    expect((await s.call('GET', `/profiles/${id}`)).j.windowMode).toBe('emulated');
    const r = await s.call('POST', `/profiles/${id}/start`, { headless: false });
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    expect(r.j.windowMode).toBe('emulated');
    try {
      const rep = await waitFor('p5');
      // eslint-disable-next-line no-console
      console.log('[live A2] headful mobile:', JSON.stringify({ platform: rep.platform, uaMobile: rep.uaMobile, mtp: rep.mtp, coarse: rep.coarse, vp: [rep.iw, rep.ih], sc: [rep.sw, rep.sh], dpr: rep.dpr }));
      expect(rep.uaMobile).toBe(true); expect(rep.mtp).toBe(5); expect(rep.coarse).toBe(true); expect(rep.model).toBe('Pixel 8');
      expect([rep.iw, rep.dpr, rep.sw, rep.sh]).toEqual([412, 2.625, 412, 915]);
      expect(rep.ua).toMatch(/Android 10; K\).*Mobile Safari/);
      expect(rep.platform).toBe('Linux armv81');
    } finally { await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 120000);
});

// ---- B + C: installed fingerprint-chromium builds next to stock Chrome ---------------------------------------------------------
const probeMgr = new EngineManager({ dataDir: tmpdir(), enginesDirs: [REPO_ENGINES], includeStock: true });
const installed = await probeMgr.list({ hash: false });
const has = (id: string) => installed.some((e) => e.id === id);
const both = has('fc-148.0.7778.215') && has('fc-150.0.7871.186') && has('stock-chrome');

describe.skipIf(!both)('live B: profiles on different engines run side by side (148, 150, stock Chrome)', () => {
  let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, base: string, mgr: EngineManager;
  const KEY = 'eng-live-key-0123456789abcdef0123';
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    let j: any; try { j = await r.json(); } catch { /* empty */ }
    return { s: r.status, j };
  };
  let A: Site;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'abx-englive-'));
    store = new ProfileStore(dir, 'pw');
    mgr = new EngineManager({ dataDir: dir, enginesDirs: [REPO_ENGINES], installDir: join(dir, 'engines'), includeStock: true, env: {} });
    const boot = await mgr.startup(); // default: stock Chrome
    launcher = new Launcher({ store, adapter: boot.adapter, engines: mgr, startTimeoutMs: 60000, killSwitch: false });
    api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 1_000_000, state: { dir, password: 'pw' } });
    base = `http://127.0.0.1:${(await api.listen()).port}`;
    A = await site((_q, r) => html(r, PAGE));
  }, 60000);
  afterAll(async () => {
    try { await launcher.stopAll(); } catch { /* best effort */ }
    await api?.close(); await A?.close();
    for (const p of await processesWith(dir)) await killPid(p.pid);
    store?.close();
    for (let i = 0; i < 25; i++) { try { rmSync(dir, { recursive: true, force: true }); return; } catch { await sleep(400); } }
  }, 90000);

  const mk = async (name: string, engineId: string | null, extra: Record<string, unknown> = {}) => {
    const r = await call('POST', '/v1/profiles', { name, preset: 'Win11_Nvidia_RTX3060', ...extra });
    expect(r.s, JSON.stringify(r.j)).toBe(201);
    if (engineId) expect((await call('POST', `/v1/profiles/${r.j.id}/engine`, { engineId })).s).toBe(200);
    return r.j.id as string;
  };
  const realBrowser = async (port: number) => ((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { Browser: string }).Browser;

  it('lists the installed engines with their verification state and the 150 canvas issue', async () => {
    const r = await call('GET', '/v1/engines');
    const by = (id: string) => r.j.engines.find((e: any) => e.id === id);
    expect(by('fc-148.0.7778.215')).toMatchObject({ hashStatus: 'verified', pinned: true, knownIssues: [] });
    expect(by('fc-150.0.7871.186')).toMatchObject({ hashStatus: 'no-lock', autoDisabled: ['canvas'] });
    expect(by('stock-chrome')).toMatchObject({ kind: 'stock-chrome', hashStatus: 'not-applicable' });
    expect(r.j.defaultId).toBe('stock-chrome');
  });

  it('profile A on 148, profile B on 150 and profile C on stock Chrome run at the same time, each on its own binary', async () => {
    const a = await mk('A-148', 'fc-148.0.7778.215'), b = await mk('B-150', 'fc-150.0.7871.186'), c = await mk('C-stock', null);
    const started = [];
    for (const id of [a, b, c]) started.push(await call('POST', `/v1/profiles/${id}/start`, { headless: true })); // sequentially: real browsers are heavy
    expect(started.map((x) => x.s), JSON.stringify(started.map((x) => x.j))).toEqual([200, 200, 200]);
    const run = launcher.list();
    expect(run).toHaveLength(3);
    expect(run.map((r) => r.engineId).sort()).toEqual(['fc-148.0.7778.215', 'fc-150.0.7871.186', 'stock-chrome']);
    const bw = await Promise.all(started.map((x) => realBrowser(x.j.port)));
    expect(bw[0]).toMatch(/\/148\./); expect(bw[1]).toMatch(/\/150\./); expect(bw[2]).not.toMatch(/\/(148|150)\./);
    expect(started[1]!.j.warnings.map((w: any) => w.code)).toContain('engine_known_issue');
    for (const x of [started[0]!, started[2]!]) expect((x.j.warnings ?? []).map((w: any) => w.code)).not.toContain('engine_drift');
    // each page really runs and reports its engine's UA major (patched engines report their real Chromium major)
    const ua: string[] = [];
    for (const x of started) { const h = await openPage(x.j.wsEndpoint); try { await goto(h.page, `${A.origin}/`); ua.push(await ev<string>(h.page, 'navigator.userAgent')); } finally { await h.close(); } }
    expect(ua[0]).toMatch(/Chrome\/148\./); expect(ua[1]).toMatch(/Chrome\/150\./);
    // the pins are per engine and differ
    const pins = [a, b, c].map((id) => store.get(id)!.engine!);
    expect(new Set(pins.map((p) => p.sha256)).size).toBe(3);
    expect(pins[0]).toMatchObject({ version: '148.0.7778.215', engineRef: 'fc-148.0.7778.215', id: 'fingerprint-chromium' });
    // usage shows up in the registry listing; the engine in use cannot be removed
    expect((await call('GET', '/v1/engines')).j.engines.find((e: any) => e.id === 'fc-150.0.7871.186').runningProfiles).toBe(1);
    expect((await call('DELETE', '/v1/engines/fc-150.0.7871.186')).s).toBe(409);
    await launcher.stopAll();
  }, 240000);

  it('C: a mobile preset on the PATCHED engine 148 (UA/hints need uaOverride; touch/metrics via CDP)', async () => {
    const id = await mk('mobile-148', 'fc-148.0.7778.215', { preset: 'Android_Pixel_8', startPages: [`${A.origin}/`] });
    const r = await call('POST', `/v1/profiles/${id}/start`, { headless: true });
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    await sleep(2500);
    const h = await openPage(r.j.wsEndpoint);
    try {
      await until('start page loaded', async () => (await ev<string>(h.page, 'location.origin + "|" + document.readyState')) === `${A.origin}|complete`, 30000, 200);
      const o = await ev<any>(h.page, probe);
      // eslint-disable-next-line no-console
      console.log('[live C] mobile on fingerprint-chromium 148:', JSON.stringify({ ua: o.ua, platform: o.platform, uaMobile: o.uaMobile, uaPlatform: o.uaPlatform, model: o.model, mtp: o.maxTouchPoints, coarse: o.coarse, vp: [o.iw, o.ih], sc: [o.sw, o.sh], dpr: o.dpr }));
      // Applied over CDP on the patched engine: UA string, mobile flag, model hint, touch, pointer, viewport/DPR/screen.
      expect(o.ua).toMatch(/Android 10; K\).*Mobile Safari/);
      expect(o.uaMobile).toBe(true); expect(o.model).toBe('Pixel 8');
      expect(o.maxTouchPoints).toBe(5); expect(o.coarse).toBe(true);
      expect([o.iw, o.ih, o.sw, o.sh, o.dpr]).toEqual([412, 780, 412, 915, 2.625]);
      // NOT applied (live-observed): the engine's own --fingerprint-platform wins for these two, so the launcher reports the profile as PARTIAL.
      expect(o.uaPlatform).toBe('Windows'); expect(o.platform).toBe('Win32');
      expect(r.j.warnings.map((w: any) => w.code)).toContain('mobile_partial');
      expect(launcher.status(id)).toMatchObject({ mobile: { applied: true, partial: ['navigator.platform', 'userAgentData.platform'] } });
    } finally { await h.close(); await launcher.stopAll(); }
  }, 120000);
});
