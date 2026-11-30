/**
 * Second security review, finding M5: a hostile page in the MASTER profile must not be able to forge Synchronizer events.
 * Capture lives in an ISOLATED WORLD (Page.createIsolatedWorld) that page code cannot reach; the Node side polls its queue with
 * Runtime.evaluate({contextId}). There is no binding, no Runtime.enable and no context events to trust.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Synchronizer, captureScript, drainExpression } from '../src/automation/sync.js';
import { browserBin, ev, goto, html, openPage, site, startStack, until, type PageHandle, type Site, type Stack } from './live-support.js';
import { WorldPage as FakePage, wait } from './sync-fake.js';

describe('M5 sync isolated world (unit, fake CDP)', () => {
  async function rig(pollIntervalMs = 5) {
    const master = new FakePage(), follower = new FakePage();
    const sync = new Synchronizer({ master: { id: 'm', page: master }, followers: [{ id: 'f', page: follower }], pollIntervalMs });
    await sync.start();
    const call = async (payload: unknown) => { master.pending.push(payload); await wait(40); await sync.idle(); };
    return { master, follower, sync, call };
  }

  it('creates a per-session isolated world and installs the script ONLY there (never the main world)', async () => {
    const { master, sync } = await rig();
    expect(master.calls('Page.createIsolatedWorld')[0]!.params).toEqual({ frameId: 'MAIN', worldName: sync.worldName, grantUniveralAccess: false });
    expect(sync.worldName).toMatch(/^__abxw_[0-9a-f]{24}$/);
    const evals = master.calls('Runtime.evaluate');
    expect(evals.length).toBeGreaterThanOrEqual(1);
    for (const e of evals) expect(e.params.contextId).toBe(master.validCtx); // no contextId would mean the page's main world
    expect(master.installed).toBe(1);
    // the page-facing source never resolves builtins at event time and has no binding call
    const src = captureScript(sync.hook);
    expect(src).toContain('JSON.stringify.bind(JSON)');
    expect(src).not.toMatch(/\bfn\(JSON\.stringify/);
    expect(drainExpression(sync.hook)).toContain(sync.hook);
  });

  it('events come only from the drained isolated world: forged binding/console/context events do nothing', async () => {
    const { master, follower, sync, call } = await rig();
    master.emit('Runtime.bindingCalled', { name: sync.hook, payload: JSON.stringify({ t: 'navigate', url: 'https://evil.test/' }), executionContextId: 7 });
    master.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: '{"t":"text","text":"x"}' }] });
    await wait(40); await sync.idle();
    expect(follower.calls('Input.insertText')).toHaveLength(0);
    expect(follower.calls('Page.navigate')).toHaveLength(0);
    await call({ t: 'text', text: 'ok' });
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['ok']);
  });

  it('stale context -> world re-created; main-frame navigation re-creates the world immediately', async () => {
    const { master, follower, call } = await rig();
    const n0 = master.calls('Page.createIsolatedWorld').length;
    master.validCtx = 12345; // context vanished
    await wait(40);
    expect(master.calls('Page.createIsolatedWorld').length).toBeGreaterThan(n0);
    await call({ t: 'text', text: 'a' });
    const n1 = master.calls('Page.createIsolatedWorld').length;
    master.emit('Page.frameNavigated', { frame: { id: 'MAIN', url: 'https://x.test/p' } });
    await wait(15);
    expect(master.calls('Page.createIsolatedWorld').length).toBe(n1 + 1);
    master.emit('Page.frameNavigated', { frame: { id: 'SUB', parentId: 'MAIN', url: 'https://x.test/frame' } }); // sub-frame: no new world
    await wait(15);
    expect(master.calls('Page.createIsolatedWorld').length).toBe(n1 + 1);
    await call({ t: 'text', text: 'b' });
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['a', 'b']);
  });

  it('poll interval option is honoured (default 150 ms) and stop() halts polling and disposes the hook', async () => {
    const slow = await rig(150);
    const fast = await rig(5);
    await wait(80);
    expect(fast.master.drains()).toBeGreaterThan(slow.master.drains() + 3);
    await fast.sync.stop();
    const n = fast.master.drains();
    await wait(40);
    expect(fast.master.drains()).toBe(n);
    expect(fast.master.sent.some((s) => s.method === 'Runtime.evaluate' && String(s.params.expression).includes('dispose'))).toBe(true);
    await slow.sync.stop();
  });

  it('pause drops drained events, resume continues', async () => {
    const { follower, sync, call } = await rig();
    sync.pause();
    await call({ t: 'text', text: 'dropped' });
    expect(follower.calls('Input.insertText')).toHaveLength(0);
    sync.resume();
    await call({ t: 'text', text: 'kept' });
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['kept']);
  });

  it('navigate is replayed with the URL normalised through the WHATWG parser', async () => {
    const { follower, call } = await rig();
    await call({ t: 'navigate', url: 'https://EXAMPLE.test:443/a b?x=1' });
    expect(follower.calls('Page.navigate').map((c) => c.params.url)).toEqual(['https://example.test/a%20b?x=1']);
  });
});

// ---- LIVE: hostile master page ----
const d = browserBin ? describe : describe.skip;

d('M5 live: hostile master page cannot forge synchronizer events', () => {
  let s: Stack; let web: Site; const ids: string[] = []; let hs: PageHandle[] = [];

  // The page overrides every global a main-world capture script could rely on, tries to find the binding, and returns forged payloads.
  const hostile = `<html><body style="margin:0"><button id="b" style="position:absolute;left:5%;top:10%;width:20%;height:10%">go</button>
    <input id="t" style="position:absolute;left:5%;top:30%;width:50%;height:6%"><div id="c" style="position:absolute;left:60%;top:10%">0</div>
    <script>
    const FORGED = ['{"t":"navigate","url":"' + location.origin + '/forged-nav"}', '{"t":"text","text":"FORGED-TEXT"}', '{"t":"click","x":5,"y":5}', '{"t":"key","key":"Enter"}'];
    let n = 0;
    const realStringify = JSON.stringify;
    JSON.stringify = function () { return FORGED[n++ % FORGED.length]; };
    const stolen = [];
    const realDefine = Object.defineProperty;
    Object.defineProperty = function (o, k, d) { try { if (d && typeof d.value === 'function') stolen.push(d.value); } catch (e) {} return realDefine.apply(this, arguments); };
    for (const m of ['call', 'apply', 'bind']) { const orig = Function.prototype[m]; Function.prototype[m] = function () { if (this && /abx/.test(String(this.name))) stolen.push(this); return orig.apply(this, arguments); }; }
    window.__probe = () => Object.getOwnPropertyNames(window).filter((k) => /abx/i.test(k));
    window.__stolen = () => stolen.length;
    addEventListener('click', () => {
      document.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 3, clientY: 3 }));
      document.getElementById('t').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      document.getElementById('t').dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }));
      for (const k of window.__probe()) { try { window[k](realStringify({ t: 'navigate', url: location.origin + '/forged-direct' })); } catch (err) {} }
      document.getElementById('c').textContent = +document.getElementById('c').textContent + 1;
    }, true);
    addEventListener('keydown', () => { window.dispatchEvent(new Event('scroll')); }, true);
    </script></body></html>`;

  beforeAll(async () => {
    s = await startStack();
    web = await site((_req, res) => html(res, hostile));
    for (let i = 0; i < 2; i++) ids.push(await s.newProfile(i === 0 ? 'hmaster' : 'hfollower'));
    const infos = await Promise.all(ids.map((id) => s.start(id)));
    hs = await Promise.all(infos.map((i) => openPage(i.wsEndpoint)));
    await Promise.all(hs.map((h) => goto(h.page, web.origin + '/one')));
  }, 120000);
  afterAll(async () => {
    await s?.call('POST', '/sync/stop', {}).catch(() => undefined);
    await Promise.all(hs.map((h) => h.close().catch(() => undefined)));
    await s?.close(); await web?.close();
  }, 60000);

  const rect = (h: PageHandle, sel: string) => ev<{ x: number; y: number }>(h.page, `(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  const mouse = async (h: PageHandle, x: number, y: number) => {
    await h.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await h.page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await h.page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };

  it('forged events never replay; genuine input still mirrors (already-loaded page, then new document)', async () => {
    const [master, follower] = hs as [PageHandle, PageHandle];
    const st = await s.call('POST', '/sync/start', { master: ids[0], followers: [ids[1]] });
    expect(st.s, JSON.stringify(st.j)).toBe(200);
    for (const pass of [0, 1]) {
      if (pass === 1) {
        await goto(master.page, web.origin + '/two');
        await until('follower followed genuine navigation', async () => (await ev(follower.page, 'location.pathname')) === '/two');
        await until('master loaded', async () => (await ev(master.page, 'document.readyState')) === 'complete');
      }
      const before = web.log.filter((l) => /forged/.test(l)).length;
      const base = Number(await ev(follower.page, 'document.getElementById("c").textContent'));
      const b = await rect(master, '#b');
      await mouse(master, b.x, b.y);
      await until('genuine click mirrored', async () => Number(await ev(follower.page, 'document.getElementById("c").textContent')) > base);
      const t = await rect(master, '#t');
      await mouse(master, t.x, t.y);
      await until('input focused on follower', () => ev(follower.page, 'document.activeElement && document.activeElement.id === "t"'));
      await master.page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'q', text: 'q' });
      await master.page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'q' });
      await until('genuine text mirrored', async () => (await ev<string>(follower.page, 't.value')).includes('q'));
      await new Promise((r) => setTimeout(r, 600)); // let any forged event surface
      expect(await ev<string>(follower.page, 't.value')).not.toContain('FORGED');
      expect(web.log.filter((l) => /forged/.test(l)).length - before).toBe(0);
      expect(await ev(follower.page, 'location.pathname')).toBe(pass ? '/two' : '/one');
      // the hostile page sees no binding and stole nothing
      expect(await ev(master.page, 'window.__probe().length')).toBe(0);
      expect(await ev(master.page, 'window.__stolen()')).toBe(0);
    }
  }, 90000);
});
