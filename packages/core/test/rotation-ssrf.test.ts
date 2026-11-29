import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BLOCKED_TARGET, callChangeIpUrl, isPrivateAddress, validateChangeIpUrl } from '../src/proxy/index.js';

describe('isPrivateAddress', () => {
  it.each([
    '0.0.0.0', '10.1.2.3', '127.0.0.1', '127.8.8.8', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.0.1', '100.64.0.1', '100.127.255.255',
    '198.18.0.1', '224.0.0.1', '255.255.255.255', '192.0.2.1', '203.0.113.9',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1',
    '64:ff9b::7f00:1', '2002:7f00:1::1', '2001:0:1::1', '2001:db8::1', '::127.0.0.1',
    'not-an-ip', '',
  ])('%s is private', (ip) => { expect(isPrivateAddress(ip)).toBe(true); });
  it.each(['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '203.0.114.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8'])(
    '%s is public', (ip) => { expect(isPrivateAddress(ip)).toBe(false); });
});

describe('validateChangeIpUrl', () => {
  it.each([
    'http://127.0.0.1/x', 'http://localhost/x', 'http://LOCALHOST./x', 'http://app.localhost/x', 'http://169.254.169.254/latest/meta-data',
    'http://[::1]/x', 'http://[::ffff:127.0.0.1]/x', 'http://[fd00::1]/x', 'http://10.0.0.5:8080/x', 'http://192.168.1.1/admin',
    'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://127.1/', 'http://0.0.0.0/', 'http://router/', 'http://nas.local/', 'http://db.internal/',
    'http://100.64.0.1/',
  ])('blocks %s', (u) => {
    expect(() => validateChangeIpUrl(u)).toThrow(BLOCKED_TARGET);
  });
  it('rejects non-http(s), credentials, garbage and over-long URLs with fixed messages', () => {
    expect(() => validateChangeIpUrl('ftp://example.net/x')).toThrow('unsupported protocol');
    expect(() => validateChangeIpUrl('file:///etc/passwd')).toThrow('unsupported protocol');
    expect(() => validateChangeIpUrl('https://user:pw@example.net/x')).toThrow('credentials');
    expect(() => validateChangeIpUrl('nope')).toThrow('invalid URL');
    expect(() => validateChangeIpUrl('')).toThrow('invalid URL');
    expect(() => validateChangeIpUrl('https://example.net/' + 'a'.repeat(2100))).toThrow('invalid URL');
  });
  it('accepts public http(s) URLs, and private ones only with the operator opt-in', () => {
    expect(validateChangeIpUrl('https://api.provider.example.net/rotate?token=abc').hostname).toBe('api.provider.example.net');
    expect(validateChangeIpUrl('http://8.8.8.8:8080/r').port).toBe('8080');
    expect(() => validateChangeIpUrl('http://127.0.0.1:9/x', { allowPrivate: true })).not.toThrow();
    expect(() => validateChangeIpUrl('http://router/x', { allowPrivate: true })).not.toThrow();
    // credentials stay forbidden even with the opt-in
    expect(() => validateChangeIpUrl('http://u:p@127.0.0.1/x', { allowPrivate: true })).toThrow('credentials');
  });
});

describe('callChangeIpUrl SSRF guard', () => {
  let srv: http.Server, port: number; let hits = 0;
  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      hits++;
      if (req.url === '/redirect') { res.writeHead(302, { location: 'http://169.254.169.254/' }); return res.end(); }
      if (req.url === '/big') return res.end('x'.repeat(100_000));
      res.end('ok');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));

  it('never connects to a loopback literal by default', async () => {
    const before = hits;
    expect(await callChangeIpUrl(`http://127.0.0.1:${port}/x`)).toEqual({ ok: false, error: BLOCKED_TARGET });
    expect(await callChangeIpUrl(`http://localhost:${port}/x`)).toEqual({ ok: false, error: BLOCKED_TARGET });
    expect(await callChangeIpUrl(`http://[::ffff:127.0.0.1]:${port}/x`)).toEqual({ ok: false, error: BLOCKED_TARGET });
    expect(hits).toBe(before);
  });
  it('blocks a public-looking name that resolves to a private address (DNS rebinding) and connects to nothing', async () => {
    const before = hits;
    const lookup = ((host: string, _o: unknown, cb: Function) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }])) as never;
    expect(await callChangeIpUrl(`http://rebind.provider.example.net:${port}/x`, 3000, { dnsLookup: lookup })).toEqual({ ok: false, error: BLOCKED_TARGET });
    const lookup2 = ((host: string, _o: unknown, cb: Function) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never;
    expect(await callChangeIpUrl(`http://rebind.provider.example.net:${port}/x`, 3000, { dnsLookup: lookup2 })).toEqual({ ok: false, error: BLOCKED_TARGET });
    expect(hits).toBe(before);
  });
  it('with the operator opt-in it connects (to the validated address), does not follow redirects and caps the body', async () => {
    const lookup = ((host: string, _o: unknown, cb: Function) => cb(null, [{ address: '127.0.0.1', family: 4 }])) as never;
    expect(await callChangeIpUrl(`http://provider.lan.example.net:${port}/ok`, 3000, { allowPrivate: true, dnsLookup: lookup })).toMatchObject({ ok: true, status: 200, body: 'ok' });
    const red = await callChangeIpUrl(`http://127.0.0.1:${port}/redirect`, 3000, { allowPrivate: true });
    expect(red).toMatchObject({ ok: false, status: 302 }); // not followed to the metadata address
    const big = await callChangeIpUrl(`http://127.0.0.1:${port}/big`, 3000, { allowPrivate: true });
    expect(big.ok).toBe(true);
    expect(big.body!.length).toBeLessThanOrEqual(4096);
  });
});
