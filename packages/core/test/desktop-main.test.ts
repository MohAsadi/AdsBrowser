/**
 * Desktop mode of the server entry (ABX_DESKTOP=1, used by the Electron shell): spawns the BUILT dist/main.js with a throwaway
 * data dir/password, OS-chosen ports and fake secrets, and checks the machine-readable protocol. Needs `npm run build` first
 * (skipped when dist/main.js is missing).
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const PASSWORD = 'throwaway-master-pw-7f3a';
const API_KEY = 'k'.repeat(8) + 'api-key-0123456789abcdef-desktop';
const UI_TOKEN = 'uitoken_0123456789abcdef0123456789abcdef';

const spawned = new Set<ChildProcess>();
const dirs: string[] = [];
afterAll(async () => {
  for (const c of spawned) { if (c.exitCode === null && c.pid) { try { c.kill(); } catch { /* gone */ } } }
  await new Promise((r) => setTimeout(r, 300));
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ } }
});

interface Run { child: ChildProcess; stdout: string; stderr: string; lines: string[]; exited: Promise<number | null>; waitLine(re: RegExp, ms?: number): Promise<string> }

function start(env: Record<string, string | undefined>, dir: string): Run {
  const clean: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith('ABX_')) delete clean[k];
  const child = spawn(process.execPath, ['--no-warnings', MAIN], { cwd: dir, env: { ...clean, ABX_DESKTOP: '1', ABX_DATA_DIR: join(dir, 'data'), ABX_ENGINE: 'fingerprint-chromium', ABX_ENGINE_PATH: join(dir, 'no-such-engine.exe'), ABX_PASSWORD: PASSWORD, ABX_API_KEY: API_KEY, ABX_UI_TOKEN: UI_TOKEN, ABX_API_PORT: '0', ABX_UI_PORT: '0', ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  spawned.add(child);
  const run: Run = { child, stdout: '', stderr: '', lines: [], exited: new Promise((r) => child.once('exit', (c) => r(c))), waitLine: undefined as never };
  const waiters: Array<{ re: RegExp; ok: (l: string) => void }> = [];
  let buf = '';
  child.stdout!.on('data', (d: Buffer) => {
    run.stdout += d.toString();
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      run.lines.push(l);
      for (const w of [...waiters]) if (w.re.test(l)) { waiters.splice(waiters.indexOf(w), 1); w.ok(l); }
    }
  });
  child.stderr!.on('data', (d: Buffer) => { run.stderr += d.toString(); });
  run.waitLine = (re, ms = 40_000) => new Promise((ok, no) => {
    const hit = run.lines.find((l) => re.test(l)); if (hit) return ok(hit);
    const t = setTimeout(() => no(new Error(`timeout waiting for ${re}; stdout=${run.stdout} stderr=${run.stderr.slice(0, 500)}`)), ms);
    waiters.push({ re, ok: (l) => { clearTimeout(t); ok(l); } });
  });
  return run;
}

const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-desktop-')); dirs.push(d); return d; };
const noSecrets = (r: Run) => { for (const s of [API_KEY, UI_TOKEN, PASSWORD, 'token=']) { expect(r.stdout).not.toContain(s); expect(r.stderr).not.toContain(s); } };
const withTimeout = <T>(p: Promise<T>, ms: number, what: string) => Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`timeout: ${what}`)), ms))]);

