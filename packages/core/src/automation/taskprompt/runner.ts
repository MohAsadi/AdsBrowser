/**
 * Task runner: runs ONE plan on N profiles, STAGGERED (never in lock-step) and through each profile's OWN proxy.
 *
 *  - per-profile random start offset (default 20-180 s), max concurrent sessions (default 3), optional gap between runs
 *  - a profile WITHOUT a proxy is skipped unless allowNoProxy; a profile whose proxy/kill-switch fails is aborted and never
 *    continues or relaunches (the launcher is fail-closed: it refuses to start, and the kill-switch stops the browser)
 *  - states: queued / waiting / running / paused / needs_human / done / failed / skipped / aborted
 *  - CAPTCHA / consent / block page => the profile PAUSES as "needs_human" and nothing is sent to the page until a person resumes it.
 *    The runner NEVER solves, bypasses or clicks CAPTCHAs (deliberate rule).
 *  - a global limit of search-engine queries per minute across ALL profiles and runs (default 6/min)
 *  - hard time cap per profile; history without secrets (no typed text, no URL queries)
 * Every browser-facing dependency is injected, so it is tested with a fake launcher, fake clock and fake executor.
 */
import { randomUUID } from 'node:crypto';
import type { CdpTransport } from '../cdp.js';
import { seededRng, type Rng } from '../human.js';
import { hashSeed, personaFromSeed, between, type Pace } from '../humanize/index.js';
import { WorkflowAbortedError, type StepLog, type TabHost } from '../workflow.js';
import type { BlockInfo } from './detect.js';
import { expandedCount, runTaskPlan, TaskExecError, type ExecEnv } from './exec.js';
import type { PlanLine, TaskStepNode } from './parse.js';

export type ProfileStatus = 'queued' | 'waiting' | 'running' | 'paused' | 'needs_human' | 'done' | 'failed' | 'skipped' | 'aborted';
export const TERMINAL: ReadonlySet<ProfileStatus> = new Set(['done', 'failed', 'skipped', 'aborted']);

export interface TaskOptions {
  maxConcurrent: number;
  startDelay: { minSec: number; maxSec: number };
  /** Extra random pause (seconds) before a profile takes a freed slot. */
  runGap: { minSec: number; maxSec: number };
  actionPace: Pace;
  typoRate: number;
  allowNoProxy: boolean;
  headless: boolean;
  /** Leave browsers this run started open when done (default false: stop them). */
  keepOpen: boolean;
  /** Hard cap per profile, minutes (time spent waiting for a human is not counted). */
  timeCapMin: number;
  screenshots: boolean;
}
export const DEFAULT_OPTIONS: TaskOptions = {
  maxConcurrent: 3, startDelay: { minSec: 20, maxSec: 180 }, runGap: { minSec: 0, maxSec: 0 }, actionPace: 'normal', typoRate: 0.012,
  allowNoProxy: false, headless: false, keepOpen: false, timeCapMin: 20, screenshots: false,
};

export interface ProfileInfo { id: string; name: string; hasProxy: boolean; trashed?: boolean; exitIp?: string }

export interface HistoryHandle { log(message: string, status?: 'ok' | 'error' | 'skipped'): void; finish(status: 'ok' | 'error' | 'aborted', error?: string, summary?: Record<string, unknown>): void }

export interface TaskSession { page: CdpTransport; tabs?: TabHost; /** Take one screenshot (only called when the run asked for screenshots). */ screenshot?(): Promise<void> }

