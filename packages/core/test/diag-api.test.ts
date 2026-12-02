import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, get as httpGet } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { CdpClient } from '../src/automation/index.js';
import { resolveEffectiveFingerprint } from '../src/fingerprint/index.js';
import { startDiagServer } from '../src/diagnostics/server.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'diag-key-123456';
const SECRET = 'DIAGPROXYSECRET';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = { id: 'fake', locate: async () => process.execPath, version: async () => '1', buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`] };

/** Fake browser: answers the few commands the check uses; `rawFor` builds the in-page observation for the profile under test. */
class FakeCdp {
  wss: WebSocketServer; ready: Promise<void>; sockets = new Set<WebSocket>(); received: any[] = [];
  raw: any = undefined; failEval = false;
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => { this.sockets.add(ws); ws.on('close', () => this.sockets.delete(ws)); ws.on('message', (d) => this.onMessage(ws, JSON.parse(String(d)))); });
  }
  get url() { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/devtools/browser/x`; }
  private onMessage(ws: WebSocket, m: any) {
    this.received.push(m);
    let result: any = {};
    switch (m.method) {
      case 'Target.createTarget': result = { targetId: 'T2' }; break;
      case 'Target.attachToTarget': result = { sessionId: 'S2' }; break;
      case 'Runtime.evaluate':
        if (this.failEval) { result = { exceptionDetails: { text: 'boom' } }; break; }
        result = { result: { value: /typeof window\.abxDiag/.test(m.params.expression) ? true : this.raw } }; break;
    }
    ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result }));
  }
  async close() { for (const s of this.sockets) s.terminate(); await new Promise((r) => this.wss.close(() => r(undefined))); }
}

