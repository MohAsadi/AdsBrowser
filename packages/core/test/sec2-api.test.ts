import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { Vault } from '../src/vault/vault.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'k'.repeat(40);
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
let dir: string, exp: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, port: number;

function call(method: string, path: string, o: { body?: unknown; key?: string } = {}) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const headers: Record<string, string> = { authorization: `Bearer ${o.key ?? KEY}` };
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let s = ''; res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode!, json: s ? JSON.parse(s) : undefined }));
    });
    r.on('error', reject); r.end(data);
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-sec2-'));
  exp = join(dir, 'exports');
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  const vault = new Vault({ dataDir: dir, key: Buffer.alloc(32, 7), plainDir: (id) => store.userDataDir(id) });
  api = createApiServer({ launcher, store, vault, apiKey: KEY, port: 0, rateLimitPerMin: 100000, exportDir: exp });
  port = (await api.listen()).port;
});
afterEach(async () => { await launcher.stopAll(); await api.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

describe('M4 auth', () => {
  it('correct key works after many bad attempts', async () => {
    const bad = await Promise.all(Array.from({ length: 25 }, () => call('GET', '/v1/status', { key: 'y'.repeat(40) })));
    expect(bad.every((r) => r.status === 401 || r.status === 429)).toBe(true);
    expect((await call('GET', '/v1/status')).status).toBe(200);
    expect((await call('GET', '/v1/status')).status).toBe(200);
  });
});

describe('status', () => {
  it('exposes exportDir', async () => {
    const r = await call('GET', '/v1/status');
    expect(r.json.exportDir).toBe(exp);
  });
});

describe('L3 bundle paths', () => {
  const body = (path: string) => ({ ids: ['x'], password: 'longenough', path });
  it('rejects UNC / device / outside paths for export', async () => {
    for (const p of ['\\\\host\\share\\a.abxs', '//host/share/a.abxs', '\\\\?\\C:\\a.abxs', '\\\\.\\pipe\\a.abxs', '../evil.abxs', 'a/../../evil.abxs', join(tmpdir(), 'outside.abxs')]) {
      const r = await call('POST', '/v1/export-sessions', { body: body(p) });
      expect(r.status, p).toBe(400);
    }
  });
  it('rejects UNC / device / outside paths for import with a generic error', async () => {
    for (const p of ['\\\\host\\share\\a.abxs', '//host/share/a.abxs', '\\\\?\\C:\\a.abxs', '..\\x.abxs', join(tmpdir(), 'x.abxs')]) {
      const r = await call('POST', '/v1/import-sessions', { body: { path: p, password: 'x' } });
      expect(r.status, p).toBe(400);
      expect(r.json.error).toBe('Cannot read bundle');
    }
  });
  it('a missing bundle gives the generic error', async () => {
    const r = await call('POST', '/v1/import-sessions', { body: { path: 'missing.abxs', password: 'x' } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('Cannot read bundle');
  });
  it('relative export paths resolve inside exportDir; extension stays .abxs', async () => {
    const p = await call('POST', '/v1/profiles', { body: { name: 'p', fingerprint: { seed: 1, os: 'windows' } } });
    const bad = await call('POST', '/v1/export-sessions', { body: { ids: [p.json.id], password: 'longenough', path: 'a.txt' } });
    expect(bad.status).toBe(400);
    const ok = await call('POST', '/v1/export-sessions', { body: { ids: [p.json.id], password: 'longenough', path: 'sub/a.abxs' } });
    expect(ok.status).toBe(200);
    expect(existsSync(join(exp, 'sub', 'a.abxs'))).toBe(true);
    const abs = await call('POST', '/v1/export-sessions', { body: { ids: [p.json.id], password: 'longenough', path: join(exp, 'b.abxs') } });
    expect(abs.status).toBe(200);
    const imp = await call('POST', '/v1/import-sessions', { body: { path: 'sub/a.abxs', password: 'longenough' } });
    expect(imp.status).toBe(200);
  });
  it('rejects a link escaping exportDir', async () => {
    const outside = join(dir, 'outside'); mkdirSync(outside); mkdirSync(exp, { recursive: true });
    try { symlinkSync(outside, join(exp, 'lnk'), 'junction'); } catch { return; }
    writeFileSync(join(outside, 'z.abxs'), 'x');
    const r = await call('POST', '/v1/import-sessions', { body: { path: 'lnk/z.abxs', password: 'x' } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe('Cannot read bundle');
  });
});
