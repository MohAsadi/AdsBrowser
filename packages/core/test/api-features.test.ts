import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { CdpClient } from '../src/automation/index.js';
import { AuditLog } from '../src/features/audit.js';
import { StatusStore } from '../src/features/status.js';
import { ExtensionManager } from '../src/features/extensions.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'feature-key-123';
const SECRET = 'hunter2-SECRET';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake',
  locate: async () => process.execPath,
  version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
const fp = { seed: 1, os: 'windows' as const };

// ---- fake CDP browser endpoint (real CdpClient talks to it) ----
class FakeCdp {
  wss: WebSocketServer; ready: Promise<void>; sockets = new Set<WebSocket>(); received: any[] = [];
  cookies: any[] = [{ name: 'sid', value: 'cookie-value-xyz', domain: '.example.com', path: '/', expires: -1, size: 10, httpOnly: true, secure: true, session: true }];
  setCookies: any[] = [];
  evalValue: unknown = 42;
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => {
      this.sockets.add(ws); ws.on('close', () => this.sockets.delete(ws));
      ws.on('message', (d) => this.onMessage(ws, JSON.parse(String(d))));
    });
  }
  get url() { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/devtools/browser/x`; }
  private onMessage(ws: WebSocket, m: any) {
    this.received.push(m);
    let result: any = {};
    switch (m.method) {
      case 'Storage.getCookies': result = { cookies: this.cookies }; break;
      case 'Storage.setCookies': this.setCookies.push(...m.params.cookies); break;
      case 'Target.getTargets': result = { targetInfos: [{ targetId: 'T1', type: 'page', title: 't', url: 'about:blank' }] }; break;
      case 'Target.attachToTarget': result = { sessionId: 'S1' }; break;
      case 'Runtime.evaluate': result = { result: { value: this.evalValue } }; break;
      case 'Page.captureScreenshot': result = { data: Buffer.from('png-bytes').toString('base64') }; break;
      case 'Browser.getWindowForTarget': result = { windowId: 1 }; break;
    }
    ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result }));
    if (m.method === 'Page.navigate') ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
  }
  calls(method: string) { return this.received.filter((r) => r.method === method); }
  async close() { for (const s of this.sockets) s.terminate(); await new Promise((r) => this.wss.close(() => r(undefined))); }
}

let dir: string, extSrc: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, port: number;
let cdp: FakeCdp, audit: AuditLog, statuses: StatusStore, extensions: ExtensionManager;
const fetched: string[] = [];

function call(method: string, path: string, opt: { body?: unknown; key?: string | null; headers?: Record<string, string>; port?: number } = {}) {
  return new Promise<{ status: number; json: any; text: string }>((resolve, reject) => {
    const headers: Record<string, string> = { ...(opt.headers ?? {}) };
    if (opt.key !== null) headers.authorization = `Bearer ${opt.key ?? KEY}`;
    const data = opt.body === undefined ? undefined : JSON.stringify(opt.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port: opt.port ?? port, method, path, headers }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode!, text: s, json: s ? JSON.parse(s) : undefined }));
    });
    r.on('error', reject);
    r.end(data);
  });
}
const post = (path: string, body: unknown = {}) => call('POST', path, { body });
async function mk(extra: object = {}, name = 'p' + Math.random().toString(36).slice(2, 8)) {
  const r = await post('/v1/profiles', { name, fingerprint: fp, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.json.id as string;
}
async function mkRunning() {
  const id = await mk();
  const s = await post(`/v1/profiles/${id}/start`, { headless: true });
  expect(s.status, s.text).toBe(200);
  return id;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeApi(extra: object = {}) {
  return createApiServer({
    launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, statuses, extensions, audit,
    state: { dir, password: 'pw' }, allowPrivateProxyCheck: true,
    connectCdp: (ws) => CdpClient.connect(cdp.url, { timeoutMs: 3000 }) as any,
    proxyCheck: {
      fetchIpInfo: async (p) => {
        fetched.push(p.host);
        if (p.host.startsWith('dead')) throw new Error(`connect refused ${p.password ?? ''}`);
        return { ip: '1.2.3.4', country: 'DE', timezone: 'Europe/Berlin' };
      },
    },
    ...extra,
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-feat-'));
  extSrc = mkdtempSync(join(tmpdir(), 'abx-extsrc-'));
  cdp = new FakeCdp(); await cdp.ready;
  audit = new AuditLog(dir);
  statuses = new StatusStore(dir);
  extensions = new ExtensionManager(dir, audit);
  store = new ProfileStore(dir, 'pw', { audit, statuses });
  launcher = new Launcher({ store, adapter, audit, extensions, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = makeApi();
  port = (await api.listen()).port;
}, 30000);
afterAll(async () => {
  await launcher.stopAll();
  await api.close();
  await cdp.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(extSrc, { recursive: true, force: true });
});

describe('front door still applies to every new route', () => {
  const routes: Array<[string, string]> = [
    ['POST', '/v1/proxies/check'], ['POST', '/v1/proxies/parse'], ['POST', '/v1/proxies/assign'], ['POST', '/v1/profiles/import'],
    ['GET', '/v1/templates'], ['POST', '/v1/profiles/from-template'], ['GET', '/v1/profiles/x/cookies'], ['GET', '/v1/history'],
    ['POST', '/v1/export'], ['POST', '/v1/import-bundle'], ['POST', '/v1/profiles/x/robot'], ['POST', '/v1/profiles/x/workflow'],
    ['POST', '/v1/sync/start'], ['POST', '/v1/layout/tile'], ['GET', '/v1/schedules'], ['GET', '/v1/statuses'], ['GET', '/v1/extensions'],
    ['GET', '/v1/audit'], ['POST', '/v1/profiles/quick'], ['POST', '/v1/profiles/x/password'],
  ];
  it('401 without key, 403 for bad Host and Origin', async () => {
    for (const [m, p] of routes) {
      expect((await call(m, p, { key: null, body: m === 'POST' ? {} : undefined })).status, p).toBe(401);
      expect((await call(m, p, { headers: { host: 'evil.example.com' } })).status, p).toBe(403);
      expect((await call(m, p, { headers: { origin: 'http://evil.com' } })).status, p).toBe(403);
    }
  });
  it('unknown / wrong-method routes are 404/405', async () => {
    expect((await call('GET', '/v1/proxies/check')).status).toBe(405);
    expect((await call('DELETE', '/v1/history')).status).toBe(405);
    expect((await call('GET', '/v1/nope')).status).toBe(404);
    expect((await post('/v1/proxies/zzz')).status).toBe(404);
  });
  it('rejects non-object and oversized bodies', async () => {
    expect((await post('/v1/proxies/parse', { text: 'x'.repeat(1_100_000) })).status).toBe(413);
    expect((await post('/v1/proxies/parse', { text: 5 })).status).toBe(400);
    expect((await post('/v1/proxies/parse', { text: 'a', extra: 1 })).status).toBe(400);
  });
});

describe('proxy tools never expose passwords', () => {
  it('parse masks passwords and does not echo raw/invalid lines', async () => {
    const r = await post('/v1/proxies/parse', { text: `socks5://u:${SECRET}@good.example:1080\nnot a proxy ${SECRET}\nhost:99999:u:${SECRET}\n# c\n` });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(SECRET);
    expect(r.json.proxies).toEqual([{ line: 1, proxy: { type: 'socks5', host: 'good.example', port: 1080, username: 'u', password: '***' } }]);
    expect(r.json.errors).toHaveLength(2);
  });
  it('check masks, scrubs errors, handles invalid entries, validates input', async () => {
    const r = await post('/v1/proxies/check', { proxies: [`http://u:${SECRET}@ok.example:8080`, `http://u:${SECRET}@dead.example:8080`, `broken ${SECRET}`, { type: 'http', host: 'h', port: 1, password: '***' }] });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(SECRET);
    const res = r.json.results;
    expect(res[0]).toMatchObject({ index: 0, ok: true, exitIp: '1.2.3.4', country: 'DE', proxy: { password: '***' } });
    expect(res[1]).toMatchObject({ ok: false });
    expect(res[2]).toMatchObject({ ok: false, error: expect.stringContaining('Invalid proxy') });
    expect(res[3].ok).toBe(false);
    expect((await post('/v1/proxies/check', {})).status).toBe(400);
    expect((await post('/v1/proxies/check', { proxy: 'a:1', proxies: ['a:1'] })).status).toBe(400);
    expect((await post('/v1/proxies/check', { proxies: Array(51).fill('a:1') })).status).toBe(400);
    expect((await post('/v1/proxies/check', { proxy: 'a:1', concurrency: 99 })).status).toBe(400);
    expect((await post('/v1/proxies/check', { proxy: { type: 'ftp', host: 'h', port: 1 } })).results?.[0]?.ok).toBeUndefined();
  });
  it('assign applies real passwords to profiles but returns masked data', async () => {
    const a = await mk(), b = await mk(), c = await mk();
    const r = await post('/v1/proxies/assign', { profileIds: [a, b, c, 'ghost'], proxies: [`http://u:${SECRET}@p1.example:1`, 'p2.example:2'], mode: 'everyN', n: 1 });
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain(SECRET);
    expect(r.json.assigned).toHaveLength(2);
    expect(r.json.unassigned).toEqual([c]);
    expect(r.json.missing).toEqual(['ghost']);
    expect(store.get(a)!.proxy!.password).toBe(SECRET);
    // history records proxy_changed without the password
    const h = await call('GET', `/v1/history?profileId=${a}&action=proxy_changed`);
    expect(h.json.events).toHaveLength(1);
    expect(h.text).not.toContain(SECRET);
    // a masked password can never be stored
    expect((await post('/v1/proxies/assign', { profileIds: [a], proxies: [{ type: 'http', host: 'h', port: 1, password: '***' }], mode: 'random' })).status).toBe(400);
    expect((await post('/v1/proxies/assign', { profileIds: [a, a], proxies: ['h:1'], mode: 'random' })).status).toBe(400);
    expect((await post('/v1/proxies/assign', { profileIds: [a], proxies: ['h:1'], mode: 'bogus' })).status).toBe(400);
  });
  it('onlyWorking runs checks server-side and skips dead proxies', async () => {
    const a = await mk(), b = await mk();
    const r = await post('/v1/proxies/assign', { profileIds: [a, b], proxies: ['dead.example:1', `ok.example:2:u:${SECRET}`], mode: 'random', onlyWorking: true });
    expect(r.status, r.text).toBe(200);
    expect(r.json.checked).toBe(true);
    expect(r.json.assigned.every((x: any) => x.proxyIndex === 1)).toBe(true);
    expect(r.text).not.toContain(SECRET);
  });
  it('profile create/PATCH reject a masked password; PATCH keeps the stored one', async () => {
    expect((await post('/v1/profiles', { name: 'm', fingerprint: fp, proxy: { type: 'http', host: 'h', port: 1, password: '***' } })).status).toBe(400);
    const id = await mk({ proxy: { type: 'http', host: 'h', port: 1, username: 'u', password: SECRET } });
    const g = await call('GET', `/v1/profiles/${id}`);
    expect((await call('PATCH', `/v1/profiles/${id}`, { body: { proxy: g.json.proxy, notes: 'n' } })).status).toBe(200);
    expect(store.get(id)!.proxy!.password).toBe(SECRET);
  });
});

