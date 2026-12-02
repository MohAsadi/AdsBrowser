import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiState, type StoredRun } from '../src/api/state.js';
import { RunManager, GLOBAL_CAP, type RunDeps, type RunSpec } from '../src/api/runs.js';
import type { WorkflowResult } from '../src/automation/workflow.js';

function deferred<T = void>() { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; }
const ok = (): WorkflowResult => ({ ok: true, aborted: false, vars: { a: 'SECRET-VALUE', token: 'x' }, logs: [], durationMs: 1, outputs: ['a', 'token'] });
const tick = () => new Promise((r) => setTimeout(r, 5));

function setup(o: { busy?: Set<string> } = {}) {
  const state = new ApiState();
  const gates = new Map<string, ReturnType<typeof deferred<WorkflowResult>>>();
  const started: string[] = [];
  let running = 0, maxRunning = 0;
  const deps: RunDeps = {
    state,
    execWorkflow: async (id, _input, signal) => {
      started.push(id); running++; maxRunning = Math.max(maxRunning, running);
      const g = deferred<WorkflowResult>(); gates.set(id, g);
      signal.addEventListener('abort', () => g.resolve({ ...ok(), ok: false, aborted: true, error: 'Workflow aborted' }), { once: true });
      try { return await g.promise; } finally { running--; }
    },
    execRobot: async () => ({ visited: 1, ok: 1, failed: 0, results: [{ site: 'https://a.example/x?token=1', ok: true, scrolls: 0, dwellMs: 0, blocked: 0 }], aborted: false }),
    profileName: (id) => 'name-' + id,
    isRunning: () => true,
    busyKind: (id) => (o.busy?.has(id) ? 'workflow' : undefined),
    startProfile: async () => undefined, stopProfile: async () => undefined, removeShots: () => undefined,
  };
  const mgr = new RunManager(deps);
  const spec = (id: string): RunSpec => ({ kind: 'workflow', profileId: id, source: 'api', autoStart: false, workflow: { input: { workflow: { steps: [] } } } });
  return { state, mgr, gates, started, spec, maxRunning: () => maxRunning };
}

describe('RunManager queue', () => {
  it('global cap + round-robin: a second batch is not starved by a big first one', async () => {
    const { mgr, gates, started, spec } = setup();
    const a = Array.from({ length: GLOBAL_CAP + 2 }, (_, i) => 'A' + i);
    const b = ['B0', 'B1'];
    mgr.enqueue(a.map(spec), 10);
    mgr.enqueue(b.map(spec), 10);
    await tick();
    expect(started).toEqual(a.slice(0, GLOBAL_CAP)); // cap reached: B waits
    gates.get('A0')!.resolve(ok()); await tick();
    expect(started[GLOBAL_CAP]).toBe('B0');          // B (0 running) is served before A's remaining items
    gates.get('A1')!.resolve(ok()); await tick();
    expect(started[GLOBAL_CAP + 1]).toBe('B1');
    for (let i = 0; i < 20; i++) { await tick(); for (const g of gates.values()) g.resolve(ok()); }
    await mgr.whenIdle();
    expect(started).toHaveLength(GLOBAL_CAP + 4);
  });

  it('per-batch concurrency limit; never more than the global cap', async () => {
    const { mgr, gates, spec, maxRunning } = setup();
    const { runs } = mgr.enqueue(['p0', 'p1', 'p2', 'p3', 'p4'].map(spec), 2);
    await tick();
    expect(runs.filter((r) => r.status === 'running')).toHaveLength(2);
    for (let i = 0; i < 5; i++) { await tick(); for (const g of gates.values()) g.resolve(ok()); }
    await mgr.whenIdle();
    expect(maxRunning()).toBe(2);
    expect(mgr.list({ limit: 10 }).every((r) => r.status === 'ok')).toBe(true);
    const { mgr: m2, gates: g2, spec: s2, maxRunning: mr2 } = setup();
    m2.enqueue(Array.from({ length: 30 }, (_, i) => s2('x' + i)), 10);
    for (let i = 0; i < 40; i++) { await tick(); for (const g of g2.values()) g.resolve(ok()); }
    await m2.whenIdle();
    expect(mr2()).toBeLessThanOrEqual(GLOBAL_CAP);
  });

  it('a busy profile becomes a per-item 409 (not a batch failure); abort cancels queued items', async () => {
    const { mgr, gates, spec } = setup({ busy: new Set(['busy1']) });
    const { runs, batchId } = mgr.enqueue(['busy1', 'f1', 'f2'].map(spec), 1);
    expect(runs[0]).toMatchObject({ status: 'error', errorCode: 409 });
    expect(runs[0]!.error).toMatch(/busy/);
    await tick();
    expect(runs[1]!.status).toBe('running'); expect(runs[2]!.status).toBe('queued');
    expect(mgr.abortBatch(batchId)).toBe(2);
    await tick();
    expect(runs[2]).toMatchObject({ status: 'aborted' });
    expect(runs[1]!.status).toBe('aborted');
    expect(gates.size).toBe(1); // the queued one never started
    await mgr.whenIdle();
  });

  it('records no secrets: outputs skip secret-looking names; robot result URLs lose their query', async () => {
    const { mgr, gates, spec, state } = setup();
    const { runs } = mgr.enqueue([spec('p')], 1);
    await tick(); gates.get('p')!.resolve(ok()); await mgr.whenIdle();
    const r = mgr.get(runs[0]!.id)!;
    expect(r.varNames).toEqual(['a', 'token']);
    expect(r.outputs).toEqual({ a: 'SECRET-VALUE' }); // live result, in memory only
    expect(JSON.stringify(state.serializeRuns())).not.toContain('SECRET-VALUE');
    expect(JSON.stringify(r.varNames)).not.toContain('SECRET-VALUE');
    const rr = await mgr.runNow({ kind: 'robot', profileId: 'p', source: 'api', robot: { sites: ['a.example'] } });
    expect(JSON.stringify(rr.run.results)).not.toContain('token=1');
  });

  it('log cap and persisted-run shape', async () => {
    const { mgr, state } = setup();
    const m = mgr.manual('sync', { profileId: 'p', source: 'api' });
    for (let i = 0; i < 400; i++) m.log('x' + i);
    m.finish('ok');
    expect(m.run.logs).toHaveLength(300);
    expect(m.run.logsTruncated).toBe(true);
    expect(state.runs.get(m.run.id)!.status).toBe('ok');
  });
});

