import { describe, expect, it } from 'vitest';
import { runWorkflow, validateWorkflow, lintSteps, stepCatalog, STEP_SPECS, redactUrl, type CdpTransport, type TabHost, type Workflow } from '../src/automation/index.js';
import { WORKFLOW_TEMPLATES } from '../src/automation/catalog.js';
import { validateWorkflowInput } from '../src/api/validate.js';

/** In-memory CDP page: records every command, answers from `on`, emits Page.loadEventFired after navigations/reloads. */
class FakePage implements CdpTransport {
  sent: Array<{ method: string; params: any }> = [];
  handlers = new Map<string, Array<(p: any) => void>>();
  answers = new Map<string, (params: any) => any>();
  evals: string[] = [];
  evalResult: (expr: string) => any = () => undefined;
  constructor(public name = 'main') {}
  async send(method: string, params: any = {}): Promise<any> {
    this.sent.push({ method, params });
    const a = this.answers.get(method);
    if (a) { const r = a(params); this.maybeLoad(method); return r; }
    if (method === 'Runtime.evaluate') { this.evals.push(params.expression); return { result: { value: this.evalResult(params.expression) } }; }
    this.maybeLoad(method);
    return {};
  }
  private maybeLoad(method: string) {
    if (['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry'].includes(method)) setImmediate(() => this.emit('Page.loadEventFired', {}));
  }
  on(ev: string, h: (p: any) => void) { const a = this.handlers.get(ev) ?? []; a.push(h); this.handlers.set(ev, a); return () => { this.handlers.set(ev, (this.handlers.get(ev) ?? []).filter((x) => x !== h)); }; }
  emit(ev: string, p: any) { for (const h of [...(this.handlers.get(ev) ?? [])]) h(p); }
  calls(m: string) { return this.sent.filter((s) => s.method === m); }
}

const instant = async () => undefined;
const run = (page: FakePage, steps: Workflow['steps'], o: Parameters<typeof runWorkflow>[2] = {}) => runWorkflow(page, { steps }, { sleep: instant, loadTimeoutMs: 200, pollMs: 1, ...o });

describe('step schema', () => {
  it('has a spec for every step type, unique types, and the catalog is JSON-safe', () => {
    expect(new Set(STEP_SPECS.map((s) => s.type)).size).toBe(STEP_SPECS.length);
    for (const t of ['pressKey', 'selectOption', 'hover', 'goBack', 'goForward', 'reload', 'waitLoad', 'waitUrl', 'openTab', 'switchTab', 'closeTab', 'extract', 'randomDelay', 'elementScreenshot', 'setCookie', 'clearCookies']) {
      expect(STEP_SPECS.some((s) => s.type === t), t).toBe(true);
    }
    expect(JSON.parse(JSON.stringify(stepCatalog())).steps.length).toBe(STEP_SPECS.length);
    expect(STEP_SPECS.find((s) => s.type === 'evaluate')!.advanced).toBe(true);
  });

  it('lint reports step-level {path,message} errors, nested paths included', () => {
    const errs = lintSteps([
      { type: 'navigate', url: 'file:///etc/passwd' },
      { type: 'click' },
      { type: 'loop', count: 2, steps: [{ type: 'bogus' }] },
      { type: 'if', selector: '#a', then: [{ type: 'type', selector: '#x' }], else: [{ type: 'wait' }] },
      { type: 'pressKey', key: 'F13' },
      { type: 'randomDelay', minMs: 10, maxMs: 5 },
      { type: 'extract', selector: 'p', saveAs: '1bad' },
      { type: 'setCookie', name: 'a b', value: 'v' },
      { type: 'click', selector: '#ok', evil: 1 },
    ]);
    const by = Object.fromEntries(errs.map((e) => [e.path, e.message]));
    expect(by['0']).toMatch(/http\(s\)/);
    expect(by['1']).toMatch(/missing "selector"/);
    expect(by['2.0']).toMatch(/unknown step type/);
    expect(by['3.then.0']).toMatch(/missing "text"/);
    expect(by['3.else.0']).toMatch(/needs "ms" or "selector"/);
    expect(by['4']).toMatch(/unsupported key/);
    expect(by['5']).toMatch(/minMs/);
    expect(by['6']).toMatch(/identifier/);
    expect(by['7']).toMatch(/cookie name/);
    expect(by['8']).toMatch(/unknown field/);
    expect(lintSteps([{ type: 'click', selector: '#a' }])).toEqual([]);
    expect(lintSteps('nope')[0]!.message).toMatch(/must be an array/);
  });

  it('API validation uses the same table (new types accepted, limits and nesting enforced)', () => {
    expect(() => validateWorkflowInput({ workflow: { steps: [{ type: 'hover', selector: '#a' }, { type: 'openTab', url: 'https://a.example' }] } })).not.toThrow();
    expect(() => validateWorkflowInput({ workflow: { steps: [{ type: 'openTab', url: 'chrome://settings' }] } })).toThrow(/http\(s\)/);
    expect(() => validateWorkflowInput({ workflow: { steps: [{ type: 'hover' }] } })).toThrow(/steps\[0\]: hover: missing "selector"/);
    expect(() => validateWorkflowInput({ workflow: { steps: Array(501).fill({ type: 'reload' }) } })).toThrow(/more than 500/);
    let deep: any = [{ type: 'reload' }];
    for (let i = 0; i < 8; i++) deep = [{ type: 'loop', count: 1, steps: deep }];
    expect(() => validateWorkflowInput({ workflow: { steps: deep } })).toThrow(/nested too deeply/);
    expect(() => validateWorkflow({ steps: [{ type: 'bogus' }] })).toThrow(/unknown step type/);
  });

  it('every ready-made template validates', () => {
    expect(WORKFLOW_TEMPLATES.length).toBeGreaterThanOrEqual(4);
    for (const t of WORKFLOW_TEMPLATES) expect(() => validateWorkflowInput({ workflow: t.workflow as never }), t.id).not.toThrow();
  });
});

