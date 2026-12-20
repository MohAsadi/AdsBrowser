import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExtCtx, ExtHandler } from './ext.js';
import type { Features } from './features.js';
import { HttpError } from './http.js';
import { arr, bad, bool, exact, int, obj, oneOf, str, strArr, type O } from './validate.js';
import { lintTaskSteps, parseTask, MAX_PROMPT_CHARS, MAX_TASK_STEPS, type Engine, type PlanLine, type TaskStepNode } from '../automation/taskprompt/parse.js';
import { DEFAULT_OPTIONS, TaskError, TaskRunner, type TaskOptions } from '../automation/taskprompt/runner.js';
import { PACES } from '../automation/humanize/index.js';

/**
 * Task Runner routes (docs/TASK-RUNNER.md):
 *   POST /v1/tasks/plan                      {prompt, engine?}            -> parsed steps + plan preview + warnings (nothing is run)
 *   POST /v1/tasks/run                       {prompt | steps, engine?, profileIds, options?} -> 202 run view
 *   GET  /v1/tasks/runs[/:id]                state per profile
 *   POST /v1/tasks/runs/:id/{pause,resume,abort}
 *   POST /v1/tasks/runs/:id/profiles/:pid/{pause,resume,abort}
 * Audit entries carry counts only (never the prompt, URLs or typed text).
 */
const ENGINES = ['google', 'bing', 'duckduckgo'] as const;
const BODY_MAX = 256 * 1024;

function num(o: O, k: string, min: number, max: number): number | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) bad(`${k} must be a number between ${min} and ${max}`);
  return v as number;
}
function range(o: O, k: string, max: number): { minSec: number; maxSec: number } | undefined {
  if (o[k] === undefined) return undefined;
  const r = obj(o[k], k); exact(r, ['minSec', 'maxSec'], k);
  const minSec = num(r, 'minSec', 0, max) ?? 0, maxSec = num(r, 'maxSec', 0, max) ?? minSec;
  if (minSec > maxSec) bad(`${k}: minSec must be <= maxSec`);
  return { minSec, maxSec };
}

export function validateTaskOptions(raw: unknown): Partial<TaskOptions> {
  if (raw === undefined) return {};
  const b = obj(raw, 'options');
  exact(b, ['maxConcurrent', 'startDelay', 'runGap', 'actionPace', 'typoRate', 'allowNoProxy', 'headless', 'keepOpen', 'timeCapMin', 'screenshots'], 'options');
  const out: Partial<TaskOptions> = {};
  const mc = int(b, 'maxConcurrent', { min: 1, max: 10, optional: true }); if (mc !== undefined) out.maxConcurrent = mc;
  const sd = range(b, 'startDelay', 3600); if (sd) out.startDelay = sd;
  const rg = range(b, 'runGap', 3600); if (rg) out.runGap = rg;
  const pace = oneOf(b, 'actionPace', PACES); if (pace) out.actionPace = pace;
  const typo = num(b, 'typoRate', 0, 0.2); if (typo !== undefined) out.typoRate = typo;
  for (const k of ['allowNoProxy', 'headless', 'keepOpen', 'screenshots'] as const) { const v = bool(b, k); if (v !== undefined) out[k] = v; }
  const cap = int(b, 'timeCapMin', { min: 1, max: 240, optional: true }); if (cap !== undefined) out.timeCapMin = cap;
  return out;
}

