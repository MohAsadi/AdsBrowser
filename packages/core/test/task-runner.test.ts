import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seededRng } from '../src/automation/human.js';
import { SearchRateLimiter, TaskRunner, type TaskRunnerDeps } from '../src/automation/taskprompt/runner.js';
import { TaskExecError, type ExecEnv } from '../src/automation/taskprompt/exec.js';
import { WorkflowAbortedError } from '../src/automation/workflow.js';

const STEPS = [{ type: 'navigate', url: 'https://example.com/' }, { type: 'wait', ms: 1000 }];
const PLAN = [{ depth: 0, text: 'x' }];

interface Fake { deps: TaskRunnerDeps; started: string[]; stopped: string[]; running: Set<string>; execs: Array<{ id: string; at: number; env: ExecEnv }>; hist: string[]; maxPar: () => number; setExec(f: (id: string, env: ExecEnv) => Promise<void>): void }
function fake(proxyless: string[] = [], o: Partial<TaskRunnerDeps> = {}): Fake {
  const started: string[] = [], stopped: string[] = [], running = new Set<string>(), execs: Fake['execs'] = [], hist: string[] = [];
  let par = 0, max = 0;
  let body: (id: string, env: ExecEnv) => Promise<void> = async (_id, env) => { await env.sleep(2000); };
  const deps: TaskRunnerDeps = {
    profileInfo: (id) => ({ id, name: 'P-' + id, hasProxy: !proxyless.includes(id) }),
    isRunning: (id) => running.has(id),
    startProfile: async (id) => { started.push(id); running.add(id); },
    stopProfile: async (id) => { stopped.push(id); running.delete(id); },
    session: async (id, _s, _t, fn) => fn({ page: {} as any }),
    history: (id, m) => { hist.push(`${id}:start:${m}`); return { log: (x) => hist.push(`${id}:${x}`), finish: (s) => hist.push(`${id}:finish:${s}`) }; },
    rng: seededRng(7),
    executor: async (_p, _s, env) => {
      const id = [...running].find((r) => !execs.some((e) => e.id === r && e.env === env)) ?? 'x';
      void id; return { executed: 1 };
    },
    ...o,
  };
  const f: Fake = { deps, started, stopped, running, execs, hist, maxPar: () => max, setExec: (b) => { body = b; } };
  if (!o.executor) {
    deps.executor = async (_p, _s, env) => {
      const id = started[started.length - 1 - (started.length - execs.length - 1)] ?? 'x';
      const rec = { id, at: Date.now(), env }; execs.push(rec);
      par++; max = Math.max(max, par);
      try { await body(id, env); } finally { par--; }
      return { executed: 2 };
    };
  }
  return f;
}
const adv = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const run = (r: TaskRunner, ids: string[], options: any = {}) => r.create({ steps: STEPS as any, plan: PLAN, warnings: [], profileIds: ids, options: { startDelay: { minSec: 10, maxSec: 100 }, ...options } });

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

describe('staggering', () => {
  it('every profile gets its own random start offset inside the range; they do not start together', async () => {
    const f = fake(); const r = new TaskRunner(f.deps);
    const v = run(r, ['a', 'b', 'c', 'd', 'e', 'f'], { maxConcurrent: 10 });
    const offs = v.profiles.map((p) => (p.startAt! - 1_000_000) / 1000);
    expect(offs.every((o) => o >= 10 && o <= 100)).toBe(true);
    expect(new Set(offs.map((o) => Math.round(o))).size).toBeGreaterThan(4);
    expect(v.profiles.every((p) => p.status === 'waiting')).toBe(true);
    await adv(5000); expect(f.started).toHaveLength(0);           // nobody starts before the minimum offset
    await adv(100_000);
    expect(f.started.length).toBe(6);
    const times = f.execs.map((e) => e.at); expect(new Set(times).size).toBeGreaterThan(4);
    await r.close();
  });
  it('the run gap adds a random pause before a freed slot is taken', async () => {
    const f = fake(); const r = new TaskRunner(f.deps);
    run(r, ['a'], { startDelay: { minSec: 0, maxSec: 0 }, runGap: { minSec: 30, maxSec: 40 } });
    await adv(20_000); expect(f.started).toHaveLength(0);
    await adv(30_000); expect(f.started).toHaveLength(1);
    await r.close();
  });
});