let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, port: number, cdp: FakeCdp;
function call(method: string, path: string, opt: { body?: unknown; key?: string | null } = {}) {
  return new Promise<{ status: number; json: any; text: string }>((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opt.key !== null) headers.authorization = `Bearer ${opt.key ?? KEY}`;
    const data = opt.body === undefined ? undefined : JSON.stringify(opt.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let s = ''; res.on('data', (c) => (s += c));
      res.on('end', () => { let json: any; try { json = s ? JSON.parse(s) : undefined; } catch { /* */ } resolve({ status: res.statusCode!, text: s, json }); });
    });
    r.on('error', reject); r.end(data);
  });
}
const post = (p: string, body: unknown = {}) => call('POST', p, { body });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function mk(extra: object = {}) {
  const r = await post('/v1/profiles', { name: 'd' + Math.random().toString(36).slice(2, 8), fingerprint: { seed: 3, os: 'windows', preset: 'Win11_Nvidia_RTX3060' }, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.json.id as string;
}
/** An observation equal to what the profile is configured to show. */
function rawFor(id: string): any {
  const p = store.get(id)!;
  const fp = resolveEffectiveFingerprint(p as never, {}).fp;
  const off = (tz: string, ms: number) => { const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)); const g = (t: string) => Number(parts.find((x) => x.type === t)!.value); return Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - ms) / 60000); };
  const o = (ms: number) => ({ page: off(fp.timezone, ms), intl: off(fp.timezone, ms) });
  return {
    ua: fp.userAgent, platform: fp.platform, languages: fp.languages, language: fp.languages[0], hardwareConcurrency: fp.hardwareConcurrency, deviceMemory: fp.deviceMemory, maxTouchPoints: 0, webdriver: false, pluginsLength: 5,
    uaData: { brands: [{ brand: 'Google Chrome', version: String(fp.chromeMajor) }], mobile: false, platform: fp.clientHints.platform, high: null },
    tz: fp.timezone, locale: fp.languages[0], offsets: { jan: o(Date.UTC(2026, 0, 15, 12)), jul: o(Date.UTC(2026, 6, 15, 12)), now: o(Date.now()) },
    screen: { width: fp.screen.width, height: fp.screen.height, availWidth: fp.screen.width, availHeight: fp.screen.height - 40, colorDepth: 24, dpr: fp.devicePixelRatio },
    viewport: { innerWidth: 1200, innerHeight: 700, outerWidth: 1216, outerHeight: 800 }, media: { dprExact: true, deviceWidth: true, deviceHeight: true },
    webgl: { available: true, vendor: fp.gpu.vendor, renderer: fp.gpu.renderer },
    stability: { canvas: ['a', 'a'], audio: ['b', 'b'], rects: ['c', 'c'], webgl: ['d', 'd'] },
    headers: { 'accept-language': fp.languages.join(',') }, worker: { ua: fp.userAgent, platform: fp.platform, languages: fp.languages, hc: fp.hardwareConcurrency, tz: fp.timezone },
    rtc: { candidates: [], complete: true }, automation: { leaked: [], chromeObject: 'object', headlessUa: false },
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-diag-'));
  cdp = new FakeCdp(); await cdp.ready;
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({
    launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' }, allowPrivateProxyCheck: true,
    connectCdp: () => CdpClient.connect(cdp.url, { timeoutMs: 3000 }) as any,
    proxyCheck: { fetchIpInfo: async (p) => { if (p.host.startsWith('dead')) throw new Error('refused ' + (p.password ?? '')); return { ip: '9.9.9.9', country: 'NL', timezone: 'Europe/Amsterdam' }; } },
  });
  port = (await api.listen()).port;
}, 30000);
afterAll(async () => { await launcher.stopAll(); await api.close(); await cdp.close(); store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe('POST /v1/profiles/:id/diagnose', () => {
  it('409 when the profile is not running; 404 for an unknown id; bad body is 400', async () => {
    const id = await mk();
    expect((await post(`/v1/profiles/${id}/diagnose`)).status).toBe(409);
    expect((await post('/v1/profiles/00000000-0000-4000-8000-000000000000/diagnose')).status).toBe(404);
    expect((await post(`/v1/profiles/${id}/diagnose`, { nope: 1 })).status).toBe(400);
    expect((await call('GET', `/v1/profiles/${id}/diagnose`)).status).toBe(405);
  });

  it('opens the local page in a NEW tab, evaluates without Runtime.enable, closes the tab, stores a report (no secrets)', async () => {
    const id = await mk({ proxy: { type: 'http', host: 'proxy.example.net', port: 8080, username: 'u', password: SECRET } });
    expect((await post(`/v1/profiles/${id}/start`, { headless: true })).status).toBe(200);
    cdp.raw = rawFor(id); cdp.received.length = 0;
    const r = await post(`/v1/profiles/${id}/diagnose`);
    expect(r.status, r.text).toBe(200);
    expect(r.json.profileId).toBe(id);
    expect(r.json.engine).toBe('fake');
    expect(r.json.checks.length).toBeGreaterThan(25);
    expect(r.json.summary.fail).toBe(0); // generic engine: nothing is applied, so mismatches (none here) could only be warnings
    expect(r.text).not.toContain(SECRET);
    const methods = cdp.received.map((m) => m.method);
    expect(methods).toContain('Target.createTarget');
    expect(methods).not.toContain('Runtime.enable');
    expect(methods).toContain('Target.closeTarget');
    const created = cdp.received.find((m) => m.method === 'Target.createTarget');
    expect(created.params.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/page$/); // loopback only, token path
    // history: newest first, same report, encrypted at rest
    const h = await call('GET', `/v1/profiles/${id}/diagnose/reports`);
    expect(h.json.reports[0].id).toBe(r.json.id);
    expect(h.text).not.toContain(SECRET);
    const files = readdirSync(dir).filter((f) => f === 'diagnostics.bin');
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0]!)).toString('latin1')).not.toContain('"checks"');
  }, 30000);

  it('a mismatch on an engine that applies nothing is a warning with the capability note, never a failure', async () => {
    const id = await mk();
    await post(`/v1/profiles/${id}/start`, { headless: true });
    const raw = rawFor(id); raw.platform = 'MacIntel'; raw.worker.platform = 'MacIntel'; raw.webgl.renderer = 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)';
    cdp.raw = raw;
    const r = await post(`/v1/profiles/${id}/diagnose`);
    const plat = r.json.checks.find((c: any) => c.id === 'identity.platform');
    expect(plat.status).toBe('warn');
    expect(plat.capability).toMatchObject({ param: 'platform', applied: 'not-applied' });
    expect(r.json.summary.fail).toBe(0);
    expect(r.json.verdict).toBe('warn');
  }, 30000);

  it('keeps the last 20 reports per profile and 502s a page that cannot be evaluated', async () => {
    const id = await mk();
    await post(`/v1/profiles/${id}/start`, { headless: true });
    cdp.raw = rawFor(id);
    for (let i = 0; i < 21; i++) expect((await post(`/v1/profiles/${id}/diagnose`)).status).toBe(200);
    const h = await call('GET', `/v1/profiles/${id}/diagnose/reports`);
    expect(h.json.reports).toHaveLength(20);
    cdp.failEval = true;
    expect((await post(`/v1/profiles/${id}/diagnose`)).status).toBe(502);
    cdp.failEval = false;
  }, 60000);

  it('"look up the exit IP" uses the guarded proxy lookup only when asked, and compares the exit location', async () => {
    const id = await mk({ proxy: { type: 'http', host: 'proxy.example.net', port: 8080, username: 'u', password: SECRET } });
    await post(`/v1/profiles/${id}/start`, { headless: true });
    cdp.raw = rawFor(id);
    const off = await post(`/v1/profiles/${id}/diagnose`);
    expect(off.json.checks.find((c: any) => c.id === 'network.exit').status).toBe('info');
    const on = await post(`/v1/profiles/${id}/diagnose`, { ipCheck: true });
    const exit = on.json.checks.find((c: any) => c.id === 'network.exit');
    expect(exit.status).toBe('pass');
    expect(exit.detail).toMatch(/9\.9\.9\.9/);
    expect(on.json.checks.find((c: any) => c.id === 'locale.geo').status).toBe('fail'); // the fake page shows the preset timezone, the exit is Europe/Amsterdam
    expect(on.text).not.toContain(SECRET);
  }, 30000);
});

