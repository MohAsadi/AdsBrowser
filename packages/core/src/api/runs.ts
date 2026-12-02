/**
 * Run manager: persisted run history + an async run queue with a global cap and round-robin fairness across batches.
 * The browser-facing work (workflow / robot execution, profile start/stop) is injected, so this module is pure bookkeeping.
 * History never receives secrets: variable VALUES, typed text, cookie values and URL queries are not stored
 * (see redact helpers; run outputs are limited to variables the workflow explicitly extracted).
 */
import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
import type { ApiState, RunKind, RunLogEntry, StoredRun } from './state.js';
import type { RobotInput, WorkflowInput } from './validate.js';
import type { RobotReport } from '../automation/robot.js';
import type { StepLog, WorkflowResult } from '../automation/workflow.js';

export const LOG_CAP = 300;
const MSG_CAP = 200;
const RESULT_CAP = 60;
const OUTPUT_MAX = 20, OUTPUT_LEN = 500;
const SECRETISH = /pass|secret|token|key|cookie|auth|session|otp|2fa/i;
export const GLOBAL_CAP = 6;
export const MAX_BATCH_CONCURRENCY = 10;

export interface RunHooks {
  onLog(l: StepLog): void;
  onShot(s: { path: string; size: number; format: 'png' | 'jpeg' }): void;
  onSite(r: unknown): void;
}

export interface RunDeps {
  state: ApiState;
  now?: () => number;
  /** Where screenshots of this run go: a sub folder name under screenshots/ ('' = the shared legacy root). */
  execWorkflow(profileId: string, input: WorkflowInput, signal: AbortSignal, hooks: RunHooks, shotRoot: string): Promise<WorkflowResult>;
  execRobot(profileId: string, input: RobotInput, signal: AbortSignal, hooks: RunHooks): Promise<RobotReport>;
  profileName(id: string): string | undefined;
  isRunning(id: string): boolean;
  busyKind(id: string): string | undefined;
  startProfile(id: string, headless: boolean): Promise<void>;
  stopProfile(id: string): Promise<void>;
  removeShots(root: string): void;
  onChange?(): void;
}

export interface RunSpec {
  kind: 'workflow' | 'robot';
  profileId: string;
  source: StoredRun['source'];
  workflow?: { input: WorkflowInput; id?: string; name?: string };
  robot?: RobotInput;
  autoStart?: boolean; headless?: boolean; stopAfter?: boolean;
  scheduleId?: string; batchId?: string;
  /** Screenshots go to a per-run folder (true for runs started through /v1/runs) or the legacy shared folder. */
  ownShots?: boolean;
}

interface Item { run: StoredRun; spec: RunSpec; batch: Batch }
interface Batch { id: string; concurrency: number; running: number; pending: Item[]; seq: number }
interface Live { ac: AbortController; run: StoredRun }

