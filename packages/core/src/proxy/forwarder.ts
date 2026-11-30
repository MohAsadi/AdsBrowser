import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { ProxyConfig } from '../engine/adapter.js';

export function isLoopbackHost(host: string): boolean {
  if (net.isIPv4(host)) return host.split('.')[0] === '127';
  if (net.isIPv6(host)) return host === '::1' || host === '0:0:0:0:0:0:0:1';
  return false;
}

/** Upper bound for buffered handshake bytes (a hostile upstream must not grow memory unbounded). */
const MAX_HANDSHAKE_BYTES = 64 * 1024;

/** Buffered reader used for handshakes; release() hands leftover bytes back to the socket. */
class Reader {
  private buf: Buffer = Buffer.alloc(0);
  private err: Error | null = null;
  private wake: (() => void) | null = null;
  constructor(private s: net.Socket) {
    s.on('data', this.onData);
    s.on('error', this.onErr);
    s.on('close', this.onClose);
  }
  private onData = (d: Buffer) => {
    this.buf = Buffer.concat([this.buf, d]);
    if (this.buf.length > MAX_HANDSHAKE_BYTES) { this.err ??= new Error('upstream handshake too large'); this.s.destroy(); }
    this.wake?.();
  };
  private onErr = (e: Error) => { this.err = e; this.wake?.(); };
  private onClose = () => { this.err ??= new Error('upstream closed connection'); this.wake?.(); };
  private async until(pred: () => number): Promise<number> {
    for (;;) {
      const n = pred();
      if (n >= 0) return n;
      if (this.err) throw this.err;
      await new Promise<void>((r) => { this.wake = r; });
      this.wake = null;
    }
  }
  async read(n: number): Promise<Buffer> {
    await this.until(() => (this.buf.length >= n ? n : -1));
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async readUntil(delim: string): Promise<Buffer> {
    const i = await this.until(() => this.buf.indexOf(delim));
    const end = i + delim.length;
    const out = this.buf.subarray(0, end);
    this.buf = this.buf.subarray(end);
    return out;
  }
  release(): void {
    this.s.off('data', this.onData);
    this.s.off('error', this.onErr);
    this.s.off('close', this.onClose);
    this.s.pause();
    if (this.buf.length) this.s.unshift(this.buf);
    this.buf = Buffer.alloc(0);
  }
}

function connectUpstream(p: ProxyConfig, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s: net.Socket = p.type === 'https'
      ? tls.connect({ host: p.host, port: p.port, servername: net.isIP(p.host) ? undefined : p.host })
      : net.connect({ host: p.host, port: p.port });
    const ev = p.type === 'https' ? 'secureConnect' : 'connect';
    const fail = (e: Error) => { s.destroy(); reject(e); };
    s.setTimeout(timeoutMs, () => fail(new Error('upstream connect timeout')));
    s.once('error', fail);
    s.once(ev, () => { s.off('error', fail); s.setTimeout(0); resolve(s); });
  });
}

export function basicAuth(p: ProxyConfig): string | undefined {
  if (p.username === undefined) return undefined;
  return 'Basic ' + Buffer.from(`${p.username}:${p.password ?? ''}`).toString('base64');
}

async function httpConnect(sock: net.Socket, p: ProxyConfig, host: string, port: number): Promise<void> {
  const r = new Reader(sock);
  const target = host.includes(':') ? `[${host}]` : host;
  const auth = basicAuth(p);
  sock.write(`CONNECT ${target}:${port} HTTP/1.1\r\nHost: ${target}:${port}\r\n` + (auth ? `Proxy-Authorization: ${auth}\r\n` : '') + `\r\n`);
  const head = (await r.readUntil('\r\n\r\n')).toString('latin1');
  const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
  if (!m || m[1] !== '200') throw new Error(`upstream CONNECT failed: ${head.split('\r\n')[0]}`);
  r.release();
}

const SOCKS5_ERR: Record<number, string> = {
  1: 'general failure', 2: 'not allowed', 3: 'network unreachable', 4: 'host unreachable',
  5: 'connection refused', 6: 'TTL expired', 7: 'command not supported', 8: 'address type not supported',
};