describe('concurrency', () => {
  it('never runs more than maxConcurrent profiles at once and finishes everyone', async () => {
    const f = fake(); f.setExec(async (_id, env) => { await env.sleep(30_000); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a', 'b', 'c', 'd', 'e'], { maxConcurrent: 2, startDelay: { minSec: 0, maxSec: 5 } });
    await adv(10_000);
    expect(r.get(v.id).counts.running).toBeLessThanOrEqual(2);
    expect(r.get(v.id).counts.queued).toBeGreaterThan(0);
    await adv(300_000);
    expect(f.maxPar()).toBe(2);
    const fin = r.get(v.id);
    expect(fin.status).toBe('finished'); expect(fin.counts.done).toBe(5);
    expect(f.stopped.sort()).toEqual(['a', 'b', 'c', 'd', 'e']); // started by the run => stopped by the run
  });
  it('keeps browsers open with keepOpen, and never stops one it did not start', async () => {
    const f = fake(); const r = new TaskRunner(f.deps);
    f.running.add('pre');
    run(r, ['pre', 'b'], { startDelay: { minSec: 0, maxSec: 1 }, keepOpen: true });
    await adv(60_000);
    expect(f.stopped).toEqual([]);
    const g = fake(); g.running.add('pre'); const r2 = new TaskRunner(g.deps);
    run(r2, ['pre', 'b'], { startDelay: { minSec: 0, maxSec: 1 } });
    await adv(60_000);
    expect(g.stopped).toEqual(['b']);
  });
});

describe('proxy rules', () => {
  it('skips profiles without a proxy with a clear reason (never launched)', async () => {
    const f = fake(['np']); const r = new TaskRunner(f.deps);
    const v = run(r, ['np', 'ok'], { startDelay: { minSec: 0, maxSec: 1 } });
    const np = v.profiles.find((p) => p.profileId === 'np')!;
    expect(np.status).toBe('skipped'); expect(np.reason!.code).toBe('no_proxy'); expect(np.reason!.message).toMatch(/proxy/);
    await adv(60_000);
    expect(f.started).toEqual(['ok']);
  });
  it('allowNoProxy runs them and warns', async () => {
    const f = fake(['np']); const r = new TaskRunner(f.deps);
    const v = run(r, ['np'], { startDelay: { minSec: 0, maxSec: 1 }, allowNoProxy: true });
    expect(v.warnings.join(' ')).toMatch(/without a proxy/);
    await adv(60_000); expect(f.started).toEqual(['np']);
  });
  it('a launch failure (proxy / kill-switch / geo) fails that profile only; nothing runs on it', async () => {
    const f = fake(undefined as any, { startProfile: async (id) => { if (id === 'bad') throw new Error('launch failed: geo_lookup_failed'); } });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['bad'], { startDelay: { minSec: 0, maxSec: 1 } });
    await adv(60_000);
    const p = r.get(v.id).profiles[0]!;
    expect(p.status).toBe('failed'); expect(p.reason!.code).toBe('launch_failed'); expect(p.reason!.message).toMatch(/geo_lookup_failed/);
    expect(f.execs).toHaveLength(0);
  });
  it('the guard aborts the profile when the browser disappears mid-run (kill-switch) and nothing relaunches it', async () => {
    const f = fake(); const r = new TaskRunner(f.deps);
    f.setExec(async (id, env) => { await env.sleep(2000); f.running.delete(id); env.guard!(); });
    const v = run(r, ['a'], { startDelay: { minSec: 0, maxSec: 1 } });
    await adv(60_000);
    const p = r.get(v.id).profiles[0]!;
    expect(p.status).toBe('failed'); expect(p.reason!.code).toBe('profile_lost');
    expect(f.started).toEqual(['a']);
  });
});

describe('controls', () => {
  it('abort-all stops waiting, queued and running profiles', async () => {
    const f = fake(); f.setExec(async (_i, env) => { await env.sleep(600_000); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a', 'b', 'c', 'd'], { maxConcurrent: 1, startDelay: { minSec: 0, maxSec: 20 } });
    await adv(30_000);
    r.abort(v.id); await adv(1000);
    const fin = r.get(v.id);
    expect(fin.status).toBe('aborted');
    expect(fin.profiles.every((p) => p.status === 'aborted')).toBe(true);
    expect(f.stopped.length).toBe(f.started.length);
  });
  it('abort-one leaves the others running', async () => {
    const f = fake(); f.setExec(async (_i, env) => { await env.sleep(100_000); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a', 'b'], { maxConcurrent: 2, startDelay: { minSec: 0, maxSec: 1 } });
    await adv(10_000);
    r.abortProfile(v.id, 'a'); await adv(1000);
    const s = r.get(v.id).profiles;
    expect(s.find((p) => p.profileId === 'a')!.status).toBe('aborted');
    expect(s.find((p) => p.profileId === 'b')!.status).toBe('running');
    await adv(200_000);
    expect(r.get(v.id).profiles.find((p) => p.profileId === 'b')!.status).toBe('done');
  });
  it('pause holds the profile between actions and resume continues; paused time does not count toward the cap', async () => {
    const f = fake(); const marks: number[] = [];
    f.setExec(async (_i, env) => { await env.sleep(10_000); marks.push(Date.now()); await env.sleep(10_000); marks.push(Date.now()); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a'], { startDelay: { minSec: 0, maxSec: 1 }, timeCapMin: 1 });
    await adv(6000);
    r.pause(v.id); await adv(1500);
    expect(r.get(v.id).status).toBe('paused'); expect(r.get(v.id).profiles[0]!.status).toBe('paused');
    await adv(600_000);
    expect(marks).toHaveLength(0);
    r.resume(v.id); await adv(60_000);
    expect(r.get(v.id).profiles[0]!.status).toBe('done');
  });
  it('the hard time cap fails a profile that runs too long', async () => {
    const f = fake(); f.setExec(async (_i, env) => { for (let i = 0; i < 1000; i++) await env.sleep(5000); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a'], { startDelay: { minSec: 0, maxSec: 1 }, timeCapMin: 2 });
    await adv(400_000);
    const p = r.get(v.id).profiles[0]!;
    expect(p.status).toBe('failed'); expect(p.reason!.code).toBe('time_cap');
  });
  it('refuses a profile that is already part of an active run, and reports unknown profiles as skipped', async () => {
    const f = fake(); const r = new TaskRunner(f.deps);
    run(r, ['a']);
    expect(() => run(r, ['a'])).toThrow(/already part/);
    const f2 = fake(); f2.deps.profileInfo = () => undefined;
    expect(run(new TaskRunner(f2.deps), ['zz']).profiles[0]!.reason!.code).toBe('no_profile');
    await r.close();
  });
});

describe('CAPTCHA / consent / block: needs_human', () => {
  it('pauses as needs_human, notifies, sends nothing, resumes only on the human, and an abort works while waiting', async () => {
    const notes: any[] = [];
    const f = fake(undefined as any, { onNeedsHuman: (e) => notes.push(e) });
    let after = 0;
    f.setExec(async (_i, env) => { await env.onBlocked({ kind: 'captcha', reason: 'Google "unusual traffic" page', url: 'https://www.google.com/sorry/index' }); after = Date.now(); await env.sleep(1000); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a', 'b'], { maxConcurrent: 2, startDelay: { minSec: 0, maxSec: 1 } });
    await adv(10_000);
    const s = r.get(v.id).profiles;
    expect(s.every((p) => p.status === 'needs_human')).toBe(true);
    expect(s[0]!.needsHuman).toMatchObject({ kind: 'captcha', url: 'https://www.google.com/sorry/index' });
    expect(notes).toHaveLength(2);
    await adv(3_600_000);                                   // an hour later: still waiting, never self-resolves
    expect(r.get(v.id).counts.needs_human).toBe(2); expect(after).toBe(0);
    r.resumeProfile(v.id, 'a'); await adv(5000);
    expect(r.get(v.id).profiles.find((p) => p.profileId === 'a')!.status).toBe('done');
    expect(r.get(v.id).profiles.find((p) => p.profileId === 'b')!.status).toBe('needs_human');
    r.abortProfile(v.id, 'b'); await adv(1000);
    expect(r.get(v.id).profiles.find((p) => p.profileId === 'b')!.status).toBe('aborted');
    expect(r.get(v.id).status).toBe('finished');
  });
  it('time waiting for a human does not count toward the time cap', async () => {
    const f = fake(); f.setExec(async (_i, env) => { await env.sleep(30_000); await env.onBlocked({ kind: 'consent', reason: 'x', url: 'u' }); await env.sleep(30_000); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a'], { startDelay: { minSec: 0, maxSec: 1 }, timeCapMin: 2 });
    await adv(40_000); await adv(3_000_000);
    r.resumeProfile(v.id, 'a'); await adv(60_000);
    expect(r.get(v.id).profiles[0]!.status).toBe('done');
  });
});

describe('search rate limit (global, across profiles)', () => {
  it('allows perMinute searches per 60 s window and delays the rest', async () => {
    const times: number[] = [];
    const lim = new SearchRateLimiter(6, Date.now, (ms, s) => new Promise((res, rej) => { const t = setTimeout(res, ms); s?.addEventListener('abort', () => { clearTimeout(t); rej(new WorkflowAbortedError()); }); }), seededRng(1));
    const ac = new AbortController();
    const ps = Array.from({ length: 8 }, async () => { await lim.acquire(ac.signal); times.push(Date.now()); });
    await adv(1000);
    expect(times).toHaveLength(6);
    await adv(61_000);
    expect(times).toHaveLength(8);
    expect(times[6]! - times[0]!).toBeGreaterThanOrEqual(60_000);
    await Promise.all(ps);
  });
  it('is shared by all profiles of the runner (executor env goes through it)', async () => {
    const f = fake(undefined as any, { searchPerMinute: 2 });
    f.setExec(async (_i, env) => { await env.rateLimit!.acquire('google'); });
    const r = new TaskRunner(f.deps);
    const v = run(r, ['a', 'b', 'c'], { maxConcurrent: 3, startDelay: { minSec: 0, maxSec: 1 } });
    await adv(5000);
    expect(r.get(v.id).counts.done).toBe(2);
    await adv(70_000);
    expect(r.get(v.id).counts.done).toBe(3);
  });
});

describe('history and audit carry no secrets', () => {
  it('records start / finish only through the history hook', async () => {
    const audits: any[] = [];
    const f = fake(undefined as any, { audit: (e, d) => audits.push([e, d]) });
    const r = new TaskRunner(f.deps);
    run(r, ['a'], { startDelay: { minSec: 0, maxSec: 1 } });
    await adv(60_000);
    expect(f.hist.some((h) => h.includes('finish:ok'))).toBe(true);
    expect(JSON.stringify(audits)).not.toMatch(/example\.com|prompt/);
    expect(audits[0]![0]).toBe('task.run');
  });
});
