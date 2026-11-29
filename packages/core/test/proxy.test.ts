import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  parseProxy, parseProxyList, LocalForwarder, checkProxy, checkProxies,
  RotationScheduler, assignProxies, callChangeIpUrl,
} from '../src/proxy/index.js';
import type { ProxyConfig } from '../src/engine/adapter.js';

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

const listen = (srv: net.Server): Promise<number> =>
  new Promise((r) => srv.listen(0, '127.0.0.1', () => { closers.push(() => { srv.close(); }); r((srv.address() as AddressInfo).port); }));

describe('parseProxy', () => {
  it('parses all formats', () => {
    expect(parseProxy('1.2.3.4:8080')).toEqual({ type: 'http', host: '1.2.3.4', port: 8080 });
    expect(parseProxy('h.com:1080:us:pw')).toEqual({ type: 'http', host: 'h.com', port: 1080, username: 'us', password: 'pw' });
    expect(parseProxy('socks5://us:p:w@h.com:1080')).toEqual({ type: 'socks5', host: 'h.com', port: 1080, username: 'us', password: 'p:w' });
    expect(parseProxy('socks4://1.1.1.1:9')).toMatchObject({ type: 'socks4' });
    expect(parseProxy('https://a.b:443:u:p')).toMatchObject({ type: 'https', username: 'u', password: 'p' });
  });
  it('rejects bad input', () => {
    expect(() => parseProxy('nonsense')).toThrow();
    expect(() => parseProxy('h:99999')).toThrow();
    expect(() => parseProxy('ftp://h:1')).toThrow();
  });
  it('bulk reports per-line errors', () => {
    const r = parseProxyList('1.1.1.1:80\n# c\n\nbad\nsocks5://u:p@2.2.2.2:1080\n');
    expect(r.proxies).toHaveLength(2);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.line).toBe(4);
  });
});

// ---- fake servers ----
async function startEcho() {
  const seen: string[] = [];
  const httpSrv = http.createServer((req, res) => { seen.push(req.url ?? ''); res.end('echo:' + req.url); });
  const port = await listen(httpSrv);
  return { port, seen };
}
async function startTcpEcho() {
  const srv = net.createServer((s) => { s.on('data', (d) => s.write(Buffer.concat([Buffer.from('E:'), d]))); s.on('error', () => {}); });
  closers.push(() => { /* sockets die with process */ });
  return listen(srv);
}

const auth = (u: string, p: string) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

async function startHttpUpstream(user: string, pass: string) {
  const log = { auths: [] as (string | undefined)[], connects: [] as string[], requests: [] as string[] };
  const srv = http.createServer((req, res) => {
    log.auths.push(req.headers['proxy-authorization']);
    if (req.headers['proxy-authorization'] !== auth(user, pass)) { res.writeHead(407).end(); return; }
    log.requests.push(req.url ?? '');
    const u = new URL(req.url!);
    const o = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: { host: u.host } }, (pr) => {
      res.writeHead(pr.statusCode!, pr.headers); pr.pipe(res);
    });
    req.pipe(o);
  });
  srv.on('connect', (req, sock, head) => {
    log.auths.push(req.headers['proxy-authorization']);
    if (req.headers['proxy-authorization'] !== auth(user, pass)) { sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
    log.connects.push(req.url!);
    const [h, p] = req.url!.split(':');
    const t = net.connect(Number(p), h!, () => { sock.write('HTTP/1.1 200 OK\r\n\r\n'); if (head.length) t.write(head); t.pipe(sock); sock.pipe(t); });
    t.on('error', () => sock.destroy()); sock.on('error', () => t.destroy());
  });
  const port = await listen(srv);
  return { port, log };
}