async function socks5(sock: net.Socket, p: ProxyConfig, host: string, port: number): Promise<void> {
  const r = new Reader(sock);
  const useAuth = p.username !== undefined;
  sock.write(Buffer.from(useAuth ? [5, 2, 0x00, 0x02] : [5, 1, 0x00]));
  const sel = await r.read(2);
  if (sel[0] !== 5) throw new Error('not a SOCKS5 server');
  if (sel[1] === 0x02) {
    if (!useAuth) throw new Error('SOCKS5 server requires authentication');
    const u = Buffer.from(p.username!);
    const pw = Buffer.from(p.password ?? '');
    if (u.length > 255 || pw.length > 255) throw new Error('SOCKS5 credentials too long');
    sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([pw.length]), pw]));
    const ar = await r.read(2);
    if (ar[1] !== 0) throw new Error('SOCKS5 authentication failed');
  } else if (sel[1] !== 0x00) {
    throw new Error('SOCKS5 no acceptable auth method');
  }
  let addr: Buffer;
  if (net.isIPv4(host)) addr = Buffer.from([1, ...host.split('.').map(Number)]);
  else if (net.isIPv6(host)) {
    addr = Buffer.concat([Buffer.from([4]), ipv6Bytes(host)]);
  } else {
    const h = Buffer.from(host);
    if (h.length > 255) throw new Error('hostname too long');
    addr = Buffer.concat([Buffer.from([3, h.length]), h]);
  }
  const portBuf = Buffer.from([port >> 8, port & 255]);
  sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, portBuf]));
  const rep = await r.read(4);
  if (rep[1] !== 0) throw new Error(`SOCKS5 connect failed: ${SOCKS5_ERR[rep[1]!] ?? rep[1]}`);
  const atyp = rep[3];
  if (atyp === 1) await r.read(6);
  else if (atyp === 4) await r.read(18);
  else if (atyp === 3) { const l = await r.read(1); await r.read(l[0]! + 2); }
  r.release();
}

function ipv6Bytes(ip: string): Buffer {
  const [a, b = ''] = ip.split('::');
  const left = a ? a.split(':') : [];
  const right = b ? b.split(':') : [];
  const missing = ip.includes('::') ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  return out;
}

async function socks4(sock: net.Socket, p: ProxyConfig, host: string, port: number): Promise<void> {
  const r = new Reader(sock);
  const isIp = net.isIPv4(host);
  const ip = isIp ? host.split('.').map(Number) : [0, 0, 0, 1]; // SOCKS4a for names
  const parts = [Buffer.from([4, 1, port >> 8, port & 255, ...ip]), Buffer.from(p.username ?? ''), Buffer.from([0])];
  if (!isIp) parts.push(Buffer.from(host), Buffer.from([0]));
  sock.write(Buffer.concat(parts));
  const rep = await r.read(8);
  if (rep[1] !== 0x5a) throw new Error(`SOCKS4 connect rejected (code ${rep[1]})`);
  r.release();
}

/** Open a TCP tunnel to host:port through the upstream proxy. */
export async function openTunnel(p: ProxyConfig, host: string, port: number, timeoutMs = 15000): Promise<net.Socket> {
  const sock = await connectUpstream(p, timeoutMs);
  sock.setTimeout(timeoutMs, () => sock.destroy(new Error('upstream handshake timeout')));
  // Total deadline: a slow-drip upstream cannot keep the idle timeout alive forever.
  const total = setTimeout(() => sock.destroy(new Error('upstream handshake deadline exceeded')), timeoutMs * 2);
  try {
    if (p.type === 'socks5') await socks5(sock, p, host, port);
    else if (p.type === 'socks4') await socks4(sock, p, host, port);
    else await httpConnect(sock, p, host, port);
  } catch (e) {
    clearTimeout(total);
    sock.destroy();
    throw e;
  }
  clearTimeout(total);
  sock.setTimeout(0);
  return sock;
}

export interface ForwarderOptions {
  host?: string;
  connectTimeoutMs?: number;
  /** Called once if the listening server errors or closes without stop() having been called (kill-switch hook). */
  onFatal?: (err: Error) => void;
}

/**
 * Cheap upstream liveness probe: TCP/TLS connect to the proxy itself, plus a SOCKS5 greeting round trip (and SOCKS4 nothing).
 * Does not contact any third party. Rejects if the upstream is down or not speaking its protocol.
 */
export async function probeUpstream(p: ProxyConfig, timeoutMs = 5000): Promise<void> {
  const sock = await connectUpstream(p, timeoutMs);
  try {
    if (p.type !== 'socks5') return;
    const r = new Reader(sock);
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error('upstream probe timeout')));
    sock.write(Buffer.from([5, 1, 0]));
    const sel = await r.read(2);
    if (sel[0] !== 5) throw new Error('not a SOCKS5 server');
  } finally { sock.destroy(); }
}

