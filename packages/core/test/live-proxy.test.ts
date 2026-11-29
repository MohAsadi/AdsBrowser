/**
 * LIVE verification of the local proxy forwarder through the real installed Chrome/Edge (headless):
 *  - authenticated SOCKS5 fake upstream, plain HTTP (host:80 over SOCKS domain-name CONNECT)
 *  - HTTPS (CONNECT tunnel) through the SOCKS5 upstream and through an authenticated HTTP upstream
 * Chrome never proxies loopback, so every browsed host is a made-up *.invalid name that the fake upstreams map to local servers.
 * Skipped when no browser (or, for the HTTPS cases, no openssl for a throwaway certificate) is available.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { browserBin, ev, goto, openPage, processesWith, startStack, until, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

function makeCert(): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'abx-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=abx-s5.invalid',
      '-addext', 'subjectAltName=DNS:abx-s5.invalid,DNS:abx-h.invalid'], { stdio: 'ignore', timeout: 30000 });
    return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  } catch { return null; } finally { rmSync(dir, { recursive: true, force: true }); }
}
const cert = browserBin ? makeCert() : null;

const listen = (srv: net.Server) => new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as AddressInfo).port)));
const pageFor = (host: string | undefined, path: string, tag: string) => path === '/sub.js'
  ? { type: 'application/javascript', body: 'document.title="sub-loaded"' }
  : { type: 'text/html', body: `<html><head><script src="/sub.js"></script></head><body>${tag} host=${host ?? ''} path=${path}</body></html>` };

/** SOCKS5 server that REQUIRES user/pass auth, logs the domain-name target and dials a local port chosen by `route`. */
function socks5Server(user: string, pass: string, route: (host: string, port: number) => number | undefined) {
  const log = { creds: [] as string[], targets: [] as string[], methods: [] as number[][] };
  const srv = net.createServer((sock) => {
    let buf = Buffer.alloc(0); let stage = 0;
    sock.on('error', () => undefined);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) {
        if (buf.length < 2 || buf.length < 2 + buf[1]!) return;
        const methods = [...buf.subarray(2, 2 + buf[1]!)]; log.methods.push(methods); buf = buf.subarray(2 + buf[1]!);
        if (!methods.includes(2)) { sock.end(Buffer.from([5, 0xff])); return; }
        sock.write(Buffer.from([5, 2])); stage = 1;
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        const ul = buf[1]!; if (buf.length < 3 + ul) return;
        const pl = buf[2 + ul]!; if (buf.length < 3 + ul + pl) return;
        const u = buf.subarray(2, 2 + ul).toString(), p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl); log.creds.push(`${u}:${p}`);
        if (u !== user || p !== pass) { sock.end(Buffer.from([1, 1])); return; }
        sock.write(Buffer.from([1, 0])); stage = 2;
      }
      if (stage === 2) {
        if (buf.length < 5) return;
        if (buf[3] !== 3) { sock.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return; } // only domain names (what the forwarder sends for names)
        const len = buf[4]!; if (buf.length < 5 + len + 2) return;
        const host = buf.subarray(5, 5 + len).toString(); const port = buf.readUInt16BE(5 + len);
        buf = buf.subarray(5 + len + 2); stage = 3; sock.off('data', onData); sock.pause();
        log.targets.push(`${host}:${port}`);
        const to = route(host, port);
        if (!to) { sock.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        const t = net.connect(to, '127.0.0.1', () => { sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); sock.pipe(t); t.pipe(sock); sock.resume(); });
        t.on('error', () => sock.destroy()); sock.on('close', () => t.destroy());
      }
    };
    sock.on('data', onData);
  });
  return { srv, log };
}