async function startSocks5(user: string, pass: string) {
  const log = { creds: [] as string[], targets: [] as string[] };
  const srv = net.createServer((s) => {
    s.on('error', () => {});
    let stage = 0; let buf = Buffer.alloc(0);
    s.on('data', function onData(d: Buffer) {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]!) {
        const methods = [...buf.subarray(2, 2 + buf[1]!)];
        buf = buf.subarray(2 + buf[1]!);
        if (!methods.includes(2)) { s.end(Buffer.from([5, 0xff])); return; }
        s.write(Buffer.from([5, 2])); stage = 1;
      }
      if (stage === 1 && buf.length >= 2) {
        const ul = buf[1]!;
        if (buf.length < 2 + ul + 1) return;
        const pl = buf[2 + ul]!;
        if (buf.length < 3 + ul + pl) return;
        const u = buf.subarray(2, 2 + ul).toString(); const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        log.creds.push(`${u}:${p}`);
        if (u !== user || p !== pass) { s.end(Buffer.from([1, 1])); return; }
        s.write(Buffer.from([1, 0])); stage = 2;
      }
      if (stage === 2 && buf.length >= 5) {
        let host: string; let off: number;
        if (buf[3] === 3) { off = 5 + buf[4]!; if (buf.length < off + 2) return; host = buf.subarray(5, off).toString(); }
        else if (buf[3] === 1) { off = 8; if (buf.length < 10) return; host = [...buf.subarray(4, 8)].join('.'); }
        else { s.end(); return; }
        const port = buf.readUInt16BE(off);
        const rest = buf.subarray(off + 2);
        stage = 3; s.removeListener('data', onData);
        log.targets.push(`${host}:${port}`);
        const t = net.connect(port, host, () => {
          s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (rest.length) t.write(rest);
          t.pipe(s); s.pipe(t);
        });
        t.on('error', () => { s.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); }); s.on('error', () => t.destroy());
      }
    });
  });
  const port = await listen(srv);
  return { port, log };
}

function viaForwarder(fwd: LocalForwarder, targetPort: number, path = '/hello'): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: fwd.port, method: 'GET', path: `http://127.0.0.1:${targetPort}${path}`, headers: { host: `127.0.0.1:${targetPort}` } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode!, body: b }));
    });
    req.on('error', reject); req.end();
  });
}

function connectThrough(fwd: LocalForwarder, targetPort: number): Promise<{ status: string; reply: string }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(fwd.port, '127.0.0.1');
    s.on('error', reject);
    let buf = ''; let sent = false;
    s.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
    s.on('data', (d) => {
      buf += d.toString();
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const status = buf.split('\r\n')[0]!;
      if (!status.includes(' 200 ')) { s.destroy(); resolve({ status, reply: '' }); return; }
      if (!sent) { sent = true; s.write('ping'); }
      const body = buf.slice(i + 4);
      if (body.includes('E:ping')) { s.destroy(); resolve({ status, reply: body }); }
    });
  });
}

async function startFwd(p: ProxyConfig) {
  const f = new LocalForwarder(p);
  await f.start();
  closers.push(() => f.stop());
  return f;
}