export interface TaskRunnerDeps {
  profileInfo(id: string): ProfileInfo | undefined;
  isRunning(id: string): boolean;
  /** Another automation holds this profile (workflow, sync, ...). */
  busy?(id: string): string | undefined;
  /** Launch through the normal launcher (proxy, kill-switch, geo-sync apply). Throws on any failure. */
  startProfile(id: string, headless: boolean): Promise<void>;
  stopProfile(id: string): Promise<void>;
  /** Take the profile lease + a CDP page for the duration of fn. `timeoutMs` is a last-resort cap. */
  session<T>(id: string, signal: AbortSignal, timeoutMs: number, fn: (s: TaskSession) => Promise<T>): Promise<T>;
  history?(profileId: string, message: string): HistoryHandle | undefined;
  audit?(event: string, data: Record<string, unknown>): void;
  /** Runner-level options. */
  allowLocal?: boolean;
  searchPerMinute?: number;
  maxGlobalSessions?: number;
  /** Test hooks. */
  now?(): number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  rng?: Rng;
  executor?: (page: CdpTransport, steps: readonly TaskStepNode[], env: ExecEnv) => Promise<{ executed: number }>;
  onNeedsHuman?(e: { runId: string; profileId: string; name: string; kind: string; reason: string }): void;
}

export interface NeedsHuman { kind: string; reason: string; url: string; at: number }
export interface ProfileState {
  profileId: string; name: string; status: ProfileStatus;
  /** skip / failure explanation: machine code + message */
  reason?: { code: string; message: string };
  proxy: boolean; exitIp?: string;
  startAt?: number; startedAt?: number; finishedAt?: number;
  currentStep?: string; stepIndex: number; stepTotal: number;
  /** Epoch ms when the next action is expected (a pause between two actions). */
  nextActionAt?: number;
  needsHuman?: NeedsHuman;
}
export interface RunView {
  id: string; createdAt: number; startedAt: number; finishedAt?: number;
  status: 'active' | 'paused' | 'finished' | 'aborted';
  options: TaskOptions; plan: PlanLine[]; warnings: string[]; stepCount: number;
  profiles: ProfileState[]; counts: Record<ProfileStatus, number>;
}

class Semaphore {
  private waiting: Array<() => void> = [];
  private used = 0;
  constructor(public limit: number) {}
  acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new WorkflowAbortedError());
    if (this.used < this.limit) { this.used++; return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const go = () => { signal.removeEventListener('abort', onAbort); this.used++; resolve(); };
      const onAbort = () => { this.waiting = this.waiting.filter((w) => w !== go); reject(new WorkflowAbortedError()); };
      this.waiting.push(go);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  release() { this.used--; const n = this.waiting.shift(); if (n) n(); }
}

/** Sliding-window limiter for search-engine queries across all profiles and runs. */
export class SearchRateLimiter {
  private stamps: number[] = [];
  constructor(readonly perMinute: number, private now: () => number, private sleep: (ms: number, s?: AbortSignal) => Promise<void>, private rng: Rng) {}
  async acquire(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted) throw new WorkflowAbortedError();
      const t = this.now();
      this.stamps = this.stamps.filter((s) => t - s < 60_000);
      if (this.stamps.length < this.perMinute) { this.stamps.push(t); return; }
      await this.sleep(Math.max(50, this.stamps[0]! + 60_000 - t) + Math.round(between(this.rng, 100, 1500)), signal);
    }
  }
}

interface Ctl { ac: AbortController; paused: boolean; gate: Array<() => void>; human?: Array<() => void>; pausedSince?: number; pausedMs: number; startedAt: number }
interface PRun { st: ProfileState; ctl: Ctl; done: Promise<void>; stepLabelAt?: number }
interface Run { id: string; opts: TaskOptions; steps: TaskStepNode[]; plan: PlanLine[]; warnings: string[]; stepTotal: number; profiles: Map<string, PRun>; ac: AbortController; sem: Semaphore; createdAt: number; startedAt: number; finishedAt?: number; paused: boolean; aborted: boolean }

export class TaskError extends Error { constructor(readonly status: number, msg: string) { super(msg); } }

const MAX_ACTIVE_RUNS = 5, KEEP_RUNS = 30;
const clipMsg = (s: string) => s.replace(/\s+/g, ' ').slice(0, 200);

export class TaskRunner {
  private runs = new Map<string, Run>();
  private readonly now: () => number;
  private readonly sleep: (ms: number, s?: AbortSignal) => Promise<void>;
  private readonly rng: Rng;
  readonly limiter: SearchRateLimiter;
  private readonly global: Semaphore;

