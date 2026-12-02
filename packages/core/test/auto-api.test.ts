import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { CdpClient } from '../src/automation/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'auto-key-123';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
const fp = { seed: 1, os: 'windows' as const };

class FakeCdp {
  wss: WebSocketServer; ready: Promise<void>; sockets = new Set<WebSocket>(); received: any[] = [];
  slowEval = 0;
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => { this.sockets.add(ws); ws.on('close', () => this.sockets.delete(ws)); ws.on('message', (d) => this.onMessage(ws, JSON.parse(String(d)))); });
  }
  get url() { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/devtools/browser/x`; }
  private onMessage(ws: WebSocket, m: any) {
    this.received.push(m);
    let result: any = {};
    switch (m.method) {
      case 'Target.getTargets': result = { targetInfos: [{ targetId: 'T1', type: 'page', title: 't', url: 'about:blank' }] }; break;
      case 'Target.attachToTarget': result = { sessionId: 'S1' }; break;
      case 'Runtime.evaluate': result = { result: { value: 'hello' } }; break;
      case 'Page.captureScreenshot': result = { data: Buffer.from('png-bytes').toString('base64') }; break;
    }
    const send = () => ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result }));
    if (m.method === 'Runtime.evaluate' && this.slowEval) setTimeout(send, this.slowEval); else send();
    if (m.method === 'Page.navigate') ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
  }
  async close() { for (const s of this.sockets) s.terminate(); await new Promise((r) => this.wss.close(() => r(undefined))); }
}

let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, port: number, cdp: FakeCdp;
function call(method: string, path: string, opt: { body?: unknown; key?: string | null } = {}) {
  return new Promise<{ status: number; json: any; text: string; headers: any; raw: Buffer }>((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opt.key !== null) headers.authorization = `Bearer ${opt.key ?? KEY}`;
    const data = opt.body === undefined ? undefined : JSON.stringify(opt.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks); const text = raw.toString('utf8');
        let json: any; try { json = text ? JSON.parse(text) : undefined; } catch { /* binary */ }
        resolve({ status: res.statusCode!, text, json, headers: res.headers, raw });
      });
    });
    r.on('error', reject); r.end(data);
  });
}
const post = (p: string, body: unknown = {}) => call('POST', p, { body });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function mk(name = 'p' + Math.random().toString(36).slice(2, 8)) {
  const r = await post('/v1/profiles', { name, fingerprint: fp });
  expect(r.status, r.text).toBe(201);
  return r.json.id as string;
}
async function mkRunning() {
  const id = await mk();
  expect((await post(`/v1/profiles/${id}/start`, { headless: true })).status).toBe(200);
  return id;
}
async function waitRun(id: string, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await call('GET', `/v1/runs/${id}`);
    if (r.json && !['queued', 'running'].includes(r.json.status)) return r.json;
    if (Date.now() > end) throw new Error('run did not finish: ' + r.text);
    await sleep(60);
  }
}
const wf = { name: 'W1', vars: { who: 'world' }, steps: [{ type: 'navigate', url: 'https://x.example/?token=SECRET' }, { type: 'extract', selector: 'h1', saveAs: 'title' }, { type: 'screenshot', path: 'shots/a.png' }] };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-auto-'));
  cdp = new FakeCdp(); await cdp.ready;
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' }, connectCdp: () => CdpClient.connect(cdp.url, { timeoutMs: 3000 }) as any });
  port = (await api.listen()).port;
}, 30000);
afterAll(async () => { await launcher.stopAll(); await api.close(); await cdp.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

describe('front door + catalog', () => {
  it('requires the key on every new route', async () => {
    for (const [m, p] of [['GET', '/v1/workflows'], ['POST', '/v1/workflows'], ['GET', '/v1/runs'], ['POST', '/v1/runs'], ['GET', '/v1/automation/catalog'], ['GET', '/v1/runs/x/screenshots/0']] as const) {
      expect((await call(m, p, { key: null })).status, p).toBe(401);
    }
  });
  it('serves the step catalog, templates and site presets', async () => {
    const r = await call('GET', '/v1/automation/catalog');
    expect(r.status).toBe(200);
    expect(r.json.steps.length).toBeGreaterThan(25);
    expect(r.json.templates.map((t: any) => t.id)).toEqual(expect.arrayContaining(['warmup', 'login-fill', 'screenshot', 'search-click']));
    expect(r.json.sitePresets.length).toBeGreaterThan(1);
    expect(r.json.limits.maxSteps).toBe(500);
  });
});

describe('workflow library', () => {
  it('CRUD with validation, unique names, PATCH/PUT, step-level validate endpoint', async () => {
    expect((await post('/v1/workflows', { name: '', steps: [] })).status).toBe(400);
    expect((await post('/v1/workflows', { name: 'bad', steps: [{ type: 'bogus' }] })).status).toBe(400);
    expect((await post('/v1/workflows', { name: 'bad', steps: [], extra: 1 })).status).toBe(400);
    const c = await post('/v1/workflows', wf);
    expect(c.status, c.text).toBe(201);
    const id = c.json.id;
    expect((await post('/v1/workflows', wf)).status).toBe(409);
    expect((await call('GET', '/v1/workflows')).json.workflows.find((w: any) => w.id === id)).toMatchObject({ name: 'W1', stepCount: 3, varNames: ['who'] });
    expect((await call('GET', `/v1/workflows/${id}`)).json.steps).toHaveLength(3);
    const p = await call('PATCH', `/v1/workflows/${id}`, { body: { description: 'd' } });
    expect(p.json).toMatchObject({ description: 'd', name: 'W1' });
    expect(p.json.steps).toHaveLength(3);
    const u = await call('PUT', `/v1/workflows/${id}`, { body: { name: 'W1b', steps: [{ type: 'reload' }] } });
    expect(u.status, u.text).toBe(200);
    expect(u.json).toMatchObject({ name: 'W1b' }); expect(u.json.vars).toBeUndefined();
    expect((await call('PATCH', `/v1/workflows/${id}`, { body: { steps: [{ type: 'click' }] } })).status).toBe(400);
    const v = await post('/v1/workflows/validate', { steps: [{ type: 'click' }, { type: 'loop', count: 1, steps: [{ type: 'bogus' }] }] });
    expect(v.json.ok).toBe(false);
    expect(v.json.errors.map((e: any) => e.path)).toEqual(['0', '1.0']);
    expect((await post('/v1/workflows/validate', { steps: [{ type: 'reload' }] })).json).toEqual({ ok: true, errors: [] });
    expect((await call('DELETE', `/v1/workflows/${id}`)).status).toBe(200);
    expect((await call('GET', `/v1/workflows/${id}`)).status).toBe(404);
  });
  it('persists encrypted', async () => {
    const { readFileSync } = await import('node:fs');
    await post('/v1/workflows', { name: 'persist-me-unique-name', steps: [{ type: 'reload' }] });
    await sleep(500);
    expect(readFileSync(join(dir, 'api-state.bin')).includes('persist-me-unique-name')).toBe(false);
  });
});

describe('async runs, history, screenshots', () => {
  it('runs a saved workflow on a running profile; history has redacted logs, outputs, screenshots; busy -> 409', async () => {
    const id = await mkRunning();
    const w = (await post('/v1/workflows', { ...wf, name: 'run-me' })).json;
    const s = await post('/v1/runs', { kind: 'workflow', workflowId: w.id, profileIds: [id], vars: { who: 'x' } });
    expect(s.status, s.text).toBe(202);
    const run = await waitRun(s.json.runs[0].id);
    expect(run).toMatchObject({ status: 'ok', kind: 'workflow', workflowId: w.id, profileId: id });
    expect(run.logs.map((l: any) => l.type)).toEqual(['navigate', 'extract', 'screenshot']);
    expect(run.outputs).toEqual({ title: 'hello' });
    expect(run.varNames).toEqual(expect.arrayContaining(['who', 'title']));
    expect(JSON.stringify(run)).not.toMatch(/SECRET/);
    expect(run.screenshots).toHaveLength(1);
    const shot = await call('GET', `/v1/runs/${run.id}/screenshots/0`);
    expect(shot.status).toBe(200);
    expect(shot.headers['content-type']).toBe('image/png');
    expect(shot.headers['x-content-type-options']).toBe('nosniff');
    expect(shot.raw.toString()).toBe('png-bytes');
    for (const bad of ['1', '-1', '..%2F..%2Fapi-state.bin', '0.png', 'abc']) expect((await call('GET', `/v1/runs/${run.id}/screenshots/${bad}`)).status, bad).toBe(404);
    // list + filters
    const list = await call('GET', `/v1/runs?profileId=${id}&status=ok`);
    expect(list.json.runs.some((r: any) => r.id === run.id)).toBe(true);
    expect(list.json.runs[0].logs).toBeUndefined();
    expect((await call('GET', '/v1/runs?status=bogus')).status).toBe(400);
    expect((await call('GET', `/v1/runs/${run.id}?logsFrom=2`)).json.logs).toHaveLength(1);
    // busy lock: a slow run holds the profile, second run is 409
    cdp.slowEval = 400;
    const slow = await post('/v1/runs', { kind: 'workflow', workflow: { steps: [{ type: 'extract', selector: 'p', saveAs: 'x' }] }, profileIds: [id] });
    expect(slow.status).toBe(202);
    await sleep(150);
    expect((await post('/v1/runs', { kind: 'workflow', workflow: { steps: [{ type: 'reload' }] }, profileIds: [id] })).status).toBe(409);
    cdp.slowEval = 0;
    await waitRun(slow.json.runs[0].id);
    await post(`/v1/profiles/${id}/stop`);
  }, 40000);

  it('refuses stopped profiles without autoStart (409) and auto-starts with it; stopAfter stops again', async () => {
    const id = await mk();
    const body = { kind: 'workflow', workflow: { steps: [{ type: 'wait', ms: 1 }] }, profileIds: [id] };
    expect((await post('/v1/runs', body)).status).toBe(409);
    const s = await post('/v1/runs', { ...body, autoStart: true, headless: true, stopAfter: true });
    expect(s.status, s.text).toBe(202);
    const run = await waitRun(s.json.runs[0].id);
    expect(run.status, JSON.stringify(run)).toBe('ok');
    expect(run.logs[0]).toMatchObject({ type: 'start' });
    for (let i = 0; i < 50 && launcher.status(id).running; i++) await sleep(100);
    expect(launcher.status(id).running).toBe(false);
  }, 40000);

  it('multi-profile batch: per-item results, concurrency cap, abort cancels queued items', async () => {
    const ids = [await mkRunning(), await mkRunning(), await mkRunning()];
    cdp.slowEval = 300;
    const s = await post('/v1/runs', { kind: 'workflow', workflow: { steps: [{ type: 'extract', selector: 'p', saveAs: 'x' }] }, profileIds: ids, concurrency: 1 });
    expect(s.status).toBe(202);
    expect(s.json.runs).toHaveLength(3);
    await sleep(100);
    const states = (await call('GET', `/v1/runs?batchId=${s.json.batchId}`)).json.runs.map((r: any) => r.status).sort();
    expect(states).toEqual(['queued', 'queued', 'running']);
    const ab = await post('/v1/runs/abort', { batchId: s.json.batchId });
    expect(ab.json.aborted).toBe(3);
    cdp.slowEval = 0;
    for (const r of s.json.runs) expect((await waitRun(r.id)).status).toBe('aborted');
    for (const id of ids) await post(`/v1/profiles/${id}/stop`);
    expect((await post('/v1/runs', { kind: 'workflow', workflow: { steps: [] }, profileIds: ['a', 'a'] })).status).toBe(400);
    expect((await post('/v1/runs', { kind: 'workflow', workflow: { steps: [] }, profileIds: ['ghost'] })).status).toBe(404);
  }, 40000);

  it('robot runs record progress; legacy blocking routes are recorded too; delete/clear/retention', async () => {
    const id = await mkRunning();
    const s = await post('/v1/runs', { kind: 'robot', robot: { sites: ['a.example', 'b.example'], dwellMs: { min: 0, max: 0 }, scroll: false }, profileIds: [id] });
    expect(s.status, s.text).toBe(202);
    const run = await waitRun(s.json.runs[0].id);
    expect(run.summary).toMatchObject({ visited: 2, ok: 2 });
    expect(run.results).toHaveLength(2);
    const legacy = await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'wait', ms: 1 }] } });
    expect(legacy.status).toBe(200);
    expect((await call('GET', `/v1/runs?profileId=${id}&limit=1`)).json.runs[0]).toMatchObject({ kind: 'workflow', source: 'api', status: 'ok' });
    expect((await call('DELETE', `/v1/runs/${run.id}`)).status).toBe(200);
    expect((await call('GET', `/v1/runs/${run.id}`)).status).toBe(404);
    expect((await call('GET', '/v1/runs/settings')).json).toMatchObject({ maxRuns: 200, maxDays: 30 });
    expect((await call('PATCH', '/v1/runs/settings', { body: { maxRuns: 3 } })).json.maxRuns).toBe(3);
    for (let i = 0; i < 5; i++) await post(`/v1/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'wait', ms: 1 }] } });
    expect((await call('GET', '/v1/runs?limit=100')).json.runs.length).toBeLessThanOrEqual(3);
    expect((await call('PATCH', '/v1/runs/settings', { body: { maxRuns: 0 } })).status).toBe(400);
    await call('PATCH', '/v1/runs/settings', { body: { maxRuns: 200 } });
    expect((await post('/v1/runs/clear')).json.ok).toBe(true);
    await post(`/v1/profiles/${id}/stop`);
  }, 40000);
});

