import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'test-key-123';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake',
  locate: async () => process.execPath,
  version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
const fp = { seed: 1, os: 'windows' as const };

let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, port: number;

function call(method: string, path: string, opt: { body?: unknown; key?: string | null; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const headers: Record<string, string> = { ...(opt.headers ?? {}) };
    if (opt.key !== null) headers.authorization = `Bearer ${opt.key ?? KEY}`;
    const data = opt.body === undefined ? undefined : JSON.stringify(opt.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode!, json: s ? JSON.parse(s) : undefined }));
    });
    r.on('error', reject);
    r.end(data);
  });
}

async function mk(extra: object = {}) {
  const r = await call('POST', '/v1/profiles', { body: { name: 'p', fingerprint: fp, ...extra } });
  expect(r.status).toBe(201);
  return r.json.id as string;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-api-'));
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 60 });
  port = (await api.listen()).port;
});
afterAll(async () => {
  await launcher.stopAll();
  await api.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('api security', () => {
  it('refuses non-loopback bind', () => {
    expect(() => createApiServer({ launcher, store, apiKey: KEY, host: '0.0.0.0' })).toThrow(/loopback/);
  });
  it('401 without/with wrong key', async () => {
    expect((await call('GET', '/v1/status', { key: null })).status).toBe(401);
    expect((await call('GET', '/v1/status', { key: 'wrong' })).status).toBe(401);
    expect((await call('GET', '/v1/status')).status).toBe(200);
  });
  it('rejects bad Host header', async () => {
    const r = await call('GET', '/v1/status', { headers: { host: 'evil.example.com' } });
    expect(r.status).toBe(403);
    expect((await call('GET', '/v1/status', { headers: { host: `localhost:${port}` } })).status).toBe(200);
  });
  it('rejects Origin and preflight', async () => {
    expect((await call('GET', '/v1/status', { headers: { origin: 'http://evil.com' } })).status).toBe(403);
    expect((await call('OPTIONS', '/v1/status', { key: null })).status).toBe(403);
  });
});

describe('profiles + lifecycle', () => {
  it('masks proxy password and keeps it on masked PATCH', async () => {
    const id = await mk({ proxy: { type: 'http', host: 'h', port: 1, username: 'u', password: 'secret' } });
    const g = await call('GET', `/v1/profiles/${id}`);
    expect(g.json.proxy.password).toBe('***');
    expect(JSON.stringify((await call('GET', '/v1/profiles')).json)).not.toContain('secret');
    await call('PATCH', `/v1/profiles/${id}`, { body: { name: 'q', proxy: g.json.proxy } });
    expect(store.get(id)!.proxy!.password).toBe('secret');
    expect(store.get(id)!.name).toBe('q');
  });
  it('trash, restore, purge', async () => {
    const id = await mk();
    expect((await call('DELETE', `/v1/profiles/${id}`)).status).toBe(200);
    expect((await call('GET', '/v1/profiles?trash=1')).json.profiles.some((p: any) => p.id === id)).toBe(true);
    expect((await call('POST', `/v1/profiles/${id}/restore`)).status).toBe(200);
    expect((await call('DELETE', `/v1/profiles/${id}?purge=1`)).status).toBe(200);
    expect((await call('GET', `/v1/profiles/${id}`)).status).toBe(404);
  });
  it('validates input', async () => {
    expect((await call('POST', '/v1/profiles', { body: { name: 'x' } })).status).toBe(400);
  });
  it('start / double start / state / stop', async () => {
    const id = await mk();
    const s = await call('POST', `/v1/profiles/${id}/start`, { body: { headless: true } });
    expect(s.status).toBe(200);
    expect(s.json.wsEndpoint).toBe(`ws://127.0.0.1:${s.json.port}/devtools/browser/fake`);
    expect(s.json.pid).toBeGreaterThan(0);
    expect((await call('POST', `/v1/profiles/${id}/start`, { body: {} })).status).toBe(409);
    expect((await call('GET', `/v1/profiles/${id}/state`)).json.running).toBe(true);
    expect((await call('DELETE', `/v1/profiles/${id}`)).status).toBe(409);
    expect((await call('POST', `/v1/profiles/${id}/stop`)).json.wasRunning).toBe(true);
    expect((await call('GET', `/v1/profiles/${id}/state`)).json.running).toBe(false);
    await expect(fetch(`http://127.0.0.1:${s.json.port}/json/version`)).rejects.toThrow();
    // restart works after stop
    expect((await call('POST', `/v1/profiles/${id}/start`, { body: {} })).status).toBe(200);
    await call('POST', `/v1/profiles/${id}/stop`);
  }, 30000);
});

describe('rate limit', () => {
  it('429 after limit', async () => {
    const lim = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 3 });
    const p = (await lim.listen()).port;
    const old = port; port = p;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await call('GET', '/v1/status')).status);
    port = old;
    await lim.close();
    expect(codes).toEqual([200, 200, 200, 429, 429]);
  });
});
