import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import type { ExecEnv } from '../src/automation/taskprompt/exec.js';

const KEY = 'task-key-123456';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = { id: 'fake', locate: async () => process.execPath, version: async () => '1', buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`] };
const fp = { seed: 1, os: 'windows' as const };
const PROXY = { type: 'http', host: 'proxy.example.net', port: 8080, username: 'u', password: 'SECRET-PW' };

let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, base: string;
const started: string[] = [], running = new Set<string>(), seenEnvs: ExecEnv[] = [];
let execBody: (env: ExecEnv) => Promise<void> = async (env) => { await env.sleep(50); };

async function call(method: string, path: string, body?: unknown, key: string | null = KEY) {
  const r = await fetch(base + path, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { /* */ }
  return { s: r.status, j: json, text };
}
async function mk(extra: Record<string, unknown> = {}) {
  const r = await call('POST', '/profiles', { name: 'p' + Math.random().toString(36).slice(2, 7), fingerprint: fp, ...extra });
  expect(r.s, r.text).toBe(201); return r.j.id as string;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | undefined | false>, ms = 8000): Promise<T> { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v as T; if (Date.now() > end) throw new Error('timeout'); await sleep(40); } }
const FAST = { startDelay: { minSec: 0, maxSec: 0 } };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-task-'));
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({
    launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' }, allowPrivateProxyCheck: true,
    tasks: {
      deps: {
        isRunning: (id) => running.has(id), startProfile: async (id) => { started.push(id); running.add(id); }, stopProfile: async (id) => { running.delete(id); },
        session: async (_id, _s, _t, fn) => fn({ page: {} as any }),
        executor: async (_p, _s, env) => { seenEnvs.push(env); await execBody(env); return { executed: 3 }; },
      },
    },
  });
  base = `http://127.0.0.1:${(await api.listen()).port}/v1`;
}, 30000);
afterAll(async () => { await api.close(); await launcher.stopAll(); store.close(); rmSync(dir, { recursive: true, force: true }); });

describe('auth and validation', () => {
  it('every route needs the key', async () => {
    for (const [m, p] of [['POST', '/tasks/plan'], ['POST', '/tasks/run'], ['GET', '/tasks/runs'], ['GET', '/tasks/runs/x'], ['POST', '/tasks/runs/x/abort']] as const) expect((await call(m, p, m === 'POST' ? {} : undefined, null)).s, p).toBe(401);
  });
  it('wrong methods and unknown fields are refused', async () => {
    expect((await call('GET', '/tasks/plan')).s).toBe(405);
    expect((await call('POST', '/tasks/plan', { prompt: 'scroll down', extra: 1 })).s).toBe(400);
    expect((await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: ['x'], options: { hack: 1 } })).s).toBe(400);
  });
  it('the body size limit applies', async () => {
    const r = await call('POST', '/tasks/plan', { prompt: 'a'.repeat(300_000) });
    expect([400, 413]).toContain(r.s);
  });
  it('allowLocal cannot be set through the request', async () => {
    const id = await mk({ proxy: PROXY });
    expect((await call('POST', '/tasks/run', { prompt: 'visit http://127.0.0.1:1/', profileIds: [id], options: { allowLocal: true } })).s).toBe(400);
    expect((await call('POST', '/tasks/run', { prompt: 'visit http://127.0.0.1:1/', profileIds: [id] })).s).toBe(400);
  });
});

describe('POST /tasks/plan', () => {
  it('returns steps, a human-readable plan and warnings', async () => {
    const r = await call('POST', '/tasks/plan', { prompt: 'search "best running shoes" on google, open example.com, scroll and read, click one internal link' });
    expect(r.s).toBe(200); expect(r.j.ok).toBe(true);
    expect(r.j.steps.length).toBe(7); expect(r.j.plan[0].text).toMatch(/Google/); expect(r.j.warnings.join()).toMatch(/CAPTCHA/);
  });
  it('a parse error is a 200 with ok:false naming the phrase', async () => {
    const r = await call('POST', '/tasks/plan', { prompt: 'open example.com then dance wildly' });
    expect(r.s).toBe(200); expect(r.j.ok).toBe(false); expect(r.j.errors[0].phrase).toBe('dance wildly');
  });
  it('honours the engine', async () => {
    const r = await call('POST', '/tasks/plan', { prompt: 'search "x"', engine: 'bing' });
    expect(r.j.steps[0].url).toBe('https://www.bing.com/');
    expect((await call('POST', '/tasks/plan', { prompt: 'search "x"', engine: 'yahoo' })).s).toBe(400);
  });
});