describe('persistence + retention', () => {
  it('workflows, runs and a paused schedule survive a restart; runs left running come back interrupted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abx-runs-'));
    try {
      const a = new ApiState({ dir, password: 'pw' });
      a.workflows.set('w1', { id: 'w1', name: 'W', steps: [{ type: 'reload' }], createdAt: 1, updatedAt: 2 });
      a.schedules.set('s1', { id: 's1', schedule: { kind: 'interval', everyMs: 60000 }, task: { type: 'stop', profileId: 'p' }, createdAt: 1, enabled: false });
      const mk = (id: string, status: StoredRun['status']): StoredRun => ({ id, kind: 'workflow', source: 'api', status, createdAt: 10, logs: [], screenshots: [] });
      a.runs.set('r1', mk('r1', 'ok')); a.runs.set('r2', mk('r2', 'running')); a.runs.set('r3', mk('r3', 'queued'));
      a.settings.runMaxRuns = 7;
      a.touch(); a.flush();
      const b = new ApiState({ dir, password: 'pw' });
      expect(b.workflows.get('w1')).toMatchObject({ name: 'W', steps: [{ type: 'reload' }] });
      expect(b.schedules.get('s1')!.enabled).toBe(false);
      expect(b.runs.get('r1')!.status).toBe('ok');
      for (const id of ['r2', 'r3']) expect(b.runs.get(id)).toMatchObject({ status: 'error', error: expect.stringMatching(/Interrupted/) });
      expect(b.settings.runMaxRuns).toBe(7);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('retention by count and by age; active runs are never pruned', () => {
    const s = new ApiState();
    const day = 86_400_000, now = 100 * day;
    const mk = (id: string, status: StoredRun['status'], at: number): StoredRun => ({ id, kind: 'workflow', source: 'api', status, createdAt: at, finishedAt: at, logs: [], screenshots: [], ...(id === 'old' ? { shotRoot: 'abc' } : {}) });
    s.runs.set('old', mk('old', 'ok', now - 40 * day));
    s.runs.set('active-old', mk('active-old', 'running', now - 40 * day));
    s.runs.set('new1', mk('new1', 'ok', now - 1 * day));
    const removed = s.pruneRuns(now);
    expect(removed.map((r) => r.id)).toEqual(['old']);
    expect(removed[0]!.shotRoot).toBe('abc');
    expect([...s.runs.keys()]).toEqual(['active-old', 'new1']);
    s.settings.runMaxDays = 0; s.settings.runMaxRuns = 2;
    s.runs.set('new2', mk('new2', 'ok', now));
    s.pruneRuns(now);
    expect([...s.runs.keys()]).toEqual(['active-old', 'new2']); // oldest finished goes first, the active one stays
    s.settings.runMaxRuns = 200;
    s.runs.set('ancient', mk('ancient', 'ok', 1));
    expect(s.pruneRuns(now)).toHaveLength(0); // maxDays 0 = no age limit
  });
});
