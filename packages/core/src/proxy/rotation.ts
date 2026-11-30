import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';

export const MIN_ROTATION_SEC = 60;
export const MAX_ROTATION_SEC = 86400;

export interface ChangeIpResult { ok: boolean; status?: number; body?: string; error?: string }

/** Fixed error text for an SSRF-blocked target (callers map it to a fixed API message). */
export const BLOCKED_TARGET = 'blocked target';
const MAX_URL_LEN = 2048;
const MAX_BODY_BYTES = 4096;

export class ChangeIpUrlError extends Error {}

function v4Private(b: number[]): boolean {
  const a = b[0]!, c = b[1]!;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && c >= 64 && c <= 127)               // CGNAT
    || (a === 169 && c === 254)                          // link-local / cloud metadata
    || (a === 172 && c >= 16 && c <= 31)
    || (a === 192 && c === 168)
    || (a === 192 && c === 0 && b[2] === 0)              // IETF protocol assignments
    || (a === 192 && c === 0 && b[2] === 2)              // TEST-NET-1
    || (a === 198 && (c === 18 || c === 19))             // benchmarking
    || (a === 198 && c === 51 && b[2] === 100)           // TEST-NET-2
    || (a === 203 && c === 0 && b[2] === 113);           // TEST-NET-3
}

function ipv6Bytes(ip: string): number[] | undefined {
  let s = ip.toLowerCase();
  const pct = s.indexOf('%'); if (pct >= 0) s = s.slice(0, pct);
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const q = tail[1]!.split('.').map(Number);
    if (q.some((n) => n > 255)) return undefined;
    s = s.slice(0, -tail[1]!.length) + ((q[0]! << 8) | q[1]!).toString(16) + ':' + ((q[2]! << 8) | q[3]!).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const parse = (x: string) => (x === '' ? [] : x.split(':'));
  const head = parse(halves[0]!), rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest];
  if (groups.length !== 8) return undefined;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
    const n = parseInt(g, 16); out.push(n >> 8, n & 255);
  }
  return out;
}

/**
 * True for any address a "change IP" call must never reach: loopback, unspecified, RFC1918, CGNAT, link-local
 * (cloud metadata 169.254.169.254), multicast/reserved, IPv6 ULA/link-local/site-local and IPv4 embedded in
 * v4-mapped / NAT64 / 6to4 / Teredo forms. Unparseable input counts as private (fail closed).
 */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return v4Private(ip.split('.').map(Number));
  if (kind !== 6) return true;
  const b = ipv6Bytes(ip);
  if (!b) return true;
  if (b.slice(0, 12).every((x) => x === 0)) return true;                       // ::, ::1, ::a.b.c.d
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 255 && b[11] === 255) return v4Private(b.slice(12)); // ::ffff:a.b.c.d
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) return v4Private(b.slice(12)); // 64:ff9b::/96
  if (b[0] === 0x20 && b[1] === 0x02) return v4Private(b.slice(2, 6));          // 6to4
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return true;  // Teredo
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation
  if ((b[0]! & 0xfe) === 0xfc) return true;                                     // fc00::/7 ULA
  if (b[0] === 0xfe && (b[1]! & 0xc0) >= 0x80) return true;                     // fe80::/10 link-local, fec0::/10 site-local
  if (b[0] === 0xff) return true;                                               // multicast
  return false;
}

export function privateName(h: string): boolean {
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')
    || h.endsWith('.lan') || h.endsWith('.home.arpa') || !h.includes('.');
}

export interface ChangeIpOptions {
  /**
   * Operator-level opt-in (NOT reachable through the API/CLI/MCP): permit private/loopback/link-local targets,
   * e.g. a provider panel on your own LAN. Default false: such targets are refused (SSRF protection).
   */
  allowPrivate?: boolean;
  /** Test hook: replacement for dns.lookup. */
  dnsLookup?: typeof dnsLookup;
}

/**
 * Syntactic + literal-address validation of a change-IP URL. Throws ChangeIpUrlError with a fixed message.
 * Hostnames are additionally checked at connect time (see callChangeIpUrl) so DNS rebinding cannot reach private hosts.
 */