describe('POST /tasks/run + state', () => {
  it('rejects unknown profiles, duplicates, bad prompts, both/neither of prompt+steps', async () => {
    expect((await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: ['nope'] })).s).toBe(404);
    const id = await mk({ proxy: PROXY });
    expect((await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: [id, id] })).s).toBe(400);
    const bad = await call('POST', '/tasks/run', { prompt: 'wobble', profileIds: [id] });
    expect(bad.s).toBe(400); expect(bad.j.error).toMatch(/wobble/);
    expect((await call('POST', '/tasks/run', { profileIds: [id] })).s).toBe(400);
    expect((await call('POST', '/tasks/run', { prompt: 'scroll down', steps: [{ type: 'goBack' }], profileIds: [id] })).s).toBe(400);
    expect((await call('POST', '/tasks/run', { steps: [{ type: 'evaluate', expression: '1' }], profileIds: [id] })).s).toBe(400);
    expect((await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: [id], options: { maxConcurrent: 99 } })).s).toBe(400);
    expect((await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: [id], options: { startDelay: { minSec: 9, maxSec: 1 } } })).s).toBe(400);
  });
  it('runs on profiles with a proxy, skips the one without (clear reason), and finishes', async () => {
    execBody = async (env) => { await env.sleep(30); };
    const a = await mk({ proxy: PROXY }), b = await mk({ proxy: PROXY }), c = await mk();
    const r = await call('POST', '/tasks/run', { prompt: 'open example.com, scroll down', profileIds: [a, b, c], options: { ...FAST, maxConcurrent: 2, actionPace: 'fast' } });
    expect(r.s, r.text).toBe(202);
    const id = r.j.id as string;
    expect(JSON.stringify(r.j)).not.toContain('SECRET-PW');
    const fin = await until(async () => { const v = (await call('GET', `/tasks/runs/${id}`)).j; return v.status === 'finished' ? v : undefined; });
    const byId = Object.fromEntries(fin.profiles.map((p: any) => [p.profileId, p]));
    expect(byId[a].status).toBe('done'); expect(byId[b].status).toBe('done');
    expect(byId[c].status).toBe('skipped'); expect(byId[c].reason.code).toBe('no_proxy');
    expect(started).not.toContain(c);
    expect(fin.counts.done).toBe(2);
    expect((await call('GET', '/tasks/runs')).j.runs.some((x: any) => x.id === id)).toBe(true);
  });
  it('writes a history entry per profile (kind task) and a secret-free audit trail', async () => {
    const h = await call('GET', '/runs?kind=task');
    expect(h.s).toBe(200); expect(h.j.runs.length).toBeGreaterThanOrEqual(2);
    expect(h.j.runs[0].kind).toBe('task');
    expect(h.text).not.toContain('SECRET-PW');
  });
  it('pause / resume / abort work over the API, per run and per profile', async () => {
    execBody = async (env) => { for (let i = 0; i < 200; i++) await env.sleep(100); };
    const a = await mk({ proxy: PROXY }), b = await mk({ proxy: PROXY });
    const id = (await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: [a, b], options: { ...FAST, maxConcurrent: 2 } })).j.id;
    await until(async () => (await call('GET', `/tasks/runs/${id}`)).j.counts.running === 2);
    expect((await call('POST', `/tasks/runs/${id}/pause`, {})).j.status).toBe('paused');
    await until(async () => (await call('GET', `/tasks/runs/${id}`)).j.counts.paused === 2);
    expect((await call('POST', `/tasks/runs/${id}/resume`, {})).j.status).toBe('active');
    expect((await call('POST', `/tasks/runs/${id}/profiles/${a}/abort`, {})).s).toBe(200);
    await until(async () => (await call('GET', `/tasks/runs/${id}`)).j.profiles.find((p: any) => p.profileId === a).status === 'aborted');
    expect((await call('GET', `/tasks/runs/${id}`)).j.profiles.find((p: any) => p.profileId === b).status).toBe('running');
    expect((await call('POST', `/tasks/runs/${id}/abort`, {})).s).toBe(200);
    await until(async () => (await call('GET', `/tasks/runs/${id}`)).j.status === 'aborted');
    expect((await call('GET', `/tasks/runs/${id}`)).j.counts.aborted).toBe(2);
    expect((await call('POST', `/tasks/runs/nope/abort`, {})).s).toBe(404);
    expect((await call('POST', `/tasks/runs/${id}/profiles/zzz/abort`, {})).s).toBe(404);
  });
  it('needs_human is visible in the state with the reason and url, and resume continues', async () => {
    execBody = async (env) => { await env.onBlocked({ kind: 'captcha', reason: 'CAPTCHA frame on the page', url: 'https://www.google.com/sorry/index' }); };
    const a = await mk({ proxy: PROXY });
    const id = (await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: [a], options: FAST })).j.id;
    const p = await until(async () => (await call('GET', `/tasks/runs/${id}`)).j.profiles.find((x: any) => x.status === 'needs_human'));
    expect(p.needsHuman.kind).toBe('captcha');
    await call('POST', `/tasks/runs/${id}/profiles/${a}/resume`, {});
    await until(async () => (await call('GET', `/tasks/runs/${id}`)).j.status === 'finished');
  });
  it('refuses a profile that is part of an active run', async () => {
    execBody = async (env) => { for (let i = 0; i < 100; i++) await env.sleep(100); };
    const a = await mk({ proxy: PROXY });
    const id = (await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: [a], options: FAST })).j.id;
    expect((await call('POST', '/tasks/run', { prompt: 'scroll down', profileIds: [a], options: FAST })).s).toBe(409);
    await call('POST', `/tasks/runs/${id}/abort`, {});
  });
});
