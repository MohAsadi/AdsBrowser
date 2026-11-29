import http from 'node:http';
import https from 'node:https';

export const MIN_ROTATION_SEC = 60;
export const MAX_ROTATION_SEC = 86400;

export interface ChangeIpResult { ok: boolean; status?: number; body?: string; error?: string }

/** Call a provider's "change IP" URL (GET). */
export function callChangeIpUrl(url: string, timeoutMs = 20000): Promise<ChangeIpResult> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL(url); } catch { resolve({ ok: false, error: 'invalid URL' }); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { resolve({ ok: false, error: 'unsupported protocol' }); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        resolve({ ok: status >= 200 && status < 300, status, body: Buffer.concat(chunks).toString().slice(0, 4096) });
      });
      res.on('error', (e) => resolve({ ok: false, error: e.message }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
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
