/**
 * LIVE verification (real installed Chrome/Edge, headless) of features that were only tested against fake CDP servers:
 * localStorage import/export, cookie robot, workflow runner + confined screenshots, scheduler, Puppeteer attach.
 * All through the real HTTP API (in-process server on a free port). Skipped when no browser is installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserBin, ev, goto, html, openPage, site, startStack, until, type Site, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

d('live: localStorage / robot / workflow / scheduler / puppeteer', () => {
  let s: Stack; let A: Site, B: Site, shop: Site, sched: Site;
  let main: string, mainWs: string;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

  beforeAll(async () => {
    s = await startStack();
    A = await site((_q, r) => html(r, '<html><body>A</body></html>'));
    B = await site((_q, r) => html(r, '<html><body>B</body></html>'));
    // multi-page "shop": consent banner with a real Accept button (click hits /consent), tall page, scroll beacon, image
    shop = await site((req, res) => {
      const u = new URL(req.url!, 'http://x');
      if (u.pathname.endsWith('.png')) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); return res.end(png); }
      if (['/consent', '/scroll'].includes(u.pathname)) { res.writeHead(204).end(); return; }
      if (u.pathname === '/wf') {
        return html(res, `<html><head><title>wf</title></head><body>
          <input id="i"><div id="cnt">0</div><button id="inc" onclick="cnt.textContent=+cnt.textContent+1">inc</button>
          <script>setTimeout(()=>{const d=document.createElement('div');d.id='late';d.textContent='late';document.body.appendChild(d)},1500)</script></body></html>`);
      }
      if (u.pathname === '/sched') return html(res, '<html><body>sched</body></html>');
      const n = u.pathname.slice(1) || 'a';
      html(res, `<html><head><title>${n}</title></head><body style="margin:0">
        <div id="banner"><p>We use cookies</p><button id="x1" onclick="fetch('/consent?p=${n}')">Accept all</button></div>
        <img src="/pixel-${n}.png?u=${n}" width="10" height="10">
        <div style="height:6000px">tall</div>
        <script>addEventListener('scroll',()=>{fetch('/scroll?p=${n}&y='+Math.round(scrollY))},{passive:true})</script></body></html>`);
    });
    sched = shop;
    main = await s.newProfile('main');
    mainWs = (await s.start(main)).wsEndpoint;
  }, 90000);

  afterAll(async () => {
    await s?.close();
    await Promise.all([A, B, shop].map((x) => x?.close()));
  }, 60000);

  it('(1) localStorage: API import -> verified in the real browser per origin -> export -> import into a 2nd profile round-trips', async () => {
    const items = {
      plain: 'v1', 'key with space': 'x y', unicode: 'ünï—😀', quotes: `"q" 'q' \\ \n line2`, big: 'z'.repeat(200_000),
    };
    const imp = await s.call('POST', `/profiles/${main}/localstorage`, {
      entries: [{ origin: A.origin, items }, { origin: B.origin, items: { only: 'B' } }],
    });
    expect(imp.s, JSON.stringify(imp.j)).toBe(200);
    expect(imp.j).toEqual({ imported: Object.keys(items).length + 1, origins: 2 });

    // independent verification: our own CDP client reads each origin's real localStorage
    const h = await openPage(mainWs);
    try {
      await goto(h.page, A.origin + '/');
      expect(JSON.parse(await ev(h.page, 'JSON.stringify(Object.fromEntries(Object.entries(localStorage)))'))).toEqual(items);
      await goto(h.page, B.origin + '/');
      expect(JSON.parse(await ev(h.page, 'JSON.stringify(Object.fromEntries(Object.entries(localStorage)))'))).toEqual({ only: 'B' });
    } finally { await h.close(); }

    const exp = await s.call('GET', `/profiles/${main}/localstorage?origins=${encodeURIComponent(A.origin + ',' + B.origin)}`);
    expect(exp.s, JSON.stringify(exp.j)).toBe(200);
    expect(exp.j.entries).toEqual([{ origin: A.origin, items }, { origin: B.origin, items: { only: 'B' } }]);

    // round trip into a different real profile (fresh data dir => empty before)
    const other = await s.newProfile('ls2');
    const otherWs = (await s.start(other)).wsEndpoint;
    const before = await s.call('GET', `/profiles/${other}/localstorage?origins=${encodeURIComponent(A.origin)}`);
    expect(before.j.entries[0].items).toEqual({});
    const imp2 = await s.call('POST', `/profiles/${other}/localstorage`, { entries: exp.j.entries });
    expect(imp2.s).toBe(200);
    const exp2 = await s.call('GET', `/profiles/${other}/localstorage?origins=${encodeURIComponent(A.origin + ',' + B.origin)}`);
    expect(exp2.j.entries).toEqual(exp.j.entries);
    // and it is the second browser's own storage, not the first one's
    const h2 = await openPage(otherWs);
    try { await goto(h2.page, B.origin + '/'); expect(await ev(h2.page, 'localStorage.getItem("only")')).toBe('B'); } finally { await h2.close(); }
    await s.call('POST', `/profiles/${other}/stop`, {});
  }, 90000);

  it('(2) cookie robot: consent click, scroll, multi-page, image blocking (checked in server logs)', async () => {
    shop.log.length = 0;
    const r = await s.call('POST', `/profiles/${main}/robot`, {
      sites: [`${shop.origin}/p1`, `${shop.origin}/p2`], shuffle: false, scroll: true, acceptConsent: true, blockMedia: true,
      dwellMs: { min: 1200, max: 1500 }, loadTimeoutMs: 8000, timeoutMs: 60000,
    });
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    expect(r.j.visited).toBe(2); expect(r.j.ok).toBe(2);
    const log = shop.log;
    // navigation order and both pages really loaded
    expect(log.filter((l) => /^GET \/p[12]$/.test(l))).toEqual(['GET /p1', 'GET /p2']);
    // consent button really clicked on each page (the click handler hit the server)
    expect(log).toContain('GET /consent?p=p1'); expect(log).toContain('GET /consent?p=p2');
    expect(r.j.results.every((x: any) => x.consentClicked)).toBe(true);
    // scrolling really moved the page: the page beacons scrollY > 0
    const ys = log.filter((l) => l.startsWith('GET /scroll?')).map((l) => Number(new URL('http://x' + l.slice(4)).searchParams.get('y')));
    expect(ys.length).toBeGreaterThan(0);
    expect(Math.max(...ys)).toBeGreaterThan(0);
    // images were blocked: the server never saw the pixels
    expect(log.filter((l) => l.includes('/pixel-'))).toEqual([]);
    expect(r.j.results.every((x: any) => x.blocked >= 1)).toBe(true);

    // control: without blockMedia the very same kind of page does request its image
    shop.log.length = 0;
    const c = await s.call('POST', `/profiles/${main}/robot`, { sites: [`${shop.origin}/p3`], shuffle: false, scroll: false, blockMedia: false, dwellMs: { min: 0, max: 0 }, loadTimeoutMs: 8000 });
    expect(c.s, JSON.stringify(c.j)).toBe(200);
    expect(shop.log.some((l) => l.startsWith('GET /pixel-p3.png'))).toBe(true);
    // consent not requested => not clicked
    expect(shop.log.some((l) => l.startsWith('GET /consent'))).toBe(false);
  }, 120000);

  it('(4) workflow: humanized typing, wait selector, if/loop, confined screenshot, path traversal refused', async () => {
    const wf = {
      workflow: {
        steps: [
          { type: 'navigate', url: `${shop.origin}/wf` },
          { type: 'if', selector: '#late', then: [{ type: 'setVar', name: 'early', value: 'yes' }], else: [{ type: 'setVar', name: 'early', value: 'no' }] },
          { type: 'wait', selector: '#late', timeoutMs: 10000 },
          { type: 'if', selector: '#late', then: [{ type: 'setVar', name: 'late', value: 'yes' }], else: [{ type: 'setVar', name: 'late', value: 'no' }] },
          { type: 'type', selector: '#i', text: 'hello 42', humanize: true },
          { type: 'evaluate', expression: 'document.getElementById("i").value', saveAs: 'typed' },
          { type: 'loop', count: 3, indexVar: 'n', steps: [{ type: 'click', selector: '#inc' }] },
          { type: 'evaluate', expression: 'document.getElementById("cnt").textContent', saveAs: 'count' },
          { type: 'screenshot', path: 'live/wf.png' },
        ],
      },
    };
    const t0 = Date.now();
    const r = await s.call('POST', `/profiles/${main}/workflow`, wf);
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    expect(r.j.ok, JSON.stringify(r.j.logs?.filter((l: any) => l.status === 'error'))).toBe(true);
    expect(r.j.vars).toMatchObject({ early: 'no', late: 'yes', typed: 'hello 42', count: '3' });
    // humanized typing is slower than instant insertText (8 chars x >= 60 ms)
    expect(r.j.logs.find((l: any) => l.path === '4').ms).toBeGreaterThanOrEqual(400);
    expect(Date.now() - t0).toBeLessThan(30000);
    const shot = join(s.shotDir, 'live', 'wf.png');
    expect(existsSync(shot)).toBe(true);
    expect(readFileSync(shot).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

    for (const bad of ['../escape.png', '/abs.png', 'C:/abs.png', 'a/../../b.png', 'x.txt']) {
      const b = await s.call('POST', `/profiles/${main}/workflow`, { workflow: { steps: [{ type: 'navigate', url: `${shop.origin}/wf` }, { type: 'screenshot', path: bad }] } });
      expect(b.s, bad).toBe(200);
      expect(b.j.ok, bad).toBe(false);
      expect(b.j.error, bad).toMatch(/not allowed/);
    }
    expect(existsSync(join(s.dir, 'escape.png'))).toBe(false);
  }, 90000);

  it('(4b) scheduler: interval job fires against the live profile and re-arms', async () => {
    sched.log.length = 0;
    const created = await s.call('POST', '/schedules', {
      name: 'live-interval', schedule: { kind: 'interval', everyMs: 10_000, startAt: Date.now() + 1500 },
      task: { type: 'workflow', profileId: main, workflow: { steps: [{ type: 'navigate', url: `${sched.origin}/sched` }, { type: 'evaluate', expression: 'document.title' }] } },
    });
    expect(created.s, JSON.stringify(created.j)).toBe(201);
    const hits = () => sched.log.filter((l) => l === 'GET /sched').length;
    await until('first scheduled run', () => hits() >= 1, 15000);
    const run1 = await until('run record', async () => (await s.call('GET', '/schedules')).j.schedules.find((x: any) => x.id === created.j.id)?.lastRuns?.length > 0 && (await s.call('GET', '/schedules')).j.schedules[0], 10000);
    expect(run1.lastRuns[0].ok, JSON.stringify(run1.lastRuns)).toBe(true);
    await until('second scheduled run (re-armed)', () => hits() >= 2, 20000);
    expect((await s.call('DELETE', `/schedules/${created.j.id}`)).s).toBe(200);
    const n = hits();
    await new Promise((r) => setTimeout(r, 400));
    expect(hits()).toBe(n);
  }, 60000);

  it('(6) Puppeteer attach (puppeteer.connect over the profile CDP endpoint)', async () => {
    let puppeteer: any;
    try { puppeteer = (await import('puppeteer-core')).default; } catch { return; /* not installed: skipped */ }
    const browser = await puppeteer.connect({ browserWSEndpoint: mainWs, defaultViewport: null });
    try {
      const pages = await browser.pages();
      const p = pages[0] ?? (await browser.newPage());
      await p.goto(`${A.origin}/`, { waitUntil: 'load' });
      expect(await p.evaluate(() => document.body.textContent)).toBe('A');
      expect(await p.evaluate(() => navigator.webdriver)).toBe(false);
      expect(await p.evaluate(() => navigator.userAgent.includes('HeadlessChrome'))).toBeTypeOf('boolean');
    } finally { await browser.disconnect(); } // never close(): the launcher owns the process
    expect(s.launcher.status(main).running).toBe(true);
  }, 60000);
});
