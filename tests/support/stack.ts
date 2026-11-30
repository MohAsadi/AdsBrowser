/**
 * Spawns the REAL built server (packages/core/dist/main.js) with a temp data dir and talks to it over REST.
 * Cleanup only ever touches PIDs we spawned, or processes whose command line contains OUR temp dir.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN_JS, API_PORT, UI_PORT, HEADFUL } from './env.js';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function until<T>(what: string, fn: () => T | Promise<T>, timeoutMs = 15000, everyMs = 100): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try { const v = await fn(); if (v) return v as NonNullable<T>; last = v; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs}ms waiting for: ${what} (last: ${String(last).slice(0, 200)})`);
    await sleep(everyMs);
  }
}

export interface Proc { pid: number; name: string; cmd: string }
/** Processes whose command line contains `needle` (never selects by image name). */
export function processesWith(needle: string): Promise<Proc[]> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const script = "$d=$env:ABX_NEEDLE; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($d) -and $_.ProcessId -ne $PID } | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId,$_.Name,$_.CommandLine }";
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, ABX_NEEDLE: needle }, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (_e, out) => {
        resolve(String(out ?? '').split(/\r?\n/).filter(Boolean).map((l) => { const [pid, name, ...rest] = l.split('|'); return { pid: Number(pid), name: name!, cmd: rest.join('|') }; }));
      });
    } else {
      execFile('ps', ['-eo', 'pid=,comm=,args='], { maxBuffer: 32 * 1024 * 1024 }, (_e, out) => {
        resolve(String(out ?? '').split('\n').filter((l) => l.includes(needle) && !l.includes('ps -eo')).map((l) => { const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(l); return { pid: Number(m?.[1]), name: m?.[2] ?? '', cmd: m?.[3] ?? '' }; }));
      });
    }
  });
}
export function killPid(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } resolve(); }
  });
}

export interface Started { port: number; wsEndpoint: string; pid: number }
export interface ApiRes { s: number; j: any }
export interface Stack {
  dir: string; key: string; base: string; serverPid: number; engine: string; status: any;
  /** True when the engine can actually spoof fingerprints (anything but the stock adapter). */
  patched: boolean;
  api(method: string, path: string, body?: unknown, o?: { key?: string | null; headers?: Record<string, string> }): Promise<ApiRes>;
  newProfile(name: string, fingerprint: Record<string, unknown>, extra?: Record<string, unknown>): Promise<string>;
  /** Set by the suite when the engine preflight failed: start() then fails fast with this diagnosis. */
  gate?: string;
  start(id: string): Promise<Started>;
  /** start() without the preflight gate (used by the preflight itself). */
  startRaw(id: string): Promise<Started>;
  stop(id: string): Promise<void>;
  /** All PIDs that belong to this stack: the server plus every process holding our temp dir in its command line. */
  ownPids(): Promise<number[]>;
  log(): string;
  close(): Promise<void>;
}

export async function startStack(): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'abx-acc-'));
  const key = randomBytes(32).toString('hex'); // 64 chars
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ABX_ACCEPT_PROXY; // the server never needs it
  Object.assign(env, { ABX_DATA_DIR: join(dir, 'data'), ABX_API_KEY: key, ABX_PASSWORD: randomBytes(18).toString('hex'), ABX_API_PORT: String(API_PORT), ABX_UI_PORT: String(UI_PORT) });
  if (process.env.ABX_DISABLE_SPOOFING) env.ABX_DISABLE_SPOOFING = process.env.ABX_DISABLE_SPOOFING; // diagnostics: passed through to the spawned server
  const child: ChildProcess = spawn(process.execPath, [MAIN_JS], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  const redact = (s: string) => s.split(key).join('<key>');
  child.stdout!.on('data', (d) => { out += d; });
  child.stderr!.on('data', (d) => { out += d; });
  let exited: number | null = null;
  child.on('exit', (c) => { exited = c ?? -1; });
  const base = `http://127.0.0.1:${API_PORT}/v1`;
  const started = new Set<string>();

  const api: Stack['api'] = async (method, path, body, o = {}) => {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { ...(o.key === null ? {} : { authorization: `Bearer ${o.key ?? key}` }), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.headers ?? {}) };
      let r: Response;
      try { r = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined }); }
      catch (e) { if (attempt < 3 && /ECONNRESET|UND_ERR_SOCKET|fetch failed/i.test(String((e as any)?.cause?.code ?? e))) { await sleep(300); continue; } throw e; } // stale keep-alive socket closed by the server
      let j: any; try { j = await r.json(); } catch { /* empty */ }
      if (r.status === 429 && attempt < 30) { await sleep(2500); continue; } // API rate limiter (120 writes/min fixed window): back off up to ~75 s so the window resets, never hammer
      return { s: r.status, j };
    }
  };

  try {
    await until('server /v1/status', async () => {
      if (exited !== null) throw new Error(`server exited early with code ${exited}`);
      return (await api('GET', '/status')).s === 200;
    }, 40000, 250);
  } catch (e) {
    try { child.kill(); } catch { /* ignore */ }
    throw new Error(`${String(e)}\n--- server output ---\n${redact(out).slice(-2000)}`);
  }

  const status = (await api('GET', '/status')).j;
  const engine = String(status?.engine ?? 'unknown');
  const stack: Stack = {
    dir, key, base, serverPid: child.pid!, engine, status, patched: !/stock/i.test(engine),
    api,
    async newProfile(name, fingerprint, extra = {}) {
      const r = await api('POST', '/profiles', { name, tags: ['acceptance'], fingerprint, ...extra });
      if (r.s !== 201) throw new Error(`create profile failed: ${r.s} ${JSON.stringify(r.j)}`);
      return r.j.id as string;
    },
    async start(id) {
      if (stack.gate) throw new Error(stack.gate);
      return stack.startRaw(id);
    },
    async startRaw(id) {
      const r = await api('POST', `/profiles/${id}/start`, { headless: !HEADFUL });
      if (r.s !== 200) throw new Error(`start ${id} failed: ${r.s} ${JSON.stringify(r.j)}`);
      started.add(id);
      return r.j as Started;
    },
    async stop(id) {
      await api('POST', `/profiles/${id}/stop`, {});
      // wait until the launcher reports the profile as not running so data dirs are flushed/unlocked
      await until(`profile ${id} stopped`, async () => {
        const s = await api('GET', `/profiles/${id}/state`);
        return s.s !== 200 || (s.j?.running !== true && s.j?.starting !== true);
      }, 20000, 200).catch(() => undefined);
    },
    async ownPids() {
      const procs = await processesWith(dir);
      return [...new Set([child.pid!, ...procs.map((p) => p.pid)])];
    },
    log: () => redact(out),
    async close() {
      for (const id of started) { try { await api('POST', `/profiles/${id}/stop`, {}); } catch { /* server may be gone */ } }
      await sleep(500);
      try { child.kill(); } catch { /* ignore */ }
      await Promise.race([new Promise<void>((r) => child.once('exit', () => r())), sleep(5000)]);
      for (const p of await processesWith(dir)) await killPid(p.pid); // only trees that hold OUR temp dir
      if (child.pid && exited === null) await killPid(child.pid); // the server we spawned
      for (let i = 0; i < 25; i++) {
        try { rmSync(dir, { recursive: true, force: true }); if (!existsSync(dir)) return; } catch { /* locked: retry */ }
        await sleep(400);
      }
      console.warn(`[acceptance] could not remove ${dir}`);
    },
  };
  return stack;
}

