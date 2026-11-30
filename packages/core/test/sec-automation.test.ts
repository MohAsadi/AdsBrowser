import { describe, it, expect } from 'vitest';
import type { CdpTransport } from '../src/automation/cdp.js';
import { WorldPage, wait } from './sync-fake.js';
import { Synchronizer, parseSyncEvent, isSafeNavUrl } from '../src/automation/sync.js';
import { runWorkflow, renderTemplate, type Workflow } from '../src/automation/workflow.js';
import { runCookieRobot } from '../src/automation/robot.js';
import { validateProfileData } from '../src/api/validate.js';
import { HttpError } from '../src/api/http.js';

class FakePage implements CdpTransport {
  sent: Array<{ method: string; params: any }> = [];
  handlers = new Map<string, Array<(p: any) => void>>();
  results = new Map<string, (p: any) => any>();
  async send(method: string, params: any = {}): Promise<any> {
    this.sent.push({ method, params });
    const h = this.results.get(method);
    if (h) return h(params);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'MAIN' } } };
    if (method === 'Page.navigate') queueMicrotask(() => this.emit('Page.loadEventFired', {}));
    return {};
  }
  on(ev: string, h: (p: any) => void) {
    const a = this.handlers.get(ev) ?? []; a.push(h); this.handlers.set(ev, a);
    return () => { this.handlers.set(ev, (this.handlers.get(ev) ?? []).filter((x) => x !== h)); };
  }
  emit(ev: string, p: any) { for (const h of [...(this.handlers.get(ev) ?? [])]) h(p); }
  calls(m: string) { return this.sent.filter((s) => s.method === m); }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('H1 sync capture hardening (isolated-world poll, no binding)', () => {
  async function rig() {
    const master = new WorldPage(), follower = new FakePage();
    const sync = new Synchronizer({ master: { id: 'm', page: master }, followers: [{ id: 'f', page: follower }], pollIntervalMs: 5 });
    await sync.start();
    // `call` = an event captured by the in-world listeners, delivered by the next poll
    const call = async (payload: unknown) => { master.pending.push(payload); await wait(40); await sync.idle(); };
    return { master, follower, sync, call };
  }

  it('uses an unguessable per-session hook/world name and no binding', async () => {
    const a = await rig(), b = await rig();
    expect(a.sync.hook).not.toBe(b.sync.hook);
    expect(a.sync.worldName).not.toBe(b.sync.worldName);
    expect(a.master.calls('Runtime.addBinding')).toHaveLength(0);
    expect(a.master.calls('Page.createIsolatedWorld')[0]!.params).toEqual({ frameId: 'MAIN', worldName: a.sync.worldName, grantUniveralAccess: false });
  });

  it('ignores binding calls / console events / context events entirely (no channel other than our drained world)', async () => {
    const { master, follower, sync } = await rig();
    master.emit('Runtime.bindingCalled', { name: sync.hook, payload: JSON.stringify({ t: 'text', text: 'forged' }), executionContextId: 1 });
    master.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: JSON.stringify({ t: 'text', text: 'forged' }) }] });
    master.emit('Runtime.executionContextCreated', { context: { id: 1, name: sync.worldName, auxData: { isDefault: false, type: 'isolated', frameId: 'MAIN' } } });
    await wait(40); await sync.idle();
    expect(follower.calls('Input.insertText')).toHaveLength(0);
    expect(master.handlers.has('Runtime.bindingCalled')).toBe(false);
  });

  it('only evaluates in the context id it created (never the main world) and drops malformed drains', async () => {
    const { master, follower, sync, call } = await rig();
    for (const c of master.calls('Runtime.evaluate')) expect(c.params.contextId).toBe(master.validCtx);
    master.rawDrain = 'not json'; await wait(30);
    master.rawDrain = JSON.stringify({ t: 'text', text: 'notarray' }); await wait(30);
    master.rawDrain = JSON.stringify(['x'.repeat(300_000)]); await wait(30);
    await call({ t: 'text', text: 'wrongschema', evil: 1, extra: true } as unknown);
    await call({ t: 'evil' });
    await sync.idle();
    // schema-valid payload with unknown extra keys is cleaned, the rest dropped
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['wrongschema']);
    await call({ t: 'text', text: 'ok' });
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['wrongschema', 'ok']);
    for (const c of master.calls('Runtime.evaluate')) expect(typeof c.params.contextId).toBe('number');
  });

  it('stale context after navigation: world is re-created and capture keeps working', async () => {
    const { master, follower, sync, call } = await rig();
    expect(master.calls('Page.createIsolatedWorld')).toHaveLength(1);
    master.validCtx = 999;                       // old context vanished (cross-process navigation) without frameNavigated
    await wait(40);
    expect(master.calls('Page.createIsolatedWorld').length).toBeGreaterThanOrEqual(2);
    await call({ t: 'text', text: 'after-stale' });
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['after-stale']);
    const n = master.calls('Page.createIsolatedWorld').length;
    master.emit('Page.frameNavigated', { frame: { id: 'MAIN', url: 'https://ok.test/n' } });  // main-frame navigation re-creates immediately
    await wait(20);
    expect(master.calls('Page.createIsolatedWorld').length).toBe(n + 1);
    await call({ t: 'text', text: 'after-nav' });
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['after-stale', 'after-nav']);
    void sync;
  });

  it('refuses non-http(s) navigate from the drain and from frame navigations', async () => {
    const { master, follower, sync, call } = await rig();
    for (const url of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,x', 'view-source:https://a.test']) {
      await call({ t: 'navigate', url });
      master.emit('Page.frameNavigated', { frame: { id: 'MAIN', url } });
    }
    await wait(30); await sync.idle();
    expect(follower.calls('Page.navigate')).toHaveLength(0);
    await call({ t: 'navigate', url: 'https://ok.test/a' });
    expect(follower.calls('Page.navigate').map((c) => c.params.url)).toEqual(['https://ok.test/a']);
  });

  it('never sends Runtime.enable / Console.enable / Debugger.enable / Log.enable / addBinding', async () => {
    const { master, sync, call } = await rig();
    await call({ t: 'text', text: 'x' });
    await sync.stop();
    const methods = new Set(master.sent.map((s) => s.method));
    for (const m of ['Runtime.enable', 'Console.enable', 'Debugger.enable', 'Log.enable', 'Runtime.addBinding', 'Page.addScriptToEvaluateOnNewDocument']) expect(methods.has(m), m).toBe(false);
  });

  it('strict schema: allow-list, bounds, text cap', () => {
    expect(parseSyncEvent({ t: 'evil' })).toBeNull();
    expect(parseSyncEvent({ t: 'click', x: 'a', y: 1 })).toBeNull();
    expect(parseSyncEvent({ t: 'click', x: 1e9, y: 1 })).toBeNull();
    expect(parseSyncEvent({ t: 'click', x: 1, y: 1, button: 7 })).toBeNull();
    expect(parseSyncEvent({ t: 'text', text: 'x'.repeat(1001) })).toBeNull();
    expect(parseSyncEvent({ t: 'key', key: 'F13' })).toBeNull();
    expect(parseSyncEvent({ t: 'key', key: 'Enter', code: 'En ter' })).toBeNull();
    expect(parseSyncEvent({ t: 'scroll', x: -1, y: 0 })).toBeNull();
    expect(parseSyncEvent({ t: 'click', x: 5, y: 6, extra: 1 })).toEqual({ t: 'click', x: 5, y: 6 });
    expect(isSafeNavUrl('about:blank')).toBe(true);
    expect(isSafeNavUrl('file:///x')).toBe(false);
  });

  it('clicks resolve the target element in the follower (robust to window size), falling back to coordinates', async () => {
    const { follower, sync } = await rig();
    follower.results.set('Page.getLayoutMetrics', () => ({ cssVisualViewport: { clientWidth: 500, clientHeight: 400 } }));
    follower.results.set('Runtime.evaluate', (p) => {
      expect(p.expression).toContain('document.querySelector("html > body:nth-of-type(1) > div:nth-of-type(2)")');
      return { result: { value: { x: 321, y: 222 } } };
    });
    await sync.replay({ t: 'click', x: 1000, y: 400, vw: 1000, vh: 800, sel: 'html > body:nth-of-type(1) > div:nth-of-type(2)', ox: 50, oy: 25 });
    expect(follower.calls('Input.dispatchMouseEvent')[1]!.params).toMatchObject({ x: 321, y: 222 });
    follower.sent.length = 0;
    follower.results.set('Runtime.evaluate', () => ({ result: { value: null } }));
    await sync.replay({ t: 'click', x: 1000, y: 400, vw: 1000, vh: 800, sel: 'html > div:nth-of-type(9)', ox: 50, oy: 25 });
    expect(follower.calls('Input.dispatchMouseEvent')[1]!.params).toMatchObject({ x: 500, y: 200 });
  });
});