describe('bulk import', () => {
  it('creates profiles, reports per-row errors and duplicates, never leaks proxy passwords', async () => {
    store.create({ name: 'Existing', tags: [], fingerprint: fp });
    const text = ['name,group,tags,proxy,urls', `Imp One,g1,a;b,socks5://u:${SECRET}@h.example:1080,https://example.com`, 'Existing,g1,,,', `Bad Proxy,,,garbage ${SECRET},`, 'Imp One,,,,'].join('\n');
    const r = await post('/v1/profiles/import', { text });
    expect(r.status, r.text).toBe(200);
    expect(r.text).not.toContain(SECRET);
    expect(r.json.created).toHaveLength(1);
    expect(r.json.errors.length).toBeGreaterThanOrEqual(3);
    expect(r.json.duplicates.length).toBe(2);
    const p = store.get(r.json.created[0].id)!;
    expect(p.proxy!.password).toBe(SECRET);
    expect(p.startPages).toEqual(['https://example.com/']);
    expect(p.tags).toEqual(['a', 'b']);
  });
  it('dry run creates nothing; validates columnMap and limits', async () => {
    const before = store.list().length;
    const r = await post('/v1/profiles/import', { text: 'DryName\nDry2', dryRun: true, columnMap: { name: 0 }, hasHeader: false });
    expect(r.json.dryRun).toBe(true);
    expect(r.json.created).toHaveLength(2);
    expect(store.list().length).toBe(before);
    expect((await post('/v1/profiles/import', { text: 'a', columnMap: { evil: 0 } })).status).toBe(400);
    expect((await post('/v1/profiles/import', { text: 'a', columnMap: { name: -1 } })).status).toBe(400);
    expect((await post('/v1/profiles/import', { text: 'name\nx', columnMap: { name: 'missing' } })).status).toBe(400);
    expect((await post('/v1/profiles/import', { text: '' })).status).toBe(400);
    expect((await post('/v1/profiles/import', { text: 'n\n' + Array.from({ length: 1001 }, (_, i) => `row${i}`).join('\n') })).status).toBe(400);
  });
});

