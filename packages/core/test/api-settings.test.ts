import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http, { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { CdpClient } from '../src/automation/index.js';
import { AuditLog } from '../src/features/audit.js';
import { BLOCKED_TARGET } from '../src/proxy/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'settings-key-123';
const TOKEN = 'TOKEN-s3cr3t-abc';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
const fp = { seed: 1, os: 'windows' as const };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fake CDP browser: tracks navigations and localStorage reads/writes. */
class FakeCdp {
  wss: WebSocketServer; ready: Promise<void>; sockets = new Set<WebSocket>(); received: any[] = [];
  storage: Record<string, unknown> = { 'https://a.example': { k1: 'v1', k2: 'v2', num: 3 } };
  current = '';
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
      case 'Target.getTargets': result = { targetInfos: [{ targetId: 'T1', type: 'page', title: 't', url: 'about:blank' }] }; break;
      case 'Target.attachToTarget': result = { sessionId: 'S1' }; break;
      case 'Page.navigate': this.current = new URL(m.params.url).origin; break;
      case 'Runtime.evaluate': {
        const e: string = m.params.expression;
        result = { result: { value: e.includes('setItem') ? 1 : (this.storage[this.current] ?? {}) } };
        break;
      }
    }
    ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result }));
    if (m.method === 'Page.navigate') ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
  }
  calls(method: string) { return this.received.filter((r) => r.method === method); }
  async close() { for (const s of this.sockets) s.terminate(); await new Promise((r) => this.wss.close(() => r(undefined))); }
}

class CountingLauncher extends Launcher {
  active = 0; max = 0;
  override start(id: string, o: { headless?: boolean; password?: string } = {}) {
    this.active++; this.max = Math.max(this.max, this.active);
    return super.start(id, o).finally(() => { this.active--; });
  }
}

function fakeClock() {
  let now = 1_000_000; let id = 0; const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => { timers.set(++id, { at: now + ms, fn }); return id; },
    clearTimeout: (h: unknown) => { timers.delete(h as number); },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); now = due[1].at; due[1].fn();
        await sleep(15); // let the async rotation finish
      }
      now = target;
    },
  };
}

let dir: string, store: ProfileStore, launcher: CountingLauncher, audit: AuditLog, cdp: FakeCdp;
const apis: Array<ReturnType<typeof createApiServer>> = [];
let n = 0;

async function newApi(extra: Record<string, unknown> = {}, stateDir = join(dir, 'state-' + ++n), st = store, ln: Launcher = launcher) {
  const api = createApiServer({
    launcher: ln, store: st, apiKey: KEY, port: 0, rateLimitPerMin: 100000, audit,
    state: { dir: stateDir, password: 'pw' },
    connectCdp: () => CdpClient.connect(cdp.url, { timeoutMs: 3000 }) as any,
    ...extra,
  });
  const port = (await api.listen()).port;
  apis.push(api);
  const call = (method: string, path: string, opt: { body?: unknown; key?: string | null; headers?: Record<string, string> } = {}) =>
    new Promise<{ status: number; json: any; text: string }>((resolve, reject) => {
      const headers: Record<string, string> = { ...(opt.headers ?? {}) };
      if (opt.key !== null) headers.authorization = `Bearer ${opt.key ?? KEY}`;
      const data = opt.body === undefined ? undefined : JSON.stringify(opt.body);
      if (data) headers['content-type'] = 'application/json';
      const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let s = ''; res.on('data', (c) => (s += c));
        res.on('end', () => resolve({ status: res.statusCode!, text: s, json: s ? JSON.parse(s) : undefined }));
      });
      r.on('error', reject); r.end(data);
    });
  return { api, call, stateDir };
}

