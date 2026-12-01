/**
 * LIVE verification of the synchronizer: master + 2 follower real profiles (headless Chrome/Edge) mirror
 * click / typing / scroll / navigation on a local page; DOM state is checked inside the followers.
 * The master is driven through a SECOND CDP connection with real Input.* events, like a human would.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browserBin, ev, goto, html, openPage, site, startStack, until, type PageHandle, type Site, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

// NOTE: real windows start with different sizes (observed 1430x769 vs 2560x926 headless) and the synchronizer scales click
// coordinates by the viewport ratio, so the page uses a fluid (percentage) layout; absolute-pixel layouts mis-click on followers.
d('live: synchronizer + window tiling', () => {
  let s: Stack; let web: Site;
  let ids: string[] = []; let hs: PageHandle[] = [];

  beforeAll(async () => {
    s = await startStack();
    web = await site((req, res) => {
      const p = new URL(req.url!, 'http://x').pathname;
      html(res, `<html><head><title>${p}</title></head><body style="margin:0">
        <button id="b" style="position:absolute;left:5%;top:10%;width:20%;height:10%" onclick="c.textContent=+c.textContent+1">go</button>
        <div id="c" style="position:absolute;left:60%;top:10%">0</div>
        <input id="t" style="position:absolute;left:5%;top:30%;width:50%;height:6%">
        <div style="position:absolute;top:0;height:5000px;width:1px"></div></body></html>`);
    });
    for (let i = 0; i < 3; i++) ids.push(await s.newProfile(i === 0 ? 'master' : 'follower'));
    const infos = await Promise.all(ids.map((id) => s.start(id)));
    hs = await Promise.all(infos.map((i) => openPage(i.wsEndpoint)));
    await Promise.all(hs.map((h) => goto(h.page, web.origin + '/one')));
  }, 120000);

  afterAll(async () => {
    await s?.call('POST', '/sync/stop', {}).catch(() => undefined);
    await Promise.all(hs.map((h) => h.close().catch(() => undefined)));
    await s?.close();
    await web?.close();
  }, 60000);

  const followers = () => hs.slice(1);
  const rect = (h: PageHandle, sel: string) => ev<{ x: number; y: number }>(h.page, `(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  const mouse = async (h: PageHandle, x: number, y: number) => {
    await h.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await h.page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await h.page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const type = async (h: PageHandle, text: string) => {
    for (const ch of text) {
      await h.page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch });
      await h.page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    }
  };

  it('API starts a sync session (all profiles busy) and reports it', async () => {
    const st = await s.call('POST', '/sync/start', { master: ids[0], followers: ids.slice(1) });
    expect(st.s, JSON.stringify(st.j)).toBe(200);
    expect((await s.call('GET', '/sync')).j).toMatchObject({ running: true, master: ids[0] });
    // robot against a synced profile must be refused while syncing
    expect((await s.call('POST', `/profiles/${ids[1]}/robot`, { sites: [web.origin + '/'] })).s).toBe(409);
  }, 30000);

  it('mirrors click, typing, scroll and navigation (verified in follower DOMs)', async () => {
    const [master, f1, f2] = hs as [PageHandle, PageHandle, PageHandle];

    // click: master button -> counter increments in EVERY window
    const b = await rect(master, '#b');
    await mouse(master, b.x, b.y);
    for (const h of hs) await until('click counter', async () => (await ev(h.page, 'c.textContent')) === '1');

    // typing: click the input (focus is mirrored by the click), then real key events
    const t = await rect(master, '#t');
    await mouse(master, t.x, t.y);
    for (const h of hs) await until('input focused', () => ev(h.page, 'document.activeElement && document.activeElement.id === "t"'));
    await type(master, 'sync ok 42');
    for (const h of hs) await until('typed text', async () => (await ev(h.page, 't.value')) === 'sync ok 42');

    // scroll
    await ev(master.page, 'window.scrollTo(0, 777)');
    for (const h of [f1, f2]) await until('follower scrolled', async () => Math.abs((await ev<number>(h.page, 'scrollY')) - 777) < 1); // fractional at DPR 1.25 (real Chrome snaps scroll to physical px)

    // navigation, then capture must keep working on the NEW page (script re-injected on new document)
    await master.page.send('Page.navigate', { url: web.origin + '/two' });
    for (const h of [f1, f2]) await until('follower navigated', async () => (await ev(h.page, 'location.pathname + "|" + document.readyState')) === '/two|complete');
    await until('master on /two', async () => (await ev(master.page, 'document.readyState')) === 'complete');
    const b2 = await rect(master, '#b');
    await mouse(master, b2.x, b2.y);
    for (const h of hs) await until('click after navigation', async () => (await ev(h.page, 'c.textContent')) === '1');
  }, 60000);

  it('stop: master input no longer reaches followers', async () => {
    const stopped = await s.call('POST', '/sync/stop', {});
    expect(stopped.j).toEqual({ ok: true, wasRunning: true });
    const [master, f1] = hs as [PageHandle, PageHandle, PageHandle];
    const b = await rect(master, '#b');
    await mouse(master, b.x, b.y);
    await until('master counter 2', async () => (await ev(master.page, 'c.textContent')) === '2');
    // negative check: give the (non-existent) mirror a moment, then the follower must be unchanged
    await new Promise((r) => setTimeout(r, 400));
    expect(await ev(f1.page, 'c.textContent')).toBe('1');
    expect((await s.call('POST', `/profiles/${ids[1]}/workflow`, { workflow: { steps: [{ type: 'evaluate', expression: '1+1', saveAs: 'x' }] } })).s).toBe(200); // lease released
  }, 30000);

  it('window tiling via Browser.setWindowBounds (API /layout/tile) applies real bounds', async () => {
    const r = await s.call('POST', '/layout/tile', { profileIds: ids, screen: { width: 1200, height: 800 }, mode: 'grid' });
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    expect(r.j.rects).toHaveLength(3);
    if (r.j.applied !== 3) { console.warn('[live-sync] tiling not applied in headless:', JSON.stringify(r.j)); return; }
    // read the real window bounds back through an independent connection
    for (const [i, h] of hs.entries()) {
      const { windowId } = await h.client.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId: h.page.targetId });
      const { bounds } = await h.client.send<{ bounds: { width: number; height: number } }>('Browser.getWindowBounds', { windowId });
      const want = r.j.rects[i];
      expect(Math.abs(bounds.width - want.width)).toBeLessThanOrEqual(16);
      expect(Math.abs(bounds.height - want.height)).toBeLessThanOrEqual(16);
    }
  }, 30000);
});

// Runtime.enable leak: a page can detect it by passing an Error with a getter on `stack` to console.debug (the DevTools console
// serialiser reads .stack only while the Runtime domain is enabled). The poll-based Synchronizer must never turn it on.
d('live: synchronizer leaves no Runtime.enable footprint', () => {
  let s: Stack; let web: Site;
  const ids: string[] = []; let hs: PageHandle[] = [];
  const PROBE = `<html><body style="margin:0"><button id="b" style="position:absolute;left:5%;top:10%;width:20%;height:10%" onclick="c.textContent=+c.textContent+1">go</button>
    <div id="c" style="position:absolute;left:60%;top:10%">0</div>
    <script>window.__leak = () => { let n = 0; const e = new Error('probe'); Object.defineProperty(e, 'stack', { get() { n++; return ''; } }); console.debug(e); return n; };</script></body></html>`;

  beforeAll(async () => {
    s = await startStack();
    web = await site((_req, res) => html(res, PROBE));
    for (let i = 0; i < 2; i++) ids.push(await s.newProfile(i === 0 ? 'lmaster' : 'lfollower'));
    const infos = await Promise.all(ids.map((id) => s.start(id)));
    hs = await Promise.all(infos.map((i) => openPage(i.wsEndpoint)));
    await Promise.all(hs.map((h) => goto(h.page, web.origin + '/one')));
  }, 120000);
  afterAll(async () => {
    await Promise.all(hs.map((h) => h.close().catch(() => undefined)));
    await s?.close(); await web?.close();
  }, 60000);

  const rect = (h: PageHandle, sel: string) => ev<{ x: number; y: number }>(h.page, `(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  const mouse = async (h: PageHandle, x: number, y: number) => {
    await h.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await h.page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await h.page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };

  it('with sync running on the master, the probe does not fire; Runtime.enable is never sent; input + navigation still mirror', async () => {
    const [master, follower] = hs as [PageHandle, PageHandle];
    const sent: string[] = [];
    const spy = { send: (m: string, p?: any) => { sent.push(m); return master.page.send(m, p); }, on: master.page.on.bind(master.page) } as unknown as typeof master.page;
    const { Synchronizer } = await import('../src/automation/sync.js');
    const sync = new Synchronizer({ master: { id: 'm', page: spy }, followers: [{ id: 'f', page: follower.page }], pollIntervalMs: 60 });
    await sync.start();
    try {
      // Positive control: the probe IS sensitive on this browser when Runtime.enable is on (separate window/session = the follower).
      const baseline = await ev<number>(follower.page, 'window.__leak()');
      await follower.page.send('Runtime.enable');
      const controlHits = await ev<number>(follower.page, 'window.__leak()');
      await follower.page.send('Runtime.disable');
      const probeSensitive = controlHits > 0;
      expect(baseline).toBe(0);
      if (!probeSensitive) console.warn('[live-sync] Runtime.enable probe is INSENSITIVE on this browser build; relying on the CDP-traffic spy assertion');

      // Master with sync running: probe silent, twice, including after a navigation (new world) and real input.
      expect(await ev<number>(master.page, 'window.__leak()')).toBe(0);
      const b = await rect(master, '#b');
      await mouse(master, b.x, b.y);
      await until('click mirrored', async () => (await ev(follower.page, 'c.textContent')) === '1');
      await master.page.send('Page.navigate', { url: web.origin + '/two' });
      await until('follower navigated', async () => (await ev(follower.page, 'location.pathname + "|" + document.readyState')) === '/two|complete');
      await until('master loaded', async () => (await ev(master.page, 'location.pathname + "|" + document.readyState')) === '/two|complete');
      await new Promise((r) => setTimeout(r, 400)); // world re-created after navigation
      const b2 = await rect(master, '#b');
      await mouse(master, b2.x, b2.y);
      await until('click after navigation mirrored (world re-created)', async () => (await ev(follower.page, 'c.textContent')) === '1');
      expect(await ev<number>(master.page, 'window.__leak()')).toBe(0);
      if (probeSensitive) expect(controlHits).toBeGreaterThan(0);

      // Traffic spy (always asserted, independent of the probe's sensitivity).
      for (const m of ['Runtime.enable', 'Console.enable', 'Debugger.enable', 'Log.enable', 'Runtime.addBinding']) expect(sent.includes(m), m).toBe(false);
      expect(sent).toContain('Page.createIsolatedWorld');
    } finally { await sync.stop(); }
  }, 60000);
});