export function create(ctx: ExtCtx): ExtHandler {
  const { send, readBody, requireProfile, opts } = ctx;
  const f = ctx.features as Features;
  const store = opts.store;
  const allowLocal = opts.tasks?.allowLocal === true;
  const runner = new TaskRunner({
    profileInfo: (id) => { const p = store.get(id); return p ? { id, name: p.name, hasProxy: !!p.proxy, ...(p.deletedAt ? { trashed: true } : {}), ...(p.proxyCheck?.ok && p.proxyCheck.exitIp ? { exitIp: p.proxyCheck.exitIp } : {}) } : undefined; },
    isRunning: (id) => opts.launcher.status(id).running,
    busy: (id) => f.busyKind(id),
    startProfile: (id, headless) => f.taskHost.start(id, headless),
    stopProfile: (id) => f.taskHost.stop(id),
    session: (id, signal, timeoutMs, fn) => f.taskHost.session(id, signal, timeoutMs, fn),
    history: (profileId, message) => {
      try {
        const h = f.runs.manual('task', { profileId, source: 'api', message });
        return { log: (m, st) => h.log(m, st ?? 'ok'), finish: (st, err, summary) => h.finish(st, err, summary) };
      } catch { return undefined; }
    },
    audit: (event, data) => { try { opts.audit?.record(event, data); } catch { /* audit never fails a task */ } },
    allowLocal, searchPerMinute: opts.tasks?.searchPerMinute ?? (Number(process.env.ABX_TASK_SEARCH_PER_MIN) || 6),
    ...(opts.tasks?.deps ?? {}),
  });
  f.addCloser(() => runner.close());
  const needBody = async (req: IncomingMessage) => obj(await readBody(req, BODY_MAX), 'body');
  const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return bad('Invalid path'); } };

  function parseInput(b: O): { steps: TaskStepNode[]; plan: PlanLine[]; warnings: string[] } {
    const engine = oneOf(b, 'engine', ENGINES) as Engine | undefined;
    if ((b.prompt === undefined) === (b.steps === undefined)) bad('Provide exactly one of "prompt" or "steps"');
    if (b.prompt !== undefined) {
      const prompt = str(b, 'prompt', { min: 1, max: MAX_PROMPT_CHARS })!;
      const r = parseTask(prompt, { ...(engine ? { engine } : {}), allowLocal });
      if (!r.ok) throw Object.assign(new HttpError(400, `The prompt was not understood: ${r.errors.map((e) => e.message).join(' | ').slice(0, 600)}`), { errors: r.errors });
      return { steps: r.steps, plan: r.plan, warnings: r.warnings };
    }
    const steps = arr(b, 'steps', { max: MAX_TASK_STEPS, min: 1 })!;
    const errs = lintTaskSteps(steps, { allowLocal });
    if (errs.length) bad(`steps[${errs[0]!.path}]: ${errs[0]!.message}`);
    return { steps: steps as TaskStepNode[], plan: [{ depth: 0, text: `${steps.length} structured step(s)` }], warnings: ['Structured steps were not parsed from text: no plan preview is available.'] };
  }

  async function plan(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req); exact(b, ['prompt', 'engine'], 'body');
    const engine = oneOf(b, 'engine', ENGINES) as Engine | undefined;
    const prompt = str(b, 'prompt', { min: 1, max: MAX_PROMPT_CHARS })!;
    const r = parseTask(prompt, { ...(engine ? { engine } : {}), allowLocal });
    send(res, 200, r);
  }

  async function runTask(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req); exact(b, ['prompt', 'steps', 'engine', 'profileIds', 'options'], 'body');
    const ids = strArr(b, 'profileIds', { min: 1, max: 100, itemMax: 100 })!;
    if (new Set(ids).size !== ids.length) bad('profileIds contains duplicates');
    const options = validateTaskOptions(b.options);
    const input = parseInput(b);
    for (const id of ids) requireProfile(id);
    try { send(res, 202, runner.create({ ...input, profileIds: ids, options })); }
    catch (e) { if (e instanceof TaskError) throw new HttpError(e.status, e.message); throw e; }
  }

  const wrap = <T,>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof TaskError) throw new HttpError(e.status, e.message); throw e; } };

  return async (req, res, url, parts, method) => {
    if (parts[0] !== 'tasks') return false;
    const [, a, id, c, pid, d] = parts;
    const n = parts.length;
    if (a === 'plan' && n === 2) { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await plan(req, res); return true; }
    if (a === 'run' && n === 2) { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await runTask(req, res); return true; }
    if (a !== 'runs') return false;
    if (n === 2) { if (method !== 'GET') throw new HttpError(405, 'Method not allowed'); send(res, 200, { runs: runner.list() }); return true; }
    const rid = dec(id!);
    if (n === 3) { if (method !== 'GET') throw new HttpError(405, 'Method not allowed'); send(res, 200, wrap(() => runner.get(rid))); return true; }
    if (n === 4 && ['pause', 'resume', 'abort'].includes(c!)) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await readBody(req);
      send(res, 200, wrap(() => (c === 'pause' ? runner.pause(rid) : c === 'resume' ? runner.resume(rid) : runner.abort(rid)))); return true;
    }
    if (n === 6 && c === 'profiles' && ['pause', 'resume', 'abort'].includes(d!)) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await readBody(req);
      const p = dec(pid!);
      send(res, 200, wrap(() => (d === 'pause' ? runner.pauseProfile(rid, p) : d === 'resume' ? runner.resumeProfile(rid, p) : runner.abortProfile(rid, p)))); return true;
    }
    return false;
  };
}
void DEFAULT_OPTIONS;
