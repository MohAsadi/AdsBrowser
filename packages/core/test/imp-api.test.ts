import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { CdpClient } from '../src/automation/index.js';
import { writeXlsx } from '../src/data/xlsxWriter.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'imp-key-123456';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = { id: 'fake', locate: async () => process.execPath, version: async () => '1', buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`] };
const fx = (n: string) => readFileSync(fileURLToPath(new URL('./fixtures/import/' + n, import.meta.url)), 'utf8');

class FakeCdp {
  wss: WebSocketServer; ready: Promise<void>; sockets = new Set<WebSocket>(); received: any[] = [];
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => { this.sockets.add(ws); ws.on('close', () => this.sockets.delete(ws)); ws.on('message', (d) => { const m = JSON.parse(String(d)); this.received.push(m); ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result: {} })); }); });
  }
  get url() { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/devtools/browser/x`; }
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
const preview = (b: object) => post('/v1/import/preview', b);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-imp-'));
  cdp = new FakeCdp(); await cdp.ready;
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' }, connectCdp: () => CdpClient.connect(cdp.url, { timeoutMs: 3000 }) as any });
  port = (await api.listen()).port;
}, 30000);
afterAll(async () => { await launcher.stopAll(); await api.close(); await cdp.close(); store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe('front door and input checks', () => {
  it('401 without a key on every import / diagnose route', async () => {
    for (const [m, p] of [['GET', '/v1/import/formats'], ['POST', '/v1/import/preview'], ['POST', '/v1/import/commit'], ['GET', '/v1/import/pending'], ['POST', '/v1/import/pending/discard'], ['GET', '/v1/diagnose/checkers'], ['POST', '/v1/profiles/x/diagnose']] as const) {
      expect((await call(m, p, { key: null, body: m === 'POST' ? {} : undefined })).status, p).toBe(401);
    }
  });
  it('lists formats with the confidence of every column name', async () => {
    const r = await call('GET', '/v1/import/formats');
    expect(r.status).toBe(200);
    expect(r.json.formats.map((f: any) => f.id)).toEqual(['adspower', 'dolphin', 'multilogin', 'generic']);
    const ap = r.json.formats[0];
    expect(ap.fields.proxyType.confidence).toBe('verified');
    expect(r.json.formats[1].fields.name.confidence).toBe('assumed');
    expect(ap.fields.ipchecker.unused).toMatch(/IP checker/);
    expect(r.json.limits.rows).toBe(2000);
  });
  it('rejects bad bodies: unknown keys, both/neither source, bad base64, unknown format, bad column map, encrypted zip', async () => {
    expect((await preview({ text: 'name\nA', extra: 1 })).status).toBe(400);
    expect((await preview({})).status).toBe(400);
    expect((await preview({ text: 'name\nA', base64: 'QQ==' })).status).toBe(400);
    expect((await preview({ base64: '***not base64***' })).status).toBe(400);
    expect((await preview({ text: 'name\nA', format: 'nope' })).status).toBe(400);
    expect((await preview({ text: 'name\nA', columnMap: { name: 'Missing' } })).status).toBe(400);
    expect((await preview({ text: 'name\nA\u0007\n' })).status).toBe(400);
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(64, 7)]).toString('base64');
    const z = await preview({ base64: zip, filename: 'export.zip' });
    expect(z.status).toBe(422);
    expect(z.json.error).toMatch(/encrypted/);
    expect((await post('/v1/import/commit', { previewId: 'nope' })).status).toBe(404);
  });
});

describe('preview -> commit', () => {
  it('previews an AdsPower CSV without creating anything and never returns a secret', async () => {
    const before = store.list().length;
    const r = await preview({ text: fx('adspower-template.synthetic.csv'), filename: 'ads.csv' });
    expect(r.status, r.text).toBe(200);
    expect(r.json.format).toBe('adspower');
    expect(r.json.detected.confidence).toBe('high');
    expect(r.json.counts).toMatchObject({ rows: 7, errors: 3, duplicates: 1, importable: 3, withProxy: 2, withCookies: 2 });
    expect(r.json.counts.withAccounts).toBe(1);
    expect(r.json.rows.find((x: any) => x.name === 'Shop US 1').account).toEqual({ platform: 'example.com', username: 'shopuser', hasPassword: true, hasTotp: true });
    expect(r.json.columns.find((c: any) => c.header === 'password')).toMatchObject({ mappedTo: 'password', confidence: 'verified' });
    expect(r.json.columns.find((c: any) => c.header === 'ipchecker')).toMatchObject({ unused: expect.any(String) });
    const rows = r.json.rows;
    expect(rows.find((x: any) => x.name === 'Shop US 1').proxy).toEqual({ type: 'http', host: '203.0.113.10', port: 8080, auth: true });
    expect(rows.filter((x: any) => x.status === 'error').map((x: any) => x.error).join(' ')).toMatch(/proxy library/);
    expect(rows.find((x: any) => x.status === 'duplicate').duplicateOf).toBe('file');
    for (const secret of ['SECRETPASS', 'ppass', 'JBSWY3DPEHPK3PXP', 'COOKIEVALUE1', 'v6pass', 'SESSIONVALUE']) expect(r.text).not.toContain(secret);
    expect(store.list().length).toBe(before);
    expect(r.json.fields).toContain('proxy');
  });

  it('commits: creates profiles with proxy, folder, tags, a coherent fingerprint, history; the preview is single use', async () => {
    const pv = await preview({ text: fx('adspower-api.synthetic.json'), filename: 'list.json' });
    expect(pv.json.counts).toMatchObject({ rows: 3, errors: 1, importable: 2 });
    const r = await post('/v1/import/commit', { previewId: pv.json.previewId, options: { folder: 'Imported/AdsPower', folderMode: 'fill', tags: ['migrated'], cookies: 'skip' } });
    expect(r.status, r.text).toBe(200);
    expect(r.json.created.map((c: any) => c.name)).toEqual(['API Shop DE', 'API No Proxy']);
    expect(r.json.errors).toHaveLength(1);
    expect(r.json.cookies.cookies).toBe(0);
    expect(r.json.accounts).toEqual({ mode: 'import', created: 1, failed: 0 });
    const shop = store.get(r.json.created[0].id)!;
    expect(shop.group).toBe('Clients'); // the file's own folder wins in "fill" mode
    expect(store.get(r.json.created[1].id)!.group).toBe('Imported/AdsPower');
    expect(shop.tags).toEqual(['migrated']);
    expect(shop.proxy).toMatchObject({ type: 'http', host: '198.51.100.7', port: 3128, username: 'apiproxyuser', password: 'APIPROXYPASS' });
    expect(shop.startPages).toEqual(['https://example.com/a', 'https://example.com/b']);
    expect(shop.fingerprint.os).toBe('windows');
    expect(shop.fingerprint.preset).toMatch(/3060/);
    expect(Object.keys(shop.fingerprintOverrides ?? {}).sort()).toEqual(['deviceMemory', 'hardwareConcurrency', 'languages', 'screen', 'timezone', 'userAgent']);
    // the account went to the encrypted account store (secrets masked everywhere)
    const acc = await call('GET', `/v1/profiles/${shop.id}/accounts`);
    expect(acc.json.accounts[0]).toMatchObject({ platform: 'example.com', username: 'apiuser', hasPassword: true, hasTotp: true });
    expect(acc.text).not.toMatch(/APISECRET|KRSXG5CTMVRXEZLU/);
    expect(JSON.stringify(store.get(shop.id))).not.toMatch(/APISECRET|KRSXG5CTMVRXEZLU/);
    // the API never returns the stored proxy password
    expect((await call('GET', `/v1/profiles/${shop.id}`)).text).not.toContain('APIPROXYPASS');
    const hist = await call('GET', `/v1/history?profileId=${shop.id}`);
    expect(JSON.stringify(hist.json)).toMatch(/import:adspower/);
    expect((await post('/v1/import/commit', { previewId: pv.json.previewId })).status).toBe(404);
  });

  it('duplicates: skip by default, rename on request; folder override; excluded lines', async () => {
    const csv = 'name,notes\nDup One,a\nDup Two,b\nDup Three,c\n';
    const first = await preview({ text: csv });
    await post('/v1/import/commit', { previewId: first.json.previewId, options: { excludeLines: [3] } });
    expect(store.list().map((p) => p.name)).toEqual(expect.arrayContaining(['Dup One', 'Dup Three']));
    expect(store.list().some((p) => p.name === 'Dup Two')).toBe(false);
    const again = await preview({ text: csv });
    expect(again.json.counts).toMatchObject({ duplicates: 2, importable: 1 });
    const skip = await post('/v1/import/commit', { previewId: again.json.previewId });
    expect(skip.json.created.map((c: any) => c.name)).toEqual(['Dup Two']);
    expect(skip.json.skipped.map((s: any) => s.name)).toEqual(['Dup One', 'Dup Three']);
    const third = await preview({ text: csv });
    const ren = await post('/v1/import/commit', { previewId: third.json.previewId, options: { onDuplicate: 'rename', folder: 'All', folderMode: 'override' } });
    expect(ren.json.created.map((c: any) => c.name)).toEqual(['Dup One (imported)', 'Dup Two (imported)', 'Dup Three (imported)']);
    expect(store.get(ren.json.created[0].id)!.group).toBe('All');
  });

  it('rejects a bad commit option and an unknown preview; keeps at most 6 previews', async () => {
    const pv = await preview({ text: 'name\nOpt A\n' });
    expect((await post('/v1/import/commit', { previewId: pv.json.previewId, options: { nope: 1 } })).status).toBe(400);
    expect((await post('/v1/import/commit', { previewId: pv.json.previewId, options: { onDuplicate: 'merge' } })).status).toBe(400);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await preview({ text: `name\nEvict ${i}\n` })).json.previewId);
    expect((await post('/v1/import/commit', { previewId: ids[0] })).status).toBe(404);
    expect((await post('/v1/import/commit', { previewId: ids[7] })).status).toBe(200);
  });

  it('imports an .xlsx and our own export round trip through the preview endpoint', async () => {
    const x = writeXlsx([['name', 'folder', 'tags', 'proxy'], ['Xl Row 1', 'Fx', 'a;b', 'http://u:p@203.0.113.9:8080']]).toString('base64');
    const pv = await preview({ base64: x, filename: 'x.xlsx' });
    expect(pv.json.format).toBe('generic');
    const c = await post('/v1/import/commit', { previewId: pv.json.previewId });
    const p = store.get(c.json.created[0].id)!;
    expect(p).toMatchObject({ name: 'Xl Row 1', group: 'Fx', tags: ['a', 'b'] });
    expect(p.proxy).toMatchObject({ host: '203.0.113.9', username: 'u', password: 'p' });
  });
});

describe('pending cookies: applied once after the first start, then deleted', () => {
  it('stores them encrypted, applies via Storage.setCookies on first start, and never again', async () => {
    const csv = 'name,cookies,proxy\nCookie Profile,"[{""name"":""sid"",""value"":""PENDINGVAL123"",""domain"":"".example.com"",""path"":""/"",""secure"":true}]",\n';
    const pv = await preview({ text: csv });
    expect(pv.json.counts.cookies).toBe(1);
    expect(pv.text).not.toContain('PENDINGVAL123');
    const c = await post('/v1/import/commit', { previewId: pv.json.previewId });
    expect(c.json.cookies).toMatchObject({ profiles: 1, cookies: 1 });
    const id = c.json.created[0].id;
    expect(c.text).not.toContain('PENDINGVAL123');
    const pend = await call('GET', '/v1/import/pending');
    expect(pend.json.profiles).toEqual([{ profileId: id, cookies: 1 }]);
    expect(pend.text).not.toContain('PENDINGVAL123');
    // encrypted at rest
    const files = readdirSync(dir).filter((f) => f === 'pending-cookies.bin');
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0]!)).toString('latin1')).not.toContain('PENDINGVAL123');
    // not applied while the profile is stopped
    await sleep(1000);
    expect(cdp.received.some((m) => m.method === 'Storage.setCookies')).toBe(false);
    // first start -> applied
    expect((await post(`/v1/profiles/${id}/start`, { headless: true })).status).toBe(200);
    const end = Date.now() + 8000;
    while (Date.now() < end && !cdp.received.some((m) => m.method === 'Storage.setCookies')) await sleep(100);
    const set = cdp.received.filter((m) => m.method === 'Storage.setCookies');
    expect(set).toHaveLength(1);
    expect(set[0].params.cookies[0]).toMatchObject({ name: 'sid', value: 'PENDINGVAL123', domain: '.example.com' });
    await sleep(300);
    expect((await call('GET', '/v1/import/pending')).json.profiles).toEqual([]);
    expect((await call('GET', `/v1/history?profileId=${id}`)).text).toMatch(/cookies_imported/);
    // restart: nothing is applied again
    await post(`/v1/profiles/${id}/stop`, {});
    await post(`/v1/profiles/${id}/start`, { headless: true });
    await sleep(2200);
    expect(cdp.received.filter((m) => m.method === 'Storage.setCookies')).toHaveLength(1);
  }, 40000);

  it('"cookies: skip" keeps nothing, and discard forgets a pending set', async () => {
    const csv = 'name,cookies\nSkip Cookies,"a=1; b=2"\nKeep Cookies,"[{""name"":""k"",""value"":""v"",""domain"":""x.example.com""}]"\n';
    const pv = await preview({ text: csv, defaultDomain: 'example.com' });
    expect(pv.json.counts.withCookies).toBe(2);
    const c = await post('/v1/import/commit', { previewId: pv.json.previewId, options: { cookies: 'skip' } });
    expect(c.json.cookies.profiles).toBe(0);
    const pv2 = await preview({ text: 'name,cookies\nDiscard Me,"[{""name"":""k"",""value"":""v"",""domain"":""x.example.com""}]"\n' });
    const c2 = await post('/v1/import/commit', { previewId: pv2.json.previewId });
    const id = c2.json.created[0].id;
    expect((await post('/v1/import/pending/discard', { profileId: id })).json.discarded).toBe(true);
    expect((await call('GET', '/v1/import/pending')).json.profiles.find((p: any) => p.profileId === id)).toBeUndefined();
  });

  it('forgets pending cookies of a profile that was deleted', async () => {
    const pv = await preview({ text: 'name,cookies\nGone Soon,"[{""name"":""k"",""value"":""v"",""domain"":""x.example.com""}]"\n' });
    const id = (await post('/v1/import/commit', { previewId: pv.json.previewId })).json.created[0].id;
    store.purge(id);
    expect((await call('GET', '/v1/import/pending')).json.profiles.find((p: any) => p.profileId === id)).toBeUndefined();
  });
});