export function validateChangeIpUrl(raw: string, o: ChangeIpOptions = {}): URL {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LEN) throw new ChangeIpUrlError('invalid URL');
  let u: URL;
  try { u = new URL(raw); } catch { throw new ChangeIpUrlError('invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ChangeIpUrlError('unsupported protocol');
  if (u.username || u.password) throw new ChangeIpUrlError('credentials in the URL are not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw new ChangeIpUrlError('invalid URL');
  if (!o.allowPrivate) {
    if (isIP(host)) { if (isPrivateAddress(host)) throw new ChangeIpUrlError(BLOCKED_TARGET); }
    else if (privateName(host)) throw new ChangeIpUrlError(BLOCKED_TARGET);
  }
  return u;
}

function guardedLookup(o: ChangeIpOptions) {
  const base = o.dnsLookup ?? dnsLookup;
  return (hostname: string, options: unknown, cb: (...a: any[]) => void) => {
    const opt = typeof options === 'object' && options ? (options as { all?: boolean; family?: number }) : { family: typeof options === 'number' ? options : 0 };
    (base as any)(hostname, { family: opt.family ?? 0, all: true }, (err: Error | null, addrs: Array<{ address: string; family: number }>) => {
      if (err) return cb(err);
      if (!addrs?.length) return cb(new Error('no address'));
      if (!o.allowPrivate && addrs.some((a) => isPrivateAddress(a.address))) return cb(new Error(BLOCKED_TARGET));
      if (opt.all) cb(null, addrs); else cb(null, addrs[0]!.address, addrs[0]!.family);
    });
  };
}

/**
 * Call a provider's "change IP" URL (GET, no redirects followed, body capped).
 * SSRF: by default the target must not be a private/loopback/link-local address, checked on the literal host
 * and again on every address the name resolves to (the connection uses exactly the validated address).
 */
export function callChangeIpUrl(url: string, timeoutMs = 20000, o: ChangeIpOptions = {}): Promise<ChangeIpResult> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = validateChangeIpUrl(url, o); } catch (e) { resolve({ ok: false, error: (e as Error).message }); return; }
    const lib = u.protocol === 'https:' ? https : http;
    let done = false;
    const finish = (r: ChangeIpResult) => { if (!done) { done = true; resolve(r); } };
    const req = lib.get(u, { lookup: guardedLookup(o) as never }, (res) => {
      const chunks: Buffer[] = []; let size = 0;
      const status = res.statusCode ?? 0;
      const out = () => finish({ ok: status >= 200 && status < 300, status, body: Buffer.concat(chunks).toString().slice(0, MAX_BODY_BYTES) });
      res.on('data', (c: Buffer) => { size += c.length; chunks.push(c); if (size > MAX_BODY_BYTES) { out(); res.destroy(); } });
      res.on('end', out);
      res.on('error', (e) => finish({ ok: false, error: e.message }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => finish({ ok: false, error: e.message }));
  });
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export function validateRotationInterval(sec: number): number {
  if (!Number.isFinite(sec) || sec < MIN_ROTATION_SEC || sec > MAX_ROTATION_SEC) {
    throw new RangeError(`rotation interval must be ${MIN_ROTATION_SEC}..${MAX_ROTATION_SEC} seconds, got ${sec}`);
  }
  return Math.floor(sec);
}

export interface RotationSchedulerOptions {
  intervalSec: number;
  /** Called on every tick; typically calls callChangeIpUrl. */
  rotate: () => Promise<unknown> | unknown;
  clock?: Clock;
  onError?: (e: unknown) => void;
}

/** Fires `rotate` every intervalSec seconds (drift-free relative to previous schedule point). */
export class RotationScheduler {
  readonly intervalSec: number;
  private clock: Clock;
  private handle: unknown = null;
  private running = false;
  private nextAt = 0;
  lastRotationAt: number | null = null;
  rotations = 0;

  constructor(private opts: RotationSchedulerOptions) {
    this.intervalSec = validateRotationInterval(opts.intervalSec);
    this.clock = opts.clock ?? systemClock;
  }

  get isRunning(): boolean { return this.running; }
  get nextRotationAt(): number | null { return this.running ? this.nextAt : null; }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.nextAt = this.clock.now() + this.intervalSec * 1000;
    this.arm();
  }

  stop(): void {
    this.running = false;
    if (this.handle !== null) this.clock.clearTimeout(this.handle);
    this.handle = null;
  }

  private arm(): void {
    this.handle = this.clock.setTimeout(() => void this.fire(), Math.max(0, this.nextAt - this.clock.now()));
  }

  private async fire(): Promise<void> {
    if (!this.running) return;
    this.lastRotationAt = this.clock.now();
    this.nextAt += this.intervalSec * 1000;
    this.arm();
    try { await this.opts.rotate(); this.rotations++; } catch (e) { this.opts.onError?.(e); }
  }
}