  constructor(private readonly d: TaskRunnerDeps) {
    this.now = d.now ?? Date.now;
    this.sleep = d.sleep ?? realSleep;
    this.rng = d.rng ?? Math.random;
    this.limiter = new SearchRateLimiter(Math.max(1, d.searchPerMinute ?? 6), this.now, this.sleep, this.rng);
    this.global = new Semaphore(Math.max(1, d.maxGlobalSessions ?? 10));
  }

  // ------------------------------------------------------------------ create
  create(spec: { steps: TaskStepNode[]; plan: PlanLine[]; warnings: string[]; profileIds: string[]; options?: Partial<TaskOptions> }): RunView {
    const active = [...this.runs.values()].filter((r) => !r.finishedAt);
    if (active.length >= MAX_ACTIVE_RUNS) throw new TaskError(429, `Too many task runs are active (max ${MAX_ACTIVE_RUNS})`);
    const busyIds = new Set(active.flatMap((r) => [...r.profiles.values()].filter((p) => !TERMINAL.has(p.st.status)).map((p) => p.st.profileId)));
    for (const id of spec.profileIds) if (busyIds.has(id)) throw new TaskError(409, 'A profile is already part of an active task run');
    const opts: TaskOptions = { ...DEFAULT_OPTIONS, ...spec.options, startDelay: { ...DEFAULT_OPTIONS.startDelay, ...spec.options?.startDelay }, runGap: { ...DEFAULT_OPTIONS.runGap, ...spec.options?.runGap } };
    const run: Run = {
      id: randomUUID(), opts, steps: spec.steps, plan: spec.plan, warnings: [...spec.warnings], stepTotal: expandedCount(spec.steps), profiles: new Map(),
      ac: new AbortController(), sem: new Semaphore(opts.maxConcurrent), createdAt: this.now(), startedAt: this.now(), paused: false, aborted: false,
    };
    const noProxy: string[] = [];
    for (const id of spec.profileIds) {
      const info = this.d.profileInfo(id);
      const st: ProfileState = { profileId: id, name: info?.name ?? id, status: 'queued', proxy: info?.hasProxy === true, ...(info?.exitIp ? { exitIp: info.exitIp } : {}), stepIndex: 0, stepTotal: run.stepTotal };
      const ctl: Ctl = { ac: new AbortController(), paused: false, gate: [], pausedMs: 0, startedAt: 0 };
      const pr: PRun = { st, ctl, done: Promise.resolve() };
      run.profiles.set(id, pr);
      const skip = (code: string, message: string) => { st.status = 'skipped'; st.reason = { code, message }; st.finishedAt = this.now(); };
      if (!info) skip('no_profile', 'The profile does not exist');
      else if (info.trashed) skip('trashed', 'The profile is in the trash');
      else if (!info.hasProxy && !opts.allowNoProxy) skip('no_proxy', 'The profile has no proxy; it was skipped so that it never runs on your real IP (enable "allow profiles without proxy" to override)');
      else if (this.d.busy?.(id)) skip('busy', `The profile is busy (${this.d.busy(id)})`);
      else if (!info.hasProxy) noProxy.push(info.name);
    }
    if (noProxy.length) run.warnings.push(`${noProxy.length} profile(s) without a proxy will run on this computer's own connection: ${noProxy.slice(0, 5).join(', ')}${noProxy.length > 5 ? ', ...' : ''}`);
    this.runs.set(run.id, run);
    this.trim();
    // staggered start offsets: independent random draws, so the profiles never move in lock-step
    const lo = Math.max(0, opts.startDelay.minSec), hi = Math.max(lo, opts.startDelay.maxSec);
    for (const pr of run.profiles.values()) {
      if (pr.st.status === 'skipped') continue;
      pr.st.status = 'waiting';
      pr.st.startAt = this.now() + Math.round(between(this.rng, lo, hi) * 1000);
      pr.done = this.runProfile(run, pr).catch((e) => { this.fail(pr, 'internal', e); });
    }
    this.d.audit?.('task.run', { runId: run.id, profiles: spec.profileIds.length, steps: run.stepTotal, maxConcurrent: opts.maxConcurrent, pace: opts.actionPace, allowNoProxy: opts.allowNoProxy });
    void this.settleRun(run);
    return this.view(run);
  }

