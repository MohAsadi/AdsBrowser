import { describe, it, expect, afterEach } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CdpClient, CdpError, CdpTimeoutError, importCookies, exportCookies, importLocalStorage, exportLocalStorage,
  runCookieRobot, selectSites, Synchronizer, tileLayout, runWorkflow, validateWorkflow, renderTemplate,
  Scheduler, nextRun, humanTypingDelays, typeHuman, seededRng, shuffled, type Clock, type Workflow, type CdpSession,
} from '../src/automation/index.js';
import type { Cookie } from '../src/data/cookies.js';

type Msg = { id: number; method: string; params: any; sessionId?: string };

class FakeCdp {
  wss: WebSocketServer;
  ready: Promise<void>;
  sockets = new Set<WebSocket>();
  received: Msg[] = [];
  handlers = new Map<string, (params: any, msg: Msg) => any>();
  silent = new Set<string>();
  autoLoad = true;
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => {
      this.sockets.add(ws);
      ws.on('close', () => this.sockets.delete(ws));
      ws.on('message', (data) => this.onMessage(ws, JSON.parse(String(data))));
    });
  }
  get url() { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/devtools/browser/x`; }
  private onMessage(ws: WebSocket, m: Msg) {
    this.received.push(m);
    if (this.silent.has(m.method)) return;
    const reply = (o: object) => ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), ...o }));
    const h = this.handlers.get(m.method);
    let result: any;
    try {
      result = h ? h(m.params, m) : this.defaultResult(m);
    } catch (e) { return reply({ error: { code: -32000, message: (e as Error).message } }); }
    if (result && result.__error) return reply({ error: { code: -32601, message: result.__error } });
    reply({ result: result ?? {} });
    if (m.method === 'Page.navigate' && this.autoLoad) this.emit('Page.loadEventFired', { timestamp: 1 }, m.sessionId);
  }
  private defaultResult(m: Msg): any {
    switch (m.method) {
      case 'Target.getTargets': return { targetInfos: [{ targetId: 'T1', type: 'page', title: 't', url: 'about:blank' }] };
      case 'Target.attachToTarget': return { sessionId: 'S-' + m.params.targetId };
      case 'Target.createTarget': return { targetId: 'NEW' };
      default: return {};
    }
  }
  emit(method: string, params: object, sessionId?: string) {
    for (const ws of this.sockets) ws.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
  }
  calls(method: string, sessionId?: string) { return this.received.filter((r) => r.method === method && (sessionId === undefined || r.sessionId === sessionId)); }
  async close() { for (const s of this.sockets) s.terminate(); await new Promise((r) => this.wss.close(() => r(undefined))); }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function setup(opts: { timeoutMs?: number } = {}) {
  const srv = new FakeCdp();
  await srv.ready;
  const client = await CdpClient.connect(srv.url, { timeoutMs: opts.timeoutMs ?? 2000 });
  cleanups.push(async () => { await client.close(); await srv.close(); });
  return { srv, client };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const instant = async () => {};

describe('CdpClient', () => {
  it('correlates ids, supports sessions, errors, events and targets', async () => {
    const { srv, client } = await setup();
    srv.handlers.set('Test.echo', (p) => ({ echoed: p.v }));
    srv.handlers.set('Test.fail', () => ({ __error: 'nope' }));
    const [a, b] = await Promise.all([client.send('Test.echo', { v: 1 }), client.send('Test.echo', { v: 2 })]);
    expect([a.echoed, b.echoed]).toEqual([1, 2]);
    await expect(client.send('Test.fail')).rejects.toBeInstanceOf(CdpError);

    const seen: any[] = [];
    const off = client.on('Foo.bar', (p, sid) => seen.push([p, sid]));
    srv.emit('Foo.bar', { n: 1 }, 'SX');
    await tick();
    off();
    srv.emit('Foo.bar', { n: 2 });
    await tick();
    expect(seen).toEqual([[{ n: 1 }, 'SX']]);

    expect((await client.getTargets())[0].targetId).toBe('T1');
    const s = await client.attach('T1');
    expect(srv.calls('Target.attachToTarget')[0].params).toEqual({ targetId: 'T1', flatten: true });
    await s.send('Page.enable');
    expect(srv.calls('Page.enable')[0].sessionId).toBe('S-T1');
    const page = await client.createPage();
    expect(page.sessionId).toBe('S-NEW');
  });

  it('times out unanswered commands and rejects pending on close', async () => {
    const { srv, client } = await setup({ timeoutMs: 60 });
    srv.silent.add('Slow.cmd');
    await expect(client.send('Slow.cmd')).rejects.toBeInstanceOf(CdpTimeoutError);
    const pending = client.send('Slow.cmd', {}, undefined, 5000);
    const assertion = expect(pending).rejects.toThrow(/closed/);
    await client.close();
    await assertion;
    await expect(client.send('X.y')).rejects.toThrow(/closed/);
  });

  it('waitFor resolves on matching event, rejects on timeout', async () => {
    const { srv, client } = await setup();
    const w = client.waitFor('Page.loadEventFired', { predicate: (p) => p.n === 2, timeoutMs: 500 });
    srv.emit('Page.loadEventFired', { n: 1 });
    srv.emit('Page.loadEventFired', { n: 2 });
    expect(await w).toEqual({ n: 2 });
    await expect(client.waitFor('Never', { timeoutMs: 30 })).rejects.toBeInstanceOf(CdpTimeoutError);
  });

  it('connect fails for a dead endpoint', async () => {
    await expect(CdpClient.connect('ws://127.0.0.1:1', { connectTimeoutMs: 1000 })).rejects.toThrow();
  });
});

describe('cookies + localStorage over CDP', () => {
  const cookies: Cookie[] = [
    { name: 'sid', value: 'a', domain: '.example.com', path: '/', expires: 1900000000, httpOnly: true, secure: true, sameSite: 'lax' },
    { name: 's', value: 'b', domain: 'www.foo.org', path: '/', httpOnly: false, secure: false },
    { name: 'c', value: 'c', domain: '.foo.org', path: '/', httpOnly: false, secure: false },
  ];

  it('imports via Network.setCookies (chunked) and exports via getAllCookies', async () => {
    const { srv, client } = await setup();
    const page = await client.createPage();
    expect(await importCookies(page, cookies, { chunkSize: 2 })).toBe(3);
    const sets = srv.calls('Network.setCookies');
    expect(sets).toHaveLength(2);
    expect(sets[0].sessionId).toBe('S-NEW');
    expect(sets[0].params.cookies[0]).toMatchObject({ name: 'sid', domain: '.example.com', expires: 1900000000, sameSite: 'Lax', httpOnly: true });
    expect(sets[0].params.cookies[1].expires).toBe(-1);

    srv.handlers.set('Network.getAllCookies', () => ({ cookies: [{ name: 'x', value: '1', domain: '.A.com', path: '/', expires: -1, httpOnly: false, secure: true, session: true, sameSite: 'None' }] }));
    expect(await exportCookies(page)).toEqual([{ name: 'x', value: '1', domain: '.a.com', path: '/', httpOnly: false, secure: true, sameSite: 'none' }]);
  });

  it('can use browser-level Storage.setCookies', async () => {
    const { srv, client } = await setup();
    await importCookies(client, cookies, { via: 'storage' });
    expect(srv.calls('Storage.setCookies')).toHaveLength(1);
    expect(srv.calls('Network.setCookies')).toHaveLength(0);
  });

  it('localStorage round trip navigates to origin and evaluates scripts', async () => {
    const { srv, client } = await setup();
    const page = await client.createPage();
    const n = await importLocalStorage(page, [{ origin: 'https://example.com', items: { k: 'v', a: 'b' } }]);
    expect(n).toBe(2);
    expect(srv.calls('Page.navigate')[0].params.url).toBe('https://example.com/');
    expect(srv.calls('Runtime.evaluate')[0].params.expression).toContain('localStorage.setItem');
    srv.handlers.set('Runtime.evaluate', () => ({ result: { value: { k: 'v' } } }));
    expect(await exportLocalStorage(page, ['https://example.com'])).toEqual([{ origin: 'https://example.com', items: { k: 'v' } }]);
    srv.handlers.set('Runtime.evaluate', () => ({ exceptionDetails: { text: 'boom' } }));
    await expect(importLocalStorage(page, [{ origin: 'https://example.com', items: { k: 'v' } }])).rejects.toThrow(/boom/);
  });
});

describe('Cookie Robot', () => {
  const sites = ['a.com', 'b.com', 'c.com', 'd.com', 'e.com'];

  it('selectSites: fraction modes and deterministic shuffle', () => {
    expect(selectSites(sites, 'all', seededRng(1), false)).toEqual(sites);
    expect(selectSites(sites, 'half', seededRng(1), false)).toHaveLength(3);
    expect(selectSites(sites, 0.2, seededRng(1))).toHaveLength(1);
    expect(selectSites(sites, 0, seededRng(1))).toHaveLength(1);
    expect(selectSites([], 'all', seededRng(1))).toEqual([]);
    const a = selectSites(sites, 'all', seededRng(42)), b = selectSites(sites, 'all', seededRng(42));
    expect(a).toEqual(b);
    expect([...a].sort()).toEqual(sites);
    expect(a).not.toEqual(sites);
    expect([...shuffled(sites, seededRng(7))].sort()).toEqual(sites);
    const r = selectSites(sites, 'random', seededRng(3));
    expect(r.length).toBeGreaterThanOrEqual(1);
    expect(r.length).toBeLessThanOrEqual(4);
  });

  it('visits a shuffled subset, scrolls, dwells with injected sleep, reports per site', async () => {
    const { srv, client } = await setup();
    const page = await client.createPage();
    const slept: number[] = [];
    const seen: string[] = [];
    const report = await runCookieRobot(page, {
      sites, fractionMode: 'half', rng: seededRng(5), dwellMs: { min: 1000, max: 2000 },
      sleep: async (ms) => { slept.push(ms); }, onSite: (r) => seen.push(r.site),
    });
    const navs = srv.calls('Page.navigate').map((m) => m.params.url as string);
    expect(navs).toHaveLength(3);
    expect(report.visited).toBe(3);
    expect(report.ok).toBe(3);
    expect(navs.every((u) => u.startsWith('https://') && sites.includes(u.slice(8)))).toBe(true);
    expect(new Set(navs).size).toBe(3);
    expect(seen).toEqual(report.results.map((r) => r.site));
    expect(srv.calls('Input.dispatchMouseEvent').every((m) => m.params.type === 'mouseWheel')).toBe(true);
    expect(srv.calls('Input.dispatchMouseEvent').length).toBe(report.results.reduce((n, r) => n + r.scrolls, 0));
    expect(report.results.every((r) => r.dwellMs >= 1000 && r.dwellMs <= 2000 && r.scrolls > 0)).toBe(true);
    expect(slept.length).toBeGreaterThan(0);
    // shuffled order is reproducible with the same seed
    const again = selectSites(sites, 'half', seededRng(5), true);
    expect(navs.map((u) => u.slice(8))).toEqual(again);
  });

  it('blocks images/media via Fetch and counts blocked requests', async () => {
    const { srv, client } = await setup();
    const page = await client.createPage();
    srv.autoLoad = false;
    srv.handlers.set('Page.navigate', (_p, m) => {
      setTimeout(() => { srv.emit('Fetch.requestPaused', { requestId: 'r1', resourceType: 'Image' }, m.sessionId); srv.emit('Fetch.requestPaused', { requestId: 'r2', resourceType: 'Media' }, m.sessionId); }, 5);
      setTimeout(() => srv.emit('Page.loadEventFired', {}, m.sessionId), 40);
      return {};
    });
    const report = await runCookieRobot(page, { sites: ['x.com'], blockMedia: true, scroll: false, dwellMs: { min: 0, max: 0 }, sleep: instant, rng: seededRng(1) });
    expect(srv.calls('Fetch.enable')[0].params.patterns).toEqual([{ resourceType: 'Image' }, { resourceType: 'Media' }]);
    expect(srv.calls('Fetch.failRequest').map((m) => m.params)).toEqual([
      { requestId: 'r1', errorReason: 'BlockedByClient' }, { requestId: 'r2', errorReason: 'BlockedByClient' },
    ]);
    expect(report.results[0].blocked).toBe(2);
    expect(srv.calls('Fetch.disable')).toHaveLength(1);
  });

  it('clicks consent buttons when enabled and reports navigation errors', async () => {
    const { srv, client } = await setup();
    const page = await client.createPage();
    srv.handlers.set('Runtime.evaluate', () => ({ result: { value: 'accept all' } }));
    srv.handlers.set('Page.navigate', (p) => (p.url.includes('bad') ? { errorText: 'net::ERR_NAME_NOT_RESOLVED' } : {}));
    const report = await runCookieRobot(page, { sites: ['https://good.com', 'bad.com'], shuffle: false, acceptConsent: true, scroll: false, dwellMs: { min: 0, max: 0 }, sleep: instant, rng: seededRng(1) });
    expect(report.results[0]).toMatchObject({ site: 'https://good.com', ok: true, consentClicked: 'accept all' });
    expect(report.results[1]).toMatchObject({ ok: false, error: 'net::ERR_NAME_NOT_RESOLVED' });
    expect(report.failed).toBe(1);
    expect(srv.calls('Runtime.evaluate')[0].params.expression).toContain('accept all');
  });

  it('tolerates missing load events and stops on abort', async () => {
    const { srv, client } = await setup();
    const page = await client.createPage();
    srv.autoLoad = false;
    const ac = new AbortController();
    const report = await runCookieRobot(page, {
      sites: ['a.com', 'b.com', 'c.com'], shuffle: false, scroll: false, dwellMs: { min: 0, max: 0 }, loadTimeoutMs: 20, rng: seededRng(1),
      sleep: instant, onSite: () => ac.abort(), signal: ac.signal,
    });
    expect(report.results).toHaveLength(1);
    expect(report.results[0].ok).toBe(true);
    expect(report.aborted).toBe(true);
  });
});

describe('Synchronizer', () => {
  async function rig(n = 2) {
    const { srv, client } = await setup();
    const master = (await client.attach('M')) as CdpSession;
    const followers = await Promise.all(Array.from({ length: n }, (_, i) => client.attach('F' + i)));
    return { srv, client, master, followers };
  }
  // Capture is polled from an isolated world: no binding, no Runtime.enable. The master's fake models createIsolatedWorld + evaluate{contextId}.
  const pending: object[] = [];
  const installWorld = (srv: FakeCdp) => {
    pending.length = 0;
    let ctx = 20;
    srv.handlers.set('Page.getFrameTree', () => ({ frameTree: { frame: { id: 'MAIN' } } }));
    srv.handlers.set('Page.createIsolatedWorld', () => ({ executionContextId: ++ctx }));
    srv.handlers.set('Runtime.evaluate', (p, m) => {
      if (m.sessionId !== 'S-M' || typeof p.contextId !== 'number') return {};
      if (p.contextId !== ctx) throw new Error('Cannot find context with specified id');
      if (String(p.expression).includes('const hn')) return { result: { value: true } };
      if (String(p.expression).includes('dispose')) return { result: {} };
      return { result: { value: JSON.stringify(pending.splice(0)) } };
    });
  };
  const bind = async (srv: FakeCdp, sync: Synchronizer, payload: object) => { pending.push(payload); await new Promise((r) => setTimeout(r, 60)); await sync.idle(); void srv; };
  const mainFrame = (srv: FakeCdp, url = 'about:blank') => { srv.emit('Page.frameNavigated', { frame: { id: 'MAIN', url } }, 'S-M'); };

  it('installs capture on master only and mirrors input to every follower', async () => {
    const { srv, master, followers } = await rig();
    installWorld(srv);
    const errors: string[] = [];
    const sync = new Synchronizer({
      master: { id: 'm', page: master }, followers: followers.map((f, i) => ({ id: 'f' + i, page: f })),
      onError: (id, e) => errors.push(id + ':' + e.message), pollIntervalMs: 10,
    });
    await sync.start();
    expect(srv.calls('Page.createIsolatedWorld', 'S-M')[0].params).toEqual({ frameId: 'MAIN', worldName: sync.worldName, grantUniveralAccess: false });
    for (const m of ['Runtime.enable', 'Runtime.addBinding', 'Console.enable', 'Debugger.enable', 'Log.enable', 'Page.addScriptToEvaluateOnNewDocument']) expect(srv.calls(m), m).toHaveLength(0);
    expect(srv.calls('Page.createIsolatedWorld', 'S-F0')).toHaveLength(0);
    mainFrame(srv, 'https://site.test/a');
    await new Promise((r) => setTimeout(r, 30));

    await bind(srv, sync, { t: 'click', x: 100, y: 50, button: 0 });
    await bind(srv, sync, { t: 'text', text: 'h' });
    await bind(srv, sync, { t: 'key', key: 'Enter', code: 'Enter' });
    await bind(srv, sync, { t: 'scroll', x: 0, y: 300 });
    srv.emit('Page.frameNavigated', { frame: { id: 'SUB', url: 'https://site.test/iframe', parentId: 'MAIN' } }, 'S-M');
    srv.emit('Page.frameNavigated', { frame: { id: 'MAIN', url: 'https://site.test/a' } }, 'S-M'); // duplicate
    await tick();
    await sync.idle();

    for (const sid of ['S-F0', 'S-F1']) {
      const mouse = srv.calls('Input.dispatchMouseEvent', sid).map((m) => m.params.type);
      expect(mouse).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
      expect(srv.calls('Input.dispatchMouseEvent', sid)[1].params).toMatchObject({ x: 100, y: 50, button: 'left' });
      expect(srv.calls('Input.insertText', sid)[0].params).toEqual({ text: 'h' });
      expect(srv.calls('Input.dispatchKeyEvent', sid).map((m) => m.params.type)).toEqual(['keyDown', 'keyUp']);
      expect(srv.calls('Runtime.evaluate', sid)[0].params.expression).toBe('window.scrollTo(0, 300)');
      expect(srv.calls('Page.navigate', sid).map((m) => m.params.url)).toEqual(['https://site.test/a']);
    }
    // nothing replayed onto master
    expect(srv.calls('Input.dispatchMouseEvent', 'S-M')).toHaveLength(0);
    expect(srv.calls('Page.navigate', 'S-M')).toHaveLength(0);
    expect(errors).toEqual([]);

    sync.pause();
    await bind(srv, sync, { t: 'text', text: 'z' });
    expect(srv.calls('Input.insertText', 'S-F0')).toHaveLength(1);
    sync.resume();
    await sync.stop();
    await bind(srv, sync, { t: 'text', text: 'q' });
    expect(srv.calls('Input.insertText', 'S-F0')).toHaveLength(1);
  });

  it('scales click coordinates to follower viewport and isolates follower errors', async () => {
    const { srv, master, followers } = await rig();
    installWorld(srv);
    srv.handlers.set('Page.getLayoutMetrics', (_p, m) => (m.sessionId === 'S-F0' ? { cssVisualViewport: { clientWidth: 500, clientHeight: 400 } } : {}));
    srv.handlers.set('Input.insertText', (_p, m) => { if (m.sessionId === 'S-F1') throw new Error('detached'); return {}; });
    const errors: string[] = [];
    const sync = new Synchronizer({
      master: { id: 'm', page: master }, followers: followers.map((f, i) => ({ id: 'f' + i, page: f })),
      onError: (id, e) => errors.push(`${id}:${e.message}`), pollIntervalMs: 10,
    });
    await sync.start();
    mainFrame(srv);
    await bind(srv, sync, { t: 'click', x: 1000, y: 400, vw: 1000, vh: 800 });
    await bind(srv, sync, { t: 'text', text: 'a' });
    await tick();
    await sync.idle();
    await sync.stop();
    expect(srv.calls('Input.dispatchMouseEvent', 'S-F0')[1].params).toMatchObject({ x: 500, y: 200 });
    expect(srv.calls('Input.dispatchMouseEvent', 'S-F1')[1].params).toMatchObject({ x: 1000, y: 400 }); // no metrics -> absolute
    expect(srv.calls('Input.insertText', 'S-F0')).toHaveLength(1);
    expect(errors.some((e) => e.startsWith('f1:') && e.includes('detached'))).toBe(true);
  });

  it('types per-window designated text and broadcasts', async () => {
    const { srv, master, followers } = await rig();
    const sync = new Synchronizer({
      master: { id: 'm', page: master }, followers: followers.map((f, i) => ({ id: 'f' + i, page: f, text: i === 0 ? 'ab' : 'xyz' })),
      rng: seededRng(1), sleep: instant,
    });
    await sync.typeDesignated();
    expect(srv.calls('Input.insertText', 'S-F0').map((m) => m.params.text)).toEqual(['a', 'b']);
    expect(srv.calls('Input.insertText', 'S-F1').map((m) => m.params.text)).toEqual(['x', 'y', 'z']);
    sync.setText('f0', 'q');
    await sync.typeDesignated({ humanize: false });
    expect(srv.calls('Input.insertText', 'S-F0').map((m) => m.params.text)).toEqual(['a', 'b', 'q']);
    await sync.broadcastText('ALL');
    expect(srv.calls('Input.insertText', 'S-F1').pop()!.params.text).toBe('ALL');
    expect(() => sync.setText('nope', 'x')).toThrow();
  });
});

describe('tileLayout', () => {
  const screen = { width: 1920, height: 1080 };
  it('grid: counts, no overlap, within screen', () => {
    expect(tileLayout(0, screen)).toEqual([]);
    expect(tileLayout(1, screen)).toEqual([{ x: 0, y: 0, width: 1920, height: 1080 }]);
    expect(tileLayout(2, screen)).toEqual([{ x: 0, y: 0, width: 960, height: 1080 }, { x: 960, y: 0, width: 960, height: 1080 }]);
    const r = tileLayout(4, screen);
    expect(r).toEqual([
      { x: 0, y: 0, width: 960, height: 540 }, { x: 960, y: 0, width: 960, height: 540 },
      { x: 0, y: 540, width: 960, height: 540 }, { x: 960, y: 540, width: 960, height: 540 },
    ]);
    for (const n of [3, 5, 7, 9, 12]) {
      const t = tileLayout(n, { width: 1000, height: 800, x: 100, y: 50 });
      expect(t).toHaveLength(n);
      for (const a of t) {
        expect(a.x).toBeGreaterThanOrEqual(100); expect(a.y).toBeGreaterThanOrEqual(50);
        expect(a.x + a.width).toBeLessThanOrEqual(1100); expect(a.y + a.height).toBeLessThanOrEqual(850);
      }
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const A = t[i], B = t[j];
        expect(A.x < B.x + B.width && B.x < A.x + A.width && A.y < B.y + B.height && B.y < A.y + A.height).toBe(false);
      }
    }
  });
  it('overlap: cascades with equal sizes, stays on screen', () => {
    const t = tileLayout(5, screen, 'overlap');
    expect(t).toHaveLength(5);
    expect(new Set(t.map((r) => r.width)).size).toBe(1);
    expect(t[1].x - t[0].x).toBe(40);
    for (const r of t) { expect(r.x + r.width).toBeLessThanOrEqual(1920); expect(r.y + r.height).toBeLessThanOrEqual(1080); }
    expect(tileLayout(1, screen, 'overlap')[0]).toMatchObject({ x: 0, y: 0 });
    const many = tileLayout(100, screen, 'overlap');
    expect(many[99].x + many[99].width).toBeLessThanOrEqual(1920);
  });
  it('rejects bad input', () => {
    expect(() => tileLayout(-1, screen)).toThrow(RangeError);
    expect(() => tileLayout(2, { width: 0, height: 10 })).toThrow(RangeError);
  });
});

describe('human typing', () => {
  it('produces per-key delays within range and is deterministic', () => {
    const d1 = humanTypingDelays('hello world', { rng: seededRng(9), minMs: 50, maxMs: 100, pauseChance: 0 });
    const d2 = humanTypingDelays('hello world', { rng: seededRng(9), minMs: 50, maxMs: 100, pauseChance: 0 });
    expect(d1).toEqual(d2);
    expect(d1).toHaveLength(11);
    expect(d1.every((d) => d >= 50 && d <= 150)).toBe(true);
    expect(new Set(d1).size).toBeGreaterThan(3);
  });
  it('types char by char using injected sleep', async () => {
    const { srv, client } = await setup();
    const page = await client.createPage();
    const slept: number[] = [];
    await typeHuman(page, 'héy', { rng: seededRng(2), sleep: async (ms) => { slept.push(ms); } });
    expect(srv.calls('Input.insertText').map((m) => m.params.text)).toEqual(['h', 'é', 'y']);
    expect(slept).toHaveLength(3);
  });
});

describe('workflow runner', () => {
  async function wf(w: Workflow, o: Parameters<typeof runWorkflow>[2] = {}, prep?: (srv: FakeCdp) => void) {
    const { srv, client } = await setup();
    const page = await client.createPage();
    prep?.(srv);
    const res = await runWorkflow(page, w, { sleep: instant, rng: seededRng(1), loadTimeoutMs: 200, ...o });
    return { srv, res };
  }

  it('runs navigate/click/type/scroll/evaluate/screenshot/setVar with templating', async () => {
    const files: Array<[string, Buffer]> = [];
    const { srv, res } = await wf({
      vars: { host: 'example.com' },
      steps: [
        { type: 'setVar', name: 'user', value: 'bob@{{host}}' },
        { type: 'navigate', url: 'https://{{host}}/login' },
        { type: 'click', selector: '#email' },
        { type: 'type', selector: '#email', text: '{{user}}' },
        { type: 'scroll', to: 'bottom' },
        { type: 'evaluate', expression: '1+1', saveAs: 'two' },
        { type: 'screenshot', path: 'out/{{host}}.png' },
        { type: 'wait', ms: 5 },
      ],
    }, { writeFile: async (p, d) => { files.push([p, d]); } }, (s) => {
      s.handlers.set('Runtime.evaluate', (p) => {
        if (p.expression.includes('getBoundingClientRect')) return { result: { value: { x: 10, y: 20 } } };
        if (p.expression === '1+1') return { result: { value: 2 } };
        return { result: { value: true } };
      });
      s.handlers.set('Page.captureScreenshot', () => ({ data: Buffer.from('PNGDATA').toString('base64') }));
    });
    expect(res.ok).toBe(true);
    expect(srv.calls('Page.navigate')[0].params.url).toBe('https://example.com/login');
    expect(srv.calls('Input.dispatchMouseEvent').map((m) => [m.params.type, m.params.x, m.params.y])).toEqual([['mouseMoved', 10, 20], ['mousePressed', 10, 20], ['mouseReleased', 10, 20]]);
    expect(srv.calls('Input.insertText')[0].params.text).toBe('bob@example.com');
    expect(res.vars.two).toBe(2);
    expect(files[0][0]).toBe('out/example.com.png');
    expect(files[0][1].toString()).toBe('PNGDATA');
    expect(res.logs.map((l) => l.status)).toEqual(Array(8).fill('ok'));
    expect(res.logs.map((l) => l.path)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7']);
  });

  it('humanized typing sends one insertText per char', async () => {
    const { srv, res } = await wf({ steps: [{ type: 'type', selector: 'input', text: 'abc', humanize: true }] }, {}, (s) => s.handlers.set('Runtime.evaluate', () => ({ result: { value: true } })));
    expect(res.ok).toBe(true);
    expect(srv.calls('Input.insertText').map((m) => m.params.text)).toEqual(['a', 'b', 'c']);
  });

  it('loop with index var and nested if/else branches', async () => {
    let n = 0;
    const { srv, res } = await wf({
      steps: [
        { type: 'loop', count: 3, steps: [
          { type: 'navigate', url: 'https://x.test/{{i}}' },
          { type: 'if', selector: '.promo', then: [{ type: 'setVar', name: 'hit', value: 'then{{i}}' }], else: [{ type: 'setVar', name: 'miss', value: 'else{{i}}' }] },
        ] },
        { type: 'if', selector: '.none', then: [{ type: 'navigate', url: 'https://never' }] },
      ],
    }, {}, (s) => s.handlers.set('Runtime.evaluate', () => ({ result: { value: n++ % 2 === 0 } })));
    expect(res.ok).toBe(true);
    expect(srv.calls('Page.navigate').map((m) => m.params.url)).toEqual(['https://x.test/0', 'https://x.test/1', 'https://x.test/2']);
    expect(res.vars.hit).toBe('then2');
    expect(res.vars.miss).toBe('else1');
    expect(res.logs.some((l) => l.path === '0.1.then.0')).toBe(true);
    expect(res.logs.find((l) => l.path === '1')?.message).toBe('else');
  });

  it('wait-for-selector polls until present', async () => {
    let calls = 0;
    const { res } = await wf({ steps: [{ type: 'wait', selector: '#late' }] }, { pollMs: 1 }, (s) => s.handlers.set('Runtime.evaluate', () => ({ result: { value: ++calls >= 4 } })));
    expect(res.ok).toBe(true);
    expect(calls).toBe(4);
  });

  it('reports step failures with path, supports continueOnError', async () => {
    const { res } = await wf({ steps: [{ type: 'click', selector: '#missing' }, { type: 'setVar', name: 'a', value: '1' }] }, {}, (s) => s.handlers.set('Runtime.evaluate', () => ({ result: { value: null } })));
    expect(res.ok).toBe(false);
    expect(res.failedPath).toBe('0');
    expect(res.error).toMatch(/Element not found/);
    expect(res.vars.a).toBeUndefined();
    const r2 = await wf({ steps: [{ type: 'click', selector: '#missing', continueOnError: true }, { type: 'setVar', name: 'a', value: '1' }] }, {}, (s) => s.handlers.set('Runtime.evaluate', () => ({ result: { value: null } })));
    expect(r2.res.ok).toBe(true);
    expect(r2.res.vars.a).toBe('1');
    expect(r2.res.logs[0].status).toBe('error');
  });

  it('undefined template variables and script errors fail the step', async () => {
    const a = await wf({ steps: [{ type: 'navigate', url: 'https://{{nope}}' }] });
    expect(a.res.ok).toBe(false);
    expect(a.res.error).toMatch(/Undefined variable/);
    const b = await wf({ steps: [{ type: 'evaluate', expression: 'boom()' }] }, {}, (s) => s.handlers.set('Runtime.evaluate', () => ({ exceptionDetails: { text: 'Uncaught' } })));
    expect(b.res.error).toMatch(/Script error/);
  });

  it('enforces per-step timeout', async () => {
    const t0 = Date.now();
    const { res } = await wf({ steps: [{ type: 'evaluate', expression: 'hang()', timeoutMs: 60 }, { type: 'setVar', name: 'a', value: '1' }] }, {}, (s) => s.silent.add('Runtime.evaluate'));
    expect(res.ok).toBe(false);
    expect(res.aborted).toBe(false);
    expect(res.error).toMatch(/timed out after 60ms/);
    expect(res.failedPath).toBe('0');
    expect(Date.now() - t0).toBeLessThan(1500);
    const d = await wf({ steps: [{ type: 'wait', selector: '#never' }] }, { stepTimeoutMs: 50, pollMs: 1 }, (s) => s.handlers.set('Runtime.evaluate', () => ({ result: { value: false } })));
    expect(d.res.error).toMatch(/timed out after 50ms/);
  });

  it('abort signal stops a running workflow', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const { res } = await wf({ steps: [{ type: 'wait', selector: '#never' }, { type: 'setVar', name: 'a', value: '1' }] }, { signal: ac.signal, pollMs: 1 }, (s) => s.handlers.set('Runtime.evaluate', () => ({ result: { value: false } })));
    expect(res.aborted).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.vars.a).toBeUndefined();
    const pre = new AbortController(); pre.abort();
    expect((await wf({ steps: [{ type: 'setVar', name: 'a', value: '1' }] }, { signal: pre.signal })).res.aborted).toBe(true);
  });

  it('guards runaway loops and validates structure', async () => {
    const r = await wf({ steps: [{ type: 'loop', count: 1000, steps: [{ type: 'setVar', name: 'a', value: 1 }] }] }, { maxSteps: 50 });
    expect(r.res.error).toMatch(/maxSteps/);
    expect(() => validateWorkflow({ steps: [{ type: 'bogus' }] })).toThrow(/unknown step type/);
    expect(() => validateWorkflow({ steps: [{ type: 'click' }] })).toThrow(/missing "selector"/);
    expect(() => validateWorkflow({ steps: [{ type: 'if', selector: 'a', then: 'x' }] })).toThrow(/array/);
    expect(() => validateWorkflow({ steps: [{ type: 'wait' }] })).toThrow();
    expect(renderTemplate('a{{ x }}b{{y}}', { x: 1, y: 'z' })).toBe('a1bz');
  });
});

class FakeClock implements Clock {
  t = 0;
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  private n = 0;
  now() { return this.t; }
  setTimeout(fn: () => void, ms: number) { const id = ++this.n; this.timers.push({ id, at: this.t + ms, fn }); return id; }
  clearTimeout(h: unknown) { this.timers = this.timers.filter((x) => x.id !== h); }
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > end) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    this.t = end;
  }
  get pending() { return this.timers.length; }
}

describe('Scheduler', () => {
  it('nextRun math for once/interval/daily (UTC)', () => {
    const from = Date.UTC(2026, 0, 1, 10, 0, 0);
    expect(nextRun({ kind: 'once', at: from + 5 }, from)).toBe(from + 5);
    expect(nextRun({ kind: 'once', at: from - 5 }, from)).toBeUndefined();
    expect(nextRun({ kind: 'interval', everyMs: 1000 }, from)).toBe(from + 1000);
    expect(nextRun({ kind: 'interval', everyMs: 1000, startAt: from + 50 }, from)).toBe(from + 50);
    expect(nextRun({ kind: 'daily', at: '12:30' }, from, { utc: true })).toBe(Date.UTC(2026, 0, 1, 12, 30));
    expect(nextRun({ kind: 'daily', at: '09:00' }, from, { utc: true })).toBe(Date.UTC(2026, 0, 2, 9, 0));
    expect(nextRun({ kind: 'daily', at: '10:00' }, from, { utc: true })).toBe(Date.UTC(2026, 0, 2, 10, 0));
    expect(() => nextRun({ kind: 'daily', at: '25:00' }, from)).toThrow(RangeError);
  });

  it('runs once, interval and daily jobs on a fake clock', async () => {
    const clock = new FakeClock();
    clock.t = Date.UTC(2026, 0, 1, 23, 0, 0);
    const runs: string[] = [];
    const s = new Scheduler({ clock, utc: true });
    s.add({ id: 'once', schedule: { kind: 'once', at: clock.t + 500 }, task: async () => { runs.push('once@' + (clock.t - 0)); } });
    s.add({ id: 'iv', schedule: { kind: 'interval', everyMs: 1000 }, task: async () => { runs.push('iv'); } });
    s.add({ id: 'daily', schedule: { kind: 'daily', at: '00:00' }, task: async () => { runs.push('daily'); } });
    expect(s.list().find((j) => j.id === 'daily')!.nextRunAt).toBe(Date.UTC(2026, 0, 2, 0, 0));

    await clock.advance(499);
    expect(runs).toEqual([]);
    await clock.advance(1);
    expect(runs).toEqual(['once@' + clock.t]);
    expect(s.list().map((j) => j.id)).not.toContain('once');
    await clock.advance(2500);
    expect(runs.filter((r) => r === 'iv')).toHaveLength(3);
    await clock.advance(3600_000 - 3000);
    expect(runs.filter((r) => r === 'daily')).toHaveLength(1);
    await clock.advance(24 * 3600_000);
    expect(runs.filter((r) => r === 'daily')).toHaveLength(2);
    s.stop();
    expect(clock.pending).toBe(0);
  });

  it('skips overlapping runs, records failures, supports runNow/remove', async () => {
    const clock = new FakeClock();
    const records: any[] = [];
    const s = new Scheduler({ clock, onRun: (r) => records.push(r) });
    let release!: () => void;
    let started = 0;
    s.add({ id: 'slow', schedule: { kind: 'interval', everyMs: 100 }, task: () => { started++; return new Promise<void>((r) => { release = r; }); } });
    s.add({ id: 'bad', schedule: { kind: 'once', at: 10 }, task: async () => { throw new Error('kaboom'); } });
    await clock.advance(350);
    expect(started).toBe(1); // ticks at 200,300 skipped while running
    release();
    await s.idle();
    expect(records.find((r) => r.jobId === 'bad')).toMatchObject({ ok: false, error: 'kaboom' });
    expect(records.find((r) => r.jobId === 'slow')).toMatchObject({ ok: true });
    await clock.advance(100);
    expect(started).toBe(2);
    release(); await s.idle();
    const rp = s.runNow('slow');
    expect(started).toBe(3);
    release();
    expect((await rp)?.ok).toBe(true);
    expect(s.remove('slow')).toBe(true);
    expect(s.remove('slow')).toBe(false);
    expect(() => { s.add({ id: 'x', schedule: { kind: 'interval', everyMs: 1 }, task: async () => {} }); s.add({ id: 'x', schedule: { kind: 'interval', everyMs: 1 }, task: async () => {} }); }).toThrow(/exists/);
    s.stop();
  });

  it('overdue once jobs run immediately', async () => {
    const clock = new FakeClock();
    clock.t = 1000;
    let ran = 0;
    const s = new Scheduler({ clock });
    s.add({ id: 'late', schedule: { kind: 'once', at: 5 }, task: async () => { ran++; } });
    await clock.advance(0);
    expect(ran).toBe(1);
  });
});
