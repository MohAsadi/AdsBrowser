import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { AuditLog } from '../src/features/audit.js';
import { StatusStore } from '../src/features/status.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'prof-key-123456';
const SECRET = 'hunter2-PROXY-SECRET';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
const fp = { seed: 1, os: 'windows' as const };
let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, port: number, audit: AuditLog, statuses: StatusStore;

function call(method: string, path: string, opt: { body?: unknown; key?: string | null } = {}) {
  return new Promise<{ status: number; json: any; text: string }>((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opt.key !== null) headers.authorization = `Bearer ${opt.key ?? KEY}`;
    const data = opt.body === undefined ? undefined : JSON.stringify(opt.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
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
const makeApi = () => createApiServer({
  launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, statuses, audit, state: { dir, password: 'pw' }, allowPrivateProxyCheck: true,
  proxyCheck: { fetchIpInfo: async (p) => { if (p.host.startsWith('dead')) throw new Error(`refused ${p.password ?? ''}`); return { ip: '9.9.9.9', country: 'NL', timezone: 'Europe/Amsterdam' }; } },
});

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-prof-'));
  audit = new AuditLog(dir);
  statuses = new StatusStore(dir);
  store = new ProfileStore(dir, 'pw', { audit, statuses });
  launcher = new Launcher({ store, adapter, audit, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = makeApi();
  port = (await api.listen()).port;
}, 30000);
afterAll(async () => {
  await launcher.stopAll();
  await api.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('front door', () => {
  it('401 without a key on every new route', async () => {
    for (const [m, p] of [['GET', '/v1/organizer'], ['POST', '/v1/folders/create'], ['POST', '/v1/tags/rename'], ['GET', '/v1/views'], ['POST', '/v1/profiles/bulk'], ['POST', '/v1/profiles/export'],
      ['GET', '/v1/proxy-library'], ['POST', '/v1/proxy-library/assign'], ['POST', '/v1/profiles/x/duplicate'], ['POST', '/v1/profiles/x/shortcut'], ['POST', '/v1/status-colors']] as const) {
      expect((await call(m, p, { key: null, body: m === 'POST' ? {} : undefined })).status, p).toBe(401);
    }
  });
});

describe('server-side duplicate', () => {
  it('copies the REAL proxy password, start pages, bookmarks, status, tags, notes and folder; never returns the secret', async () => {
    await post('/v1/statuses', { name: 'warm' });
    const id = await mk({
      proxy: { type: 'http', host: 'proxy.example.net', port: 8080, username: 'u', password: SECRET },
      startPages: ['https://example.com/'], bookmarks: [{ title: 'B', url: 'https://example.com/b' }], status: 'warm', tags: ['a', 'b'], notes: 'n1', group: 'Clients/Acme', color: '#112233',
    }, 'Src');
    store.setOrganize(id, { favorite: true, pinned: true }); store.recordLaunch(id);
    const r = await post(`/v1/profiles/${id}/duplicate`, {});
    expect(r.status, r.text).toBe(201);
    expect(r.text).not.toContain(SECRET);
    const c = r.json.profiles[0];
    expect(c.name).toBe('Src (copy)');
    expect(c.proxy.password).toBe('***');
    const real = store.get(c.id)!;
    expect(real.proxy!.password).toBe(SECRET);
    expect(real.startPages).toEqual(['https://example.com/']);
    expect(real.bookmarks).toHaveLength(1);
    expect(real.status).toBe('warm');
    expect(real.tags).toEqual(['a', 'b']);
    expect(real.notes).toBe('n1');
    expect(real.group).toBe('Clients/Acme');
    expect(real.color).toBe('#112233');
    expect(real.fingerprint.seed).not.toBe(1);
    expect(real.favorite).toBeUndefined(); expect(real.pinned).toBeUndefined(); expect(real.launchCount).toBeUndefined(); expect(real.lastUsedAt).toBeUndefined();
  });
  it('count + name template, copy flags, validation, trash, cookies refusal', async () => {
    const id = await mk({ proxy: { type: 'http', host: 'h.example.net', port: 1, username: 'u', password: SECRET }, tags: ['t'], notes: 'x' }, 'Tpl');
    const r = await post(`/v1/profiles/${id}/duplicate`, { name: 'Shop {{COUNT.ID}}', count: 3, startCount: 7, copyProxy: false, copyTags: false, copyNotes: false });
    expect(r.status, r.text).toBe(201);
    expect(r.json.profiles.map((p: any) => p.name)).toEqual(['Shop 7', 'Shop 8', 'Shop 9']);
    expect(new Set(r.json.profiles.map((p: any) => store.get(p.id)!.fingerprint.seed)).size).toBe(3);
    const c = store.get(r.json.profiles[0].id)!;
    expect(c.proxy).toBeUndefined(); expect(c.tags).toEqual([]); expect(c.notes).toBeUndefined();
    store.update(id, { fingerprintOverrides: { noiseSeed: 12345 } } as never);
    const ns = await post(`/v1/profiles/${id}/duplicate`, {});
    expect((store.get(ns.json.profiles[0].id) as any).fingerprintOverrides?.noiseSeed).toBeUndefined();
    const same = await post(`/v1/profiles/${id}/duplicate`, { newSeed: false });
    expect((store.get(same.json.profiles[0].id) as any).fingerprintOverrides?.noiseSeed).toBe(12345);
    expect(store.get(same.json.profiles[0].id)!.fingerprint.seed).toBe(1);
    expect((await post(`/v1/profiles/${id}/duplicate`, { copyCookies: true })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/duplicate`, { count: 101 })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/duplicate`, { name: '{{NOPE}}' })).status).toBe(400);
    expect((await post(`/v1/profiles/${id}/duplicate`, { bogus: 1 })).status).toBe(400);
    expect((await post('/v1/profiles/00000000-0000-4000-8000-000000000000/duplicate', {})).status).toBe(404);
    await call('DELETE', `/v1/profiles/${id}`);
    expect((await post(`/v1/profiles/${id}/duplicate`, {})).status).toBe(409);
  });
});

describe('folders, tags, views, status colours', () => {
  it('folder lifecycle: create, nest one level, rename moves profiles, clone, delete unfiles; legacy groups appear', async () => {
    const a = await mk({ group: 'Legacy' }, 'f1');
    const b = await mk({}, 'f2');
    expect((await post('/v1/folders/create', { path: 'Work' })).status).toBe(201);
    expect((await post('/v1/folders/create', { path: 'Work' })).status).toBe(409);
    expect((await post('/v1/folders/create', { path: 'Work/Sub' })).status).toBe(201);
    expect((await post('/v1/folders/create', { path: 'A/B/C' })).status).toBe(400);
    expect((await post('/v1/folders/create', { path: 'bad\u0001' })).status).toBe(400);
    const o = (await call('GET', '/v1/organizer')).json;
    const paths = o.folders.map((f: any) => f.path);
    expect(paths).toEqual(expect.arrayContaining(['Legacy', 'Work', 'Work/Sub']));
    const mv = await post('/v1/profiles/bulk', { ids: [b], op: 'move', folder: 'Work/Sub' });
    expect(mv.json.ok).toBe(1);
    expect(store.get(b)!.group).toBe('Work/Sub');
    const ren = await post('/v1/folders/rename', { path: 'Work', to: 'Jobs' });
    expect(ren.status, ren.text).toBe(200);
    expect(store.get(b)!.group).toBe('Jobs/Sub');
    expect((await post('/v1/folders/rename', { path: 'Jobs', to: 'Legacy' })).status).toBe(409);
    expect((await post('/v1/folders/rename', { path: 'Jobs', to: 'X/Y' })).status).toBe(400);
    const clone = await post('/v1/folders/duplicate', { path: 'Jobs', to: 'Jobs2' });
    expect(clone.status, clone.text).toBe(201);
    expect(clone.json.created).toBe(1);
    expect(store.get(clone.json.profiles[0].id)!.group).toBe('Jobs2/Sub');
    const del = await post('/v1/folders/delete', { path: 'Jobs' });
    expect(del.json.unfiled).toBe(1);
    expect(store.get(b)!.group).toBeUndefined();
    expect(store.get(a)!.group).toBe('Legacy');
  });
  it('folders and views persist across a restart (encrypted file, no plaintext names)', async () => {
    await post('/v1/folders/create', { path: 'Persist Me', color: '#ff0000' });
    await post('/v1/views', { name: 'Mine', config: { sort: 'name', folder: 'x' } });
    await post('/v1/status-colors', { status: 'warm', color: '#00ff00' });
    const raw = readFileSync(join(dir, 'profiles-meta.bin'));
    expect(raw.toString('latin1')).not.toContain('Persist Me');
    const api2 = makeApi();
    const p2 = (await api2.listen()).port;
    const old = port; port = p2;
    try {
      const o = (await call('GET', '/v1/organizer')).json;
      expect(o.folders.find((f: any) => f.path === 'Persist Me').color).toBe('#ff0000');
      expect(o.views.map((v: any) => v.name)).toContain('Mine');
      expect(o.statusColors.warm).toBe('#00ff00');
    } finally { port = old; await api2.close(); }
    const v = (await call('GET', '/v1/views')).json.views.find((x: any) => x.name === 'Mine');
    expect((await call('DELETE', `/v1/views/${v.id}`)).status).toBe(200);
    expect((await post('/v1/views', { name: 'x', config: { big: 'y'.repeat(5000) } })).status).toBe(400);
    expect((await post('/v1/status-colors', { status: 'nope', color: '#00ff00' })).status).toBe(400);
  });
  it('tags: rename, merge, colour, delete', async () => {
    const a = await mk({ tags: ['alpha', 'keep'] }), b = await mk({ tags: ['Beta'] });
    expect((await post('/v1/tags/color', { tag: 'alpha', color: '#abcdef' })).status).toBe(200);
    const r = await post('/v1/tags/rename', { from: 'alpha', to: 'beta' });
    expect(r.status, r.text).toBe(200);
    expect(r.json.merged).toBe(true);
    expect(store.get(a)!.tags).toEqual(['beta', 'keep']);
    expect(store.get(b)!.tags).toEqual(['Beta']);
    const t = (await call('GET', '/v1/tags')).json.tags;
    expect(t.find((x: any) => x.tag.toLowerCase() === 'beta').color).toBe('#abcdef');
    const d = await post('/v1/tags/delete', { tag: 'keep' });
    expect(d.json.updated).toBe(1);
    expect(store.get(a)!.tags).toEqual(['beta']);
    expect((await post('/v1/tags/color', { tag: 'beta', color: 'red' })).status).toBe(400);
  });
});

describe('bulk operations', () => {
  it('per-item results for tags/status/notes/preset/window mode/flags/trash/restore', async () => {
    const a = await mk({}, 'ba'), b = await mk({}, 'bb');
    const ghost = '00000000-0000-4000-8000-000000000001';
    let r = await post('/v1/profiles/bulk', { ids: [a, b, ghost], op: 'tags-add', tags: ['x', 'y'] });
    expect(r.json.ok).toBe(2); expect(r.json.failed).toBe(1);
    expect(r.json.results.find((x: any) => x.id === ghost).error).toBe('No such profile');
    r = await post('/v1/profiles/bulk', { ids: [a], op: 'tags-remove', tags: ['x'] });
    expect(store.get(a)!.tags).toEqual(['y']);
    await post('/v1/profiles/bulk', { ids: [a], op: 'notes', notes: 'one' });
    await post('/v1/profiles/bulk', { ids: [a], op: 'notes', notes: 'two', notesMode: 'append' });
    expect(store.get(a)!.notes).toBe('one\ntwo');
    await post('/v1/statuses', { name: 'ready' });
    expect((await post('/v1/profiles/bulk', { ids: [a], op: 'status', status: 'ready' })).json.ok).toBe(1);
    expect(store.get(a)!.status).toBe('ready');
    expect((await post('/v1/profiles/bulk', { ids: [a], op: 'status', status: 'unknown-status' })).json.failed).toBe(1);
    expect((await post('/v1/profiles/bulk', { ids: [a], op: 'window-mode', windowMode: 'emulated' })).json.ok).toBe(1);
    expect(store.get(a)!.windowMode).toBe('emulated');
    expect((await post('/v1/profiles/bulk', { ids: [a, b], op: 'favorite', value: true })).json.ok).toBe(2);
    expect(store.get(b)!.favorite).toBe(true);
    const preset = (await call('GET', '/v1/presets')).json.presets.find((p: any) => p.os === 'macos').id;
    expect((await post('/v1/profiles/bulk', { ids: [a], op: 'preset', preset })).json.ok).toBe(1);
    expect(store.get(a)!.fingerprint).toMatchObject({ seed: 1, os: 'macos', preset });
    expect((await post('/v1/profiles/bulk', { ids: [a], op: 'preset', preset: 'nope' })).status).toBe(400);
    expect((await post('/v1/profiles/bulk', { ids: [a], op: 'explode' })).status).toBe(400);
    expect((await post('/v1/profiles/bulk', { ids: [], op: 'trash' })).status).toBe(400);
    expect((await post('/v1/profiles/bulk', { ids: [a, b], op: 'trash' })).json.ok).toBe(2);
    expect(store.get(a)!.deletedAt).toBeTruthy();
    expect((await post('/v1/profiles/bulk', { ids: [a, b], op: 'restore' })).json.ok).toBe(2);
    expect(store.get(a)!.deletedAt).toBeUndefined();
  });
  it('bulk-run starts/stops profiles, records last-used + launch count, and trash refuses a running profile', async () => {
    const a = await mk({}, 'run1');
    const r = await post('/v1/profiles/bulk-run', { ids: [a], action: 'start', headless: true });
    expect(r.json.ok, r.text).toBe(1);
    expect(store.get(a)!.launchCount).toBe(1);
    expect(store.get(a)!.lastUsedAt).toBeGreaterThan(0);
    expect((await post('/v1/profiles/bulk', { ids: [a], op: 'trash' })).json.results[0].error).toMatch(/running/i);
    expect((await post('/v1/profiles/bulk-run', { ids: [a], action: 'stop' })).json.ok).toBe(1);
  });
  it('the normal start route is hooked too (lastUsedAt/launchCount), and touch is explicit', async () => {
    const a = await mk({}, 'run2');
    expect((await post(`/v1/profiles/${a}/start`, { headless: true })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(store.get(a)!.launchCount).toBe(1);
    await post(`/v1/profiles/${a}/stop`);
    expect((await post(`/v1/profiles/${a}/meta`, { favorite: true, pinned: true })).json.pinned).toBe(true);
    expect((await post(`/v1/profiles/${a}/meta`, { favorite: 'yes' })).status).toBe(400);
    expect((await post(`/v1/profiles/${a}/touch`)).json.launchCount).toBe(2);
  });
});

describe('proxy library', () => {
  it('stores real credentials encrypted, never returns them, exports without passwords by default', async () => {
    const r = await post('/v1/proxy-library', { name: 'DE-1', proxy: `http://user1:${SECRET}@lib1.example.net:3128`, tags: ['de'] });
    expect(r.status, r.text).toBe(201);
    expect(r.text).not.toContain(SECRET);
    expect(r.json.hasAuth).toBe(true);
    expect(r.json.username).toBeUndefined();
    expect((await post('/v1/proxy-library', { proxy: `http://user1:${SECRET}@lib1.example.net:3128` })).status).toBe(409);
    const bulk = await post('/v1/proxy-library/bulk', { text: `lib2.example.net:8000:u2:${SECRET}\ndead.example.net:1\nnot a proxy\nhttp://lib1.example.net:3128`, tags: ['batch'] });
    expect(bulk.json).toMatchObject({ added: 3, errorCount: 1 });
    expect(bulk.text).not.toContain(SECRET);
    const list = await call('GET', '/v1/proxy-library');
    expect(list.text).not.toContain(SECRET);
    expect(list.json.proxies).toHaveLength(4);
    const raw = readFileSync(join(dir, 'profiles-meta.bin'));
    expect(raw.includes(Buffer.from(SECRET))).toBe(false);
    const ex = await post('/v1/proxy-library/export', {});
    expect(ex.json.csv).not.toContain(SECRET);
    expect(ex.json.csv).not.toContain('user1');
    const exPw = await post('/v1/proxy-library/export', { includePasswords: true });
    expect(exPw.json.csv).toContain(SECRET);
    const again = await post('/v1/proxy-library/import', { text: exPw.json.csv });
    expect(again.json).toMatchObject({ added: 0, skipped: 4 });
  });
  it('checks (guarded, fixed error text), assigns with real credentials, usage counts, round-robin / one-to-one / everyN', async () => {
    const lib = (await call('GET', '/v1/proxy-library')).json.proxies as any[];
    const ids = lib.map((p) => p.id);
    const chk = await post('/v1/proxy-library/check', { ids });
    expect(chk.text).not.toContain(SECRET);
    expect(chk.json.results.filter((x: any) => x.ok)).toHaveLength(3);
    const dead = chk.json.results.find((x: any) => !x.ok);
    expect(dead.error).toBe('Proxy check failed');
    const p1 = await mk({}, 'as1'), p2 = await mk({}, 'as2'), p3 = await mk({}, 'as3');
    const only = lib.find((x) => x.name === 'DE-1').id;
    const a = await post('/v1/proxy-library/assign', { profileIds: [p1, p2, p3], proxyIds: [only], mode: 'roundRobin' });
    expect(a.json.assigned).toHaveLength(3);
    expect(a.text).not.toContain(SECRET);
    expect(store.get(p1)!.proxy!.password).toBe(SECRET);
    expect(store.get(p1)!.proxyCheck?.ok).toBe(true);
    const o2 = await post('/v1/proxy-library/assign', { profileIds: [p1, p2, p3], proxyIds: [only], mode: 'oneToOne' });
    expect(o2.json.assigned).toHaveLength(1); expect(o2.json.unassigned).toHaveLength(2);
    const free = await post('/v1/proxy-library/assign', { profileIds: [p1], onlyFree: true, onlyWorking: true, mode: 'everyN', n: 2 });
    expect(free.json.poolSize).toBe(2);
    const after = (await call('GET', '/v1/proxy-library')).json.proxies as any[];
    expect(after.reduce((n, x) => n + x.usageCount, 0)).toBeGreaterThanOrEqual(3);
    expect((await post('/v1/proxy-library/assign', { profileIds: [p1], mode: 'bogus' })).status).toBe(400);
    expect((await call('PATCH', `/v1/proxy-library/${only}`, { body: { name: 'Renamed', tags: ['z'] } })).json.name).toBe('Renamed');
    expect((await call('DELETE', `/v1/proxy-library/${only}`)).status).toBe(200);
    expect((await call('DELETE', `/v1/proxy-library/${only}`)).status).toBe(404);
  });
  it('the secret never reaches audit or history', async () => {
    const hist = await call('GET', '/v1/history');
    expect(hist.text).not.toContain(SECRET);
    for (const f of readdirSync(dir)) { if (/audit|history/i.test(f)) expect(readFileSync(join(dir, f)).includes(Buffer.from(SECRET)), f).toBe(false); }
    const aud = await call('GET', '/v1/audit');
    expect(aud.text).not.toContain(SECRET);
  });
});

describe('export / import round trip', () => {
  it('CSV and XLSX export of selected profiles re-import through the bulk importer (dry run), proxy password only on request', async () => {
    await post('/v1/statuses', { name: 'exp' });
    const preset = (await call('GET', '/v1/presets')).json.presets.find((p: any) => p.os === 'linux').id;
    const id = await mk({ fingerprint: { seed: 5, os: 'linux', preset }, group: 'Exp/One', tags: ['t1', 't2'], notes: 'line "q", x\nnext', status: 'exp', color: '#0a0b0c', startPages: ['https://example.com/'], proxy: { type: 'socks5', host: 'ex.example.net', port: 1080, username: 'eu', password: SECRET } }, '=Formula');
    const csv = await post('/v1/profiles/export', { ids: [id], format: 'csv' });
    expect(csv.json.csv).not.toContain(SECRET);
    expect(csv.json.csv).toContain("'=Formula");
    const pw = await post('/v1/profiles/export', { ids: [id], format: 'csv', includeProxyPassword: true });
    expect(pw.json.csv).toContain(SECRET);
    const xl = await post('/v1/profiles/export', { folder: 'Exp', format: 'xlsx' });
    await call('PATCH', '/v1/profiles/' + id, { body: { name: 'orig-renamed' } }); // the importer is create-only and rejects duplicate names
    const dry = await post('/v1/profiles/import', { text: csv.json.csv.replace(/^\uFEFF/, ''), dryRun: true });
    expect(dry.json.errors).toEqual([]);
    expect(dry.json.created[0].name).toContain('Formula');
    expect(dry.json.created[0].name.startsWith("'")).toBe(false);
    expect(xl.json.rows).toBe(1);
    const dry2 = await post('/v1/profiles/import', { xlsx: xl.json.xlsx, dryRun: true });
    expect(dry2.json.errors).toEqual([]); expect(dry2.json.created).toHaveLength(1);
    const real = await post('/v1/profiles/import', { xlsx: xl.json.xlsx });
    const made = store.get(real.json.created[0].id)!;
    expect(made).toMatchObject({ group: 'Exp/One', tags: ['t1', 't2'], notes: 'line "q", x\nnext', status: 'exp', color: '#0a0b0c', startPages: ['https://example.com/'] });
    expect(made.fingerprint.preset).toBe(preset);
    expect(made.proxy).toMatchObject({ type: 'socks5', host: 'ex.example.net', port: 1080 });
    expect(made.proxy!.password).toBeUndefined();
    const tpl = await post('/v1/profiles/export', { template: true, format: 'csv' });
    const dry3 = await post('/v1/profiles/import', { text: tpl.json.csv.replace(/^\uFEFF/, ''), dryRun: true });
    expect(dry3.json.errors).toEqual([]); expect(dry3.json.created).toHaveLength(2);
    expect((await post('/v1/profiles/export', { ids: [id], folder: 'x' })).status).toBe(400);
  });
});

describe('desktop shortcut', () => {
  it('409 outside the packaged app, 409 for an ABX_SHORTCUT_DIR outside temp, and writes a .lnk with --launch-profile in temp', async () => {
    const id = await mk({}, 'Short/cut: <1>');
    const KEYS = ['ABX_APP_PACKAGED', 'ABX_APP_EXE', 'ABX_SHORTCUT_DIR'] as const;
    const keep = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    try {
      delete process.env.ABX_APP_PACKAGED; delete process.env.ABX_APP_EXE; delete process.env.ABX_SHORTCUT_DIR;
      expect((await post(`/v1/profiles/${id}/shortcut`, { location: 'desktop' })).status).toBe(409);
      expect((await post(`/v1/profiles/${id}/shortcut`, { location: 'moon' })).status).toBe(400);
      if (process.platform !== 'win32') return;
      const out = mkdtempSync(join(tmpdir(), 'abx-lnk-'));
      process.env.ABX_APP_PACKAGED = '1'; process.env.ABX_APP_EXE = process.execPath;
      process.env.ABX_SHORTCUT_DIR = 'C:\\Users\\Public\\Desktop';
      expect((await post(`/v1/profiles/${id}/shortcut`, { location: 'desktop' })).status).toBe(409);
      process.env.ABX_SHORTCUT_DIR = out;
      const r = await post(`/v1/profiles/${id}/shortcut`, { location: 'startmenu' });
      expect(r.status, r.text).toBe(200);
      expect(r.json.path.toLowerCase().startsWith(out.toLowerCase())).toBe(true);
      expect(existsSync(r.json.path)).toBe(true);
      expect(r.json.arguments).toBe(`--launch-profile=${id}`);
      expect(readFileSync(r.json.path).includes(Buffer.from(`--launch-profile=${id}`, 'utf16le'))).toBe(true);
      expect(readdirSync(out)).toHaveLength(1);
      expect(readdirSync(out)[0]).not.toMatch(/[<>:"/\\|?*]/);
      rmSync(out, { recursive: true, force: true });
      writeFileSync(join(dir, 'noop'), '');
    } finally { for (const k of KEYS) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } }
  });
});