describe('H2 workflow URL scheme enforcement on rendered URLs', () => {
  for (const url of ['file:///C:/Windows/win.ini', 'chrome://version', 'view-source:https://a.test', 'data:text/html,hi', 'javascript:alert(1)', ' javascript:alert(1)']) {
    it(`blocks {{u}} = ${url}`, async () => {
      const page = new FakePage();
      const r = await runWorkflow(page, { steps: [{ type: 'navigate', url: '{{u}}' }] }, { vars: { u: url } });
      expect(r.ok).toBe(false);
      expect(page.calls('Page.navigate')).toHaveLength(0);
    });
  }
  it('allows http(s) and about:blank vars', async () => {
    const page = new FakePage();
    const r = await runWorkflow(page, { steps: [{ type: 'navigate', url: '{{u}}' }, { type: 'navigate', url: 'about:blank' }] }, { vars: { u: 'https://ok.test/' } });
    expect(r.ok).toBe(true);
    expect(page.calls('Page.navigate')).toHaveLength(2);
  });
  it('robot refuses file: sites', async () => {
    const page = new FakePage();
    const rep = await runCookieRobot(page, { sites: ['file:///C:/Windows/win.ini'], sleep: async () => undefined, scroll: false, dwellMs: { min: 0, max: 0 } });
    expect(rep.failed).toBe(1);
    expect(page.calls('Page.navigate')).toHaveLength(0);
  });
});

