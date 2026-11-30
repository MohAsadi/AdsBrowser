import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer, type ApiOptions } from '../src/api/index.js';
import { ApiState } from '../src/api/state.js';
import { checkPassword, checkPasswordAsync, hashPasswordAsync } from '../src/features/password.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'k'.repeat(40);
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
const fp = { seed: 1, os: 'windows' as const };

let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer> | undefined, port: number;
let fetched: string[];

function call(method: string, path: string, o: { body?: unknown; key?: string; ua?: string } = {}) {
  return new Promise<{ status: number; json: any; headers: Record<string, any> }>((resolve, reject) => {
    const headers: Record<string, string> = { authorization: `Bearer ${o.key ?? KEY}` };
    if (o.ua) headers['user-agent'] = o.ua;
    const data = o.body === undefined ? undefined : JSON.stringify(o.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode!, json: s ? JSON.parse(s) : undefined, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(data);
  });
}

async function boot(extra: Partial<ApiOptions> = {}) {
  api = createApiServer({
    launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000,
    proxyCheck: { fetchIpInfo: async (p) => { fetched.push(p.host); return { ip: '9.9.9.9' }; } },
    ...extra,
  });
  port = (await api.listen()).port;
}

beforeEach(() => {
  fetched = [];
  api = undefined;
  dir = mkdtempSync(join(tmpdir(), 'abx-sec-'));
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
});
afterEach(async () => {
  await launcher.stopAll();
  await api?.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('M1 masked proxy password only for an unchanged destination', () => {
  const proxy = { type: 'http', host: 'proxy.example.com', port: 8080, username: 'u', password: 'REALSECRET' };
  async function mk() {
    const r = await call('POST', '/v1/profiles', { body: { name: 'p', fingerprint: fp, proxy } });
    expect(r.status).toBe(201);
    return r.json.id as string;
  }
  it('refuses to re-apply the stored password to a different host/port/type/username', async () => {
    await boot();
    const id = await mk();
    for (const changed of [{ host: 'evil.example.net' }, { port: 9999 }, { type: 'socks5' }, { username: 'other' }]) {
      const r = await call('PATCH', `/v1/profiles/${id}`, { body: { proxy: { type: 'http', host: 'proxy.example.com', port: 8080, username: 'u', ...changed, password: '***' } } });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/re-enter the proxy password/i);
    }
    expect(store.get(id)!.proxy).toMatchObject({ host: 'proxy.example.com', password: 'REALSECRET' });
  });
  it('still honours *** when nothing in the destination changed', async () => {
    await boot();
    const id = await mk();
    const r = await call('PATCH', `/v1/profiles/${id}`, { body: { proxy: { type: 'http', host: 'proxy.example.com', port: 8080, username: 'u', password: '***' } } });
    expect(r.status).toBe(200);
    expect(store.get(id)!.proxy!.password).toBe('REALSECRET');
  });
});

describe('M2 proxy check SSRF guard', () => {
  it('refuses private/loopback/metadata hosts without connecting', async () => {
    await boot();
    const r = await call('POST', '/v1/proxies/check', { body: { proxies: ['http://127.0.0.1:22', 'http://169.254.169.254:80', 'http://localhost:8080', 'http://10.0.0.5:3128'] } });
    expect(r.status).toBe(200);
    expect(r.json.results.every((x: any) => x.ok === false && /not allowed/.test(x.error))).toBe(true);
    expect(fetched).toEqual([]);
  });
  it('refuses a name that resolves to a private address and pins the validated address for public ones', async () => {
    await boot({ changeIp: { dnsLookup: ((h: string, _o: unknown, cb: any) => cb(null, h === 'rebind.example' ? [{ address: '10.1.2.3', family: 4 }] : [{ address: '8.8.4.4', family: 4 }])) as any } });
    const r = await call('POST', '/v1/proxies/check', { body: { proxies: ['http://rebind.example:80', 'http://good.example:80'] } });
    expect(r.json.results[0]).toMatchObject({ ok: false });
    expect(r.json.results[1]).toMatchObject({ ok: true });
    expect(fetched).toEqual(['8.8.4.4']);
  });
  it('genericizes connection errors (no ECONNREFUSED/timeout/parse oracle)', async () => {
    await boot({ proxyCheck: { fetchIpInfo: async () => { throw new Error('connect ECONNREFUSED 1.2.3.4:80 {"leak":1}'); } } });
    const r = await call('POST', '/v1/proxies/check', { body: { proxy: 'http://8.8.8.8:80' } });
    expect(r.json.results[0].ok).toBe(false);
    expect(r.json.results[0].error).toBe('Proxy check failed');
  });
  it('operator opt-in allows private hosts', async () => {
    await boot({ allowPrivateProxyCheck: true });
    const r = await call('POST', '/v1/proxies/check', { body: { proxy: 'http://127.0.0.1:3128' } });
    expect(r.json.results[0].ok).toBe(true);
    expect(fetched).toEqual(['127.0.0.1']);
  });
  it('assign with onlyWorking never probes private hosts', async () => {
    await boot();
    const a = (await call('POST', '/v1/profiles', { body: { name: 'a', fingerprint: fp } })).json.id;
    const r = await call('POST', '/v1/proxies/assign', { body: { profileIds: [a], proxies: ['http://127.0.0.1:22', 'http://8.8.8.8:80'], mode: 'random', onlyWorking: true } });
    expect(r.status).toBe(200);
    expect(fetched).toEqual(['8.8.8.8']);
    expect(r.json.statuses).toEqual(['dead', 'working']);
  });
});

describe('M4/M5/L15 auth failure delay and rate-limit buckets', () => {
  it('M4: bad keys never lock out the correct key (compare first, no global lockout)', async () => {
    await boot();
    for (let i = 0; i < 15; i++) expect((await call('GET', '/v1/status', { key: 'x'.repeat(40) })).status).toBe(401);
    expect((await call('GET', '/v1/status')).status).toBe(200);
  });
  it('M4: failed guesses pay a small delay and stay 401', async () => {
    await boot();
    const t = Date.now();
    expect((await call('GET', '/v1/status', { key: 'bad' })).status).toBe(401);
    expect(Date.now() - t).toBeGreaterThanOrEqual(40);
    expect((await call('GET', '/v1/status', { key: 'bad2' })).status).toBe(401);
  });
  it('separates buckets per client and per read/write class', async () => {
    await boot({ rateLimitPerMin: 3 });
    for (let i = 0; i < 3; i++) expect((await call('GET', '/v1/status', { ua: 'ui-poller' })).status).toBe(200);
    expect((await call('GET', '/v1/status', { ua: 'ui-poller' })).status).toBe(429);
    expect((await call('GET', '/v1/status', { ua: 'abx-cli' })).status).toBe(200);
    expect((await call('POST', '/v1/proxies/parse', { ua: 'ui-poller', body: { text: '' } })).status).not.toBe(429);
  });
});

describe('L9 corrupt api-state', () => {
  it('refuses to start and leaves the file untouched; explicit reset keeps a .corrupt copy', () => {
    const f = join(dir, 'api-state.bin');
    writeFileSync(f, Buffer.from('garbage-garbage-garbage-garbage-garbage-garbage'));
    expect(() => new ApiState({ dir, password: 'pw' })).toThrow(/ABX_RESET_STATE/);
    expect(existsSync(f)).toBe(true);
    expect(readdirSync(dir).some((n) => n.includes('.corrupt-'))).toBe(false);
    new ApiState({ dir, password: 'pw', reset: true });
    expect(readdirSync(dir).some((n) => n.includes('.corrupt-'))).toBe(true);
  });
  it('a wrong password does not wipe a valid state file', () => {
    const s = new ApiState({ dir, password: 'pw' });
    s.touch(); s.flush();
    expect(() => new ApiState({ dir, password: 'other' })).toThrow();
    expect(() => new ApiState({ dir, password: 'pw' })).not.toThrow();
  });
});

describe('L14 profile password lockout', () => {
  it('is per client with backoff, and needs 8+ characters', async () => {
    await boot();
    const id = (await call('POST', '/v1/profiles', { body: { name: 'p', fingerprint: fp } })).json.id;
    expect((await call('POST', `/v1/profiles/${id}/password`, { body: { newPassword: 'short' } })).status).toBe(400);
    expect((await call('POST', `/v1/profiles/${id}/password`, { body: { newPassword: 'longenough1' } })).status).toBe(200);
    const bad = (ua: string) => call('POST', `/v1/profiles/${id}/password`, { ua, body: { remove: true, oldPassword: 'nope-nope' } });
    for (let i = 0; i < 3; i++) expect((await bad('attacker')).status).toBe(403);
    expect((await bad('attacker')).status).toBe(429);
    // another client is not locked out by the attacker
    const ok = await call('POST', `/v1/profiles/${id}/password`, { ua: 'owner', body: { remove: true, oldPassword: 'longenough1' } });
    expect(ok.status).toBe(200);
  });
});

describe('M6 async password hashing', () => {
  it('async variants interoperate with the sync ones', async () => {
    const lock = await hashPasswordAsync('correct horse');
    expect(checkPassword(lock, 'correct horse')).toBe(true);
    expect(await checkPasswordAsync(lock, 'correct horse')).toBe(true);
    expect(await checkPasswordAsync(lock, 'wrong')).toBe(false);
  });
});

describe('store KDF route', () => {
  it('reports kdf in status and upgrades a scrypt store with the master password', async () => {
    await boot();
    expect((await call('GET', '/v1/status')).json.kdf).toBe('scrypt');
    expect((await call('POST', '/v1/store/upgrade-kdf', { body: { password: 'wrong' } })).status).toBe(403);
    const r = await call('POST', '/v1/store/upgrade-kdf', { body: { password: 'pw' } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ kdf: 'argon2id', upgraded: true });
    expect(JSON.stringify(r.json)).not.toContain(dir);
    expect((await call('GET', '/v1/status')).json.kdf).toBe('argon2id');
    expect((await call('POST', '/v1/store/upgrade-kdf', { body: { password: 'pw' } })).json.upgraded).toBe(false);
  }, 60000);
});
