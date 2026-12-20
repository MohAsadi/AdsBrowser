import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExtCtx, ExtHandler } from './ext.js';
import type { Features } from './features.js';
import { HttpError } from './http.js';
import { runSummaryView, MAX_BATCH_CONCURRENCY } from './runs.js';
import type { RunSpec } from './runs.js';
import type { StoredWorkflow } from './state.js';
import { arr, bad, bool, exact, int, obj, oneOf, str, strArr, validateRobot, validateVars, validateWorkflowInput, type O, type RobotInput, type WorkflowInput } from './validate.js';
import { lintSteps, stepCatalog } from '../automation/steps.js';
import { SITE_PRESETS, WORKFLOW_TEMPLATES } from '../automation/catalog.js';

/**
 * Routes of the "automation" batch: workflow library, catalog (step forms/templates/site presets), async runs with
 * history, run settings and screenshot serving. Scheduler/sync/layout routes live in features.ts (they need its closures).
 * Every handler runs after the global front door (loopback, Bearer, Host/Origin, rate limit).
 */
const MAX_WORKFLOWS = 200;
const MAX_ASYNC_RUN_MS = 3_600_000;
const SHOT_PATH = /^\w[\w .-]{0,80}(\/\w[\w .-]{0,80}){0,3}\.(png|jpe?g)$/i;