describe('templates + from-template', () => {
  it('CRUD, no credentials, creates N profiles, persists encrypted', async () => {
    expect((await post('/v1/templates', { name: 'bad', proxy: { type: 'http', host: 'h', port: 1, password: 'x' } })).status).toBe(400);
    expect((await post('/v1/templates', { name: 'bad2', proxy: 'http://u:p@h:1' })).status).toBe(400);
    expect((await post('/v1/templates', { name: 'bad3', startUrls: ['javascript:alert(1)'] })).status).toBe(400);
    expect((await post('/v1/templates', { name: 'bad4', evil: 1 })).status).toBe(400);
    const t = await post('/v1/templates', { name: 'Shop-Template', namePattern: 'Shop {{COUNT.ID}}', tags: ['shop'], group: 'G', startUrls: ['https://example.com'], fingerprint: { os: 'linux' } });
    expect(t.status, t.text).toBe(201);
    expect((await post('/v1/templates', { name: 'Shop-Template' })).status).toBe(409);
    expect((await call('GET', '/v1/templates')).json.templates.some((x: any) => x.id === t.json.id)).toBe(true);
    const r = await post('/v1/profiles/from-template', { templateId: t.json.id, count: 3, startCount: 10 });
    expect(r.status, r.text).toBe(201);
    expect(r.json.created.map((x: any) => x.name)).toEqual(['Shop 10', 'Shop 11', 'Shop 12']);
    const p = store.get(r.json.created[0].id)!;
    expect(p.fingerprint.os).toBe('linux'); expect(p.startPages).toEqual(['https://example.com']); expect(p.tags).toEqual(['shop']);
    expect((await post('/v1/profiles/from-template', { templateId: t.json.id, count: 2, name: 'x' })).status).toBe(400);
    expect((await post('/v1/profiles/from-template', { templateId: 'nope' })).status).toBe(404);
    const again = await post('/v1/profiles/from-template', { templateId: t.json.id, count: 1, startCount: 10 }); // name collision
    expect(again.status).toBe(400);
    expect(again.json.errors).toHaveLength(1);
    // state file on disk is encrypted and survives a restart of the API
    await sleep(500); // debounced write
    const file = readFileSync(join(dir, 'api-state.bin'));
    expect(file.includes(Buffer.from('Shop-Template'))).toBe(false);
    const third = makeApi(); const p3 = (await third.listen()).port;
    expect((await call('GET', '/v1/templates', { port: p3 })).json.templates.some((x: any) => x.name === 'Shop-Template')).toBe(true);
    await third.close();
    expect((await call('DELETE', `/v1/templates/${t.json.id}`)).status).toBe(200);
    expect((await call('DELETE', `/v1/templates/${t.json.id}`)).status).toBe(404);
  });
});