describe('H3 loop bounds', () => {
  const loop = (count: unknown, steps: any[] = []): Workflow => ({ steps: [{ type: 'loop', count: count as any, steps }] });
  it('rejects huge resolved counts', async () => {
    for (const c of ['{{n}}', '1e15', '1001']) {
      const r = await runWorkflow(new FakePage(), loop(c === '{{n}}' ? c : c), { vars: { n: '1e15' } });
      expect(r.ok, c).toBe(false);
    }
  });
  it('nested loops may not multiply past the cap', async () => {
    const r = await runWorkflow(new FakePage(), loop(100, [{ type: 'loop', count: 100, steps: [] }]));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/too large/);
  });
  it('empty-body loops count toward maxSteps', async () => {
    const r = await runWorkflow(new FakePage(), loop(1000), { maxSteps: 50 });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/maxSteps/);
  });
  it('honours the abort signal inside an empty-body loop and yields to the event loop', async () => {
    const ac = new AbortController();
    let timerRan = false;
    setTimeout(() => { timerRan = true; ac.abort(); }, 0);
    const r = await runWorkflow(new FakePage(), loop(1000), { signal: ac.signal });
    expect(timerRan).toBe(true);
    expect(r.aborted).toBe(true);
  });
});

describe('L16 renderTemplate own properties only', () => {
  it('does not render inherited names', () => {
    for (const n of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) expect(() => renderTemplate(`{{${n}}}`, {})).toThrow(/Undefined variable/);
    expect(renderTemplate('{{a}}', { a: 'x' })).toBe('x');
  });
});

describe('L10 screenshot cap', () => {
  it('limits screenshots per run and size', async () => {
    const page = new FakePage();
    page.results.set('Page.captureScreenshot', () => ({ data: 'AAAA' }));
    let writes = 0;
    const w: Workflow = { steps: [{ type: 'loop', count: 30, steps: [{ type: 'screenshot', path: 's{{i}}.png' }] }] };
    const r = await runWorkflow(page, w, { writeFile: async () => { writes++; } });
    expect(r.ok).toBe(false);
    expect(writes).toBe(20);
    page.results.set('Page.captureScreenshot', () => ({ data: 'A'.repeat(400) }));
    const r2 = await runWorkflow(page, { steps: [{ type: 'screenshot', path: 'a.png' }] }, { writeFile: async () => { writes++; }, maxScreenshotBytes: 100 });
    expect(r2.error).toMatch(/too large/);
  });
});

describe('L2 checkFingerprint whitelist', () => {
  const run = (fp: any) => () => validateProfileData({ name: 'n', fingerprint: fp }, false);
  it('drops/rejects unknown and forbidden keys and bad types', () => {
    expect(() => run(JSON.parse('{"seed":1,"os":"linux","__proto__":{"x":1}}'))()).toThrow(HttpError);
    expect(run({ seed: 1, os: 'linux', constructor: 1 })).toThrow(HttpError);
    expect(run({ seed: 1, os: 'linux', evil: 'x' })).toThrow(HttpError);
    expect(run({ seed: 1, os: 'linux', screen: { width: 'a', height: 1 } })).toThrow(HttpError);
    expect(run({ seed: 1, os: 'linux', webrtc: 'bogus' })).toThrow(HttpError);
    const ok = validateProfileData({ name: 'n', fingerprint: { seed: 1, os: 'linux', timezone: 'UTC', screen: { width: 800, height: 600 } } }, false) as any;
    expect(ok.fingerprint).toEqual({ seed: 1, os: 'linux', timezone: 'UTC', screen: { width: 800, height: 600 } });
  });
});