export function create(ctx: ExtCtx): ExtHandler {
  const { send, readBody, requireProfile, opts } = ctx;
  const f = ctx.features as Features;
  const state = f.state;
  const runs = f.runs;
  const needBody = async (req: IncomingMessage, max?: number) => obj(await readBody(req, max), 'body');
  const decodeSeg = (s: string) => { try { return decodeURIComponent(s); } catch { return bad('Invalid path'); } };

  // ---------- catalog ----------
  function catalog() {
    return {
      ...stepCatalog(),
      templates: WORKFLOW_TEMPLATES,
      sitePresets: SITE_PRESETS,
      limits: { maxSteps: 500, maxDepth: 6, maxLoop: 1000, maxWorkflows: MAX_WORKFLOWS, maxRunMs: MAX_ASYNC_RUN_MS, maxBatchConcurrency: MAX_BATCH_CONCURRENCY, maxProfilesPerRun: 100, maxRobotSites: 50 },
    };
  }

  // ---------- workflows ----------
  function workflowDoc(b: O, partial: boolean): Omit<StoredWorkflow, 'id' | 'createdAt' | 'updatedAt'> {
    exact(b, ['name', 'description', 'vars', 'steps'], 'workflow');
    const name = str(b, 'name', { optional: partial, min: 1, max: 100 });
    const description = str(b, 'description', { optional: true, max: 500 });
    let vars: StoredWorkflow['vars'];
    if (b.vars !== undefined) vars = validateVars(b.vars, 'vars') as StoredWorkflow['vars'];
    let steps: unknown[] | undefined;
    if (b.steps !== undefined || !partial) {
      steps = arr(b, 'steps', { max: 500 })!;
      // full strict validation (limits, per-step fields); the HttpError carries the step path
      validateWorkflowInput({ workflow: { name: name ?? 'x', ...(vars ? { vars } : {}), steps } });
    }
    return { name: name as string, ...(description !== undefined ? { description } : {}), ...(vars ? { vars } : {}), steps: steps as unknown[] };
  }
  const nameTaken = (name: string, except?: string) => [...state.workflows.values()].some((w) => w.id !== except && w.name.trim().toLowerCase() === name.trim().toLowerCase());

  async function workflowsRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined, action: string | undefined) {
    if (id === 'validate' && action === undefined) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const b = await needBody(req);
      exact(b, ['steps', 'vars', 'name'], 'body');
      const errors = lintSteps(b.steps, { maxSteps: 500, maxDepth: 6 }).map((e) => ({ path: e.path, message: e.message }));
      if (b.vars !== undefined) { try { validateVars(b.vars, 'vars'); } catch (e) { errors.push({ path: '', message: e instanceof HttpError ? e.message : 'Invalid variables' }); } }
      return send(res, 200, { ok: errors.length === 0, errors });
    }
    if (id === undefined) {
      if (method === 'GET') return send(res, 200, { workflows: [...state.workflows.values()].map(workflowView) });
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      if (state.workflows.size >= MAX_WORKFLOWS) bad(`Too many workflows (max ${MAX_WORKFLOWS})`);
      const d = workflowDoc(await needBody(req, 2 * 1024 * 1024), false);
      if (nameTaken(d.name)) throw new HttpError(409, 'A workflow with this name already exists');
      const now = Date.now();
      const w: StoredWorkflow = { id: randomUUID(), createdAt: now, updatedAt: now, ...d };
      state.workflows.set(w.id, w); state.touch();
      return send(res, 201, w);
    }
    if (action !== undefined) throw new HttpError(404, 'Not found');
    const w = state.workflows.get(id);
    if (!w) throw new HttpError(404, 'No such workflow');
    if (method === 'GET') return send(res, 200, w);
    if (method === 'PATCH' || method === 'PUT') {
      const raw = await needBody(req, 2 * 1024 * 1024);
      const d = workflowDoc(raw, method === 'PATCH');
      if (d.name !== undefined && nameTaken(d.name, id)) throw new HttpError(409, 'A workflow with this name already exists');
      if (method === 'PUT' && raw.vars === undefined) delete w.vars;
      if (method === 'PUT' && raw.description === undefined) delete w.description;
      Object.assign(w, Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)), { updatedAt: Date.now() });
      state.touch();
      return send(res, 200, w);
    }
    if (method === 'DELETE') {
      const users = [...state.schedules.values()].filter((s) => 'workflowId' in s.task && s.task.workflowId === id).length;
      if (users) throw new HttpError(409, `The workflow is used by ${users} schedule(s); delete them first`);
      state.workflows.delete(id); state.touch();
      return send(res, 200, { ok: true });
    }
    throw new HttpError(405, 'Method not allowed');
  }
  const workflowView = (w: StoredWorkflow) => ({ id: w.id, name: w.name, description: w.description, stepCount: countSteps(w.steps), varNames: Object.keys(w.vars ?? {}), createdAt: w.createdAt, updatedAt: w.updatedAt });
  function countSteps(steps: unknown[]): number {
    let n = 0;
    for (const s of steps as Array<Record<string, unknown>>) { n++; for (const k of ['steps', 'then', 'else']) if (Array.isArray(s?.[k])) n += countSteps(s[k] as unknown[]); }
    return n;
  }

  // ---------- runs ----------
  async function startRuns(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req, 2 * 1024 * 1024);
    exact(b, ['kind', 'profileIds', 'workflowId', 'workflow', 'robot', 'vars', 'stepTimeoutMs', 'timeoutMs', 'autoStart', 'headless', 'stopAfter', 'concurrency', 'source'], 'body');
    const kind = oneOf(b, 'kind', ['workflow', 'robot'] as const, false)!;
    const ids = strArr(b, 'profileIds', { min: 1, max: 100, itemMax: 100 })!;
    if (new Set(ids).size !== ids.length) bad('profileIds contains duplicates');
    for (const id of ids) { if (requireProfile(id).deletedAt) bad('A profile is in the trash'); }
    const autoStart = bool(b, 'autoStart') === true, headless = bool(b, 'headless') === true, stopAfter = bool(b, 'stopAfter') === true;
    const concurrency = int(b, 'concurrency', { min: 1, max: MAX_BATCH_CONCURRENCY, optional: true }) ?? 3;
    const source = oneOf(b, 'source', ['ui', 'api', 'cli'] as const) ?? 'api';
    const timeoutMs = int(b, 'timeoutMs', { min: 1000, max: MAX_ASYNC_RUN_MS, optional: true }) ?? 600_000;
    let base: Omit<RunSpec, 'profileId'>;
    if (kind === 'workflow') {
      if ((b.workflowId === undefined) === (b.workflow === undefined)) bad('Provide exactly one of "workflowId" or "workflow"');
      if (b.robot !== undefined) bad('"robot" is only valid for kind "robot"');
      let saved: StoredWorkflow | undefined;
      let wfBody: O;
      if (b.workflowId !== undefined) {
        saved = state.workflows.get(str(b, 'workflowId', { min: 1, max: 100 })!);
        if (!saved) throw new HttpError(404, 'No such workflow');
        wfBody = { name: saved.name, ...(saved.vars ? { vars: saved.vars } : {}), steps: saved.steps };
      } else wfBody = obj(b.workflow, 'workflow');
      const input: WorkflowInput = validateWorkflowInput({ workflow: wfBody, ...(b.vars !== undefined ? { vars: b.vars } : {}), ...(b.stepTimeoutMs !== undefined ? { stepTimeoutMs: b.stepTimeoutMs } : {}) });
      input.timeoutMs = timeoutMs;
      base = { kind, source, workflow: { input, ...(saved ? { id: saved.id, name: saved.name } : {}) }, autoStart, headless, stopAfter, ownShots: true };
    } else {
      if (b.workflowId !== undefined || b.workflow !== undefined || b.vars !== undefined) bad('workflow fields are only valid for kind "workflow"');
      const robot: RobotInput = validateRobot(obj(b.robot, 'robot'));
      robot.timeoutMs = Math.min(timeoutMs, MAX_ASYNC_RUN_MS);
      base = { kind, source, robot, autoStart, headless, stopAfter };
    }
    if (ids.length === 1) {
      const id = ids[0]!;
      const busy = f.busyKind(id);
      if (busy) throw new HttpError(409, `Profile is busy (${busy})`);
      if (!autoStart && !opts.launcher.status(id).running) throw new HttpError(409, 'Profile is not running (start it, or enable auto-start)');
    }
    const { batchId, runs: made } = runs.enqueue(ids.map((profileId) => ({ ...base, profileId })), concurrency);
    send(res, 202, { batchId, runs: made.map(runSummaryView) });
  }

  function listRuns(res: ServerResponse, url: URL) {
    const q = url.searchParams;
    const lim = q.get('limit') === null ? 100 : Number(q.get('limit'));
    if (!Number.isInteger(lim) || lim < 1 || lim > 1000) bad('limit must be 1..1000');
    const status = q.get('status') ?? undefined;
    if (status && !['queued', 'running', 'ok', 'error', 'aborted'].includes(status)) bad('Unknown status filter');
    const kind = q.get('kind') ?? undefined;
    if (kind && !['workflow', 'robot', 'sync', 'start', 'stop', 'task'].includes(kind)) bad('Unknown kind filter');
    const short = (k: string) => { const v = q.get(k); if (v && v.length > 100) bad('Filter too long'); return v ?? undefined; };
    const since = q.get('since') === null ? undefined : Number(q.get('since'));
    if (since !== undefined && (!Number.isInteger(since) || since < 0)) bad('since must be an epoch-ms integer');
    let list = runs.list({ status, kind, profileId: short('profileId'), batchId: short('batchId'), scheduleId: short('scheduleId'), workflowId: short('workflowId'), since, limit: q.get('active') === '1' ? 1000 : lim });
    if (q.get('active') === '1') list = list.filter((r) => r.status === 'queued' || r.status === 'running').slice(0, lim);
    send(res, 200, { runs: list.map(runSummaryView), total: state.runs.size });
  }

  async function runsRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined, action: string | undefined, arg: string | undefined, url: URL) {
    if (id === undefined) {
      if (method === 'GET') return listRuns(res, url);
      if (method === 'POST') return startRuns(req, res);
      throw new HttpError(405, 'Method not allowed');
    }
    if (id === 'settings') {
      if (action !== undefined) throw new HttpError(404, 'Not found');
      if (method === 'GET') return send(res, 200, retention());
      if (method !== 'PATCH' && method !== 'PUT') throw new HttpError(405, 'Method not allowed');
      const b = await needBody(req); exact(b, ['maxRuns', 'maxDays'], 'body');
      const maxRuns = int(b, 'maxRuns', { min: 1, max: 5000, optional: true }), maxDays = int(b, 'maxDays', { min: 0, max: 3650, optional: true });
      if (maxRuns === undefined && maxDays === undefined) bad('Nothing to update');
      if (maxRuns !== undefined) state.settings.runMaxRuns = maxRuns;
      if (maxDays !== undefined) state.settings.runMaxDays = maxDays;
      runs.prune(); state.touch();
      return send(res, 200, retention());
    }
    if (id === 'abort' && action === undefined) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const b = await needBody(req); exact(b, ['batchId', 'ids'], 'body');
      if ((b.batchId === undefined) === (b.ids === undefined)) bad('Provide exactly one of "batchId" or "ids"');
      let n = 0;
      if (b.batchId !== undefined) n = runs.abortBatch(str(b, 'batchId', { min: 1, max: 100 })!);
      else for (const i of strArr(b, 'ids', { min: 1, max: 200, itemMax: 100 })!) if (runs.abort(i)) n++;
      return send(res, 200, { ok: true, aborted: n });
    }
    if (id === 'clear' && action === undefined) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await readBody(req);
      return send(res, 200, { ok: true, removed: runs.clearFinished() });
    }
    const run = runs.get(id);
    if (!run) throw new HttpError(404, 'No such run');
    if (action === undefined) {
      if (method === 'GET') {
        const from = url.searchParams.get('logsFrom') === null ? 0 : Number(url.searchParams.get('logsFrom'));
        if (!Number.isInteger(from) || from < 0) bad('logsFrom must be a non-negative integer');
        return send(res, 200, { ...run, logs: run.logs.slice(from), logsFrom: from, logCount: run.logs.length });
      }
      if (method === 'DELETE') { runs.delete(id); return send(res, 200, { ok: true }); }
      throw new HttpError(405, 'Method not allowed');
    }
    if (action === 'abort') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await readBody(req);
      return send(res, 200, { ok: true, aborted: runs.abort(id) });
    }
    if (action === 'screenshots' && arg !== undefined) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      return shot(res, run, arg);
    }
    throw new HttpError(404, 'Not found');
  }
  const retention = () => ({ maxRuns: state.settings.runMaxRuns ?? 200, maxDays: state.settings.runMaxDays ?? 30, total: state.runs.size });

  /** Serve a recorded screenshot. The client only supplies an INDEX; the path comes from the record and is re-checked. */
  async function shot(res: ServerResponse, run: NonNullable<ReturnType<typeof runs.get>>, arg: string) {
    if (!/^\d{1,3}$/.test(arg)) throw new HttpError(404, 'No such screenshot');
    const entry = run.screenshots[Number(arg)];
    if (!entry || !SHOT_PATH.test(entry.path)) throw new HttpError(404, 'No such screenshot');
    const root = run.shotRoot ? resolve(f.shotDir, run.shotRoot) : f.shotDir;
    const full = resolve(root, entry.path);
    if (!full.startsWith(root + sep) || (run.shotRoot !== undefined && !/^[0-9a-f-]{36}$/i.test(run.shotRoot))) throw new HttpError(404, 'No such screenshot');
    const type = /\.png$/i.test(full) ? 'image/png' : /\.jpe?g$/i.test(full) ? 'image/jpeg' : undefined;
    if (!type) throw new HttpError(404, 'No such screenshot');
    let data: Buffer;
    try { data = await readFile(full); } catch { throw new HttpError(404, 'The screenshot file is gone'); }
    res.writeHead(200, {
      'content-type': type, 'content-length': data.length, 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'content-disposition': 'inline',
    });
    res.end(data);
  }

  return async (req, res, url, parts, method) => {
    const [r1, r2, r3, r4] = parts;
    const n = parts.length;
    switch (r1) {
      case 'automation':
        if (n !== 2 || r2 !== 'catalog') return false;
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        send(res, 200, catalog()); return true;
      case 'workflows':
        if (n > 3) return false;
        await workflowsRoute(req, res, method, r2 === undefined ? undefined : decodeSeg(r2), r3); return true;
      case 'runs':
        if (n > 4) return false;
        await runsRoute(req, res, method, r2 === undefined ? undefined : decodeSeg(r2), r3, r4, url); return true;
    }
    return false;
  };
}