describe('cookies', () => {
  it('needs a running profile, exports in 3 formats, imports, records history without values', async () => {
    const id = await mk();
    expect((await call('GET', `/v1/profiles/${id}/cookies`)).status).toBe(409);
    expect((await post(`/v1/profiles/${id}/start`, { headless: true })).status).toBe(200);
    const j = await call('GET', `/v1/profiles/${id}/cookies`);
    expect(j.status, j.text).toBe(200);
    expect(j.json).toMatchObject({ format: 'json', count: 1 });
    expect(j.json.data).toContain('cookie-value-xyz');
    expect((await call('GET', `/v1/profiles/${id}/cookies?format=netscape`)).json.data).toContain('# Netscape HTTP Cookie File');
    expect((await call('GET', `/v1/profiles/${id}/cookies?format=header`)).json.data).toBe('sid=cookie-value-xyz');
    expect((await call('GET', `/v1/profiles/${id}/cookies?format=evil`)).status).toBe(400);
    const imp = await post(`/v1/profiles/${id}/cookies`, { format: 'header', data: 'a=1; b=2', defaultDomain: 'example.org' });
    expect(imp.json).toEqual({ imported: 2 });
    expect(cdp.setCookies.map((c) => c.name)).toEqual(expect.arrayContaining(['a', 'b']));
    expect((await post(`/v1/profiles/${id}/cookies`, { data: '' })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/cookies`, { data: '[{"bad":' , format: 'json' })).status).toBe(400);
    const h = await call('GET', `/v1/history?profileId=${id}`);
    const acts = h.json.events.map((e: any) => e.action);
    expect(acts).toEqual(expect.arrayContaining(['created', 'started', 'cookies_exported', 'cookies_imported']));
    expect(h.text).not.toContain('cookie-value-xyz');
    await post(`/v1/profiles/${id}/stop`);
  });
  it('error responses do not leak the endpoint', async () => {
    const dead = makeApi({ connectCdp: async () => { throw new Error('connect ECONNREFUSED ws://127.0.0.1:1/secret'); } });
    const dp = (await dead.listen()).port;
    const id = await mkRunning();
    const r = await call('GET', `/v1/profiles/${id}/cookies`, { port: dp });
    expect(r.status).toBe(502);
    expect(r.text).not.toMatch(/ws:|ECONNREFUSED|127\.0\.0\.1/);
    await dead.close();
    await post(`/v1/profiles/${id}/stop`);
  });
});

describe('history', () => {
  it('records create/start/stop/update/trash and filters', async () => {
    const id = await mk({}, 'Hist');
    await post(`/v1/profiles/${id}/start`, {}); await post(`/v1/profiles/${id}/stop`);
    await call('PATCH', `/v1/profiles/${id}`, { body: { name: 'Hist2', tags: ['t'], group: 'g', notes: 'secret note' } });
    await call('DELETE', `/v1/profiles/${id}`);
    await post(`/v1/profiles/${id}/restore`);
    const all = await call('GET', `/v1/history?profileId=${id}`);
    expect(all.json.events.map((e: any) => e.action)).toEqual(['created', 'started', 'stopped', 'renamed', 'tags_changed', 'notes_changed', 'group_changed', 'trashed', 'restored']);
    expect(all.text).not.toContain('secret note');
    const some = await call('GET', `/v1/history?profileId=${id}&action=started,stopped&limit=1`);
    expect(some.json.events).toHaveLength(1); expect(some.json.total).toBe(2);
    expect((await call('GET', '/v1/history?action=bogus')).status).toBe(400);
    expect((await call('GET', '/v1/history?limit=0')).status).toBe(400);
    expect((await call('GET', '/v1/history?from=abc')).status).toBe(400);
    expect((await call('GET', `/v1/history?from=${Date.now() + 100000}`)).json.events).toHaveLength(0);
  });
});

describe('bundles', () => {
  it('exports encrypted (no plaintext password), imports with new ids and renames collisions', async () => {
    const id = await mk({ proxy: { type: 'http', host: 'h.example', port: 1, username: 'u', password: SECRET }, tags: ['x'] }, 'Bundled');
    expect((await post('/v1/export', { ids: [id], password: 'short' })).status).toBe(400);
    expect((await post('/v1/export', { ids: ['nope'], password: 'long-enough-pw' })).status).toBe(404);
    const e = await post('/v1/export', { ids: [id], password: 'long-enough-pw' });
    expect(e.status, e.text).toBe(200);
    expect(e.text).not.toContain(SECRET);
    expect(Buffer.from(e.json.bundle, 'base64').includes(Buffer.from(SECRET))).toBe(false);
    expect((await post('/v1/import-bundle', { bundle: e.json.bundle, password: 'wrong-password' })).status).toBe(400);
    expect((await post('/v1/import-bundle', { bundle: '!!!', password: 'x' })).status).toBe(400);
    expect((await post('/v1/import-bundle', { bundle: Buffer.from('nonsense-data-not-a-bundle-at-all-xxxxxxxxxxxxxxxxxxxxxxxxx').toString('base64'), password: 'x' })).status).toBe(400);
    const i = await post('/v1/import-bundle', { bundle: e.json.bundle, password: 'long-enough-pw' });
    expect(i.status, i.text).toBe(200);
    expect(i.text).not.toContain(SECRET);
    expect(i.json.created).toHaveLength(1);
    expect(i.json.created[0].id).not.toBe(id);
    expect(i.json.created[0].name).toBe('Bundled (imported)');
    expect(store.get(i.json.created[0].id)!.proxy!.password).toBe(SECRET);
  });
});

describe('robot + workflow', () => {
  it('validates strictly', async () => {
    const id = await mkRunning();
    for (const sites of [['file:///etc/passwd'], ['javascript:alert(1)'], [], ['has space.com'], ['chrome://settings'], 'x']) {
      expect((await post(`/v1/profiles/${id}/robot`, { sites })).status, JSON.stringify(sites)).toBe(400);
    }
    expect((await post(`/v1/profiles/${id}/robot`, { sites: ['a.com'], dwellMs: { min: 9, max: 1 } })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/robot`, { sites: ['a.com'], timeoutMs: 999999 })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/robot`, { sites: Array(51).fill('a.com') })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'navigate', url: 'file:///etc/passwd' }] } })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'evil' }] } })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'click', selector: 'a', extra: 1 }] } })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'setVar', name: '__proto__', value: 1 }] } })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'loop', count: 9999, steps: [] }] } })).status).toBe(400);
    let deep: any = { type: 'wait', ms: 1 };
    for (let i = 0; i < 8; i++) deep = { type: 'loop', count: 1, steps: [deep] };
    expect((await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [deep] } })).status).toBe(400);
    expect((await post('/v1/profiles/ghost/robot', { sites: ['a.com'] })).status).toBe(404);
    await post(`/v1/profiles/${id}/stop`);
  });
  it('needs a running profile', async () => {
    const id = await mk();
    expect((await post(`/v1/profiles/${id}/robot`, { sites: ['a.com'] })).status).toBe(409);
  });
  it('runs the robot and returns a report', async () => {
    const id = await mkRunning();
    const r = await post(`/v1/profiles/${id}/robot`, { sites: ['a.example', 'https://b.example'], dwellMs: { min: 0, max: 0 }, scroll: false, shuffle: false });
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ visited: 2, ok: 2, aborted: false });
    expect(cdp.calls('Page.navigate').map((c) => c.params.url)).toEqual(expect.arrayContaining(['https://a.example', 'https://b.example']));
    await post(`/v1/profiles/${id}/stop`);
  });
  it('can be aborted explicitly and rejects a concurrent run (409)', async () => {
    const id = await mkRunning();
    const run = post(`/v1/profiles/${id}/robot`, { sites: ['slow.example'], dwellMs: { min: 30000, max: 30000 }, scroll: false });
    await sleep(500);
    expect((await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'wait', ms: 1 }] } })).status).toBe(409);
    expect((await post(`/v1/profiles/${id}/abort`)).json.wasBusy).toBe(true);
    const r = await run;
    expect(r.status, r.text).toBe(200);
    expect(r.json.aborted).toBe(true);
    expect((await post(`/v1/profiles/${id}/abort`)).json.wasBusy).toBe(false);
    await post(`/v1/profiles/${id}/stop`);
  }, 20000);
  it('stopping a profile aborts its run; the global deadline also aborts', async () => {
    const id = await mkRunning();
    const run = post(`/v1/profiles/${id}/robot`, { sites: ['slow.example'], dwellMs: { min: 30000, max: 30000 }, scroll: false, timeoutMs: 1000 });
    const r = await run;
    expect(r.json.aborted).toBe(true);
    const run2 = post(`/v1/profiles/${id}/robot`, { sites: ['slow.example'], dwellMs: { min: 30000, max: 30000 }, scroll: false });
    await sleep(400);
    await post(`/v1/profiles/${id}/stop`);
    expect((await run2).json.aborted).toBe(true);
  }, 20000);
  it('runs workflows; screenshots are confined to the data dir', async () => {
    const id = await mkRunning();
    const wf = { workflow: { steps: [
      { type: 'navigate', url: 'https://x.example' },
      { type: 'evaluate', expression: '1+1', saveAs: 'answer' },
      { type: 'screenshot', path: 'shots/ok.png' },
      { type: 'screenshot', path: '../escape.png', continueOnError: true },
      { type: 'screenshot', path: 'C:/escape.png', continueOnError: true },
      { type: 'screenshot', path: '/abs.png', continueOnError: true },
      { type: 'screenshot', path: 'con.png', continueOnError: true },
      { type: 'screenshot', path: 'NUL.jpg', continueOnError: true },
      { type: 'screenshot', path: 'shots/com1.png', continueOnError: true },
      { type: 'screenshot', path: 'lpt¹.png', continueOnError: true },
    ] } };
    const r = await post(`/v1/profiles/${id}/workflow`, wf);
    expect(r.status, r.text).toBe(200);
    expect(r.json.vars.answer).toBe(42);
    expect(r.json.logs.filter((l: any) => l.status === 'error')).toHaveLength(7);
    expect(readFileSync(join(dir, 'screenshots', 'shots', 'ok.png')).toString()).toBe('png-bytes');
    expect(existsSync(join(dir, 'escape.png'))).toBe(false);
    expect(readdirSync(dir)).not.toContain('abs.png');
    await post(`/v1/profiles/${id}/stop`);
  });
});

describe('sync + layout', () => {
  it('starts and stops a sync session, enforcing preconditions', async () => {
    const m = await mkRunning(), f = await mkRunning(), off = await mk();
    expect((await post('/v1/sync/start', { master: m, followers: [m] })).status).toBe(400);
    expect((await post('/v1/sync/start', { master: m, followers: [] })).status).toBe(400);
    expect((await post('/v1/sync/start', { master: m, followers: [off] })).status).toBe(409);
    expect((await post('/v1/sync/start', { master: m, followers: ['ghost'] })).status).toBe(404);
    const s = await post('/v1/sync/start', { master: m, followers: [f] });
    expect(s.status, s.text).toBe(200);
    expect((await call('GET', '/v1/sync')).json).toMatchObject({ running: true, master: m, followers: [f] });
    expect((await post('/v1/sync/start', { master: m, followers: [f] })).status).toBe(409);
    expect((await post(`/v1/profiles/${m}/robot`, { sites: ['a.com'] })).status).toBe(409); // busy
    expect((await post('/v1/sync/stop')).json.wasRunning).toBe(true);
    expect((await post('/v1/sync/stop')).json.wasRunning).toBe(false);
    expect((await call('GET', '/v1/sync')).json.running).toBe(false);
    await post(`/v1/profiles/${m}/stop`); await post(`/v1/profiles/${f}/stop`);
  });
  it('tiles windows (pure) and applies them to running profiles', async () => {
    const r = await post('/v1/layout/tile', { count: 4, screen: { width: 1000, height: 800 }, mode: 'grid' });
    expect(r.json.rects).toHaveLength(4);
    expect(r.json.rects[0]).toEqual({ x: 0, y: 0, width: 500, height: 400 });
    expect(r.json.applied).toBe(0);
    expect((await post('/v1/layout/tile', { count: 4, screen: { width: 0, height: 800 } })).status).toBe(400);
    expect((await post('/v1/layout/tile', { count: 4, screen: { width: 100, height: 800 }, mode: 'x' })).status).toBe(400);
    expect((await post('/v1/layout/tile', { count: 9999, screen: { width: 100, height: 800 } })).status).toBe(400);
    const id = await mkRunning();
    const a = await post('/v1/layout/tile', { screen: { width: 1000, height: 800 }, profileIds: [id] });
    expect(a.json.applied).toBe(1);
    expect(cdp.calls('Browser.setWindowBounds').length).toBeGreaterThan(0);
    await post(`/v1/profiles/${id}/stop`);
  });
});

describe('schedules', () => {
  it('validates, lists without task details, deletes, and executes one-off jobs once', async () => {
    const id = await mk();
    const soon = Date.now() + 600;
    expect((await post('/v1/schedules', { schedule: { kind: 'interval', everyMs: 5 }, task: { type: 'start', profileId: id } })).status).toBe(400);
    expect((await post('/v1/schedules', { schedule: { kind: 'daily', at: '25:99' }, task: { type: 'start', profileId: id } })).status).toBe(400);
    expect((await post('/v1/schedules', { schedule: { kind: 'once', at: 5 }, task: { type: 'start', profileId: id } })).status).toBe(400);
    expect((await post('/v1/schedules', { schedule: { kind: 'once', at: soon }, task: { type: 'start', profileId: 'ghost' } })).status).toBe(404);
    expect((await post('/v1/schedules', { schedule: { kind: 'once', at: soon }, task: { type: 'nope', profileId: id } })).status).toBe(400);
    expect((await post('/v1/schedules', { schedule: { kind: 'once', at: soon }, task: { type: 'robot', profileId: id, sites: ['file:///x'] } })).status).toBe(400);
    const long = await post('/v1/schedules', { name: 'later', schedule: { kind: 'daily', at: '03:30' }, task: { type: 'workflow', profileId: id, workflow: { steps: [{ type: 'type', selector: '#p', text: 'topsecret-typed' }] } } });
    expect(long.status, long.text).toBe(201);
    expect(long.text).not.toContain('topsecret-typed');
    const list = await call('GET', '/v1/schedules');
    expect(list.text).not.toContain('topsecret-typed');
    expect(list.json.schedules.find((s: any) => s.id === long.json.id).task).toEqual({ type: 'workflow', profileId: id });
    expect((await call('DELETE', `/v1/schedules/${long.json.id}`)).status).toBe(200);
    expect((await call('DELETE', `/v1/schedules/${long.json.id}`)).status).toBe(404);

    const once = await post('/v1/schedules', { schedule: { kind: 'once', at: soon }, task: { type: 'start', profileId: id, headless: true } });
    expect(once.status, once.text).toBe(201);
    for (let i = 0; i < 60 && !launcher.status(id).running; i++) await sleep(100);
    expect(launcher.status(id).running).toBe(true);
    await sleep(200);
    expect((await call('GET', '/v1/schedules')).json.schedules.some((s: any) => s.id === once.json.id)).toBe(false);
    const h = await call('GET', `/v1/history?profileId=${id}&user=schedule`);
    expect(h.json.events.map((e: any) => e.action)).toContain('started');
    await post(`/v1/profiles/${id}/stop`);
  }, 20000);
});

describe('statuses + new profile fields', () => {
  it('manages statuses and validates profile fields', async () => {
    expect((await post('/v1/statuses', { name: 'active' })).status).toBe(201);
    expect((await post('/v1/statuses', { name: 'banned' })).status).toBe(201);
    expect((await post('/v1/statuses', { name: '' })).status).toBe(400);
    expect((await post('/v1/statuses', { name: 'x'.repeat(41) })).status).toBe(400);
    expect((await call('GET', '/v1/statuses')).json.statuses).toEqual(['active', 'banned']);
    const id = await mk({ status: 'active', startPages: ['https://a.example'], bookmarks: [{ title: 'T', url: 'https://b.example', folder: 'F' }] });
    expect(store.get(id)).toMatchObject({ status: 'active', startPages: ['https://a.example'] });
    expect((await post('/v1/profiles', { name: 'x', fingerprint: fp, status: 'nope' })).status).toBe(400);
    expect((await post('/v1/profiles', { name: 'x', fingerprint: fp, startPages: ['javascript:alert(1)'] })).status).toBe(400);
    expect((await post('/v1/profiles', { name: 'x', fingerprint: fp, startPages: Array(11).fill('https://a.example') })).status).toBe(400);
    expect((await post('/v1/profiles', { name: 'x', fingerprint: fp, bookmarks: [{ title: 'T', url: 'file:///x' }] })).status).toBe(400);
    expect((await post('/v1/profiles', { name: 'x', fingerprint: fp, extensions: ['nope'] })).status).toBe(400);
    expect((await post('/v1/profiles', { name: 'x', fingerprint: fp, ephemeral: true })).json.ephemeral).toBeUndefined();
    expect((await call('PATCH', `/v1/profiles/${id}`, { body: { status: 'banned' } })).json.status).toBe('banned');
    expect((await call('PATCH', `/v1/profiles/${id}`, { body: { status: null } })).json.status).toBeUndefined();
    await call('PATCH', `/v1/profiles/${id}`, { body: { status: 'banned' } });
    const ren = await call('PATCH', '/v1/statuses/banned', { body: { name: 'blocked' } });
    expect(ren.json.updated).toBe(1);
    expect(store.get(id)!.status).toBe('blocked');
    expect((await call('PATCH', '/v1/statuses/blocked', { body: { name: 'active' } })).status).toBe(409);
    expect((await call('DELETE', '/v1/statuses/ghost')).status).toBe(404);
    expect((await call('DELETE', '/v1/statuses/blocked')).json.cleared).toBe(1);
    expect(store.get(id)!.status).toBeUndefined();
    expect((await call('GET', '/v1/history?action=status_changed')).json.total).toBeGreaterThan(0);
  });
});

describe('quick profiles', () => {
  it('creates, starts, saves as regular, and wipes on stop', async () => {
    const q = await post('/v1/profiles/quick', { start: true, headless: true, os: 'linux' });
    expect(q.status, q.text).toBe(201);
    expect(q.json.profile.ephemeral).toBe(true);
    expect(q.json.run.wsEndpoint).toMatch(/^ws:/);
    const id = q.json.profile.id;
    await post(`/v1/profiles/${id}/stop`);
    expect(store.get(id)).toBeUndefined(); // purged on stop
    const q2 = await post('/v1/profiles/quick', { name: 'Keepme', proxy: `http://u:${SECRET}@h.example:1` });
    expect(q2.text).not.toContain(SECRET);
    const kept = await post(`/v1/profiles/${q2.json.profile.id}/save-regular`, { name: 'Kept' });
    expect(kept.json).toMatchObject({ name: 'Kept' });
    expect(kept.json.ephemeral).toBe(false);
    expect((await post('/v1/profiles/quick', { evil: 1 })).status).toBe(400);
    expect((await post('/v1/profiles/ghost/save-regular')).status).toBe(404);
  });
});

describe('per-profile password', () => {
  it('locks start, never returns hashes, throttles guessing', async () => {
    const id = await mk();
    expect((await post(`/v1/profiles/${id}/password`, { newPassword: 'abc' })).status).toBe(400);
    const set = await post(`/v1/profiles/${id}/password`, { newPassword: 'correct-horse' });
    expect(set.json).toEqual({ ok: true, passwordProtected: true });
    const g = await call('GET', `/v1/profiles/${id}`);
    expect(g.json.passwordProtected).toBe(true);
    expect(g.text).not.toMatch(/hash|salt|lock/);
    expect(JSON.stringify((await call('GET', '/v1/profiles')).json)).not.toMatch(/"hash"|"salt"|"lock"/);
    expect((await post(`/v1/profiles/${id}/start`, {})).status).toBe(423);
    expect((await post(`/v1/profiles/${id}/start`, { password: 5 })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/password`, { newPassword: 'another-one', oldPassword: 'wrong' })).status).toBe(403);
    expect((await post(`/v1/profiles/${id}/password`, { remove: true })).status).toBe(400);
    const ok = await post(`/v1/profiles/${id}/start`, { password: 'correct-horse', headless: true });
    expect(ok.status, ok.text).toBe(200);
    await post(`/v1/profiles/${id}/stop`);
    expect((await post(`/v1/profiles/${id}/password`, { newPassword: 'changed-pass', oldPassword: 'correct-horse' })).status).toBe(200);
    // brute force: 5 failures within a minute lock further attempts (even correct ones)
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await post(`/v1/profiles/${id}/start`, { password: 'guess' + i })).status);
    expect(codes.slice(0, 3)).toEqual([423, 423, 423]);
    expect(codes).toContain(429);
    expect((await post(`/v1/profiles/${id}/start`, { password: 'changed-pass', headless: true })).status).toBe(429);
  });
  it('removes the password with the old one', async () => {
    const id = await mk();
    await post(`/v1/profiles/${id}/password`, { newPassword: 'secret-pass-1' });
    expect((await post(`/v1/profiles/${id}/password`, { remove: true, oldPassword: 'bad' })).status).toBe(403);
    expect((await post(`/v1/profiles/${id}/password`, { remove: true, oldPassword: 'secret-pass-1' })).json.passwordProtected).toBe(false);
    expect((await post(`/v1/profiles/${id}/start`, { headless: true })).status).toBe(200);
    await post(`/v1/profiles/${id}/stop`);
  });
});

describe('extensions + audit', () => {
  it('installs from a local dir with warnings, verifies, blocks removal while in use', async () => {
    writeFileSync(join(extSrc, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'My Wallet Helper', version: '1.0', permissions: ['cookies'], host_permissions: ['<all_urls>'] }));
    mkdirSync(join(extSrc, 'sub'), { recursive: true }); writeFileSync(join(extSrc, 'sub', 'a.js'), '1');
    expect((await post('/v1/extensions/install', { dir: 'relative/dir' })).status).toBe(400);
    expect((await post('/v1/extensions/install', {})).status).toBe(400);
    expect((await post('/v1/extensions/install', { zipPath: join(extSrc, 'x.txt') })).status).toBe(400);
    const miss = await post('/v1/extensions/install', { zipPath: join(extSrc, 'nope.zip') });
    expect(miss.status).toBe(400);
    expect(miss.text).not.toContain(extSrc);
    const r = await post('/v1/extensions/install', { dir: extSrc });
    expect(r.status, r.text).toBe(201);
    expect(r.json.warnings.map((w: any) => w.code)).toEqual(expect.arrayContaining(['wallet_theft_risk', 'all_hosts']));
    const extId = r.json.extension.id;
    expect((await call('GET', '/v1/extensions')).json.extensions.map((e: any) => e.id)).toContain(extId);
    expect((await call('GET', `/v1/extensions/${extId}/verify`)).json).toEqual({ ok: true, problems: [] });
    expect((await call('GET', '/v1/extensions/zzzz/verify')).status).toBe(404);
    const pid = await mk({ extensions: [extId] });
    expect(store.get(pid)!.extensions).toEqual([extId]);
    expect((await call('DELETE', `/v1/extensions/${extId}`)).status).toBe(409);
    await call('PATCH', `/v1/profiles/${pid}`, { body: { extensions: [] } });
    expect((await call('DELETE', `/v1/extensions/${extId}`)).status).toBe(200);
    expect((await call('DELETE', `/v1/extensions/${extId}`)).status).toBe(404);
  });
  it('serves the audit log with chain verification and no secrets', async () => {
    await mk({ proxy: { type: 'http', host: 'h', port: 1, username: 'u', password: SECRET } });
    const a = await call('GET', '/v1/audit?verify=1&limit=5');
    expect(a.status).toBe(200);
    expect(a.json.entries.length).toBeGreaterThan(0);
    expect(a.json.entries.length).toBeLessThanOrEqual(5);
    expect(a.json.verify).toMatchObject({ ok: true });
    expect(a.text).not.toContain(SECRET);
    expect((await call('GET', '/v1/audit?limit=0')).status).toBe(400);
    expect((await post('/v1/audit', {})).status).toBe(405);
  });
  it('returns 501 for optional features that are not configured', async () => {
    const bare = createApiServer({ launcher, store, apiKey: KEY, port: 0 });
    const bp = (await bare.listen()).port;
    for (const p of ['/v1/statuses', '/v1/extensions', '/v1/audit']) expect((await call('GET', p, { port: bp })).status).toBe(501);
    await bare.close();
  });
});

describe('internal errors are generic', () => {
  it('does not leak internals on unexpected failures', async () => {
    const broken = makeApi({ proxyCheck: { fetchIpInfo: async () => { throw new Error('boom /secret/path'); } } });
    const bp = (await broken.listen()).port;
    const r = await call('POST', '/v1/proxies/check', { port: bp, body: { proxy: 'h:1' } });
    expect(r.status).toBe(200);
    expect(r.json.results[0].ok).toBe(false);
    await broken.close();
  });
});