describe('LocalForwarder', () => {
  it('refuses non-loopback binding', async () => {
    const p: ProxyConfig = { type: 'http', host: '127.0.0.1', port: 1 };
    await expect(new LocalForwarder(p, { host: '0.0.0.0' }).start()).rejects.toThrow(/loopback/);
    await expect(new LocalForwarder(p, { host: '192.168.1.5' }).start()).rejects.toThrow(/loopback/);
    const f = await startFwd(p);
    expect(f.host).toBe('127.0.0.1');
    expect(f.port).toBeGreaterThan(0);
  });

  it('forwards HTTP and CONNECT through an authenticated HTTP upstream', async () => {
    const echo = await startEcho(); const tcp = await startTcpEcho();
    const up = await startHttpUpstream('bob', 's3cret');
    const f = await startFwd({ type: 'http', host: '127.0.0.1', port: up.port, username: 'bob', password: 's3cret' });
    const r = await viaForwarder(f, echo.port);
    expect(r).toEqual({ status: 200, body: 'echo:/hello' });
    expect(up.log.requests[0]).toContain(`127.0.0.1:${echo.port}/hello`);
    const c = await connectThrough(f, tcp);
    expect(c.status).toContain('200');
    expect(c.reply).toContain('E:ping');
    expect(up.log.connects).toEqual([`127.0.0.1:${tcp}`]);
    expect(up.log.auths.every((a) => a === auth('bob', 's3cret'))).toBe(true);
  });

  it('upstream rejects bad credentials -> 502/407 surfaced', async () => {
    const tcp = await startTcpEcho();
    const up = await startHttpUpstream('bob', 's3cret');
    const f = await startFwd({ type: 'http', host: '127.0.0.1', port: up.port, username: 'bob', password: 'wrong' });
    const c = await connectThrough(f, tcp);
    expect(c.status).toContain('502');
  });

  it('forwards HTTP and CONNECT through an authenticated SOCKS5 upstream', async () => {
    const echo = await startEcho(); const tcp = await startTcpEcho();
    const up = await startSocks5('alice', 'pw!');
    const f = await startFwd({ type: 'socks5', host: '127.0.0.1', port: up.port, username: 'alice', password: 'pw!' });
    expect(await viaForwarder(f, echo.port)).toEqual({ status: 200, body: 'echo:/hello' });
    const c = await connectThrough(f, tcp);
    expect(c.reply).toContain('E:ping');
    expect(up.log.creds).toEqual(['alice:pw!', 'alice:pw!']);
    expect(up.log.targets).toEqual([`127.0.0.1:${echo.port}`, `127.0.0.1:${tcp}`]);
  });

  it('SOCKS5 bad password fails', async () => {
    const tcp = await startTcpEcho();
    const up = await startSocks5('alice', 'pw!');
    const f = await startFwd({ type: 'socks5', host: '127.0.0.1', port: up.port, username: 'alice', password: 'nope' });
    expect((await connectThrough(f, tcp)).status).toContain('502');
  });
});

describe('checkProxy', () => {
  const p = (n: number): ProxyConfig => ({ type: 'http', host: `h${n}`, port: 1 });
  it('uses injected fetchIpInfo', async () => {
    const r = await checkProxy(p(1), { fetchIpInfo: async () => ({ ip: '9.9.9.9', country: 'DE', timezone: 'Europe/Berlin', lat: 1, lon: 2, asn: 'AS1' }) });
    expect(r).toMatchObject({ ok: true, exitIp: '9.9.9.9', country: 'DE', timezone: 'Europe/Berlin', lat: 1, lon: 2, asn: 'AS1' });
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    const bad = await checkProxy(p(1), { fetchIpInfo: async () => { throw new Error('boom'); } });
    expect(bad).toMatchObject({ ok: false, error: 'boom' });
  });
  it('real path via forwarder + fake upstream works offline-ish', async () => {
    // fetchIpInfo that exercises forwarder against a local target
    const echo = await startEcho();
    const up = await startHttpUpstream('u', 'p');
    const r = await checkProxy({ type: 'http', host: '127.0.0.1', port: up.port, username: 'u', password: 'p' }, {
      fetchIpInfo: async (proxy) => {
        const f = new LocalForwarder(proxy); await f.start();
        try { const x = await viaForwarder(f, echo.port); return { ip: x.body }; } finally { await f.stop(); }
      },
    });
    expect(r.ok).toBe(true);
    expect(r.exitIp).toBe('echo:/hello');
  });
  it('bulk respects concurrency and order', async () => {
    let active = 0; let max = 0;
    const list = [1, 2, 3, 4, 5, 6, 7].map(p);
    const res = await checkProxies(list, {
      concurrency: 3,
      fetchIpInfo: async (x) => { active++; max = Math.max(max, active); await new Promise((r) => setTimeout(r, 10)); active--; return { ip: x.host }; },
    });
    expect(max).toBe(3);
    expect(res.map((r) => r.exitIp)).toEqual(list.map((x) => x.host));
  });
});

