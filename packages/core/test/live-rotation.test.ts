/**
 * LIVE verification of proxy rotation / change-IP through the real HTTP API against a REAL (local) provider HTTP server.
 * No browser needed. Covers: operator opt-in (allowPrivate, == ABX_ALLOW_PRIVATE_CHANGE_IP=1) vs default SSRF blocking,
 * the call-time guard (rotation persisted while allowed, server restarted without opt-in), provider failure masking.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { site, startStack, type Site, type Stack } from './live-support.js';
import { Launcher } from '../src/launcher/index.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { createApiServer } from '../src/api/server.js';

describe('live: change-IP rotation against a local provider', () => {
  let provider: Site; let mode: 'ok' | 'fail' = 'ok';
  beforeAll(async () => {
    provider = await site((req, res) => {
      if (mode === 'fail') { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('PROVIDER-SECRET-BODY'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ip":"203.0.113.7"}');
    });
  });
  afterAll(async () => { await provider.close(); });
  const hits = () => provider.log.filter((l) => l.startsWith('GET /rotate')).length;

  it('with operator opt-in: rotation is created, change-IP really calls the provider, token never echoed, cooldown applies', async () => {
    const s: Stack = await startStack({ allowPrivate: true });
    try {
      mode = 'ok'; provider.log.length = 0;
      const url = `${provider.origin}/rotate?token=TOP-SECRET`;
      const c = await s.call('POST', '/rotations', { proxy: { host: '203.0.113.5', port: 8080 }, changeIpUrl: url });
      expect(c.s, JSON.stringify(c.j)).toBe(201);
      expect(JSON.stringify(c.j)).not.toContain('TOP-SECRET');
      expect(hits()).toBe(0); // creating does not call

      const r = await s.call('POST', '/proxies/change-ip', { rotationId: c.j.id });
      expect(r.s, JSON.stringify(r.j)).toBe(200);
      expect(hits()).toBe(1);
      expect(provider.log.some((l) => l === 'GET /rotate?token=TOP-SECRET')).toBe(true);
      const list = await s.call('GET', '/rotations');
      expect(list.j.rotations[0].lastResult).toMatchObject({ ok: true, status: 200 });
      expect(JSON.stringify(list.j)).not.toContain('TOP-SECRET');

      expect((await s.call('POST', '/proxies/change-ip', { rotationId: c.j.id })).s).toBe(429); // cooldown
      expect(hits()).toBe(1);

      // by profile (profile-bound rotation), provider failing: 502 and the provider body is not leaked
      const pid = await s.newProfile('rot');
      const c2 = await s.call('POST', '/rotations', { profileId: pid, changeIpUrl: `${provider.origin}/rotate?p=2` });
      expect(c2.s).toBe(201);
      mode = 'fail';
      const f = await s.call('POST', '/proxies/change-ip', { profileId: pid });
      expect(f.s).toBe(502);
      expect(JSON.stringify(f.j)).not.toContain('PROVIDER-SECRET-BODY');
      expect(hits()).toBe(2);

      // scheduled rotation is armed (interval min 60 s: not waited for; the firing path is covered by unit tests with a fake clock)
      const sc = await s.call('POST', '/rotations', { proxy: { host: '203.0.113.6', port: 8080 }, changeIpUrl: `${provider.origin}/rotate?sched=1`, intervalSec: 60 });
      expect(sc.s).toBe(201);
      expect(sc.j.running).toBe(true);
      expect(typeof sc.j.nextRotationAt).toBe('number');
    } finally { await s.close(); }
  }, 60000);

  it('WITHOUT opt-in (default): loopback/private change-IP URLs are refused at creation and the provider is never contacted', async () => {
    const s = await startStack({ allowPrivate: false });
    try {
      provider.log.length = 0; mode = 'ok';
      for (const u of [`${provider.origin}/rotate?x=1`, `http://localhost:${provider.port}/rotate`, `http://[::1]:${provider.port}/rotate`, 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.1/x']) {
        const c = await s.call('POST', '/rotations', { proxy: { host: '203.0.113.5', port: 8080 }, changeIpUrl: u });
        expect(c.s, u).toBe(400);
        expect(c.j.error, u).toMatch(/blocked/);
      }
      expect((await s.call('GET', '/rotations')).j.rotations).toEqual([]);
      expect(hits()).toBe(0);
    } finally { await s.close(); }
  }, 30000);

  it('call-time guard: a rotation stored while allowed is blocked (403) after a restart without opt-in; provider untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'abx-live-rot-'));
    const a = await startStack({ allowPrivate: true, dir, keepDir: true });
    let rotationId: string;
    try {
      const c = await a.call('POST', '/rotations', { proxy: { host: '203.0.113.9', port: 8080 }, changeIpUrl: `${provider.origin}/rotate?persisted=1` });
      expect(c.s).toBe(201); rotationId = c.j.id;
    } finally { await a.api.close(); a.store.close(); }
    provider.log.length = 0;
    // "restart" the server on the same data dir WITHOUT the env opt-in
    const { ProfileStore } = await import('../src/store/profileStore.js');
    const store = new ProfileStore(dir, 'live-pw');
    const launcher = new Launcher({ store, adapter: new StockChromiumAdapter(null) });
    const api = createApiServer({ launcher, store, apiKey: 'k-k-k-k-k-k-k-k', port: 0, state: { dir, password: 'live-pw' }, changeIp: { allowPrivate: false } });
    const { port } = await api.listen();
    try {
      const call = async (m: string, p: string, b?: unknown) => { const r = await fetch(`http://127.0.0.1:${port}/v1${p}`, { method: m, headers: { authorization: 'Bearer k-k-k-k-k-k-k-k', 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => undefined) }; };
      const list = await call('GET', '/rotations');
      expect(list.j.rotations.map((r: any) => r.id)).toContain(rotationId);
      const r = await call('POST', '/proxies/change-ip', { rotationId });
      expect(r.s, JSON.stringify(r.j)).toBe(403);
      expect(hits()).toBe(0);
    } finally { await api.close(); store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
  }, 30000);
});
