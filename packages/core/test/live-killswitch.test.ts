/**
 * LIVE network kill-switch verification with the real installed Chrome/Edge (headless). Skipped without a browser.
 *  - a proxied profile reaches the test origin only THROUGH the fake upstream (via the loopback forwarder),
 *  - the browser command line carries the WebRTC policy flag, the forwarder as --proxy-server and no credentials,
 *  - when the upstream dies: requests from Chrome FAIL (never a direct connection to the origin), and the monitor
 *    STOPS the profile within the failure threshold and audits killswitch.triggered.
 * Chrome never proxies loopback addresses, so the origin is reached as http://abx-origin.test:PORT with
 * `--host-resolver-rules` mapping that name to 127.0.0.1. Through a proxy the name is resolved by the proxy (the fake upstream),
 * so ANY request that reaches the origin without the upstream's marker header would be a direct-connection leak.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/launcher.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import type { AuditSink } from '../src/features/audit.js';
import { browserBin, ev, goto, killPid, openPage, processesWith, sleep, until } from './live-support.js';

const d = browserBin ? describe : describe.skip;

d('live: kill-switch (fake upstream proxy, real Chrome)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abx-ks-'));
  const records: Array<{ action: string; detail: any }> = [];
  const audit: AuditSink = { record: (action, detail) => { records.push({ action, detail }); } };
  const hits: Array<{ path: string; via: boolean }> = [];
  let origin: http.Server; let originPort = 0;
  let upstream: http.Server; let upstreamPort = 0;
  const upstreamSeen: string[] = [];
  let store: ProfileStore; let launcher: Launcher;

  beforeAll(async () => {
    origin = http.createServer((req, res) => {
      if (req.url === '/favicon.ico') { res.writeHead(404).end(); return; }
      hits.push({ path: req.url ?? '', via: req.headers['x-abx-via'] === 'upstream' });
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end('<html><body>ORIGIN-OK</body></html>');
    });
    await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
    originPort = (origin.address() as AddressInfo).port;
    // Fake upstream HTTP proxy: forwards absolute-URI requests to the local origin (whatever the hostname) and marks them.
    upstream = http.createServer((req, res) => {
      upstreamSeen.push(`${req.method} ${req.url}`);
      const u = new URL(req.url ?? '');
      const out = http.request({ host: '127.0.0.1', port: Number(u.port || 80), method: req.method, path: u.pathname + u.search, headers: { ...req.headers, host: u.host, 'x-abx-via': 'upstream' } }, (pr) => {
        res.writeHead(pr.statusCode ?? 502, pr.headers); pr.pipe(res);
      });
      out.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(out);
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upstreamPort = (upstream.address() as AddressInfo).port;
    store = new ProfileStore(dir, 'ks-pw', { audit });
    launcher = new Launcher({
      store, adapter: new StockChromiumAdapter(browserBin), audit, startTimeoutMs: 45000, gracefulMs: 3000,
      spawnPrefixArgs: ['--host-resolver-rules=MAP abx-origin.test 127.0.0.1'],
      killSwitch: { intervalMs: 1200, threshold: 2 },
      // fake geo endpoint (injected): no network
      ipLookup: async () => ({ ip: '8.8.4.4', country: 'JP', timezone: 'Asia/Tokyo', lat: 35.68, lon: 139.69, languages: ['ja-JP'], utcOffsetMinutes: 540 }),
    });
  }, 60000);

  afterAll(async () => {
    try { await launcher?.stopAll(); } catch { /* best effort */ }
    try { upstream?.close(); upstream?.closeAllConnections?.(); origin?.close(); origin?.closeAllConnections?.(); } catch { /* closed */ }
    for (const p of await processesWith(dir)) await killPid(p.pid);
    try { store?.close(); } catch { /* closed */ }
    for (let i = 0; i < 25; i++) { try { rmSync(dir, { recursive: true, force: true }); return; } catch { await sleep(400); } }
  }, 60000);

  it('proxied traffic only flows through the upstream; upstream death -> requests fail (no direct leak) and the profile is stopped', async () => {
    const p = store.create({ name: 'ks', tags: [], fingerprint: { seed: 5, os: 'windows' }, proxy: { type: 'http', host: '127.0.0.1', port: upstreamPort, username: 'u', password: 'PROXY-SECRET-PW' } });
    const info = await launcher.start(p.id, { headless: true });
    expect(info.geo).toMatchObject({ country: 'JP', timezone: 'Asia/Tokyo', utcOffsetMinutes: 540 });
    const url = `http://abx-origin.test:${originPort}/`;

    // (b) command line: forwarder as the only route, WebRTC policy present, no credentials
    const cmds = (await processesWith(store.userDataDir(p.id))).map((x) => x.cmd);
    const main = cmds.find((c) => c.includes('--remote-debugging-port')) ?? '';
    expect(main).toMatch(/--proxy-server=http:\/\/127\.0\.0\.1:\d+/);
    expect(main).not.toContain(String(upstreamPort));
    expect(main).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(main).not.toContain('PROXY-SECRET-PW');

    const h = await openPage(info.wsEndpoint);
    let outcome = '';
    try {
      await goto(h.page, url);
      expect(await ev(h.page, 'document.body.innerText')).toBe('ORIGIN-OK');
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((x) => x.via)).toBe(true); // reached the origin only through the upstream
      const before = hits.length;

      // upstream dies
      await new Promise<void>((r) => { upstream.close(() => r()); upstream.closeAllConnections?.(); });
      const t0 = Date.now();
      outcome = await ev<string>(h.page, `fetch(${JSON.stringify(url + 'after-outage')}, { cache: 'no-store' }).then((r) => 'status:' + r.status, (e) => 'error:' + e.message)`).catch((e) => `cdp:${String(e)}`);
      expect(outcome).not.toBe('status:200');
      expect(hits.length).toBe(before); // nothing reached the origin: neither via upstream nor directly
      expect(hits.filter((x) => !x.via)).toHaveLength(0);

      // (c) the monitor stops the profile within threshold * interval (+ slack for the graceful close)
      await until('profile stopped by the kill-switch', () => !launcher.busy(p.id), 25000, 100);
      expect(Date.now() - t0).toBeLessThan(20000);
    } finally { await h.close().catch(() => undefined); }
    const ks = records.filter((r) => r.action === 'killswitch.triggered');
    expect(ks).toHaveLength(1);
    expect(ks[0]!.detail).toMatchObject({ profileId: p.id, reason: 'upstream_unreachable', consecutiveFailures: 2 });
    // the browser is really gone, and no direct connection hit the origin during or after the outage
    await until('browser processes gone', async () => (await processesWith(store.userDataDir(p.id))).length === 0, 20000, 300);
    await sleep(500);
    expect(hits.filter((x) => !x.via)).toHaveLength(0);
    expect(outcome).toMatch(/^(status:502|error:|cdp:)/);
  }, 120000);
});