async function mk(call: Awaited<ReturnType<typeof newApi>>['call'], extra: object = {}) {
  const r = await call('POST', '/v1/profiles', { body: { name: 'p' + Math.random().toString(36).slice(2, 8), fingerprint: fp, ...extra } });
  expect(r.status, r.text).toBe(201);
  return r.json.id as string;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-set-'));
  cdp = new FakeCdp(); await cdp.ready;
  audit = new AuditLog(dir);
  store = new ProfileStore(dir, 'pw', { audit });
  launcher = new CountingLauncher({ store, adapter, audit, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
}, 30000);
afterAll(async () => {
  await launcher.stopAll();
  for (const a of apis) await a.close();
  await cdp.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('front door applies to every new route', () => {
  it('401 without key, 403 for bad Host/Origin, 405 for wrong methods', async () => {
    const { call } = await newApi();
    const routes: Array<[string, string]> = [
      ['GET', '/v1/settings'], ['PATCH', '/v1/settings'], ['GET', '/v1/rotations'], ['POST', '/v1/rotations'], ['DELETE', '/v1/rotations/x'],
      ['POST', '/v1/proxies/change-ip'], ['GET', '/v1/profiles/x/localstorage'], ['POST', '/v1/profiles/x/localstorage'],
    ];
    for (const [m, p] of routes) {
      const body = m === 'POST' || m === 'PATCH' ? {} : undefined;
      expect((await call(m, p, { key: null, body })).status, p).toBe(401);
      expect((await call(m, p, { key: 'wrong-key', body })).status, p).toBe(401);
      expect((await call(m, p, { headers: { host: 'evil.example.com' }, body })).status, p).toBe(403);
      expect((await call(m, p, { headers: { origin: 'http://evil.com' }, body })).status, p).toBe(403);
    }
    expect((await call('POST', '/v1/settings', { body: {} })).status).toBe(405);
    expect((await call('PUT', '/v1/rotations', { body: {} })).status).toBe(405);
    expect((await call('GET', '/v1/rotations/x')).status).toBe(405);
    expect((await call('DELETE', `/v1/profiles/${await mk(call)}/localstorage`)).status).toBe(405);
    expect((await call('GET', '/v1/settings/extra')).status).toBe(404);
  });
});

describe('settings', () => {
  it('GET defaults, strict PATCH validation, persistence across restart, listener and audit', async () => {
    const seen: unknown[] = [];
    const a1 = await newApi({ settingsDefaults: { oneByOne: false }, onSettingsChange: (s: unknown) => seen.push(s) });
    expect(seen).toEqual([{ oneByOne: false, trashRetentionDays: 30 }]); // listener is told the effective values at startup
    expect((await a1.call('GET', '/v1/settings')).json).toEqual({ oneByOne: false, trashRetentionDays: 30, allowPrivateChangeIp: false });
    for (const body of [{}, { allowPrivateChangeIp: true }, { oneByOne: 'yes' }, { oneByOne: 1 }, { trashRetentionDays: -1 }, { trashRetentionDays: 3651 }, { trashRetentionDays: 1.5 }, { trashRetentionDays: '7' }, { nope: 1 }]) {
      const r = await a1.call('PATCH', '/v1/settings', { body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(Object.keys(r.json)).toEqual(['error']);
    }
    expect((await a1.call('GET', '/v1/settings')).json.allowPrivateChangeIp).toBe(false); // cannot be switched on over the API
    const r = await a1.call('PATCH', '/v1/settings', { body: { oneByOne: true, trashRetentionDays: 7 } });
    expect(r.json).toEqual({ oneByOne: true, trashRetentionDays: 7, allowPrivateChangeIp: false });
    expect(seen.at(-1)).toEqual({ oneByOne: true, trashRetentionDays: 7 });
    expect((await a1.call('PATCH', '/v1/settings', { body: { trashRetentionDays: 0 } })).json.trashRetentionDays).toBe(0);
    await a1.api.close();
    // restart on the same encrypted state file: persisted values win over the startup defaults
    const a2 = await newApi({ settingsDefaults: { oneByOne: false, trashRetentionDays: 99 } }, a1.stateDir);
    expect((await a2.call('GET', '/v1/settings')).json).toMatchObject({ oneByOne: true, trashRetentionDays: 0 });
    expect(audit.read().filter((e) => e.action === 'settings.update').length).toBeGreaterThanOrEqual(2);
    // env-style defaults are used until something is set explicitly
    const a3 = await newApi({ settingsDefaults: { oneByOne: true, trashRetentionDays: 5 } });
    expect((await a3.call('GET', '/v1/settings')).json).toMatchObject({ oneByOne: true, trashRetentionDays: 5 });
    // an out-of-range default is ignored
    const a4 = await newApi({ settingsDefaults: { trashRetentionDays: 99999 } });
    expect((await a4.call('GET', '/v1/settings')).json.trashRetentionDays).toBe(30);
    // the operator flag is reported read-only
    const a5 = await newApi({ changeIp: { allowPrivate: true } });
    expect((await a5.call('GET', '/v1/settings')).json.allowPrivateChangeIp).toBe(true);
    expect((await a5.call('PATCH', '/v1/settings', { body: { allowPrivateChangeIp: false } })).status).toBe(400);
  });
});

describe('one-by-one launch queue (runtime toggle)', () => {
  it('serializes starts only while the setting is on', async () => {
    const { call } = await newApi();
    const ids = [await mk(call), await mk(call), await mk(call)];
    try {
      launcher.max = 0;
      const par = await Promise.all(ids.map((id) => call('POST', `/v1/profiles/${id}/start`, { body: { headless: true } })));
      expect(par.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(launcher.max).toBeGreaterThan(1); // default: parallel
      await launcher.stopAll();

      expect((await call('PATCH', '/v1/settings', { body: { oneByOne: true } })).status).toBe(200);
      launcher.max = 0;
      const ser = await Promise.all(ids.map((id) => call('POST', `/v1/profiles/${id}/start`, { body: { headless: true } })));
      expect(ser.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(launcher.max).toBe(1);
      await launcher.stopAll();

      // a failing start does not wedge the queue; quick profiles go through the queue too
      expect((await call('POST', `/v1/profiles/nope/start`, { body: {} })).status).toBe(404);
      launcher.max = 0;
      const q = await Promise.all([call('POST', '/v1/profiles/quick', { body: { start: true, headless: true } }), call('POST', '/v1/profiles/quick', { body: { start: true, headless: true } })]);
      expect(q.map((r) => r.status)).toEqual([201, 201]);
      expect(launcher.max).toBe(1);

      expect((await call('PATCH', '/v1/settings', { body: { oneByOne: false } })).status).toBe(200);
      launcher.max = 0;
      const again = await Promise.all(ids.map((id) => call('POST', `/v1/profiles/${id}/start`, { body: { headless: true } })));
      expect(again.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(launcher.max).toBeGreaterThan(1);
    } finally { await launcher.stopAll(); }
  }, 60000);
});

describe('rotations and change-IP', () => {
  const URL_OK = `https://api.provider.example.net/rotate?token=${TOKEN}`;

  it('validates input, blocks internal targets, masks the URL and never echoes secrets', async () => {
    const { call } = await newApi();
    const id = await mk(call);
    const post = (body: unknown) => call('POST', '/v1/rotations', { body });
    expect((await post({ changeIpUrl: URL_OK })).status).toBe(400);                                  // no target
    expect((await post({ profileId: id, proxy: { host: 'h', port: 1 }, changeIpUrl: URL_OK })).status).toBe(400); // both
    expect((await post({ profileId: id })).status).toBe(400);                                         // no url
    expect((await post({ profileId: id, changeIpUrl: URL_OK, extra: 1 })).status).toBe(400);
    expect((await post({ profileId: id, changeIpUrl: URL_OK, intervalSec: 59 })).status).toBe(400);
    expect((await post({ profileId: id, changeIpUrl: URL_OK, intervalSec: 86401 })).status).toBe(400);
    expect((await post({ profileId: id, changeIpUrl: URL_OK, intervalSec: 60.5 })).status).toBe(400);
    expect((await post({ profileId: id, changeIpUrl: 123 })).status).toBe(400);
    expect((await post({ profileId: id, changeIpUrl: 'ftp://provider.example.net/x' })).status).toBe(400);
    expect((await post({ profileId: id, changeIpUrl: 'https://u:p@provider.example.net/x' })).status).toBe(400);
    expect((await post({ profileId: id, changeIpUrl: 'https://provider.example.net/' + 'a'.repeat(2100) })).status).toBe(400);
    expect((await post({ proxy: { host: 'h', port: 0 }, changeIpUrl: URL_OK })).status).toBe(400);
    expect((await post({ proxy: { host: 'h', port: 1, x: 1 }, changeIpUrl: URL_OK })).status).toBe(400);
    expect((await post({ profileId: 'no-such', changeIpUrl: URL_OK })).status).toBe(404);
    for (const u of ['http://127.0.0.1/x?t=' + TOKEN, 'http://localhost:8080/x', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/x', 'http://10.0.0.1/x',
      'http://192.168.0.1/x', 'http://[::ffff:127.0.0.1]/x', 'http://2130706433/x', 'http://0x7f.1/x', 'http://intranet/x', 'http://x.internal/x']) {
      const r = await post({ profileId: id, changeIpUrl: u });
      expect(r.status, u).toBe(400);
      expect(r.json.error, u).toMatch(/blocked/);
      expect(r.text).not.toContain(TOKEN);
    }
    expect((await call('GET', '/v1/rotations')).json.rotations).toEqual([]);

    const ok = await post({ profileId: id, changeIpUrl: URL_OK, intervalSec: 120 });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.json).toMatchObject({ profileId: id, changeIpUrl: 'https://api.provider.example.net/***', intervalSec: 120, running: true });
    expect(ok.text).not.toContain(TOKEN);
    const list = await call('GET', '/v1/rotations');
    expect(list.text).not.toContain(TOKEN);
    expect(list.text).not.toContain('/rotate');
    expect(list.json.rotations).toHaveLength(1);
    expect((await post({ profileId: id, changeIpUrl: URL_OK })).status).toBe(409); // one rotation per target
    expect((await post({ proxy: { host: 'Gate.Example.NET', port: 7000 }, changeIpUrl: URL_OK })).json.proxy).toEqual({ host: 'gate.example.net', port: 7000 });
    expect((await post({ proxy: { host: 'gate.example.net', port: 7000 }, changeIpUrl: URL_OK })).status).toBe(409);
    // never in the audit log either
    expect(readFileSync(audit.file, 'utf8')).not.toContain(TOKEN);
    // delete
    expect((await call('DELETE', '/v1/rotations/' + ok.json.id)).status).toBe(200);
    expect((await call('DELETE', '/v1/rotations/' + ok.json.id)).status).toBe(404);
    // trashed profiles cannot get a rotation
    const t = await mk(call); await call('DELETE', `/v1/profiles/${t}`);
    expect((await post({ profileId: t, changeIpUrl: URL_OK })).status).toBe(400);
  });

  it('POST /proxies/change-ip: by rotation, by profile, by the profile proxy; cooldown; fixed error messages', async () => {
    const clock = fakeClock();
    const calls: string[] = [];
    let next: any = { ok: true, status: 200, body: 'NEW IP 9.9.9.9 SECRET-BODY' };
    const { call } = await newApi({ changeIp: { clock, call: async (u: string) => { calls.push(u); return next; } } });
    const byProfile = await mk(call);
    const viaProxy = await mk(call, { proxy: { type: 'http', host: 'gate.example.net', port: 7000, username: 'u', password: 'proxy-pw' } });
    const noRot = await mk(call);
    const r1 = (await call('POST', '/v1/rotations', { body: { profileId: byProfile, changeIpUrl: URL_OK } })).json;
    const r2 = (await call('POST', '/v1/rotations', { body: { proxy: { host: 'gate.example.net', port: 7000 }, changeIpUrl: 'https://other.example.net/x?k=' + TOKEN } })).json;
    const ci = (body: unknown) => call('POST', '/v1/proxies/change-ip', { body });

    expect((await ci({})).status).toBe(400);
    expect((await ci({ rotationId: r1.id, profileId: byProfile })).status).toBe(400);
    expect((await ci({ rotationId: r1.id, url: 'http://x' })).status).toBe(400);
    expect((await ci({ rotationId: 'nope' })).status).toBe(404);
    expect((await ci({ profileId: 'nope' })).status).toBe(404);
    expect((await ci({ profileId: noRot })).status).toBe(404);
    expect(calls).toEqual([]);

    const a = await ci({ rotationId: r1.id });
    expect(a.status, a.text).toBe(200);
    expect(a.json).toEqual({ ok: true, status: 200, rotationId: r1.id }); // provider body is never returned
    expect(a.text).not.toContain('SECRET-BODY');
    expect(calls).toEqual([URL_OK]); // the stored (full) URL is what gets called
    expect((await ci({ rotationId: r1.id })).status).toBe(429); // cooldown
    expect(calls).toHaveLength(1);
    await clock.advance(6000);
    expect((await ci({ profileId: byProfile })).status).toBe(200); // by profile
    const b = await ci({ profileId: viaProxy });                    // by the profile's proxy host:port
    expect(b.json.rotationId).toBe(r2.id);
    expect(calls.at(-1)).toContain('other.example.net');

    await clock.advance(6000);
    next = { ok: false, status: 500, body: 'PROVIDER SECRET-BODY', error: 'ECONNRESET to 10.1.1.1' };
    const f = await ci({ rotationId: r1.id });
    expect(f.status).toBe(502);
    expect(f.json).toEqual({ error: 'Change-IP request failed' });
    await clock.advance(6000);
    next = { ok: false, error: BLOCKED_TARGET };
    const bl = await ci({ rotationId: r1.id });
    expect(bl.status).toBe(403);
    expect(bl.json).toEqual({ error: 'Change-IP target is blocked (private address)' });
    await clock.advance(6000);
    next = null; // a throwing/garbage caller is reported as a plain failure
    expect((await ci({ rotationId: r1.id })).status).toBe(502);

    const list = (await call('GET', '/v1/rotations')).text;
    expect(list).not.toContain('SECRET-BODY'); expect(list).not.toContain('ECONNRESET'); expect(list).not.toContain(TOKEN); expect(list).not.toContain('proxy-pw');
    expect((await call('GET', '/v1/rotations')).json.rotations.find((r: any) => r.id === r1.id).lastResult).toMatchObject({ ok: false, error: 'failed' });
    expect(audit.read().some((e) => e.action === 'proxy.change_ip')).toBe(true);
    expect(readFileSync(audit.file, 'utf8')).not.toContain('SECRET-BODY');
  });

  it('default caller really enforces the SSRF guard (DNS rebinding to loopback is blocked, nothing is contacted)', async () => {
    let hits = 0;
    const srv = http.createServer((_q, s) => { hits++; s.end('ok'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const lookup = ((_h: string, _o: unknown, cb: Function) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never;
      const { call } = await newApi({ changeIp: { dnsLookup: lookup } });
      const id = await mk(call);
      const rot = await call('POST', '/v1/rotations', { body: { profileId: id, changeIpUrl: `http://rebind.provider.example.net:${port}/r?t=${TOKEN}` } });
      expect(rot.status, rot.text).toBe(201); // hostnames pass the static check ...
      const r = await call('POST', '/v1/proxies/change-ip', { body: { rotationId: rot.json.id } });
      expect(r.status).toBe(403);             // ... and are blocked when they resolve to a private address
      expect(hits).toBe(0);
      expect((await call('GET', '/v1/rotations')).json.rotations[0].lastResult).toMatchObject({ ok: false, error: 'blocked' });
    } finally { await new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }); }
  });

  it('operator opt-in (allowPrivate) lets a LAN provider URL through, over real HTTP', async () => {
    let hit = '';
    const srv = http.createServer((q, s) => { hit = q.url ?? ''; s.end('rotated'); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      const { call } = await newApi({ changeIp: { allowPrivate: true } });
      const id = await mk(call);
      const rot = await call('POST', '/v1/rotations', { body: { profileId: id, changeIpUrl: `http://127.0.0.1:${port}/panel/rotate?k=1` } });
      expect(rot.status, rot.text).toBe(201);
      const r = await call('POST', '/v1/proxies/change-ip', { body: { profileId: id } });
      expect(r.json).toMatchObject({ ok: true, status: 200 });
      expect(hit).toBe('/panel/rotate?k=1');
    } finally { await new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }); }
  });

  it('runs on schedule in-process, records results, survives restart, skips trashed profiles, drops purged ones, stops on delete', async () => {
    const clock = fakeClock();
    const calls: string[] = [];
    let result: any = { ok: true, status: 200 };
    const hooks = { changeIp: { clock, call: async (u: string) => { calls.push(u); return result; } } };
    const a1 = await newApi(hooks);
    const id = await mk(a1.call), other = await mk(a1.call);
    const rot = (await a1.call('POST', '/v1/rotations', { body: { profileId: id, changeIpUrl: URL_OK, intervalSec: 60 } })).json;
    const manual = (await a1.call('POST', '/v1/rotations', { body: { profileId: other, changeIpUrl: 'https://m.example.net/r' } })).json;
    expect(manual.running).toBe(false); expect(manual.nextRotationAt).toBeUndefined();
    expect(rot.nextRotationAt).toBe(clock.now() + 60_000);

    await clock.advance(59_000); expect(calls).toHaveLength(0);
    await clock.advance(1_000); expect(calls).toEqual([URL_OK]);
    let view = (await a1.call('GET', '/v1/rotations')).json.rotations.find((r: any) => r.id === rot.id);
    expect(view.lastResult).toMatchObject({ ok: true, status: 200 });
    expect(view.nextRotationAt).toBe(clock.now() + 60_000 - 0);
    result = { ok: false, status: 503 };
    await clock.advance(60_000); expect(calls).toHaveLength(2);
    view = (await a1.call('GET', '/v1/rotations')).json.rotations.find((r: any) => r.id === rot.id);
    expect(view.lastResult).toMatchObject({ ok: false, error: 'failed', status: 503 }); // a failed call is not recorded as success
    expect(view.running).toBe(true);                                                  // and the schedule keeps going

    // restart: the rotation is reloaded from the encrypted state and re-armed
    await a1.api.close();
    const a2 = await newApi(hooks, a1.stateDir);
    expect((await a2.call('GET', '/v1/rotations')).json.rotations.map((r: any) => r.id).sort()).toEqual([rot.id, manual.id].sort());
    await clock.advance(60_000); expect(calls).toHaveLength(3);
    expect(readFileSync(join(a1.stateDir, 'api-state.bin')).includes(Buffer.from(TOKEN))).toBe(false); // encrypted at rest

    // trashed profile: not rotated, schedule survives
    await a2.call('DELETE', `/v1/profiles/${id}`);
    await clock.advance(60_000); expect(calls).toHaveLength(3);
    await a2.call('POST', `/v1/profiles/${id}/restore`, { body: {} });
    await clock.advance(60_000); expect(calls).toHaveLength(4);
    // purged profile: the rotation disappears with it
    await a2.call('DELETE', `/v1/profiles/${id}?purge=1`);
    await clock.advance(60_000); expect(calls).toHaveLength(4);
    expect((await a2.call('GET', '/v1/rotations')).json.rotations.map((r: any) => r.id)).toEqual([manual.id]);

    // delete stops the schedule
    const rot2 = (await a2.call('POST', '/v1/rotations', { body: { proxy: { host: 'x.example.net', port: 1 }, changeIpUrl: URL_OK, intervalSec: 60 } })).json;
    await a2.call('DELETE', '/v1/rotations/' + rot2.id);
    const c = calls.length;
    await clock.advance(300_000); expect(calls.length).toBe(c);
  });
});

describe('localStorage import/export for a running profile', () => {
  it('validates, exports, imports, records history and never trusts the page data shape', async () => {
    const { call } = await newApi();
    const id = await mk(call);
    const get = (q: string) => call('GET', `/v1/profiles/${id}/localstorage${q}`);
    const post = (body: unknown) => call('POST', `/v1/profiles/${id}/localstorage`, { body });
    // not running
    expect((await get('?origins=https://a.example')).status).toBe(409);
    expect((await post({ entries: [{ origin: 'https://a.example', items: { a: 'b' } }] })).status).toBe(409);
    expect((await call('GET', '/v1/profiles/nope/localstorage?origins=https://a.example')).status).toBe(404);
    expect((await call('POST', '/v1/profiles/nope/localstorage', { body: {} })).status).toBe(404);
    try {
      expect((await call('POST', `/v1/profiles/${id}/start`, { body: { headless: true } })).status).toBe(200);
      // export validation
      expect((await get('')).status).toBe(400);
      expect((await get('?origins=')).status).toBe(400);
      for (const o of ['ftp://a.example', 'javascript:alert(1)', 'https://a.example/path', 'https://a.example/?q=1', 'https://u:p@a.example', 'a.example', 'https://a.example#x', 'file:///etc']) {
        const r = await get('?origins=' + encodeURIComponent(o));
        expect(r.status, o).toBe(400);
      }
      expect((await get('?origins=' + Array.from({ length: 21 }, (_, i) => `https://o${i}.example`).join(','))).status).toBe(400);
      expect(cdp.calls('Page.navigate').filter((m) => !String(m.params.url).startsWith('https://a.example')).length).toBe(0); // nothing was navigated for invalid input

      const ex = await get('?origins=' + encodeURIComponent('https://a.example,https://A.example/,https://b.example'));
      expect(ex.status, ex.text).toBe(200);
      expect(ex.json.entries).toEqual([
        { origin: 'https://a.example', items: { k1: 'v1', k2: 'v2' } },  // non-string value dropped, duplicate origin merged
        { origin: 'https://b.example', items: {} },
      ]);
      expect(ex.json.count).toBe(2);
      expect(cdp.calls('Page.navigate').map((m) => m.params.url)).toContain('https://a.example/');

      // page returned something that is not an object of strings: sanitized, not trusted
      cdp.storage['https://weird.example'] = [1, 2, 3];
      const w = await get('?origins=' + encodeURIComponent('https://weird.example'));
      expect(w.json.entries).toEqual([{ origin: 'https://weird.example', items: {} }]);
      cdp.storage['https://big.example'] = { huge: 'x'.repeat(4_100_000) };
      expect((await get('?origins=' + encodeURIComponent('https://big.example'))).status).toBe(413);

      // import validation
      const ok = { origin: 'https://a.example', items: { k: 'v' } };
      for (const body of [{}, { entries: [] }, { entries: 'x' }, { entries: [ok], extra: 1 }, { entries: [{ ...ok, extra: 1 }] }, { entries: [{ origin: 'https://a.example' }] },
        { entries: [{ origin: 'https://a.example/p', items: {} }] }, { entries: [{ origin: 'ftp://a.example', items: {} }] }, { entries: [ok, ok] },
        { entries: [{ origin: 'https://a.example', items: { k: 1 } }] }, { entries: [{ origin: 'https://a.example', items: { k: null } }] },
        { entries: [{ origin: 'https://a.example', items: { ['__proto__']: 'x' } }] }, { entries: [{ origin: 'https://a.example', items: { ['k'.repeat(1001)]: 'x' } }] },
        { entries: [{ origin: 'https://a.example', items: { k: 'x'.repeat(1_000_001) } }] },
        { entries: Array.from({ length: 21 }, (_, i) => ({ origin: `https://o${i}.example`, items: {} })) },
        { entries: [{ origin: 'https://a.example', items: Object.fromEntries(Array.from({ length: 5001 }, (_, i) => ['k' + i, 'v'])) }] }]) {
        const r = await post(body);
        expect(r.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      }
      expect((await post({ entries: [{ origin: 'https://a.example', items: { k: 'x'.repeat(1_100_000) } }] })).status).toBe(413); // over the body cap
      expect(cdp.calls('Runtime.evaluate').some((m) => String(m.params.expression).includes('setItem'))).toBe(false);

      const imp = await post({ entries: [{ origin: 'https://a.example', items: { token: 'abc', 'wei"rd key': "va'l`ue${x}" } }, { origin: 'https://b.example', items: { z: '1' } }] });
      expect(imp.status, imp.text).toBe(200);
      expect(imp.json).toEqual({ imported: 3, origins: 2 });
      const evals = cdp.calls('Runtime.evaluate').map((m) => String(m.params.expression)).filter((e) => e.includes('setItem'));
      expect(evals).toHaveLength(2);
      expect(evals[0]).toContain('"token":"abc"');
      // history records counts, never values
      const h = await call('GET', `/v1/history?profileId=${id}&action=localstorage_imported,localstorage_exported`);
      expect(h.status).toBe(200);
      expect(h.json.events.map((e: any) => e.action)).toEqual(expect.arrayContaining(['localstorage_imported', 'localstorage_exported']));
      expect(h.text).not.toContain('abc'); expect(h.text).not.toContain('v1');
    } finally { await launcher.stopAll(); }
  }, 60000);
});

describe('trash auto-expiry', () => {
  async function rig() {
    const d = mkdtempSync(join(tmpdir(), 'abx-trash-'));
    const au = new AuditLog(d);
    const st = new ProfileStore(d, 'pw', { audit: au });
    const ln = new Launcher({ store: st, adapter, audit: au, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
    return { d, au, st, ln, done: () => { st.close(); rmSync(d, { recursive: true, force: true }); } };
  }
  const DAY = 86_400_000;

  it('store.purgeExpiredTrash: only trashed profiles older than N days, data dirs included, audited; <=0 is a no-op', async () => {
    const r = await rig();
    try {
      const old = r.st.create({ name: 'old', tags: [], fingerprint: fp }), fresh = r.st.create({ name: 'fresh', tags: [], fingerprint: fp }), live = r.st.create({ name: 'live', tags: [], fingerprint: fp });
      r.st.trash(old.id); r.st.trash(fresh.id);
      const dirOld = r.st.userDataDir(old.id);
      expect(existsSync(dirOld)).toBe(true);
      expect(r.st.purgeExpiredTrash(30)).toEqual([]);                    // nothing is 30 days old yet
      expect(r.st.purgeExpiredTrash(0, Date.now() + 99 * DAY)).toEqual([]);
      expect(r.st.purgeExpiredTrash(-5, Date.now() + 99 * DAY)).toEqual([]);
      expect(r.st.purgeExpiredTrash(1.5, Date.now() + 99 * DAY)).toEqual([]);
      expect(r.st.get(old.id)).toBeDefined();
      expect(r.st.purgeExpiredTrash(30, Date.now() + 29 * DAY)).toEqual([]);
      expect(r.st.purgeExpiredTrash(30, Date.now() + 31 * DAY).sort()).toEqual([old.id, fresh.id].sort());
      expect(r.st.get(old.id)).toBeUndefined(); expect(existsSync(dirOld)).toBe(false);
      expect(r.st.get(live.id)).toBeDefined();                          // non-trashed profiles are never touched
      const acts = r.au.read().map((e) => e.action);
      expect(acts).toContain('profile.purge'); expect(acts).toContain('profile.trash_expired');
    } finally { r.done(); }
  });

  it('sweeps at startup, honors the setting (0 = never), and the interval timer sweeps hourly-style', async () => {
    const r = await rig();
    try {
      const a = r.st.create({ name: 'a', tags: [], fingerprint: fp }), b = r.st.create({ name: 'b', tags: [], fingerprint: fp });
      r.st.create({ name: 'keep', tags: [], fingerprint: fp });
      r.st.trash(a.id); r.st.trash(b.id);
      // retention 0: startup sweep and manual sweep do nothing even with a far-future clock
      const z = await newApi({ settingsDefaults: { trashRetentionDays: 0 }, trashSweep: { now: () => Date.now() + 40 * DAY } }, undefined, r.st, r.ln);
      expect(z.api.sweepTrash()).toEqual([]);
      expect(r.st.get(a.id)).toBeDefined();
      // sweeping is off entirely when trashSweep is not configured (no startup sweep)
      const off = await newApi({ settingsDefaults: { trashRetentionDays: 1 } }, undefined, r.st, r.ln);
      expect(off.api.sweepTrash()).toEqual([]);                          // real clock: nothing is a day old
      // retention 1 + a clock 40 days ahead: startup sweep purges the trash
      const on = await newApi({ settingsDefaults: { trashRetentionDays: 1 }, trashSweep: { now: () => Date.now() + 40 * DAY } }, undefined, r.st, r.ln);
      expect(on.api.settings().trashRetentionDays).toBe(1);
      expect(r.st.list({ trash: true })).toEqual([]);
      expect(audit.read().some((e) => e.action === 'trash.expired_purge')).toBe(true);
      expect(r.st.list().map((p) => p.name)).toContain('keep');
      // the periodic timer: trash something, wait for the interval
      const c = r.st.create({ name: 'c', tags: [], fingerprint: fp }); r.st.trash(c.id);
      const timed = await newApi({ settingsDefaults: { trashRetentionDays: 1 }, trashSweep: { intervalMs: 40, now: () => Date.now() + 40 * DAY } }, undefined, r.st, r.ln);
      expect(r.st.get(c.id)).toBeUndefined(); // startup sweep already got it; add another after startup for the timer
      const d2 = r.st.create({ name: 'd', tags: [], fingerprint: fp }); r.st.trash(d2.id);
      await sleep(250);
      expect(r.st.get(d2.id)).toBeUndefined();
      // changing the setting at runtime applies to the next sweep
      await timed.call('PATCH', '/v1/settings', { body: { trashRetentionDays: 0 } });
      const e2 = r.st.create({ name: 'e', tags: [], fingerprint: fp }); r.st.trash(e2.id);
      await sleep(250);
      expect(r.st.get(e2.id)).toBeDefined();
      await timed.call('PATCH', '/v1/settings', { body: { trashRetentionDays: 7 } });
      await sleep(250);
      expect(r.st.get(e2.id)).toBeUndefined();
    } finally { r.done(); }
  }, 30000);
});