  // ------------------------------------------------------------------ per profile
  private async runProfile(run: Run, pr: PRun): Promise<void> {
    const { st, ctl } = pr;
    const id = st.profileId;
    let slot = false, globalSlot = false;
    let startedByUs = false;
    let hist: HistoryHandle | undefined;
    const sig = ctl.ac.signal;
    try {
      // 1. wait for the start offset (state "waiting"), then for a free slot (state "queued")
      await this.sleep(Math.max(0, st.startAt! - this.now()), sig);
      st.status = 'queued';
      await this.gate(run, pr);
      await run.sem.acquire(sig); slot = true;
      await this.global.acquire(sig); globalSlot = true;
      const gap = between(this.rng, run.opts.runGap.minSec, Math.max(run.opts.runGap.minSec, run.opts.runGap.maxSec));
      if (gap > 0) await this.sleep(gap * 1000, sig);
      await this.gate(run, pr);
      if (sig.aborted) throw new WorkflowAbortedError();

      // 2. launch through the normal launcher (proxy / kill-switch / geo-sync live there). Any failure = this profile fails; never retried.
      st.status = 'running'; st.startedAt = this.now(); ctl.startedAt = this.now(); st.currentStep = 'starting the browser';
      hist = this.d.history?.(id, `task: ${run.stepTotal} steps`);
      if (!this.d.isRunning(id)) {
        try { await this.d.startProfile(id, run.opts.headless); startedByUs = true; }
        catch (e) { return this.fail(pr, 'launch_failed', e, 'Could not start the browser (the proxy / kill-switch / geo check refused or failed): ' + clipMsg((e as Error)?.message ?? '')); }
        if (!this.d.isRunning(id)) return this.fail(pr, 'launch_failed', new Error('stopped right after start'), 'The browser stopped right after it was started');
      }
      if (sig.aborted) throw new WorkflowAbortedError();

      // 3. run the plan with the humanized executor
      const seed = hashSeed(id);
      const persona = personaFromSeed(seed, { pace: run.opts.actionPace, typoRate: run.opts.typoRate });
      const rng = seededRng(seed ^ hashSeed(run.id));
      const sleepP = async (ms: number) => {
        let left = Math.max(1, ms);
        if (left >= 500) st.nextActionAt = this.now() + left;
        try {
          while (left > 0) {
            const chunk = Math.min(left, 500);
            await this.sleep(chunk, sig);
            left -= chunk;
            await check();
          }
        } finally { delete st.nextActionAt; }
      };
      const check = async () => {
        if (sig.aborted) throw new WorkflowAbortedError();
        await this.gate(run, pr);
        if (sig.aborted) throw new WorkflowAbortedError();
        if (this.now() - ctl.startedAt - ctl.pausedMs > run.opts.timeCapMin * 60_000) throw new TaskExecError(`The ${run.opts.timeCapMin}-minute time limit for this profile was reached`, 'time_cap');
      };
      const exec = this.d.executor ?? runTaskPlan;
      const result = await this.d.session(id, sig, run.opts.timeCapMin * 60_000 * 3 + 600_000, async (s) => {
        const env: ExecEnv = {
          rng, sleep: sleepP, now: this.now, check, persona, allowLocal: this.d.allowLocal === true, ...(s.tabs ? { tabs: s.tabs } : {}),
          rateLimit: { acquire: async (engine) => { const prev = st.currentStep; st.currentStep = 'waiting for the search rate limit'; try { await this.limiter.acquire(sig); } finally { st.currentStep = prev; } void engine; } },
          guard: () => { if (!this.d.isRunning(id)) throw new TaskExecError('The browser stopped (proxy kill-switch or it was closed). The task was aborted for this profile and will not continue on another connection.', 'profile_lost'); },
          onBlocked: (info) => this.needsHuman(run, pr, info),
          onStep: (p) => { st.stepIndex = p.index; st.stepTotal = p.total; st.currentStep = p.label; },
          onLog: (l: StepLog) => { hist?.log(`${l.type}: ${l.message ?? ''}`.slice(0, 200), l.status === 'error' ? 'error' : 'ok'); },
        };
        const r = await exec(s.page, run.steps, env);
        if (run.opts.screenshots && s.screenshot) await s.screenshot().catch(() => undefined);
        return r;
      });
      st.status = 'done'; st.currentStep = undefined; st.finishedAt = this.now(); st.stepIndex = Math.max(st.stepIndex, result.executed);
      hist?.finish('ok', undefined, { steps: result.executed });
      hist = undefined;
    } catch (e) {
      if (sig.aborted || e instanceof WorkflowAbortedError) {
        st.status = 'aborted'; st.finishedAt = this.now(); st.currentStep = undefined; delete st.nextActionAt; delete st.needsHuman;
        hist?.finish('aborted'); hist = undefined;
      } else {
        const code = e instanceof TaskExecError ? e.code : 'step_failed';
        this.fail(pr, code, e);
        hist?.finish('error', st.reason?.message); hist = undefined;
      }
    } finally {
      if (slot) run.sem.release();
      if (globalSlot) this.global.release();
      if (startedByUs && !run.opts.keepOpen) { try { await this.d.stopProfile(id); } catch { /* best effort */ } }
      if (hist) hist.finish(st.status === 'done' ? 'ok' : 'error', st.reason?.message);
      delete st.nextActionAt;
    }
  }