describe('schedules: pause / resume / run now / saved workflows', () => {
  it('creates a schedule for a saved workflow, pauses, resumes, runs now and shows last run', async () => {
    const id = await mkRunning();
    const w = (await post('/v1/workflows', { name: 'sched-wf', steps: [{ type: 'wait', ms: 1 }] })).json;
    expect((await post('/v1/schedules', { schedule: { kind: 'interval', everyMs: 3_600_000 }, task: { type: 'workflow', profileId: id, workflowId: 'nope' } })).status).toBe(404);
    const c = await post('/v1/schedules', { name: 's', schedule: { kind: 'interval', everyMs: 3_600_000 }, task: { type: 'workflow', profileId: id, workflowId: w.id, autoStart: false } });
    expect(c.status, c.text).toBe(201);
    expect(c.json).toMatchObject({ enabled: true, workflowId: w.id, task: { type: 'workflow', profileId: id } });
    expect(c.json.nextRunAt).toBeGreaterThan(Date.now());
    expect((await call('DELETE', `/v1/workflows/${w.id}`)).status).toBe(409);
    const paused = await post(`/v1/schedules/${c.json.id}/pause`);
    expect(paused.json).toMatchObject({ enabled: false }); expect(paused.json.nextRunAt).toBeUndefined();
    expect((await post(`/v1/schedules/${c.json.id}/resume`)).json.enabled).toBe(true);
    expect((await post(`/v1/schedules/${c.json.id}/run`)).status).toBe(202);
    let last: any;
    for (let i = 0; i < 60 && !last; i++) { await sleep(100); last = (await call('GET', `/v1/schedules/${c.json.id}`)).json.lastRun; }
    expect(last).toMatchObject({ status: 'ok' });
    const run = (await call('GET', `/v1/runs?scheduleId=${c.json.id}`)).json.runs[0];
    expect(run).toMatchObject({ source: 'schedule', workflowName: 'sched-wf' });
    expect((await call('PATCH', `/v1/schedules/${c.json.id}`, { body: { name: 'renamed', enabled: false } })).json).toMatchObject({ name: 'renamed', enabled: false });
    expect((await post('/v1/schedules/ghost/pause')).status).toBe(404);
    expect((await call('DELETE', `/v1/schedules/${c.json.id}`)).status).toBe(200);
    await post(`/v1/profiles/${id}/stop`);
  }, 30000);
});

