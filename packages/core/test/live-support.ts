/**
 * Shared helpers for the live (real Chrome/Edge) tests: test/live-*.test.ts.
 * Each test file builds its own stack (temp data dir, real Launcher + StockChromiumAdapter, real HTTP API on a free port).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { StockChromiumAdapter, findStockBrowser } from '../src/engine/stockChromium.js';
import { createApiServer } from '../src/api/server.js';
import { CdpClient, waitForEvent } from '../src/automation/cdp.js';

export const browserBin = findStockBrowser();
export const KEY = 'live-test-key-0123456789';
export const FP = { seed: 11, os: 'windows' as const };

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Poll `fn` until it returns a truthy value (returned) or the timeout elapses (throws with `what`). */
export async function until<T>(what: string, fn: () => T | Promise<T>, timeoutMs = 10000, everyMs = 40): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try { const v = await fn(); if (v) return v as NonNullable<T>; last = v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${what} (last: ${String(last).slice(0, 200)})`);
    await sleep(everyMs);
  }
}

export interface Site { server: Server; port: number; origin: string; log: string[]; close(): Promise<void> }
/** Local HTTP test server on a free port. `log` holds "METHOD path" for every request (favicon excluded). */
export async function site(handler: (req: IncomingMessage, res: ServerResponse, log: string[]) => void): Promise<Site> {
  const log: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.writeHead(404).end(); return; }
    log.push(`${req.method} ${req.url}`);
    handler(req, res, log);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    server, port, origin: `http://127.0.0.1:${port}`, log,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

export const html = (res: ServerResponse, body: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(body); };

export interface Stack {
  dir: string; store: ProfileStore; launcher: Launcher; base: string; shotDir: string;
  api: ReturnType<typeof createApiServer>;
  call(method: string, path: string, body?: unknown): Promise<{ s: number; j: any }>;
  /** Create a profile through the API and return its id. */
  newProfile(name: string, extra?: Record<string, unknown>): Promise<string>;
  /** Start headless through the API; returns {wsEndpoint, pid, port}. */
  start(id: string): Promise<{ wsEndpoint: string; pid: number; port: number }>;
  pids: Set<number>;
  close(): Promise<void>;
}

export async function startStack(o: { allowPrivate?: boolean; dir?: string; keepDir?: boolean; startTimeoutMs?: number; api?: Record<string, unknown> } = {}): Promise<Stack> {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'abx-live-'));
  const store = new ProfileStore(dir, 'live-pw');
  const launcher = new Launcher({ store, adapter: new StockChromiumAdapter(browserBin), startTimeoutMs: o.startTimeoutMs ?? 45000 });
  const api = createApiServer({
    launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 1_000_000, state: { dir, password: 'live-pw' },
    changeIp: { allowPrivate: o.allowPrivate === true },
    ...(o.api ?? {}),
  } as Parameters<typeof createApiServer>[0]);
  const { port } = await api.listen();
  const base = `http://127.0.0.1:${port}/v1`;
  const pids = new Set<number>();
  const call: Stack['call'] = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    let j: any; try { j = await r.json(); } catch { /* empty */ }
    return { s: r.status, j };
  };
  let n = 0;
  const stack: Stack = {
    dir, store, launcher, base, api, call, pids, shotDir: join(dir, 'screenshots'),
    async newProfile(name, extra = {}) {
      const r = await call('POST', '/profiles', { name: `${name}-${++n}`, tags: [], fingerprint: { ...FP, seed: FP.seed + n }, ...extra });
      if (r.s !== 201) throw new Error(`create profile failed: ${r.s} ${JSON.stringify(r.j)}`);
      return r.j.id as string;
    },
    async start(id) {
      const r = await call('POST', `/profiles/${id}/start`, { headless: true });
      if (r.s !== 200) throw new Error(`start failed: ${r.s} ${JSON.stringify(r.j)}`);
      pids.add(r.j.pid);
      return r.j;
    },
    async close() {
      try { await launcher.stopAll(); } catch { /* best effort */ }
      try { await api.close(); } catch { /* best effort */ }
      // last resort: only process trees whose command line holds OUR temp dir (never by image name)
      for (const p of await processesWith(dir)) await killPid(p.pid);
      try { store.close(); } catch { /* closed */ }
      if (!o.keepDir) {
        // Windows releases file locks a moment after the process tree dies: retry for a while, never fail the suite on cleanup
        for (let i = 0; i < 25; i++) {
          try { rmSync(dir, { recursive: true, force: true }); return; } catch { await sleep(400); }
        }
        console.warn(`[live] could not remove ${dir}; holders: ${(await processesWith(dir)).map((p) => `${p.pid} ${p.name}`).join(', ') || 'none'}`);
      }
    },
  };
  return stack;
}

// ---- CDP helpers (a SECOND, independent client to the profile browser: acts like an outside user/driver) ----

export interface PageHandle { client: CdpClient; page: Awaited<ReturnType<CdpClient['firstPage']>>; close(): Promise<void> }
export async function openPage(ws: string): Promise<PageHandle> {
  const client = await CdpClient.connect(ws, { timeoutMs: 20000 });
  const page = await client.firstPage();
  await page.send('Page.enable');
  return { client, page, close: () => client.close() };
}
export async function ev<T = any>(page: PageHandle['page'], expression: string): Promise<T> {
  const r = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value as T;
}
export async function goto(page: PageHandle['page'], url: string): Promise<void> {
  const loaded = waitForEvent(page, 'Page.loadEventFired', { timeoutMs: 20000 });
  const r = await page.send('Page.navigate', { url });
  if (r.errorText) throw new Error(`navigate ${url}: ${r.errorText}`);
  await loaded;
}

// ---- process inspection (by command line, never by image name) ----

export interface Proc { pid: number; name: string; cmd: string }
export function processesWith(needle: string): Promise<Proc[]> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const script = "$d=$env:ABX_NEEDLE; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($d) -and $_.ProcessId -ne $PID } | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId,$_.Name,$_.CommandLine }";
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, ABX_NEEDLE: needle }, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (_e, out) => {
        resolve(String(out ?? '').split(/\r?\n/).filter(Boolean).map((l) => { const [pid, name, ...rest] = l.split('|'); return { pid: Number(pid), name: name!, cmd: rest.join('|') }; }));
      });
    } else {
      execFile('ps', ['-eo', 'pid=,comm=,args='], { maxBuffer: 16 * 1024 * 1024 }, (_e, out) => {
        resolve(String(out ?? '').split('\n').filter((l) => l.includes(needle) && !l.includes('ps -eo')).map((l) => { const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(l); return { pid: Number(m?.[1]), name: m?.[2] ?? '', cmd: m?.[3] ?? '' }; }));
      });
    }
  });
}

/** Terminate one PID's tree. Only ever called with PIDs found through OUR temp dir in their command line. */
export function killPid(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }
  });
}