d('live: proxy forwarder through real Chrome (SOCKS5 + HTTP upstream, HTTP + HTTPS)', () => {
  let s: Stack;
  const seenHttp: Array<{ url: string; host?: string }> = []; const seenHttps: Array<{ url: string; host?: string }> = [];
  let httpPort = 0, httpsPort = 0;
  let tHttp: http.Server, tHttps: https.Server | undefined;
  let socks: ReturnType<typeof socks5Server>; let socksPort = 0;
  let hup: http.Server; let hupPort = 0; const hupLog = { auths: [] as Array<string | undefined>, connects: [] as string[] };
  const basic = (u: string, p: string) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

  beforeAll(async () => {
    s = await startStack();
    tHttp = http.createServer((q, r) => { seenHttp.push({ url: q.url!, host: q.headers.host }); const p = pageFor(q.headers.host, q.url!, 'HTTP-OK'); r.writeHead(200, { 'content-type': p.type, 'cache-control': 'no-store' }); r.end(p.body); });
    httpPort = await listen(tHttp);
    if (cert) {
      tHttps = https.createServer({ key: cert.key, cert: cert.cert }, (q, r) => { seenHttps.push({ url: q.url!, host: q.headers.host }); const p = pageFor(q.headers.host, q.url!, 'HTTPS-OK'); r.writeHead(200, { 'content-type': p.type, 'cache-control': 'no-store' }); r.end(p.body); });
      tHttps.on('tlsClientError', () => undefined);
      httpsPort = await listen(tHttps as unknown as net.Server);
    }
    socks = socks5Server('su', 'S0CKS-PW', (h, p) => (h.endsWith('.invalid') ? (p === 443 ? httpsPort : p === 80 ? httpPort : undefined) : undefined));
    socksPort = await listen(socks.srv);
    // authenticated HTTP upstream (CONNECT is what matters here)
    hup = http.createServer((q, r) => { hupLog.auths.push(q.headers['proxy-authorization']); r.writeHead(407, { 'proxy-authenticate': 'Basic' }).end(); });
    hup.on('connect', (q, sock) => {
      const a = q.headers['proxy-authorization']; hupLog.auths.push(a);
      if (a !== basic('hu', 'HTTP-PW')) { sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
      hupLog.connects.push(q.url!);
      const port = q.url!.endsWith(':443') ? httpsPort : httpPort;
      const t = net.connect(port, '127.0.0.1', () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); t.pipe(sock); sock.pipe(t); });
      t.on('error', () => sock.destroy()); sock.on('error', () => t.destroy()); sock.on('close', () => t.destroy());
    });
    hupPort = await listen(hup);
  }, 60000);

  afterAll(async () => {
    await s?.close();
    for (const x of [tHttp, tHttps, socks?.srv, hup]) { try { (x as http.Server | undefined)?.closeAllConnections?.(); (x as net.Server | undefined)?.close(); } catch { /* ignore */ } }
  }, 60000);

  async function ignoreCertErrors(h: Awaited<ReturnType<typeof openPage>>) {
    await h.client.send('Security.setIgnoreCertificateErrors', { ignore: true }).catch(() => undefined);
    await h.page.send('Security.enable').catch(() => undefined);
    await h.page.send('Security.setIgnoreCertificateErrors', { ignore: true }).catch(() => undefined);
  }

  it('SOCKS5 (user/pass) upstream: plain HTTP page + sub-resource, credentials never on the command line', async () => {
    const id = await s.newProfile('s5', { proxy: { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'su', password: 'S0CKS-PW' } });
    const info = await s.start(id);
    const h = await openPage(info.wsEndpoint);
    try {
      await goto(h.page, 'http://abx-s5.invalid/plain');
      expect(await ev(h.page, 'document.body.innerText')).toBe('HTTP-OK host=abx-s5.invalid path=/plain');
      await until('sub-resource loaded through the tunnel', async () => (await ev(h.page, 'document.title')) === 'sub-loaded');
      expect(seenHttp.map((x) => x.url)).toEqual(expect.arrayContaining(['/plain', '/sub.js']));
      expect(socks.log.creds).toContain('su:S0CKS-PW');
      expect(socks.log.methods.every((m) => m.includes(2))).toBe(true);
      expect(socks.log.targets).toContain('abx-s5.invalid:80');
      // the secret exists only in the forwarder (our process), never in any browser command line
      const procs = await processesWith(s.dir);
      expect(procs.length).toBeGreaterThan(0);
      expect(procs.some((p) => p.cmd.includes('S0CKS-PW') || p.cmd.includes('su:'))).toBe(false);
      expect(procs.some((p) => /--proxy-server=http:\/\/127\.0\.0\.1:\d+/.test(p.cmd))).toBe(true);
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);

  it('wrong SOCKS5 credentials: forwarder answers 502, nothing reaches the target', async () => {
    const before = seenHttp.length;
    const id = await s.newProfile('s5bad', { proxy: { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'su', password: 'WRONG' } });
    const info = await s.start(id);
    const h = await openPage(info.wsEndpoint);
    try {
      await goto(h.page, 'http://abx-s5bad.invalid/plain');
      expect(await ev(h.page, 'document.body.innerText')).toMatch(/upstream error: SOCKS5 authentication failed/);
      expect(seenHttp.length).toBe(before);
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);

  it.skipIf(!cert)('HTTPS (CONNECT tunnel) through the SOCKS5 upstream', async () => {
    const id = await s.newProfile('s5tls', { proxy: { type: 'socks5', host: '127.0.0.1', port: socksPort, username: 'su', password: 'S0CKS-PW' } });
    const info = await s.start(id);
    const h = await openPage(info.wsEndpoint);
    try {
      await ignoreCertErrors(h);
      await goto(h.page, 'https://abx-s5.invalid/secure');
      expect(await ev(h.page, 'document.body.innerText')).toBe('HTTPS-OK host=abx-s5.invalid path=/secure');
      expect(await ev(h.page, 'location.protocol')).toBe('https:');
      expect(socks.log.targets).toContain('abx-s5.invalid:443');
      expect(seenHttps.map((x) => x.url)).toContain('/secure');
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);

  it.skipIf(!cert)('HTTPS (CONNECT tunnel) through an authenticated HTTP upstream', async () => {
    const id = await s.newProfile('httptls', { proxy: { type: 'http', host: '127.0.0.1', port: hupPort, username: 'hu', password: 'HTTP-PW' } });
    const info = await s.start(id);
    const h = await openPage(info.wsEndpoint);
    try {
      await ignoreCertErrors(h);
      await goto(h.page, 'https://abx-h.invalid/secure2');
      expect(await ev(h.page, 'document.body.innerText')).toBe('HTTPS-OK host=abx-h.invalid path=/secure2');
      expect(hupLog.connects).toContain('abx-h.invalid:443');
      expect(hupLog.auths).toContain(basic('hu', 'HTTP-PW'));
      expect((await processesWith(s.dir)).some((p) => p.cmd.includes('HTTP-PW'))).toBe(false);
    } finally { await h.close(); await s.call('POST', `/profiles/${id}/stop`, {}); }
  }, 90000);
});
