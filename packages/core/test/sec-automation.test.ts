import { describe, it, expect } from 'vitest';
import type { CdpTransport } from '../src/automation/cdp.js';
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

describe('H1 sync binding hardening', () => {
  async function rig() {
    const master = new FakePage(), follower = new FakePage();
    const sync = new Synchronizer({ master: { id: 'm', page: master }, followers: [{ id: 'f', page: follower }] });
    await sync.start();
    // 1 = our isolated world in MAIN; 2 = our world in a child frame; 3 = the page's MAIN world; 4 = a foreign isolated world in MAIN
    const ctx = (id: number, frameId: string, kind: 'ours' | 'main' | 'foreign') => master.emit('Runtime.executionContextCreated', { context: { id, name: kind === 'ours' ? sync.worldName : kind === 'foreign' ? 'other' : '', auxData: { isDefault: kind === 'main', frameId, type: kind === 'main' ? 'default' : 'isolated' } } });
    ctx(1, 'MAIN', 'ours'); ctx(2, 'CHILD', 'ours'); ctx(3, 'MAIN', 'main'); ctx(4, 'MAIN', 'foreign');
    const call = (payload: unknown, executionContextId: number | undefined, name = sync.binding) =>
      master.emit('Runtime.bindingCalled', { name, payload: typeof payload === 'string' ? payload : JSON.stringify(payload), executionContextId });
    return { master, follower, sync, call };
  }

  it('uses an unguessable per-session binding name', async () => {
    const a = await rig(), b = await rig();
    expect(a.sync.binding).not.toBe('__abxSync');
    expect(a.sync.binding).not.toBe(b.sync.binding);
    expect(a.master.calls('Runtime.addBinding')[0]!.params.name).toBe(a.sync.binding);
  });

  it('drops binding calls from sub-frames, isolated worlds, and unknown contexts', async () => {
    const { follower, sync, call } = await rig();
    call({ t: 'text', text: 'child' }, 2);
    call({ t: 'text', text: 'mainworld' }, 3);
    call({ t: 'text', text: 'foreignworld' }, 4);
    call({ t: 'text', text: 'unknown' }, 99);
    call({ t: 'text', text: 'nocontext' }, undefined);
    call({ t: 'text', text: 'wrongname' }, 1, '__abxSync');
    await tick(); await sync.idle();
    expect(follower.calls('Input.insertText')).toHaveLength(0);
    call({ t: 'text', text: 'ok' }, 1);
    await tick(); await sync.idle();
    expect(follower.calls('Input.insertText').map((c) => c.params.text)).toEqual(['ok']);
  });

  it('refuses non-http(s) navigate from the binding and from frame navigations', async () => {
    const { master, follower, sync, call } = await rig();
    for (const url of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,x', 'view-source:https://a.test']) {
      call({ t: 'navigate', url }, 1);
      master.emit('Page.frameNavigated', { frame: { id: 'MAIN', url } });
    }
    await tick(); await sync.idle();
    expect(follower.calls('Page.navigate')).toHaveLength(0);
    call({ t: 'navigate', url: 'https://ok.test/a' }, 1);
    await tick(); await sync.idle();
    expect(follower.calls('Page.navigate').map((c) => c.params.url)).toEqual(['https://ok.test/a']);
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