describe('rotation', () => {
  function fakeClock() {
    let now = 0; let id = 0; const timers = new Map<number, { at: number; fn: () => void }>();
    return {
      now: () => now,
      setTimeout: (fn: () => void, ms: number) => { timers.set(++id, { at: now + ms, fn }); return id; },
      clearTimeout: (h: unknown) => { timers.delete(h as number); },
      advance(ms: number) {
        const target = now + ms;
        for (;;) {
          const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
          if (!due) break;
          timers.delete(due[0]); now = due[1].at; due[1].fn();
        }
        now = target;
      },
    };
  }
  it('validates interval range', () => {
    const rotate = () => {};
    expect(() => new RotationScheduler({ intervalSec: 59, rotate })).toThrow(RangeError);
    expect(() => new RotationScheduler({ intervalSec: 86401, rotate })).toThrow(RangeError);
    expect(() => new RotationScheduler({ intervalSec: 60, rotate })).not.toThrow();
    expect(() => new RotationScheduler({ intervalSec: 86400, rotate })).not.toThrow();
  });
  it('fires on schedule with injected clock and stops', async () => {
    const clock = fakeClock(); let calls = 0;
    const s = new RotationScheduler({ intervalSec: 60, rotate: () => { calls++; }, clock });
    s.start();
    clock.advance(59_999); expect(calls).toBe(0);
    clock.advance(1); expect(calls).toBe(1);
    clock.advance(120_000); expect(calls).toBe(3);
    s.stop(); clock.advance(600_000); expect(calls).toBe(3);
  });
  it('reports rotate errors without stopping', async () => {
    const clock = fakeClock(); const errs: unknown[] = [];
    const s = new RotationScheduler({ intervalSec: 60, rotate: () => { throw new Error('x'); }, clock, onError: (e) => errs.push(e) });
    s.start(); clock.advance(120_000);
    await Promise.resolve();
    expect(errs.length).toBe(2);
    s.stop();
  });
  it('callChangeIpUrl hits the URL', async () => {
    let hit = '';
    const srv = http.createServer((req, res) => { hit = req.url ?? ''; res.end('ok'); });
    const port = await listen(srv);
    expect(await callChangeIpUrl(`http://127.0.0.1:${port}/rotate?k=1`, 5000, { allowPrivate: true })).toMatchObject({ ok: true, status: 200, body: 'ok' });
    expect(hit).toBe('/rotate?k=1');
    expect((await callChangeIpUrl('nope')).ok).toBe(false);
  });
});

describe('assignProxies', () => {
  const mk = (n: number, status: 'working' | 'dead' = 'working') => ({ proxy: { type: 'http' as const, host: `h${n}`, port: n }, status });
  const list = [mk(1), mk(2, 'dead'), mk(3), mk(4)];
  const ids = ['a', 'b', 'c', 'd', 'e'];
  it('every-N', () => {
    const r = assignProxies(ids, list, { mode: 'everyN', n: 2 });
    expect(r.assignments.map((a) => a.proxy.host)).toEqual(['h1', 'h1', 'h2', 'h2', 'h3']);
    expect(r.unassigned).toEqual([]);
  });
  it('only working', () => {
    const r = assignProxies(ids, list, { mode: 'everyN', n: 2, onlyWorking: true });
    expect(r.assignments.map((a) => a.proxy.host)).toEqual(['h1', 'h1', 'h3', 'h3', 'h4']);
  });
  it('random is deterministic with rng and respects working filter', () => {
    const r = assignProxies(ids, list, { mode: 'random', onlyWorking: true, rng: () => 0.99 });
    expect(new Set(r.assignments.map((a) => a.proxy.host))).toEqual(new Set(['h4']));
    expect(assignProxies(ids, [], { mode: 'random' }).unassigned).toEqual(ids);
  });
  it('manual', () => {
    const r = assignProxies(['a', 'b', 'c'], list, { mode: 'manual', manual: { a: 0, b: 1, c: 3 }, onlyWorking: true });
    expect(r.assignments.map((a) => [a.profileId, a.proxy.host])).toEqual([['a', 'h1'], ['c', 'h4']]);
    expect(r.unassigned).toEqual(['b']);
  });
});
