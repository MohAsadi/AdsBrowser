/**
 * Second security review, finding M5: a hostile page in the MASTER profile must not be able to forge Synchronizer events.
 * Capture lives in an ISOLATED WORLD; the binding exists only there; bindingCalled is accepted only from that world.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CdpTransport } from '../src/automation/cdp.js';
import { Synchronizer, captureScript } from '../src/automation/sync.js';
import { browserBin, ev, goto, html, openPage, site, startStack, until, type PageHandle, type Site, type Stack } from './live-support.js';

class FakePage implements CdpTransport {
  sent: Array<{ method: string; params: any }> = [];
  handlers = new Map<string, Array<(p: any) => void>>();
  async send(method: string, params: any = {}): Promise<any> {
    this.sent.push({ method, params });
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    return {};
  }
  on(ev: string, h: (p: any) => void) { const a = this.handlers.get(ev) ?? []; a.push(h); this.handlers.set(ev, a); return () => { this.handlers.set(ev, (this.handlers.get(ev) ?? []).filter((x) => x !== h)); }; }
  emit(ev: string, p: any) { for (const h of [...(this.handlers.get(ev) ?? [])]) h(p); }
  calls(m: string) { return this.sent.filter((s) => s.method === m); }
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('M5 sync isolated world (unit, fake CDP)', () => {
  async function rig() {
    const master = new FakePage(), follower = new FakePage();
    const sync = new Synchronizer({ master: { id: 'm', page: master }, followers: [{ id: 'f', page: follower }] });
    await sync.start();
    const ctx = (id: number, o: { name?: string; frameId?: string; main?: boolean; type?: string }) => master.emit('Runtime.executionContextCreated', { context: { id, name: o.name ?? '', auxData: { isDefault: !!o.main, frameId: o.frameId ?? 'MAIN', type: o.type ?? (o.main ? 'default' : 'isolated') } } });
    const call = (payload: unknown, executionContextId: number | undefined, name = sync.binding) => master.emit('Runtime.bindingCalled', { name, payload: JSON.stringify(payload), executionContextId });
    return { master, follower, sync, ctx, call };
  }

  it('uses no main-world binding: addBinding is scoped to the isolated world, script is installed there', async () => {
    const { master, sync } = await rig();
    expect(master.calls('Runtime.addBinding')[0]!.params).toEqual({ name: sync.binding, executionContextName: sync.worldName });
    expect(master.calls('Page.addScriptToEvaluateOnNewDocument')[0]!.params.worldName).toBe(sync.worldName);
    expect(master.calls('Page.createIsolatedWorld')[0]!.params).toEqual({ frameId: 'MAIN', worldName: sync.worldName });
    const evals = master.calls('Runtime.evaluate');
    expect(evals).toHaveLength(1);
    expect(evals[0]!.params.contextId).toBe(7); // never evaluated in the main world (no contextId would mean main world)
    // the page-facing source never resolves builtins at event time
    const src = captureScript(sync.binding);
    expect(src).toContain('JSON.stringify.bind(JSON)');
    expect(src).not.toMatch(/\bfn\(JSON\.stringify/);
  });

  it('accepts bindingCalled only from our isolated world of the main frame', async () => {
    const { follower, sync, ctx, call } = await rig();
    ctx(1, { main: true });                                      // page's main world
    ctx(2, { name: sync.worldName, frameId: 'MAIN' });           // ours, main frame
    ctx(3, { name: sync.worldName, frameId: 'CHILD' });          // ours, sub frame
    ctx(4, { name: 'other-extension-world', frameId: 'MAIN' });  // foreign isolated world
    ctx(5, { name: sync.worldName, frameId: 'MAIN', type: 'worker' }); // right name but not isolated
    for (const id of [1, 3, 4, 5, 99, undefined]) call({ t: 'navigate', url: 'https://evil.test/' }, id as number | undefined);
    call({ t: 'text', text: 'wrongname' }, 2, '__abxSync');
    await tick(); await sync.idle();
    expect(follower.calls('Page.navigate')).toHaveLength(0);
    expect(follower.calls('Input.insertText')).toHaveLength(0);
    call({ t: 'text', text: 'ok' }, 2);
    await tick(); await sync.idle();
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['ok']);
  });

  it('context destroyed/cleared removes trust', async () => {
    const { master, follower, sync, ctx, call } = await rig();
    ctx(2, { name: sync.worldName });
    call({ t: 'text', text: 'a' }, 2);
    await tick(); await sync.idle();
    expect(follower.calls('Input.insertText')).toHaveLength(1);
    master.emit('Runtime.executionContextDestroyed', { executionContextId: 2 });
    call({ t: 'text', text: 'b' }, 2);
    ctx(3, { name: sync.worldName });
    master.emit('Runtime.executionContextsCleared', {});
    call({ t: 'text', text: 'c' }, 3);
    await tick(); await sync.idle();
    expect(follower.calls('Input.insertText')).toHaveLength(1);
  });

  it('navigate is replayed with the URL normalised through the WHATWG parser', async () => {
    const { follower, sync, ctx, call } = await rig();
    ctx(2, { name: sync.worldName });
    call({ t: 'navigate', url: 'https://EXAMPLE.test:443/a b?x=1' }, 2);
    await tick(); await sync.idle();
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