  private fail(pr: PRun, code: string, e: unknown, message?: string) {
    const st = pr.st;
    if (TERMINAL.has(st.status) && st.status !== 'running') return;
    st.status = 'failed'; st.finishedAt = this.now(); delete st.nextActionAt; delete st.needsHuman;
    st.reason = { code, message: clipMsg(message ?? ((e as Error)?.message || 'failed')) };
  }

  /** Gate: waits while the profile / the run is paused. */
  private async gate(run: Run, pr: PRun): Promise<void> {
    while ((pr.ctl.paused || run.paused) && !pr.ctl.ac.signal.aborted) {
      if (pr.st.status === 'running') pr.st.status = 'paused';
      pr.ctl.pausedSince ??= this.now();
      await new Promise<void>((res) => pr.ctl.gate.push(res));
    }
    if (pr.ctl.pausedSince !== undefined) { pr.ctl.pausedMs += this.now() - pr.ctl.pausedSince; pr.ctl.pausedSince = undefined; }
    if (pr.st.status === 'paused') pr.st.status = 'running';
  }

  /** CAPTCHA / consent / block: stop everything for this profile until a human resumes it. */
  private async needsHuman(run: Run, pr: PRun, info: BlockInfo & { url: string }): Promise<void> {
    const st = pr.st, ctl = pr.ctl;
    st.status = 'needs_human';
    st.needsHuman = { kind: info.kind, reason: info.reason, url: info.url, at: this.now() };
    st.currentStep = 'waiting for you: ' + info.reason;
    ctl.pausedSince ??= this.now();
    this.d.audit?.('task.needs_human', { runId: run.id, profileId: st.profileId, kind: info.kind });
    try { this.d.onNeedsHuman?.({ runId: run.id, profileId: st.profileId, name: st.name, kind: info.kind, reason: info.reason }); } catch { /* notification must not break the run */ }
    if (ctl.ac.signal.aborted) throw new WorkflowAbortedError();
    await new Promise<void>((res) => { (ctl.human ??= []).push(res); });
    if (ctl.ac.signal.aborted) throw new WorkflowAbortedError();
    if (ctl.pausedSince !== undefined) { ctl.pausedMs += this.now() - ctl.pausedSince; ctl.pausedSince = undefined; }
    delete st.needsHuman;
    st.status = 'running';
  }

  private async settleRun(run: Run): Promise<void> {
    await Promise.all([...run.profiles.values()].map((p) => p.done));
    run.finishedAt = this.now();
    this.d.audit?.('task.finished', { runId: run.id, ...this.counts(run) });
  }