describe.skipIf(!existsSync(MAIN))('desktop mode (ABX_DESKTOP=1)', () => {
  it('prints exactly one ABX_READY line, leaks no secrets, serves both ports, and exits 0 on a `shutdown` stdin line', async () => {
    const dir = tmp();
    const r = start({}, dir);
    const ready = await r.waitLine(/^ABX_READY /);
    const j = JSON.parse(ready.slice('ABX_READY '.length));
    expect(Object.keys(j).sort()).toEqual(['api', 'ui']);
    expect(j.api).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    expect(j.ui).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*\/$/);
    expect(j.api).not.toBe(j.ui.replace(/\/$/, ''));
    // the API answers with the supplied key (and not without it)
    expect((await fetch(`${j.api}/v1/status`)).status).toBe(401);
    const st = await (await fetch(`${j.api}/v1/status`, { headers: { authorization: `Bearer ${API_KEY}` } })).json() as any;
    expect(st).toMatchObject({ ok: true, running: 0, runningProfiles: 0 });
    expect((await (await fetch(`${j.api}/v1/presets`, { headers: { authorization: `Bearer ${API_KEY}` } })).json() as any).presets.length).toBeGreaterThan(10);
    // the UI server uses the shell's token: it proxies the API only with it
    expect((await fetch(j.ui)).status).toBe(200);
    expect((await fetch(`${j.ui}api/v1/status`)).status).toBe(401);
    expect((await fetch(`${j.ui}api/v1/status`, { headers: { 'x-abx-session': UI_TOKEN } })).status).toBeLessThan(500);
    // stdout carries nothing but the READY line
    expect(r.lines.filter((l) => l.trim())).toEqual([ready]);
    noSecrets(r);
    r.child.stdin!.write('shutdown\n');
    expect(await withTimeout(r.exited, 30_000, 'exit after shutdown')).toBe(0);
    expect(r.lines.filter((l) => l.trim())).toEqual([ready]);
    noSecrets(r);
  }, 120_000);

  it('a missing engine is not fatal (ABX_READY still printed)', async () => {
    const r = start({}, tmp());
    await r.waitLine(/^ABX_READY /);
    expect(r.stderr).toMatch(/No engine found/);
    r.child.stdin!.write('shutdown\r\n');
    expect(await withTimeout(r.exited, 30_000, 'exit')).toBe(0);
  }, 120_000);

  it('wrong master password -> one ABX_ERROR wrong_password line and a non-zero exit', async () => {
    const dir = tmp();
    const first = start({}, dir);
    await first.waitLine(/^ABX_READY /);
    first.child.stdin!.write('shutdown\n');
    expect(await withTimeout(first.exited, 30_000, 'first exit')).toBe(0);
    const r = start({ ABX_PASSWORD: 'definitely-the-wrong-password' }, dir);
    const code = await withTimeout(r.exited, 60_000, 'wrong-password exit');
    expect(code).not.toBe(0); expect(code).toBe(3);
    expect(r.lines.filter((l) => l.trim())).toHaveLength(1);
    const e = JSON.parse(r.lines[0]!.replace(/^ABX_ERROR /, ''));
    expect(r.lines[0]).toMatch(/^ABX_ERROR \{/);
    expect(e.code).toBe('wrong_password');
    expect(r.stdout).not.toContain('definitely-the-wrong-password');
    expect(r.stderr).not.toContain('definitely-the-wrong-password');
    expect(r.stdout + r.stderr).not.toContain(PASSWORD);
  }, 180_000);

  it('bad configuration -> ABX_ERROR bad_config (exit 2), nothing else on stdout', async () => {
    for (const env of [{ ABX_UI_TOKEN: 'short' }, { ABX_UI_TOKEN: undefined }, { ABX_API_KEY: 'short' }, { ABX_API_KEY: undefined }, { ABX_PASSWORD: undefined }, { ABX_API_PORT: '70000' }, { ABX_UI_PORT: 'abc' }, { ABX_UI_TOKEN: 'x'.repeat(31) + '#' }]) {
      const r = start(env, tmp());
      expect(await withTimeout(r.exited, 30_000, 'bad_config exit')).toBe(2);
      expect(r.lines.filter((l) => l.trim())).toHaveLength(1);
      expect(JSON.parse(r.lines[0]!.replace(/^ABX_ERROR /, '')).code).toBe('bad_config');
      expect(r.stdout + r.stderr).not.toContain(API_KEY);
    }
  }, 120_000);

  it('port in use -> ABX_ERROR port_in_use (exit 4)', async () => {
    const hog = createServer(); await new Promise<void>((ok) => hog.listen(0, '127.0.0.1', ok));
    const port = (hog.address() as { port: number }).port;
    try {
      const r = start({ ABX_API_PORT: String(port) }, tmp());
      expect(await withTimeout(r.exited, 60_000, 'port exit')).toBe(4);
      expect(r.lines.filter((l) => l.trim())).toHaveLength(1);
      expect(JSON.parse(r.lines[0]!.replace(/^ABX_ERROR /, '')).code).toBe('port_in_use');
      noSecrets(r);
    } finally { await new Promise((ok) => hog.close(ok)); }
  }, 120_000);

  it('exits 0 by itself when stdin closes (the shell crashed): no orphan backend', async () => {
    const r = start({}, tmp());
    await r.waitLine(/^ABX_READY /);
    r.child.stdin!.end(); // the shell's end of the pipe is gone
    expect(await withTimeout(r.exited, 30_000, 'exit after stdin closed')).toBe(0);
    noSecrets(r);
  }, 120_000);

  it('binds the fixed API port it is given (API access mode) and the key from the environment works there', async () => {
    const probe = createServer(); await new Promise<void>((ok) => probe.listen(0, '127.0.0.1', ok));
    const port = (probe.address() as { port: number }).port;
    await new Promise((ok) => probe.close(ok));
    const r = start({ ABX_API_PORT: String(port) }, tmp());
    const j = JSON.parse((await r.waitLine(/^ABX_READY /)).slice('ABX_READY '.length));
    expect(j.api).toBe(`http://127.0.0.1:${port}`);
    expect((await fetch(`${j.api}/v1/status`, { headers: { authorization: `Bearer ${API_KEY}` } })).status).toBe(200);
    expect((await fetch(`${j.api}/v1/status`)).status).toBe(401);
    // loopback-only protections stay on: a foreign Host header and any Origin are refused even with the right key
    const raw = await fetch(`${j.api}/v1/status`, { headers: { authorization: `Bearer ${API_KEY}`, origin: 'http://evil.example' } });
    expect(raw.status).toBe(403);
    r.child.stdin!.write('shutdown\n');
    expect(await withTimeout(r.exited, 30_000, 'exit')).toBe(0);
    noSecrets(r);
  }, 120_000);

  it.skipIf(process.platform === 'win32')('SIGTERM shuts down gracefully (exit 0)', async () => {
    const r = start({}, tmp());
    await r.waitLine(/^ABX_READY /);
    r.child.kill('SIGTERM');
    expect(await withTimeout(r.exited, 30_000, 'sigterm exit')).toBe(0);
  }, 120_000);
});