/**
 * Loopback-only HTTP proxy that forwards to an authenticated upstream, so the browser can be
 * pointed at 127.0.0.1:port without credentials on its command line.
 */
export class LocalForwarder {
  readonly host: string;
  port = 0;
  private server: http.Server;
  private sockets = new Set<net.Socket>();
  private timeoutMs: number;
  private stopping = false;
  private started = false;
  private fatalFired = false;

  constructor(private upstream: ProxyConfig, opts: ForwarderOptions = {}) {
    this.host = opts.host ?? '127.0.0.1';
    this.timeoutMs = opts.connectTimeoutMs ?? 15000;
    this.server = http.createServer((req, res) => this.onRequest(req, res));
    this.server.on('connect', (req, sock, head) => this.onConnect(req, sock as net.Socket, head));
    this.server.on('connection', (s) => {
      if (!isLoopbackHost(s.remoteAddress ?? '') && !(s.remoteAddress ?? '').startsWith('::ffff:127.')) { s.destroy(); return; }
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    const fatal = (e: Error) => { if (!this.started || this.stopping || this.fatalFired) return; this.fatalFired = true; try { opts.onFatal?.(e); } catch { /* ignore */ } };
    this.server.on('error', fatal);
    this.server.on('close', () => fatal(new Error('forwarder server closed unexpectedly')));
    this.server.on('clientError', (_e, s) => { if (s.writable) s.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
  }

  get url(): string { return `http://${this.host}:${this.port}`; }

  async start(): Promise<{ host: string; port: number }> {
    if (!isLoopbackHost(this.host)) throw new Error(`LocalForwarder refuses non-loopback bind address "${this.host}"`);
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, this.host, () => { this.server.off('error', reject); resolve(); });
    });
    this.port = (this.server.address() as net.AddressInfo).port;
    this.started = true;
    return { host: this.host, port: this.port };
  }

  /** True while the loopback server is accepting connections. */
  get listening(): boolean { return this.server.listening; }

  async stop(): Promise<void> {
    this.stopping = true;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    if (!this.server.listening) return;
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch { res.writeHead(400).end('absolute URL required'); return; }
    if (url.protocol !== 'http:') { res.writeHead(400).end('only http: supported'); return; }
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const up = this.upstream;
    if (up.type === 'socks4' || up.type === 'socks5') {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      req.pause();
      openTunnel(up, host, Number(url.port || 80), this.timeoutMs).then((sock) => {
        this.send(http, { method: req.method, hostname: host, port: url.port || 80, path: url.pathname + url.search, headers,
          createConnection: () => { sock.resume(); return sock; } }, req, res);
        req.resume();
      }, (e: Error) => { res.writeHead(502, { 'content-type': 'text/plain' }).end(`upstream error: ${e.message}`); });
      return;
    }
    const auth = basicAuth(up);
    if (auth) headers['proxy-authorization'] = auth;
    this.send(up.type === 'https' ? https : http,
      { method: req.method, hostname: up.host, port: up.port, path: req.url, headers }, req, res);
  }

  private send(lib: typeof http | typeof https, opts: http.RequestOptions, req: http.IncomingMessage, res: http.ServerResponse): void {
    const out = lib.request(opts, (pr) => {
      res.writeHead(pr.statusCode ?? 502, pr.headers);
      pr.pipe(res);
      pr.on('error', () => res.destroy());
    });
    out.setTimeout(this.timeoutMs * 4, () => out.destroy(new Error('upstream timeout')));
    out.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end(`upstream error: ${e.message}`);
      else res.destroy();
    });
    res.on('close', () => out.destroy());
    req.pipe(out);
  }

  private onConnect(req: http.IncomingMessage, client: net.Socket, head: Buffer): void {
    client.on('error', () => client.destroy());
    const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(req.url ?? '');
    if (!m) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    const host = (m[1] ?? m[2])!;
    const port = Number(m[3]);
    openTunnel(this.upstream, host, port, this.timeoutMs).then((up) => {
      if (client.destroyed) { up.destroy(); return; }
      up.on('error', () => client.destroy());
      client.on('close', () => up.destroy());
      up.on('close', () => client.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
      up.resume();
    }, (e: Error) => {
      client.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nupstream error: ${e.message}`);
    });
  }
}