describe('sync control routes', () => {
  it('pause/resume/text/broadcast need a session; status carries members', async () => {
    for (const p of ['pause', 'resume', 'type']) expect((await post(`/v1/sync/${p}`)).status, p).toBe(409);
    expect((await post('/v1/sync/text', { profileId: 'x', text: 'a' })).status).toBe(409);
    expect((await post('/v1/sync/broadcast', { text: 'a' })).status).toBe(409);
    const m = await mkRunning(), f = await mkRunning();
    expect((await post('/v1/sync/start', { master: m, followers: [f] })).status).toBe(200);
    const st = (await call('GET', '/v1/sync')).json;
    expect(st).toMatchObject({ running: true, paused: false, master: m });
    expect(st.members.map((x: any) => x.role)).toEqual(['master', 'follower']);
    expect((await post('/v1/sync/pause')).json.paused).toBe(true);
    expect((await post('/v1/sync/resume')).json.paused).toBe(false);
    expect((await post('/v1/sync/text', { profileId: f, text: 'hello' })).json.members[1].hasText).toBe(true);
    expect(JSON.stringify((await call('GET', '/v1/sync')).json)).not.toContain('hello');
    expect((await post('/v1/sync/text', { profileId: 'stranger', text: 'a' })).status).toBe(404);
    expect((await post('/v1/sync/type', { humanize: false })).status).toBe(200);
    expect((await post('/v1/sync/broadcast', { text: 'all' })).status).toBe(200);
    expect((await post('/v1/sync/stop')).json.wasRunning).toBe(true);
    const r = (await call('GET', '/v1/runs?kind=sync')).json.runs[0];
    expect(r).toMatchObject({ kind: 'sync', status: 'ok' });
    const full = (await call('GET', `/v1/runs/${r.id}`)).json;
    expect(JSON.stringify(full)).not.toContain('hello');
    expect(existsSync(dir)).toBe(true);
    await post(`/v1/profiles/${m}/stop`); await post(`/v1/profiles/${f}/stop`);
  }, 40000);
});