  // ------------------------------------------------------------------ controls
  private need(id: string): Run { const r = this.runs.get(id); if (!r) throw new TaskError(404, 'No such task run'); return r; }
  private needP(run: Run, pid: string): PRun { const p = run.profiles.get(pid); if (!p) throw new TaskError(404, 'No such profile in this run'); return p; }
  private wake(list: Array<() => void> | undefined) { if (!list) return; for (const f of list.splice(0)) f(); }

  pause(id: string): RunView { const r = this.need(id); r.paused = true; return this.view(r); }
  resume(id: string): RunView {
    const r = this.need(id); r.paused = false;
    for (const p of r.profiles.values()) { if (!p.ctl.paused) { this.wake(p.ctl.gate); this.wake(p.ctl.human); } }
    return this.view(r);
  }
  abort(id: string): RunView {
    const r = this.need(id); r.aborted = true; r.ac.abort();
    for (const p of r.profiles.values()) this.abortP(p);
    return this.view(r);
  }
  pauseProfile(id: string, pid: string): RunView { const r = this.need(id); this.needP(r, pid).ctl.paused = true; return this.view(r); }
  resumeProfile(id: string, pid: string): RunView {
    const r = this.need(id); const p = this.needP(r, pid);
    p.ctl.paused = false;
    this.wake(p.ctl.gate); this.wake(p.ctl.human);
    return this.view(r);
  }
  abortProfile(id: string, pid: string): RunView { const r = this.need(id); this.abortP(this.needP(r, pid)); return this.view(r); }
  private abortP(p: PRun) {
    if (TERMINAL.has(p.st.status)) return;
    p.ctl.ac.abort();
    this.wake(p.ctl.gate); this.wake(p.ctl.human);
    if (p.st.status === 'waiting' || p.st.status === 'queued') { p.st.status = 'aborted'; p.st.finishedAt = this.now(); }
  }
  /** Shutdown: abort everything and wait for the sessions to unwind. */
  async close(): Promise<void> {
    for (const r of this.runs.values()) if (!r.finishedAt) { r.aborted = true; r.ac.abort(); for (const p of r.profiles.values()) this.abortP(p); }
    await Promise.all([...this.runs.values()].flatMap((r) => [...r.profiles.values()].map((p) => p.done)));
  }

  // ------------------------------------------------------------------ views
  get(id: string): RunView { return this.view(this.need(id)); }
  list(): RunView[] { return [...this.runs.values()].reverse().map((r) => this.view(r)); }
  private counts(run: Run): Record<ProfileStatus, number> {
    const c: Record<ProfileStatus, number> = { queued: 0, waiting: 0, running: 0, paused: 0, needs_human: 0, done: 0, failed: 0, skipped: 0, aborted: 0 };
    for (const p of run.profiles.values()) c[p.st.status]++;
    return c;
  }
  private view(run: Run): RunView {
    const counts = this.counts(run);
    const finished = [...run.profiles.values()].every((p) => TERMINAL.has(p.st.status));
    return {
      id: run.id, createdAt: run.createdAt, startedAt: run.startedAt, ...(finished ? { finishedAt: run.finishedAt ?? this.now() } : {}),
      status: finished ? (run.aborted ? 'aborted' : 'finished') : run.paused ? 'paused' : 'active',
      options: run.opts, plan: run.plan, warnings: run.warnings, stepCount: run.stepTotal,
      profiles: [...run.profiles.values()].map((p) => ({ ...p.st, ...(p.st.needsHuman ? { needsHuman: { ...p.st.needsHuman } } : {}) })), counts,
    };
  }
  private trim() {
    const done = [...this.runs.values()].filter((r) => r.finishedAt);
    for (const r of done.slice(0, Math.max(0, done.length - KEEP_RUNS))) this.runs.delete(r.id);
  }
}

function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new WorkflowAbortedError());
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    t.unref?.();
    const onAbort = () => { clearTimeout(t); reject(new WorkflowAbortedError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