describe('external checkers', () => {
  it('lists hosts only, and opens an allowlisted site in the profile own browser after an explicit acknowledgement', async () => {
    const list = await call('GET', '/v1/diagnose/checkers');
    expect(list.json.checkers.map((c: any) => c.id)).toEqual(['pixelscan', 'creepjs', 'browserscan', 'iphey', 'browserleaks', 'ipleak']);
    expect(JSON.stringify(list.json)).not.toMatch(/https?:/);
    const id = await mk();
    expect((await post(`/v1/profiles/${id}/diagnose/open-checker`, { checker: 'pixelscan', acknowledgePrivacy: true })).status).toBe(409); // not running
    await post(`/v1/profiles/${id}/start`, { headless: true });
    cdp.received.length = 0;
    expect((await post(`/v1/profiles/${id}/diagnose/open-checker`, { checker: 'pixelscan' })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/diagnose/open-checker`, { checker: 'http://evil.example/', acknowledgePrivacy: true })).status).toBe(400);
    expect(cdp.received.some((m) => m.method === 'Target.createTarget')).toBe(false);
    const ok = await post(`/v1/profiles/${id}/diagnose/open-checker`, { checker: 'creepjs', acknowledgePrivacy: true });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toEqual({ opened: 'creepjs', host: 'abrahamjuliot.github.io' });
    expect(cdp.received.find((m) => m.method === 'Target.createTarget').params.url).toBe('https://abrahamjuliot.github.io/creepjs/');
  }, 30000);
});

describe('the one-shot loopback listener', () => {
  it('serves only its token paths, only GET, only with its own Host, and is gone after close()', async () => {
    const s = await startDiagServer();
    const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      httpGet({ host: '127.0.0.1', port: s.port, path, headers }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode!, body: b })); }).on('error', reject);
    });
    const token = new URL(s.pageUrl).pathname.split('/')[1]!;
    const page = await get(`/${token}/page`);
    expect(page.status).toBe(200); expect(page.body).toContain('abxDiag');
    const echo = await get(`/${token}/echo`, { 'accept-language': 'de-DE,de;q=0.9', cookie: 'secret=1' });
    expect(JSON.parse(echo.body)).toMatchObject({ 'accept-language': 'de-DE,de;q=0.9' });
    expect(echo.body).not.toContain('secret');
    expect((await get('/page')).status).toBe(404);
    expect((await get(`/${token}/other`)).status).toBe(404);
    expect((await get(`/${token}/page`, { host: 'evil.example' })).status).toBe(404);
    await s.close();
    await expect(get(`/${token}/page`)).rejects.toThrow();
  });
});