/** Site as recorded in history: no credentials, query or fragment. */
export function cleanSite(s: string): string {
  return s.replace(/^([a-z]+:\/\/)[^/@]*@/i, '$1').split(/[?#]/, 1)[0] ?? '';
}
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function cleanResult(r: unknown): unknown {
  const o = r as { site?: unknown };
  return typeof o?.site === 'string' ? { ...(r as object), site: cleanSite(o.site) } : r;
}

export class RunManager {
  private live = new Map<string, Live>();
  private batches = new Map<string, Batch>();
  private active = 0;
  private seq = 0;
  private idle: Array<() => void> = [];
  private now: () => number;

  constructor(private readonly d: RunDeps) { this.now = d.now ?? Date.now; }

  // ---------- records ----------
  private create(kind: RunKind, spec: Pick<RunSpec, 'profileId' | 'source' | 'scheduleId' | 'batchId'> & { workflow?: RunSpec['workflow'] }, status: StoredRun['status'] = 'queued'): StoredRun {
    const run: StoredRun = {
      id: randomUUID(), kind, source: spec.source, status, createdAt: this.now(), logs: [], screenshots: [],
      ...(spec.profileId ? { profileId: spec.profileId, profileName: this.d.profileName(spec.profileId) } : {}),
      ...(spec.workflow?.id ? { workflowId: spec.workflow.id } : {}),
      ...((spec.workflow?.name ?? spec.workflow?.input.workflow.name) ? { workflowName: clip(String(spec.workflow?.name ?? spec.workflow?.input.workflow.name), 100) } : {}),
      ...(spec.scheduleId ? { scheduleId: spec.scheduleId } : {}),
      ...(spec.batchId ? { batchId: spec.batchId } : {}),
    };
    this.d.state.runs.set(run.id, run);
    this.prune();
    this.d.state.touch();
    return run;
  }

  prune() {
    for (const r of this.d.state.pruneRuns(this.now())) if (r.shotRoot) this.d.removeShots(r.shotRoot);
  }

  private pushLog(run: StoredRun, l: RunLogEntry) {
    if (run.logs.length >= LOG_CAP) { run.logsTruncated = true; return; }
    run.logs.push({ ts: l.ts, path: l.path, type: l.type, status: l.status, ms: l.ms, ...(l.message ? { message: clip(l.message, MSG_CAP) } : {}) });
  }

  private finish(run: StoredRun, status: StoredRun['status'], error?: string, code?: number) {
    run.status = status;
    run.finishedAt = this.now();
    run.durationMs = run.startedAt !== undefined ? run.finishedAt - run.startedAt : 0;
    if (error) run.error = clip(error, 300);
    if (code) run.errorCode = code;
    this.live.delete(run.id);
    this.d.state.touch();
    this.d.onChange?.();
  }

  // ---------- execution ----------
  private hooks(run: StoredRun): RunHooks {
    return {
      onLog: (l) => this.pushLog(run, l),
      onShot: (s) => { if (run.screenshots.length < 50) run.screenshots.push(s); },
      onSite: (r) => { run.results ??= []; if (run.results.length < RESULT_CAP) run.results.push(cleanResult(r)); },
    };
  }

  /** Runs one record to completion (never throws). */
  private async execute(run: StoredRun, spec: RunSpec, ac: AbortController, sink?: { raw?: unknown; err?: unknown }): Promise<void> {
    this.live.set(run.id, { ac, run });
    run.status = 'running';
    run.startedAt = this.now();
    this.d.state.touch();
    let startedByUs = false;
    try {
      if (ac.signal.aborted) return this.finish(run, 'aborted');
      if (spec.autoStart !== undefined && !this.d.isRunning(spec.profileId)) {
        if (!spec.autoStart) throw new HttpError(409, 'Profile is not running (start it, or enable auto-start)');
        const busy = this.d.busyKind(spec.profileId);
        if (busy) throw new HttpError(409, `Profile is busy (${busy})`);
        this.pushLog(run, { ts: this.now(), path: '', type: 'start', status: 'ok', ms: 0, message: spec.headless ? 'starting profile (headless)' : 'starting profile' });
        await this.d.startProfile(spec.profileId, spec.headless === true);
        startedByUs = true;
      }
      if (ac.signal.aborted) return this.finish(run, 'aborted');
      const hooks = this.hooks(run);
      if (spec.kind === 'workflow') {
        const root = spec.ownShots ? run.id : '';
        if (root) run.shotRoot = root;
        const res = await this.d.execWorkflow(spec.profileId, spec.workflow!.input, ac.signal, hooks, root);
        if (sink) sink.raw = res;
        run.varNames = Object.keys(res.vars).slice(0, 100);
        const out: Record<string, string> = {};
        for (const n of res.outputs ?? []) {
          if (Object.keys(out).length >= OUTPUT_MAX || SECRETISH.test(n)) continue;
          const v = res.vars[n];
          out[n] = clip(typeof v === 'string' ? v : JSON.stringify(v) ?? '', OUTPUT_LEN);
        }
        if (Object.keys(out).length) run.outputs = out;
        if (res.failedPath) run.failedPath = res.failedPath;
        // the hook already streamed logs; make sure nothing is lost if the executor did not use it
        if (!run.logs.length) for (const l of res.logs) this.pushLog(run, l);
        this.finish(run, res.aborted ? 'aborted' : res.ok ? 'ok' : 'error', res.error);
      } else {
        const rep = await this.d.execRobot(spec.profileId, spec.robot!, ac.signal, hooks);
        if (sink) sink.raw = rep;
        run.summary = { visited: rep.visited, ok: rep.ok, failed: rep.failed };
        if (!run.results?.length) run.results = rep.results.slice(0, RESULT_CAP).map(cleanResult);
        this.finish(run, rep.aborted ? 'aborted' : rep.failed > 0 && rep.ok === 0 ? 'error' : 'ok', rep.failed > 0 && rep.ok === 0 ? 'Every site failed' : undefined);
      }
    } catch (e) {
      if (sink) sink.err = e;
      if (e instanceof HttpError) this.finish(run, ac.signal.aborted ? 'aborted' : 'error', e.message, e.status);
      else this.finish(run, ac.signal.aborted ? 'aborted' : 'error', 'Run failed');
    } finally {
      if (startedByUs && spec.stopAfter) await this.d.stopProfile(spec.profileId).catch(() => undefined);
      if (run.status === 'running') this.finish(run, 'error', 'Run failed');
    }
  }

  /** Blocking run (legacy routes, scheduler): resolves with the finished record. */
  async runNow(spec: RunSpec, signal?: AbortSignal): Promise<{ run: StoredRun; raw?: unknown; err?: unknown }> {
    const run = this.create(spec.kind, spec, 'running');
    const ac = new AbortController();
    const onExt = () => ac.abort();
    if (signal?.aborted) ac.abort(); else signal?.addEventListener('abort', onExt, { once: true });
    const sink: { raw?: unknown; err?: unknown } = {};
    try { await this.execute(run, spec, ac, sink); } finally { signal?.removeEventListener('abort', onExt); }
    return { run, ...sink };
  }

  // ---------- queue ----------
  /** Queue runs. Items of one call share a batch (concurrency cap); batches are served round-robin. */
  enqueue(specs: RunSpec[], concurrency = 3): { batchId: string; runs: StoredRun[] } {
    const batch: Batch = { id: randomUUID(), concurrency: Math.min(MAX_BATCH_CONCURRENCY, Math.max(1, concurrency)), running: 0, pending: [], seq: ++this.seq };
    const runs: StoredRun[] = [];
    for (const spec of specs) {
      const s = { ...spec, batchId: batch.id };
      const run = this.create(s.kind, s, 'queued');
      runs.push(run);
      const busy = this.d.busyKind(s.profileId);
      if (busy) { run.startedAt = run.createdAt; this.finish(run, 'error', `Profile is busy (${busy})`, 409); continue; }
      batch.pending.push({ run, spec: s, batch });
    }
    if (batch.pending.length) { this.batches.set(batch.id, batch); this.pump(); }
    return { batchId: batch.id, runs };
  }

  private pump() {
    while (this.active < GLOBAL_CAP) {
      let pick: Batch | undefined;
      for (const b of this.batches.values()) {
        if (!b.pending.length || b.running >= b.concurrency) continue;
        if (!pick || b.running < pick.running || (b.running === pick.running && b.seq < pick.seq)) pick = b;
      }
      if (!pick) break;
      const item = pick.pending.shift()!;
      pick.running++; this.active++;
      const ac = new AbortController();
      this.live.set(item.run.id, { ac, run: item.run });
      void this.execute(item.run, item.spec, ac).finally(() => {
        pick!.running--; this.active--;
        if (!pick!.pending.length && !pick!.running) this.batches.delete(pick!.id);
        this.pump();
        if (!this.active && !this.batches.size) { const w = this.idle.splice(0); for (const f of w) f(); }
      });
    }
  }

  /** Resolves when nothing is running or queued. */
  whenIdle(): Promise<void> { return this.active || this.batches.size ? new Promise((r) => this.idle.push(r)) : Promise.resolve(); }

  // ---------- control ----------
  /** Abort one run: queued ones are cancelled, running ones are signalled. Returns false when unknown/finished. */
  abort(id: string): boolean {
    const run = this.d.state.runs.get(id);
    if (!run) return false;
    if (run.status === 'queued') {
      for (const b of this.batches.values()) {
        const i = b.pending.findIndex((x) => x.run.id === id);
        if (i >= 0) { b.pending.splice(i, 1); if (!b.pending.length && !b.running) this.batches.delete(b.id); }
      }
      run.startedAt = this.now();
      this.finish(run, 'aborted', 'Cancelled before it started');
      return true;
    }
    const l = this.live.get(id);
    if (!l) return false;
    l.ac.abort();
    return true;
  }

  abortBatch(batchId: string): number {
    let n = 0;
    for (const r of [...this.d.state.runs.values()]) if (r.batchId === batchId && (r.status === 'queued' || r.status === 'running') && this.abort(r.id)) n++;
    return n;
  }

  abortAll() { for (const l of [...this.live.values()]) l.ac.abort(); }

  // ---------- manual records (sync / start / stop) ----------
  manual(kind: RunKind, o: { profileId?: string; source: StoredRun['source']; scheduleId?: string; message?: string }) {
    const run = this.create(kind, { profileId: o.profileId as string, source: o.source, scheduleId: o.scheduleId }, 'running');
    run.startedAt = this.now();
    if (o.message) this.pushLog(run, { ts: this.now(), path: '', type: kind, status: 'ok', ms: 0, message: o.message });
    this.d.state.touch();
    return {
      run,
      log: (message: string, status: RunLogEntry['status'] = 'ok') => { this.pushLog(run, { ts: this.now(), path: '', type: kind, status, ms: 0, message }); },
      finish: (status: StoredRun['status'], error?: string, summary?: Record<string, unknown>) => { if (summary) run.summary = summary; this.finish(run, status, error); },
    };
  }

  // ---------- queries ----------
  get(id: string): StoredRun | undefined { return this.d.state.runs.get(id); }

  list(f: { status?: string; kind?: string; profileId?: string; batchId?: string; scheduleId?: string; workflowId?: string; since?: number; limit?: number } = {}): StoredRun[] {
    const out: StoredRun[] = [];
    const all = [...this.d.state.runs.values()];
    for (let i = all.length - 1; i >= 0 && out.length < (f.limit ?? 100); i--) {
      const r = all[i]!;
      if (f.status && r.status !== f.status) continue;
      if (f.kind && r.kind !== f.kind) continue;
      if (f.profileId && r.profileId !== f.profileId) continue;
      if (f.batchId && r.batchId !== f.batchId) continue;
      if (f.scheduleId && r.scheduleId !== f.scheduleId) continue;
      if (f.workflowId && r.workflowId !== f.workflowId) continue;
      if (f.since !== undefined && r.createdAt < f.since) continue;
      out.push(r);
    }
    return out;
  }

  lastForSchedule(scheduleId: string): StoredRun | undefined {
    const all = [...this.d.state.runs.values()];
    for (let i = all.length - 1; i >= 0; i--) if (all[i]!.scheduleId === scheduleId && all[i]!.status !== 'running' && all[i]!.status !== 'queued') return all[i];
    return undefined;
  }

  delete(id: string): boolean {
    const r = this.d.state.runs.get(id);
    if (!r) return false;
    if (r.status === 'queued' || r.status === 'running') throw new HttpError(409, 'Run is still active; abort it first');
    this.d.state.runs.delete(id);
    if (r.shotRoot) this.d.removeShots(r.shotRoot);
    this.d.state.touch();
    return true;
  }

  clearFinished(): number {
    let n = 0;
    for (const r of [...this.d.state.runs.values()]) if (r.status !== 'queued' && r.status !== 'running') { this.d.state.runs.delete(r.id); if (r.shotRoot) this.d.removeShots(r.shotRoot); n++; }
    if (n) this.d.state.touch();
    return n;
  }
}

/** List-friendly view of a run (no logs / results). */
export function runSummaryView(r: StoredRun) {
  const { logs, results, ...rest } = r;
  return { ...rest, logCount: logs.length, resultCount: results?.length ?? 0 };
}