// ---------------- listening sockets ----------------
export interface Listener { proto: string; local: string; host: string; port: number; pids: number[]; raw: string }

const WILDCARD = new Set(['0.0.0.0', '::', '*', '']);
export function isLoopbackHost(h: string): boolean {
  const x = h.replace(/^\[|\]$/g, '').toLowerCase().replace(/%.*$/, '');
  return x === '::1' || /^127\.\d+\.\d+\.\d+$/.test(x) || /^::ffff:127\./.test(x) || x === 'localhost';
}
export const isWildcardHost = (h: string) => WILDCARD.has(h.replace(/^\[|\]$/g, '').toLowerCase());

function splitHostPort(addr: string): { host: string; port: number } | undefined {
  const i = addr.lastIndexOf(':');
  if (i < 0) return undefined;
  const port = Number(addr.slice(i + 1));
  if (!Number.isInteger(port)) return undefined;
  return { host: addr.slice(0, i), port };
}

/** Parse `netstat -ano` (win32) or `ss -ltnp` (linux) output into TCP LISTEN rows. */
export function parseListeners(text: string, platform: NodeJS.Platform = process.platform): Listener[] {
  const out: Listener[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const c = t.split(/\s+/);
    if (platform === 'win32') {
      // "TCP    127.0.0.1:50430    0.0.0.0:0    LISTENING    1234"; foreign address 0.0.0.0:0 / [::]:0 marks a listener on any locale
      if (!/^TCP/i.test(c[0] ?? '') || c.length < 5) continue;
      if (!/^(0\.0\.0\.0|\[::\]|\*):0$/.test(c[2] ?? '')) continue;
      const hp = splitHostPort(c[1]!); if (!hp) continue;
      out.push({ proto: c[0]!, local: c[1]!, host: hp.host, port: hp.port, pids: [Number(c[c.length - 1])], raw: t });
    } else {
      if (/^LISTEN/i.test(c[0] ?? '')) { // ss -ltnp: State Recv-Q Send-Q Local Peer Process
        const hp = splitHostPort(c[3] ?? ''); if (!hp) continue;
        out.push({ proto: 'tcp', local: c[3]!, host: hp.host, port: hp.port, pids: [...t.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])), raw: t });
      } else if (/^tcp/i.test(c[0] ?? '') && /LISTEN/.test(t)) { // netstat -ltnp: Proto Recv-Q Send-Q Local Foreign State PID/Program
        const hp = splitHostPort(c[3] ?? ''); if (!hp) continue;
        const m = /(\d+)\//.exec(c[6] ?? '');
        out.push({ proto: c[0]!, local: c[3]!, host: hp.host, port: hp.port, pids: m ? [Number(m[1])] : [], raw: t });
      }
    }
  }
  return out;
}

export function listListeners(): Promise<{ command: string; raw: string; rows: Listener[] }> {
  return new Promise((resolve) => {
    const [cmd, args] = process.platform === 'win32' ? ['netstat', ['-ano']] : ['ss', ['-ltnp']];
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err && process.platform !== 'win32' && !stdout) {
        execFile('netstat', ['-ltnp'], { maxBuffer: 32 * 1024 * 1024 }, (_e, so) => resolve({ command: 'netstat -ltnp', raw: String(so ?? ''), rows: parseListeners(String(so ?? '')) }));
        return;
      }
      resolve({ command: `${cmd} ${args.join(' ')}`, raw: String(stdout ?? ''), rows: parseListeners(String(stdout ?? '')) });
    });
  });
}