describe('runner: new steps', () => {
  it('pressKey dispatches key events (named + char) and rejects unsupported keys', async () => {
    const p = new FakePage();
    p.evalResult = () => true;
    const r = await run(p, [{ type: 'pressKey', key: 'Enter', selector: '#q' }, { type: 'pressKey', key: 'a' }, { type: 'pressKey', key: 'Tab' }]);
    expect(r.ok, r.error).toBe(true);
    const keys = p.calls('Input.dispatchKeyEvent').map((c) => `${c.params.type}:${c.params.key}`);
    expect(keys).toEqual(['keyDown:Enter', 'keyUp:Enter', 'keyDown:a', 'keyUp:a', 'rawKeyDown:Tab', 'keyUp:Tab']);
    expect(p.calls('Input.dispatchKeyEvent')[0]!.params.text).toBe('\r');
    const bad = await run(new FakePage(), [{ type: 'pressKey', key: 'F13' } as never]).catch((e) => e);
    expect(String(bad)).toMatch(/unsupported key/);
  });

  it('selectOption sets value/label through a page script and maps failures to clear errors', async () => {
    const p = new FakePage();
    p.evalResult = () => 'ok';
    expect((await run(p, [{ type: 'selectOption', selector: '#s', value: 'B', by: 'label' }])).ok).toBe(true);
    expect(p.evals[0]).toContain('"B"');
    expect(p.evals[0]).toContain('const byLabel = true');
    for (const [code, msg] of [['notfound', /Element not found/], ['notselect', /not a <select>/], ['nooption', /No such option/]] as const) {
      const q = new FakePage(); q.evalResult = () => code;
      expect((await run(q, [{ type: 'selectOption', selector: '#s', value: 'x' }])).error).toMatch(msg);
    }
  });

  it('hover moves the mouse to the element centre', async () => {
    const p = new FakePage();
    p.evalResult = () => ({ x: 12, y: 34 });
    expect((await run(p, [{ type: 'hover', selector: '#h' }])).ok).toBe(true);
    expect(p.calls('Input.dispatchMouseEvent').map((c) => [c.params.type, c.params.x, c.params.y])).toEqual([['mouseMoved', 12, 34]]);
    const q = new FakePage(); q.evalResult = () => null;
    expect((await run(q, [{ type: 'hover', selector: '#none' }])).error).toMatch(/Element not found/);
  });

  it('goBack/goForward/reload use history + wait for load; edges are errors', async () => {
    const p = new FakePage();
    p.answers.set('Page.getNavigationHistory', () => ({ currentIndex: 1, entries: [{ id: 10 }, { id: 11 }, { id: 12 }] }));
    const r = await run(p, [{ type: 'goBack' }, { type: 'goForward' }, { type: 'reload' }]);
    expect(r.ok, r.error).toBe(true);
    expect(p.calls('Page.navigateToHistoryEntry').map((c) => c.params.entryId)).toEqual([10, 12]);
    expect(p.calls('Page.reload')).toHaveLength(1);
    const q = new FakePage();
    q.answers.set('Page.getNavigationHistory', () => ({ currentIndex: 0, entries: [{ id: 1 }] }));
    expect((await run(q, [{ type: 'goBack' }])).error).toMatch(/No page to go back/);
    expect((await run(q, [{ type: 'goForward' }])).error).toMatch(/No page to go forward/);
  });

  it('waitLoad polls readyState and tolerates evaluate errors during navigation; waitUrl polls the address', async () => {
    const p = new FakePage();
    let n = 0;
    p.answers.set('Runtime.evaluate', (params) => {
      if (String(params.expression).includes('readyState')) { n++; if (n === 1) return { exceptionDetails: { text: 'Execution context was destroyed' } }; return { result: { value: n < 4 ? 'loading' : 'complete' } }; }
      return { result: { value: n++ < 7 ? 'https://a.example/' : 'https://a.example/dashboard?x=1' } };
    });
    const r = await run(p, [{ type: 'waitLoad' }, { type: 'waitUrl', contains: '/dashboard' }]);
    expect(r.ok, r.error).toBe(true);
    expect(n).toBeGreaterThan(5);
    // the log never carries the URL
    expect(JSON.stringify(r.logs)).not.toContain('dashboard');
  });

  it('waitLoad honours the step timeout', async () => {
    const p = new FakePage();
    p.answers.set('Runtime.evaluate', () => ({ result: { value: 'loading' } }));
    const r = await run(p, [{ type: 'waitLoad', timeoutMs: 40 }], { sleep: (ms) => new Promise((x) => setTimeout(x, ms)) });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/timed out/);
  });

  it('extract saves text/attribute/value into a variable, reports outputs and never logs the value', async () => {
    const p = new FakePage();
    p.evalResult = () => '  Hello World  ';
    const r = await run(p, [{ type: 'extract', selector: 'h1', saveAs: 'title' }, { type: 'extract', selector: 'a', attr: 'href', saveAs: 'link' }, { type: 'type', selector: '#i', text: '{{title}}!' }]);
    expect(r.ok, r.error).toBe(true);
    expect(r.vars.title).toBe('Hello World');
    expect(r.outputs).toEqual(['title', 'link']);
    expect(p.calls('Input.insertText')[0]!.params.text).toBe('Hello World!');
    expect(JSON.stringify(r.logs)).not.toContain('Hello World');
    expect(p.evals[1]).toContain('"href"');
    const q = new FakePage(); q.evalResult = () => null;
    expect((await run(q, [{ type: 'extract', selector: '#none', saveAs: 'x' }])).error).toMatch(/Element not found/);
  });

  it('randomDelay sleeps a value inside [min,max] (seeded rng)', async () => {
    const slept: number[] = [];
    const p = new FakePage();
    const r = await run(p, [{ type: 'randomDelay', minMs: 100, maxMs: 200 }, { type: 'randomDelay', minMs: 50, maxMs: 50 }], { rng: () => 0.5, sleep: async (ms) => { slept.push(ms); } });
    expect(r.ok).toBe(true);
    expect(slept).toEqual([150, 50]);
  });

  it('elementScreenshot clips to the element box and shares the screenshot caps', async () => {
    const p = new FakePage();
    p.evalResult = () => ({ x: 10, y: 20, width: 100, height: 50 });
    p.answers.set('Page.captureScreenshot', () => ({ data: Buffer.from('png').toString('base64') }));
    const files: string[] = [];
    const r = await run(p, [{ type: 'elementScreenshot', selector: '#e', path: 'e.png' }, { type: 'screenshot', path: 'f.png' }], { writeFile: async (path) => { files.push(path); }, maxScreenshots: 2 });
    expect(r.ok, r.error).toBe(true);
    expect(files).toEqual(['e.png', 'f.png']);
    expect(p.calls('Page.captureScreenshot')[0]!.params.clip).toEqual({ x: 10, y: 20, width: 100, height: 50, scale: 1 });
    const r2 = await run(p, [{ type: 'elementScreenshot', selector: '#e', path: 'a.png' }, { type: 'elementScreenshot', selector: '#e', path: 'b.png' }], { writeFile: async () => undefined, maxScreenshots: 1 });
    expect(r2.error).toMatch(/too many screenshots/);
    const q = new FakePage(); q.evalResult = () => null;
    expect((await run(q, [{ type: 'elementScreenshot', selector: '#none', path: 'x.png' }], { writeFile: async () => undefined })).error).toMatch(/Element not found/);
  });

  it('setCookie targets the current page (or a given http(s) url); clearCookies only deletes this page\'s cookies', async () => {
    const p = new FakePage();
    p.evalResult = () => 'https://shop.example/cart';
    p.answers.set('Network.setCookie', () => ({ success: true }));
    p.answers.set('Network.getCookies', () => ({ cookies: [{ name: 'a', domain: 'shop.example', path: '/' }, { name: 'b', domain: '.shop.example', path: '/cart' }] }));
    const r = await run(p, [{ type: 'setCookie', name: 'sid', value: 'secret-{{v}}', secure: true, expiresInSec: 60 }, { type: 'clearCookies' }], { vars: { v: 'x' }, now: () => 1_000_000 });
    expect(r.ok, r.error).toBe(true);
    const set = p.calls('Network.setCookie')[0]!.params;
    expect(set).toMatchObject({ name: 'sid', value: 'secret-x', url: 'https://shop.example/cart', path: '/', secure: true, expires: 1000 + 60 });
    expect(p.calls('Network.deleteCookies').map((c) => c.params.name)).toEqual(['a', 'b']);
    expect(p.calls('Network.clearBrowserCookies')).toHaveLength(0);
    expect(p.calls('Storage.clearCookies')).toHaveLength(0);
    expect(JSON.stringify(r.logs)).not.toContain('secret-x');
    // not http(s)
    const q = new FakePage(); q.evalResult = () => 'about:blank';
    expect((await run(q, [{ type: 'setCookie', name: 'a', value: 'b' }])).error).toMatch(/http\(s\) page|not allowed/);
    expect((await run(q, [{ type: 'clearCookies' }])).error).toMatch(/http\(s\) page/);
    const e = await run(new FakePage(), [{ type: 'setCookie', name: 'a', value: 'b', url: 'file:///x' }]).catch((x) => x);
    expect(String(e)).toMatch(/http\(s\)/);
    const e2 = await run(new FakePage(), [{ type: 'setCookie', name: 'a', value: 'b', url: '{{u}}' }], { vars: { u: 'file:///x' } });
    expect(e2.error).toMatch(/not allowed/);
  });

  it('tab steps: open, switch, run on the new page, close; detaches leftovers; rejects unsafe urls', async () => {
    const main = new FakePage('main'), tab = new FakePage('tab');
    const closed: string[] = [], detached: string[] = [];
    const tabs: TabHost = { open: async (url) => { tab.sent.push({ method: 'open', params: { url } }); return { page: tab, close: async () => { closed.push('tab'); }, detach: async () => { detached.push('tab'); } }; } };
    const r = await run(main, [
      { type: 'openTab', url: 'https://t.example/' },
      { type: 'navigate', url: 'https://on-tab.example/' },
      { type: 'switchTab', index: 0 },
      { type: 'navigate', url: 'https://on-main.example/' },
      { type: 'switchTab', index: 1 },
      { type: 'closeTab' },
      { type: 'navigate', url: 'https://back-on-main.example/' },
    ], { tabs });
    expect(r.ok, r.error).toBe(true);
    expect(tab.calls('Page.navigate').map((c) => c.params.url)).toEqual(['https://on-tab.example/']);
    expect(main.calls('Page.navigate').map((c) => c.params.url)).toEqual(['https://on-main.example/', 'https://back-on-main.example/']);
    expect(closed).toEqual(['tab']);
    expect(detached).toEqual([]); // already closed

    const left: string[] = [];
    const tabs2: TabHost = { open: async () => ({ page: new FakePage(), close: async () => undefined, detach: async () => { left.push('d'); } }) };
    await run(new FakePage(), [{ type: 'openTab' }], { tabs: tabs2 });
    expect(left).toEqual(['d']);

    expect((await run(new FakePage(), [{ type: 'openTab', url: 'https://a.example/' }])).error).toMatch(/Tabs are not available/);
    expect((await run(new FakePage(), [{ type: 'openTab', url: '{{u}}' }], { tabs, vars: { u: 'javascript:alert(1)' } })).error).toMatch(/not allowed/);
    expect((await run(new FakePage(), [{ type: 'closeTab' }], { tabs })).error).toMatch(/opened by this run/);
    expect((await run(new FakePage(), [{ type: 'switchTab', index: 3 }], { tabs })).error).toMatch(/No tab 3/);
    const many: TabHost = { open: async () => ({ page: new FakePage(), close: async () => undefined, detach: async () => undefined }) };
    const m = await run(new FakePage(), [{ type: 'loop', count: 12, steps: [{ type: 'openTab' }] }], { tabs: many });
    expect(m.error).toMatch(/too many tabs/);
  });

  it('navigate logs never include query strings or credentials', async () => {
    const p = new FakePage();
    const r = await run(p, [{ type: 'navigate', url: 'https://a.example/path?token=SECRET#frag' }]);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r.logs)).not.toMatch(/SECRET|frag/);
    expect(redactUrl('https://u:pw@a.example/x?y=1')).toBe('https://a.example/x');
    expect(redactUrl('about:blank')).toBe('about:blank');
    expect(redactUrl('https://a.example')).toBe('https://a.example');
  });

  it('abort during waitLoad stops promptly', async () => {
    const p = new FakePage();
    p.answers.set('Runtime.evaluate', () => ({ result: { value: 'loading' } }));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const r = await run(p, [{ type: 'waitLoad' }], { signal: ac.signal, sleep: (ms) => new Promise((x) => setTimeout(x, ms)) });
    expect(r.aborted).toBe(true);
  });

  it('the runner source never enables the Runtime domain', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/automation/workflow.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/Runtime\.enable/);
  });
});
