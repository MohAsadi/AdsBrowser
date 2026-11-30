/** RPA-lite: JSON workflow runner over CDP. No CAPTCHA solving / SMS-code services (out of scope by design). */
import { mkdir, writeFile as fsWriteFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { waitForEvent, type CdpTransport } from './cdp.js';
import { defaultSleep, typeHuman, type Rng, type Sleep } from './human.js';
import { isSafeNavUrl } from './sync.js';

type Common = { id?: string; /** Per-step timeout in ms (leaf steps). */ timeoutMs?: number; continueOnError?: boolean };
export type WorkflowStep = Common & (
  | { type: 'navigate'; url: string }
  | { type: 'click'; selector: string }
  | { type: 'type'; selector: string; text: string; humanize?: boolean }
  | { type: 'wait'; ms?: number; selector?: string }
  | { type: 'scroll'; x?: number; y?: number; to?: 'top' | 'bottom' }
  | { type: 'evaluate'; expression: string; saveAs?: string }
  | { type: 'screenshot'; path: string; format?: 'png' | 'jpeg' }
  | { type: 'loop'; count: number | string; steps: WorkflowStep[]; indexVar?: string }
  | { type: 'if'; selector: string; then: WorkflowStep[]; else?: WorkflowStep[] }
  | { type: 'setVar'; name: string; value: string | number | boolean }
);

export interface Workflow { name?: string; vars?: Record<string, unknown>; steps: WorkflowStep[] }

export interface StepLog { ts: number; path: string; type: string; status: 'ok' | 'error' | 'skipped'; ms: number; message?: string }

export interface WorkflowResult {
  ok: boolean; aborted: boolean; error?: string; failedPath?: string;
  vars: Record<string, unknown>; logs: StepLog[]; durationMs: number;
}

export interface WorkflowRunOptions {
  signal?: AbortSignal;
  vars?: Record<string, unknown>;
  rng?: Rng;
  sleep?: Sleep;
  now?: () => number;
  /** Default per-step timeout (default 30000). */
  stepTimeoutMs?: number;
  /** Poll interval for wait-for-selector (default 100). */
  pollMs?: number;
  /** Max wait for page load after navigate (default 15000; load timeout is not an error). */
  loadTimeoutMs?: number;
  onLog?: (l: StepLog) => void;
  writeFile?: (path: string, data: Buffer) => Promise<void>;
  /** Hard cap on total executed steps (loop guard, default 10000). */
  maxSteps?: number;
  /** Max screenshots per run (default 20). */
  maxScreenshots?: number;
  /** Max bytes of a single screenshot (default 10 MiB). */
  maxScreenshotBytes?: number;
}

export class WorkflowError extends Error { constructor(msg: string) { super(msg); this.name = 'WorkflowError'; } }
export class WorkflowAbortedError extends WorkflowError { constructor() { super('Workflow aborted'); this.name = 'WorkflowAbortedError'; } }
export class WorkflowTimeoutError extends WorkflowError { constructor(readonly ms: number) { super(`Step timed out after ${ms}ms`); this.name = 'WorkflowTimeoutError'; } }

const STEP_TYPES = ['navigate', 'click', 'type', 'wait', 'scroll', 'evaluate', 'screenshot', 'loop', 'if', 'setVar'];

/** Structural validation of a (possibly untrusted JSON) workflow. Throws WorkflowError. */
export function validateWorkflow(w: unknown): Workflow {
  const check = (steps: unknown, where: string) => {
    if (!Array.isArray(steps)) throw new WorkflowError(`${where}: steps must be an array`);
    steps.forEach((s: any, i) => {
      const p = `${where}[${i}]`;
      if (!s || typeof s !== 'object' || !STEP_TYPES.includes(s.type)) throw new WorkflowError(`${p}: unknown step type ${JSON.stringify(s?.type)}`);
      const need = (k: string) => { if (s[k] === undefined) throw new WorkflowError(`${p} (${s.type}): missing "${k}"`); };
      switch (s.type) {
        case 'navigate': need('url'); break;
        case 'click': need('selector'); break;
        case 'type': need('selector'); need('text'); break;
        case 'wait': if (s.ms === undefined && s.selector === undefined) throw new WorkflowError(`${p} (wait): needs "ms" or "selector"`); break;
        case 'evaluate': need('expression'); break;
        case 'screenshot': need('path'); break;
        case 'setVar': need('name'); need('value'); break;
        case 'loop': need('count'); check(s.steps, `${p}.steps`); break;
        case 'if': need('selector'); check(s.then, `${p}.then`); if (s.else !== undefined) check(s.else, `${p}.else`); break;
      }
    });
  };
  if (!w || typeof w !== 'object') throw new WorkflowError('Workflow must be an object');
  check((w as Workflow).steps, 'steps');
  return w as Workflow;
}

export function renderTemplate(s: string, vars: Record<string, unknown>): string {
  return s.replace(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g, (_m, name: string) => {
    if (!Object.hasOwn(vars, name)) throw new WorkflowError(`Undefined variable {{${name}}}`);
    const v = vars[name];
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
}

/** Max resolved loop count; nested loops may not multiply past this. */
export const MAX_LOOP_COUNT = 1000;

/** Only http(s) (and about:blank) may be navigated to: never file:, chrome:, view-source:, data:, javascript:, ... */
export function assertSafeUrl(url: string): string {
  if (!isSafeNavUrl(url)) throw new WorkflowError('URL not allowed: only http(s) and about:blank');
  return url;
}

const yieldTurn = () => new Promise<void>((r) => setImmediate(r));

async function guarded<T>(ms: number, parent: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (parent?.aborted) throw new WorkflowAbortedError();
  const ac = new AbortController();
  let reason: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    const trip = (e: Error) => { reason ??= e; ac.abort(); reject(e); };
    timer = setTimeout(() => trip(new WorkflowTimeoutError(ms)), ms);
    onAbort = () => trip(new WorkflowAbortedError());
    parent?.addEventListener('abort', onAbort);
  });
  stop.catch(() => undefined);
  try {
    return await Promise.race([fn(ac.signal), stop]);
  } finally {
    clearTimeout(timer);
    if (onAbort) parent?.removeEventListener('abort', onAbort);
  }
}

class Runner {
  logs: StepLog[] = [];
  vars: Record<string, unknown>;
  executed = 0;
  screenshots = 0;
  private loopFactor = 1;
  private sleep: Sleep;
  private now: () => number;
  constructor(readonly page: CdpTransport, readonly o: WorkflowRunOptions) {
    this.vars = { ...(o.vars ?? {}) };
    this.sleep = o.sleep ?? defaultSleep;
    this.now = o.now ?? Date.now;
  }

  log(path: string, type: string, status: StepLog['status'], t0: number, message?: string) {
    const l: StepLog = { ts: this.now(), path, type, status, ms: this.now() - t0, ...(message ? { message } : {}) };
    this.logs.push(l);
    this.o.onLog?.(l);
  }

  /** Count one unit of work toward maxSteps (steps AND loop iterations). */
  private tick() { if (++this.executed > (this.o.maxSteps ?? 10000)) throw new WorkflowError('maxSteps exceeded'); }

  private t(s: string) { return renderTemplate(s, this.vars); }

  async runSteps(steps: WorkflowStep[], prefix: string): Promise<void> {
    for (let i = 0; i < steps.length; i++) {
      if (this.o.signal?.aborted) throw new WorkflowAbortedError();
      const path = prefix ? `${prefix}.${i}` : String(i);
      const step = steps[i];
      const t0 = this.now();
      this.tick();
      if (this.executed % 16 === 0) await yieldTurn();
      if (this.o.signal?.aborted) throw new WorkflowAbortedError();
      try {
        const msg = await this.runStep(step, path);
        this.log(path, step.type, 'ok', t0, msg);
      } catch (e) {
        this.log(path, step.type, 'error', t0, (e as Error).message);
        if (step.continueOnError && !(e instanceof WorkflowAbortedError)) continue;
        (e as any).stepPath ??= path;
        throw e;
      }
    }
  }

  private async runStep(step: WorkflowStep, path: string): Promise<string | undefined> {
    if (step.type === 'loop') {
      const raw = typeof step.count === 'string' ? Number(this.t(step.count)) : step.count;
      if (!Number.isInteger(raw) || raw < 0) throw new WorkflowError(`loop count must be a non-negative integer, got ${String(step.count)}`);
      const iv = step.indexVar ?? 'i';
      if (raw > MAX_LOOP_COUNT || raw * this.loopFactor > MAX_LOOP_COUNT) throw new WorkflowError(`loop count too large (max ${MAX_LOOP_COUNT} including nested loops)`);
      const outer = this.loopFactor;
      this.loopFactor *= Math.max(raw, 1);
      try {
        for (let n = 0; n < raw; n++) {
          if (this.o.signal?.aborted) throw new WorkflowAbortedError();
          this.tick();
          await yieldTurn();
          this.vars[iv] = n;
          await this.runSteps(step.steps, path);
        }
      } finally { this.loopFactor = outer; }
      return `${raw} iterations`;
    }
    if (step.type === 'if') {
      const exists = await guarded(step.timeoutMs ?? this.o.stepTimeoutMs ?? 30000, this.o.signal, () => this.exists(this.t(step.selector)));
      const branch = exists ? step.then : (step.else ?? []);
      await this.runSteps(branch, path + (exists ? '.then' : '.else'));
      return exists ? 'then' : 'else';
    }
    return guarded(step.timeoutMs ?? this.o.stepTimeoutMs ?? 30000, this.o.signal, (signal) => this.leaf(step, signal));
  }

  private async eval(expression: string, awaitPromise = false): Promise<any> {
    const r = await this.page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (r?.exceptionDetails) throw new WorkflowError(`Script error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'unknown'}`);
    return r?.result?.value;
  }

  private exists(selector: string): Promise<boolean> {
    return this.eval(`!!document.querySelector(${JSON.stringify(selector)})`).then(Boolean);
  }

  private async leaf(step: Exclude<WorkflowStep, { type: 'loop' | 'if' }>, signal: AbortSignal): Promise<string | undefined> {
    const page = this.page;
    switch (step.type) {
      case 'navigate': {
        const url = assertSafeUrl(this.t(step.url));
        await page.send('Page.enable');
        const loaded = waitForEvent(page, 'Page.loadEventFired', { timeoutMs: this.o.loadTimeoutMs ?? 15000, signal }).catch(() => undefined);
        const r = await page.send('Page.navigate', { url });
        if (r?.errorText) throw new WorkflowError(`Navigation failed: ${r.errorText}`);
        await loaded;
        return url;
      }
      case 'click': {
        const sel = this.t(step.selector);
        const pt = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        if (!pt) throw new WorkflowError(`Element not found: ${sel}`);
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        return sel;
      }
      case 'type': {
        const sel = this.t(step.selector), text = this.t(step.text);
        const ok = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.focus(); return true; })()`);
        if (!ok) throw new WorkflowError(`Element not found: ${sel}`);
        if (step.humanize) await typeHuman(page, text, { rng: this.o.rng, sleep: this.o.sleep, signal });
        else await page.send('Input.insertText', { text });
        return sel;
      }
      case 'wait': {
        if (step.selector !== undefined) {
          const sel = this.t(step.selector);
          while (!(await this.exists(sel))) {
            if (signal.aborted) throw new WorkflowAbortedError();
            await (this.o.sleep ?? defaultSleep)(this.o.pollMs ?? 100);
            await yieldTurn();
          }
          return sel;
        }
        await (this.o.sleep ?? defaultSleep)(step.ms ?? 0);
        return `${step.ms ?? 0}ms`;
      }
      case 'scroll': {
        const expr = step.to === 'bottom' ? 'window.scrollTo(0, document.documentElement.scrollHeight)'
          : step.to === 'top' ? 'window.scrollTo(0, 0)'
          : `window.scrollBy(${Number(step.x) || 0}, ${Number(step.y) || 0})`;
        await this.eval(expr);
        return;
      }
      case 'evaluate': {
        const v = await this.eval(this.t(step.expression), true);
        if (step.saveAs) this.vars[step.saveAs] = v;
        return;
      }
      case 'screenshot': {
        const path = this.t(step.path);
        if (++this.screenshots > (this.o.maxScreenshots ?? 20)) throw new WorkflowError(`too many screenshots (max ${this.o.maxScreenshots ?? 20} per run)`);
        const r = await page.send('Page.captureScreenshot', { format: step.format ?? 'png' });
        const b64 = String(r?.data ?? '');
        const limit = this.o.maxScreenshotBytes ?? 10 * 1024 * 1024;
        if (b64.length > Math.ceil(limit / 3) * 4) throw new WorkflowError('screenshot too large');
        const data = Buffer.from(b64, 'base64');
        const write = this.o.writeFile ?? (async (p, d) => { await mkdir(dirname(p), { recursive: true }); await fsWriteFile(p, d); });
        await write(path, data);
        return path;
      }
      case 'setVar':
        this.vars[step.name] = typeof step.value === 'string' ? this.t(step.value) : step.value;
        return;
    }
  }
}

export async function runWorkflow(page: CdpTransport, workflow: Workflow, opts: WorkflowRunOptions = {}): Promise<WorkflowResult> {
  validateWorkflow(workflow);
  const now = opts.now ?? Date.now;
  const t0 = now();
  const r = new Runner(page, { ...opts, vars: { ...(workflow.vars ?? {}), ...(opts.vars ?? {}) } });
  let error: string | undefined, failedPath: string | undefined, aborted = false;
  try { await r.runSteps(workflow.steps, ''); }
  catch (e) {
    aborted = e instanceof WorkflowAbortedError;
    error = (e as Error).message;
    failedPath = (e as any).stepPath;
  }
  return { ok: !error, aborted, ...(error ? { error } : {}), ...(failedPath ? { failedPath } : {}), vars: r.vars, logs: r.logs, durationMs: now() - t0 };
}

// ---- Scheduler ----

export type Schedule =
  | { kind: 'once'; at: number }
  | { kind: 'interval'; everyMs: number; startAt?: number }
  | { kind: 'daily'; at: string /* HH:MM */ };

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Next fire time strictly after `from` (for once: its `at`, undefined once passed). */
export function nextRun(s: Schedule, from: number, o: { utc?: boolean } = {}): number | undefined {
  if (s.kind === 'once') return s.at > from ? s.at : undefined;
  if (s.kind === 'interval') {
    if (!(s.everyMs > 0)) throw new RangeError('everyMs must be > 0');
    return s.startAt !== undefined && s.startAt > from ? s.startAt : from + s.everyMs;
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.at);
  if (!m || +m[1] > 23 || +m[2] > 59) throw new RangeError(`daily "at" must be HH:MM, got ${s.at}`);
  const d = new Date(from);
  if (o.utc) d.setUTCHours(+m[1], +m[2], 0, 0); else d.setHours(+m[1], +m[2], 0, 0);
  if (d.getTime() <= from) { if (o.utc) d.setUTCDate(d.getUTCDate() + 1); else d.setDate(d.getDate() + 1); }
  return d.getTime();
}

export interface ScheduledJob { id: string; schedule: Schedule; task: (ctx: { signal: AbortSignal }) => Promise<unknown> }
export interface RunRecord { jobId: string; startedAt: number; finishedAt: number; ok: boolean; error?: string }

export interface SchedulerOptions {
  clock?: Clock;
  /** Evaluate daily times in UTC instead of local time. */
  utc?: boolean;
  onRun?: (r: RunRecord) => void;
}

const MAX_TIMER = 2_147_483_647;

export class Scheduler {
  private clock: Clock;
  private jobs = new Map<string, { job: ScheduledJob; handle?: unknown; next?: number; running: boolean; ac?: AbortController }>();
  readonly history: RunRecord[] = [];
  private inflight = new Set<Promise<void>>();

  constructor(private readonly o: SchedulerOptions = {}) { this.clock = o.clock ?? realClock; }

  add(job: ScheduledJob): void {
    if (this.jobs.has(job.id)) throw new Error(`Job already exists: ${job.id}`);
    const now = this.clock.now();
    let next = job.schedule.kind === 'once' ? job.schedule.at : nextRun(job.schedule, now, { utc: this.o.utc });
    if (job.schedule.kind === 'once' && next! < now) next = now; // overdue: run immediately
    const e = { job, next, running: false };
    this.jobs.set(job.id, e);
    this.arm(job.id);
  }

  remove(id: string): boolean {
    const e = this.jobs.get(id);
    if (!e) return false;
    if (e.handle !== undefined) this.clock.clearTimeout(e.handle);
    e.ac?.abort();
    return this.jobs.delete(id);
  }

  list(): Array<{ id: string; schedule: Schedule; nextRunAt?: number; running: boolean }> {
    return [...this.jobs.values()].map((e) => ({ id: e.job.id, schedule: e.job.schedule, nextRunAt: e.next, running: e.running }));
  }

  stop(): void { for (const id of [...this.jobs.keys()]) this.remove(id); }

  /** Resolves when currently running jobs finish. */
  async idle(): Promise<void> { while (this.inflight.size) await Promise.all([...this.inflight]); }

  async runNow(id: string): Promise<RunRecord | undefined> {
    const e = this.jobs.get(id);
    if (!e || e.running) return undefined;
    return this.execute(e);
  }

  private arm(id: string) {
    const e = this.jobs.get(id);
    if (!e || e.next === undefined) return;
    const delay = Math.max(0, e.next - this.clock.now());
    e.handle = this.clock.setTimeout(() => {
      e.handle = undefined;
      if (!this.jobs.has(id)) return;
      if (this.clock.now() < e.next! && delay >= MAX_TIMER) return this.arm(id); // long wait: re-arm
      this.fire(e);
    }, Math.min(delay, MAX_TIMER));
  }

  private fire(e: NonNullable<ReturnType<Scheduler['jobs']['get']>>) {
    const id = e.job.id;
    const now = this.clock.now();
    // schedule the next run first so a slow/failed task never stops the schedule
    if (e.job.schedule.kind === 'once') { e.next = undefined; }
    else if (e.job.schedule.kind === 'interval') { e.next = Math.max(now + 1, (e.next ?? now) + e.job.schedule.everyMs); if (e.next <= now) e.next = now + e.job.schedule.everyMs; }
    else e.next = nextRun(e.job.schedule, now, { utc: this.o.utc });
    if (e.running) { this.arm(id); return; } // skip overlapping run
    void this.execute(e);
    if (e.job.schedule.kind === 'once') this.jobs.delete(id); else this.arm(id);
  }

  private execute(e: { job: ScheduledJob; running: boolean; ac?: AbortController }): Promise<RunRecord> {
    e.running = true;
    e.ac = new AbortController();
    const startedAt = this.clock.now();
    const p = (async () => {
      let rec: RunRecord;
      try { await e.job.task({ signal: e.ac!.signal }); rec = { jobId: e.job.id, startedAt, finishedAt: this.clock.now(), ok: true }; }
      catch (err) { rec = { jobId: e.job.id, startedAt, finishedAt: this.clock.now(), ok: false, error: (err as Error).message }; }
      e.running = false;
      this.history.push(rec);
      if (this.history.length > 200) this.history.shift();
      try { this.o.onRun?.(rec); } catch { /* ignore */ }
      return rec;
    })();
    const tracker = p.then(() => undefined);
    this.inflight.add(tracker);
    void tracker.finally(() => this.inflight.delete(tracker));
    return p;
  }
}
