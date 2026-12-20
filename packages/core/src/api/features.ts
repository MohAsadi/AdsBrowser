/**
 * Product-surface routes for the library modules (proxy tools, bulk import, templates, cookies, history,
 * bundles, automation, sync, layout, schedules, statuses, extensions, audit, quick profiles, passwords).
 * server.ts keeps the security front door (Host/Origin/auth/rate limit) and dispatches here afterwards.
 * Every thrown HttpError message is fixed text; anything else becomes a generic 500 in server.ts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { lookup as dnsLookupDefault } from 'node:dns';
import { isIP } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { basename, isAbsolute, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { LauncherError } from '../launcher/launcher.js';
import { ProfilePasswordError, type Profile, type ProfileData, type ProxyCheckSummary } from '../store/profileStore.js';
import type { ApiOptions } from './server.js';
import { ApiState, type StoredRotation, type StoredSchedule, type StoredSettings, type StoredTask } from './state.js';
import { HttpError } from './http.js';
import {
  arr, bad, bool, exact, int, maskProxy, num, obj, oneOf, proxyFromInput, proxyOrBad, proxyReason, str, strArr,
  validateProfileData, validateRobot, validateTemplate, validateWorkflowInput, type O, type ProfileDeps, type RobotInput, type WorkflowInput,
} from './validate.js';
import { parseProxyList } from '../proxy/parse.js';
import { assignProxies, type ProxyEntry, type ProxyStatus } from '../proxy/assign.js';
import { checkProxies } from '../proxy/check.js';
import { BLOCKED_TARGET, ChangeIpUrlError, isPrivateAddress, privateName, MAX_ROTATION_SEC, MIN_ROTATION_SEC, RotationScheduler, callChangeIpUrl, systemClock, validateChangeIpUrl, type ChangeIpOptions, type ChangeIpResult } from '../proxy/rotation.js';
import type { ProxyConfig } from '../engine/adapter.js';
import { parseBulkImport, parseBulkRecords, BulkImportError, type BulkField } from '../data/bulkImport.js';
import { readXlsx, XlsxError } from '../data/xlsx.js';
import { applyTemplate, TemplateError } from '../data/templates.js';
import { MacroError } from '../data/macros.js';
import { CookieParseError, parseCookies, serializeCookies, type CookieFormat } from '../data/cookies.js';
import { BundleError, exportBundleAsync, importBundleAsync } from '../data/bundle.js';
import type { HistoryAction } from '../data/history.js';
import {
  CdpClient, applyLayout, exportCookies, exportLocalStorage, importCookies, importLocalStorage, runCookieRobot, runWorkflow, Scheduler, Synchronizer, tileLayout,
  type CdpTransport, type Clock, type Schedule, type TargetInfo,
} from '../automation/index.js';
import { ExtensionError } from '../features/extensions.js';
import { RunManager, type RunHooks, type RunSpec } from './runs.js';
import type { TabHandle, TabHost, WorkflowResult } from '../automation/workflow.js';
import type { RobotReport } from '../automation/robot.js';
import { validateStartPages } from '../features/validate.js';
import { accountStoreFor, workflowSecretsFor } from './accounts/store.js';

/** What the feature routes need from a CDP connection (CdpClient satisfies this). */
export interface CdpLike extends CdpTransport {
  close(): Promise<void>;
  firstPage(): Promise<CdpTransport & { close(): Promise<void> }>;
  getTargets(): Promise<TargetInfo[]>;
  onceClosed?(h: () => void): void;
  /** Open a new tab (workflow tab steps); optional so fakes without it simply refuse those steps. */
  createPage?(url?: string): Promise<CdpTransport & { close(closeTarget?: boolean): Promise<void> }>;
}

export interface FeatureDeps {
  opts: ApiOptions;
  send(res: ServerResponse, status: number, body: unknown): void;
  readBody(req: IncomingMessage, max?: number): Promise<any>;
  requireProfile(id: string): Profile;
}

const HISTORY_ACTIONS: HistoryAction[] = ['created', 'started', 'stopped', 'renamed', 'trashed', 'restored', 'cookies_imported', 'cookies_exported', 'localstorage_imported', 'localstorage_exported', 'proxy_changed', 'status_changed', 'tags_changed', 'notes_changed', 'group_changed'];
const BULK_FIELDS: BulkField[] = ['name', 'group', 'tags', 'notes', 'proxy', 'startUrls', 'login', 'email', 'os'];
const MAX_PROFILES_PER_CALL = 500;
const BIG_BODY = 8 * 1024 * 1024;
const XLSX_BODY = 12 * 1024 * 1024; // base64 of an <= 8 MiB workbook
const unrefClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const LS_MAX_ORIGINS = 20;
const LS_MAX_BYTES = 1_000_000;        // import: keys+values (also the request-body cap)
const LS_MAX_EXPORT_BYTES = 4_000_000; // export: refuse to ship more than this back
const LS_MAX_ITEMS = 5000;
const MAX_ROTATIONS = 100;
const CHANGE_IP_COOLDOWN_MS = 5_000;   // manual "change IP now" calls per rotation
const DEFAULT_TRASH_DAYS = 30;
const MAX_TRASH_DAYS = 3650;

/** Effective, operator-visible settings (see GET /v1/settings). */
export interface ApiSettings { oneByOne: boolean; trashRetentionDays: number }

const launcherStatus = { not_found: 404, already_running: 409, trashed: 409, no_engine: 503, start_failed: 502, locked: 423, engine_drift: 409, geo_lookup_failed: 502 } as const;
export function launcherHttpError(e: LauncherError): HttpError { return new HttpError(launcherStatus[e.code], e.message); }

function abortSleep(signal: AbortSignal) {
  return (ms: number) => new Promise<void>((resolveSleep) => {
    if (signal.aborted) return resolveSleep();
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolveSleep(); }
    signal.addEventListener('abort', done, { once: true });
  });
}

function scrub(msg: string | undefined, p: ProxyConfig): string | undefined {
  if (!msg) return msg;
  return p.password ? msg.split(p.password).join('***') : msg;
}

export function createFeatures(deps: FeatureDeps) {
  const { opts, send, readBody, requireProfile } = deps;
  const { store, launcher } = opts;
  const state = new ApiState(opts.state);
  const connect = opts.connectCdp ?? ((ws: string) => CdpClient.connect(ws, { timeoutMs: 20000 }) as Promise<CdpLike>);
  const shotDir = opts.state?.dir ? resolve(opts.state.dir, 'screenshots') : resolve(tmpdir(), 'abx-screenshots');
  const profileDeps = (): ProfileDeps => ({ statuses: opts.statuses, knownExtension: opts.extensions ? (id) => { try { return !!opts.extensions!.get(id); } catch { return false; } } : undefined });

  const rec = (action: HistoryAction, profileId: string, extra: { before?: unknown; after?: unknown; details?: Record<string, unknown>; user?: string } = {}) => state.record({ profileId, action, ...extra });

  // ---------- password attempt throttle (per profile AND client) ----------
  // A wrong-password lockout must not let anyone holding the API key lock the owner out of a profile: counters are
  // per (profile, client) with a backoff that decays (one step per minute), plus a high per-profile ceiling.
  const fails = new Map<string, { n: number; last: number }>();
  const clientOf = (req: IncomingMessage) => createHash('sha256').update(String(req.headers['user-agent'] ?? '')).digest('hex').slice(0, 12);
  const decayed = (f: { n: number; last: number } | undefined, now: number) => (f ? Math.max(0, f.n - Math.floor((now - f.last) / 60_000)) : 0);
  const waitMs = (n: number) => (n < 3 ? 0 : Math.min(60_000, 1000 * 2 ** (n - 3)));
  function throttle(id: string, req: IncomingMessage) {
    const now = Date.now();
    const f = fails.get(`${id}|${clientOf(req)}`);
    const n = decayed(f, now);
    if (f && n >= 3 && now - f.last < waitMs(n)) throw new HttpError(429, 'Too many wrong passwords; try again later');
    let total = 0;
    for (const [k, v] of fails) if (k.startsWith(`${id}|`)) total += decayed(v, now);
    if (total >= 40) throw new HttpError(429, 'Too many wrong passwords; try again later');
  }
  function failed(id: string, req: IncomingMessage) {
    const now = Date.now(), k = `${id}|${clientOf(req)}`;
    const f = fails.get(k);
    fails.set(k, { n: decayed(f, now) + 1, last: now });
    if (fails.size > 1000) for (const [kk, v] of fails) if (decayed(v, now) === 0) fails.delete(kk);
  }
  const clearFails = (id: string, req: IncomingMessage) => { fails.delete(`${id}|${clientOf(req)}`); };

  // ---------- heavy key-derivation endpoints (bundle export/import, KDF upgrade) ----------
  // scrypt/argon2 cost CPU; allow one at a time and a small number per minute so they cannot starve the event loop.
  let heavyBusy = false;
  const heavyHits: number[] = [];
  async function heavy<T>(fn: () => Promise<T> | T): Promise<T> {
    const now = Date.now();
    while (heavyHits.length && now - heavyHits[0]! > 60_000) heavyHits.shift();
    if (heavyBusy || heavyHits.length >= 10) throw new HttpError(429, 'Busy; try again shortly');
    heavyHits.push(now); heavyBusy = true;
    try { return await fn(); } finally { heavyBusy = false; }
  }

  // ---------- proxy host guard (SSRF / internal port scan through proxy checks) ----------
  const proxyDns = (opts.changeIp?.dnsLookup ?? dnsLookupDefault) as unknown as (h: string, o: { all: true }, cb: (e: Error | null, a?: Array<{ address: string }>) => void) => void;
  /** Returns the config to actually connect with (host pinned to the validated address) or undefined when refused. */
  async function guardProxy(p: ProxyConfig): Promise<ProxyConfig | undefined> {
    if (opts.allowPrivateProxyCheck === true) return p;
    const host = p.host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    if (isIP(host)) return isPrivateAddress(host) ? undefined : p;
    if (privateName(host)) return undefined;
    const addrs = await new Promise<Array<{ address: string }> | undefined>((r) => proxyDns(host, { all: true }, (e, a) => r(e || !a?.length ? undefined : a)));
    if (!addrs || addrs.some((a) => isPrivateAddress(a.address))) return undefined;
    return { ...p, host: addrs[0]!.address };
  }
  const CHECK_FAILED = 'Proxy check failed';
  const CHECK_BLOCKED = 'Proxy host is not allowed (private/loopback address)';

  const closers: Array<() => Promise<void> | void> = [];

  // ---------- busy leases + CDP ----------
  const busy = new Map<string, { kind: string; ac: AbortController }>();
  const openClients = new Set<CdpLike>();

  async function exclusive<T>(ids: string[], kind: string, timeoutMs: number, ext: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    for (const id of ids) if (busy.has(id)) throw new HttpError(409, `Profile is busy (${busy.get(id)!.kind})`);
    const ac = new AbortController();
    const entry = { kind, ac };
    for (const id of ids) busy.set(id, entry);
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    const onExt = () => ac.abort();
    if (ext?.aborted) ac.abort(); else ext?.addEventListener('abort', onExt, { once: true });
    try { return await fn(ac.signal); }
    finally {
      clearTimeout(timer); ext?.removeEventListener('abort', onExt);
      for (const id of ids) if (busy.get(id) === entry) busy.delete(id);
    }
  }

  async function withBrowser<T>(id: string, fn: (c: CdpLike) => Promise<T>, signal?: AbortSignal, raw = false): Promise<T> {
    const st = launcher.status(id);
    if (!st.running || !st.wsEndpoint) throw new HttpError(409, 'Profile is not running');
    let c: CdpLike;
    try { c = await connect(st.wsEndpoint); } catch { throw new HttpError(502, 'Could not connect to the profile browser'); }
    openClients.add(c);
    const onAbort = () => { void c.close().catch(() => undefined); };
    if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    try { return await fn(c); }
    catch (e) { if (raw || e instanceof HttpError) throw e; throw new HttpError(502, 'Browser command failed'); }
    finally { signal?.removeEventListener('abort', onAbort); openClients.delete(c); await c.close().catch(() => undefined); }
  }

  function abortProfile(id: string) {
    busy.get(id)?.ac.abort();
    if (syncSession?.ids.includes(id)) void stopSync();
  }

  // ---------- robot / workflow (shared with the scheduler) ----------
  async function doRobot(id: string, input: RobotInput, ext?: AbortSignal, hooks?: Pick<RunHooks, 'onSite'>): Promise<RobotReport> {
    const { timeoutMs, ...ro } = input;
    return exclusive([id], 'robot', timeoutMs ?? 120_000, ext, (signal) => withBrowser(id, async (c) => {
      const page = await c.firstPage();
      try {
        const rep = await runCookieRobot(page, { ...ro, signal, sleep: abortSleep(signal), ...(hooks?.onSite ? { onSite: hooks.onSite } : {}) });
        if (signal.aborted) rep.aborted = true; // an abort during the last site's dwell is still an abort
        return rep;
      }
      finally { await page.close().catch(() => undefined); }
    }, signal));
  }

  const RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$) *(\.|$)/i;
  /** Screenshot writer confined to <shotDir>/<root> ("" = the shared legacy folder). `path` is the user's relative path. */
  const confinedWriter = (root: string, onShot?: RunHooks['onShot']) => async (p: string, data: Buffer) => {
    const rel = p.replace(/\\/g, '/');
    if (!/^\w[\w .-]{0,80}(\/\w[\w .-]{0,80}){0,3}\.(png|jpe?g)$/i.test(rel)) throw new Error('Screenshot path not allowed (use a relative path such as shots/a.png)');
    if (rel.split('/').some((seg) => RESERVED_DEVICE.test(seg.normalize('NFKC')) || /[²³¹]/.test(seg.split('.')[0]) && /^(com|lpt)/i.test(seg))) throw new Error('Screenshot path not allowed');
    const base = root ? resolve(shotDir, root) : shotDir;
    const full = resolve(base, rel);
    if (!full.startsWith(base + sep)) throw new Error('Screenshot path not allowed');
    await mkdir(resolve(full, '..'), { recursive: true });
    await writeFile(full, data);
    onShot?.({ path: rel, size: data.length, format: /\.png$/i.test(rel) ? 'png' : 'jpeg' });
  };

  async function doWorkflow(id: string, input: WorkflowInput, ext?: AbortSignal, hooks?: Partial<RunHooks>, shotRoot = '') {
    return exclusive([id], 'workflow', input.timeoutMs ?? 120_000, ext, (signal) => withBrowser(id, async (c) => {
      const page = await c.firstPage();
      const tabs: TabHost | undefined = c.createPage ? {
        open: async (url): Promise<TabHandle> => {
          const p = await c.createPage!(url);
          return { page: p, close: () => p.close(true), detach: () => p.close(false) };
        },
      } : undefined;
      try {
        return await runWorkflow(page, input.workflow, {
          signal, vars: input.vars, stepTimeoutMs: input.stepTimeoutMs, maxSteps: 2000, sleep: abortSleep(signal), tabs,
          writeFile: confinedWriter(shotRoot, hooks?.onShot), ...(hooks?.onLog ? { onLog: hooks.onLog } : {}),
          secrets: workflowSecretsFor(accountStoreFor(opts), id), // platform accounts (fillAccount / typeTotp), resolved for THIS profile only
        });
      } finally { await page.close().catch(() => undefined); }
    }, signal));
  }

  // ---------- sync ----------
  interface SyncSession { sync: Synchronizer; clients: CdpLike[]; pages: Array<{ close(): Promise<void> }>; ids: string[]; master: string; startedAt: number; lease: { ac: AbortController }; texts: Set<string>; rec: ReturnType<RunManager['manual']> }
  let syncSession: SyncSession | undefined;
  let syncStarting = false;

  async function stopSync(): Promise<boolean> {
    const s = syncSession;
    if (!s) return false;
    syncSession = undefined;
    for (const id of s.ids) if (busy.get(id) === s.lease) busy.delete(id);
    await s.sync.stop().catch(() => undefined);
    s.rec.finish('ok', undefined, { replayed: s.sync.replayed, followers: s.ids.length - 1 });
    await Promise.all(s.pages.map((p) => p.close().catch(() => undefined)));
    await Promise.all(s.clients.map((c) => { openClients.delete(c); return c.close().catch(() => undefined); }));
    return true;
  }

  async function startSync(master: string, followers: string[]) {
    if (syncSession || syncStarting) throw new HttpError(409, 'A sync session is already running; stop it first');
    const ids = [master, ...followers];
    for (const id of ids) {
      requireProfile(id);
      if (!launcher.status(id).running) throw new HttpError(409, 'All synced profiles must be running');
      if (busy.has(id)) throw new HttpError(409, `Profile is busy (${busy.get(id)!.kind})`);
    }
    syncStarting = true;
    const lease = { kind: 'sync', ac: new AbortController() };
    for (const id of ids) busy.set(id, lease);
    const clients: CdpLike[] = []; const pages: Array<{ close(): Promise<void> }> = [];
    try {
      const members: Array<{ id: string; page: CdpTransport }> = [];
      for (const id of ids) {
        const ws = launcher.status(id).wsEndpoint!;
        let c: CdpLike;
        try { c = await connect(ws); } catch { throw new HttpError(502, 'Could not connect to a profile browser'); }
        clients.push(c); openClients.add(c);
        try { const p = await c.firstPage(); pages.push(p); members.push({ id, page: p }); } catch { throw new HttpError(502, 'Browser command failed'); }
      }
      const sync = new Synchronizer({ master: members[0]!, followers: members.slice(1) });
      try { await sync.start(); } catch { throw new HttpError(502, 'Browser command failed'); }
      const rec = runs.manual('sync', { profileId: master, source: 'api', message: `sync started: 1 master, ${followers.length} follower(s)` });
      syncSession = { sync, clients, pages, ids, master, startedAt: Date.now(), lease, texts: new Set(), rec };
      clients.forEach((c, i) => c.onceClosed?.(() => {
        if (!syncSession || syncSession.sync !== sync) return;
        if (i === 0) void stopSync(); else sync.removeFollower(ids[i]!);
      }));
    } catch (e) {
      for (const id of ids) if (busy.get(id) === lease) busy.delete(id);
      await Promise.all(pages.map((p) => p.close().catch(() => undefined)));
      await Promise.all(clients.map((c) => { openClients.delete(c); return c.close().catch(() => undefined); }));
      throw e;
    } finally { syncStarting = false; }
  }

  // ---------- run manager (history + async queue; shared by routes, UI, CLI/MCP and the scheduler) ----------
  const runs = new RunManager({
    state,
    execWorkflow: (id, input, signal, hooks, root) => doWorkflow(id, input, signal, hooks, root),
    execRobot: (id, input, signal, hooks) => doRobot(id, input, signal, hooks),
    profileName: (id) => store.get(id)?.name,
    isRunning: (id) => launcher.status(id).running,
    busyKind: (id) => busy.get(id)?.kind,
    startProfile: async (id, headless) => {
      try { await startQueued(() => launcher.start(id, { headless })); }
      catch (e) { if (e instanceof LauncherError) throw new HttpError(launcherStatus[e.code], `launch failed: ${e.code}`); throw e; }
      state.record({ profileId: id, action: 'started', user: 'automation', details: { headless } });
    },
    stopProfile: async (id) => { if (await launcher.stop(id)) state.record({ profileId: id, action: 'stopped', user: 'automation' }); },
    removeShots: (root) => { if (/^[0-9a-f-]{36}$/i.test(root)) { try { rmSync(resolve(shotDir, root), { recursive: true, force: true }); } catch { /* best effort */ } } },
  });

  function syncStatus() {
    const s = syncSession;
    if (!s) return { running: false };
    return {
      running: true, paused: s.sync.isPaused, master: s.master, followers: s.ids.slice(1), startedAt: s.startedAt, runId: s.rec.run.id,
      replayed: s.sync.replayed, members: s.ids.map((id) => ({ id, name: store.get(id)?.name, role: id === s.master ? 'master' : 'follower', hasText: s.texts.has(id), connected: id === s.master || s.sync.followerIds.includes(id) })),
    };
  }

  // ---------- scheduler ----------
  const scheduler = new Scheduler({
    clock: unrefClock,
    onRun: (r) => {
      const s = state.schedules.get(r.jobId);
      if (s?.schedule.kind === 'once') { state.schedules.delete(r.jobId); state.touch(); }
    },
  });

  /** The workflow input of a scheduled task: inline, or the CURRENT version of a saved workflow. */
  function taskWorkflowInput(task: Extract<StoredTask, { type: 'workflow' }>): WorkflowInput {
    if (task.workflowId === undefined) return validateWorkflowInput(task.input as O);
    const wf = state.workflows.get(task.workflowId);
    if (!wf) throw new HttpError(404, 'The saved workflow was deleted');
    return validateWorkflowInput({ workflow: { name: wf.name, ...(wf.vars ? { vars: wf.vars } : {}), steps: wf.steps }, ...((task.input ?? {}) as O) });
  }

  async function runStored(s: StoredSchedule, signal: AbortSignal): Promise<void> {
    const task = s.task;
    try {
      if (task.type === 'start' || task.type === 'stop') {
        const m = runs.manual(task.type, { profileId: task.profileId, source: 'schedule', scheduleId: s.id });
        try {
          if (task.type === 'start') {
            try { await startQueued(() => launcher.start(task.profileId, { headless: task.headless === true })); }
            catch (e) { if (e instanceof LauncherError) throw new HttpError(launcherStatus[e.code], `launch failed: ${e.code}`); throw e; }
            state.record({ profileId: task.profileId, action: 'started', user: 'schedule' });
          } else {
            abortProfile(task.profileId);
            if (await launcher.stop(task.profileId)) state.record({ profileId: task.profileId, action: 'stopped', user: 'schedule' });
          }
          m.finish('ok');
        } catch (e) { m.finish('error', e instanceof HttpError ? e.message : 'Task failed'); throw e; }
        return;
      }
      const spec: RunSpec = {
        kind: task.type, profileId: task.profileId, source: 'schedule', scheduleId: s.id,
        autoStart: task.autoStart === true, headless: task.headless === true, stopAfter: task.stopAfter === true,
        ...(task.type === 'robot' ? { robot: validateRobot(task.input) } : (() => {
          const input = taskWorkflowInput(task);
          const wf = task.workflowId ? state.workflows.get(task.workflowId) : undefined;
          return { workflow: { input, ...(wf ? { id: wf.id, name: wf.name } : {}) } };
        })()),
      };
      const { run } = await runs.runNow(spec, signal);
      if (run.status === 'error') throw new HttpError(run.errorCode ?? 500, run.error ?? 'Task failed');
    } catch (e) { throw new Error(e instanceof HttpError ? e.message : 'Task failed'); }
  }

  function arm(s: StoredSchedule) {
    scheduler.add({ id: s.id, schedule: s.schedule, task: ({ signal }) => runStored(s, signal) });
  }
  for (const s of [...state.schedules.values()]) {
    try {
      if (s.enabled === false) continue; // paused schedules stay stored but are not armed
      // A one-off job whose time already passed (e.g. while the app was closed) is dropped, never run late.
      if (s.schedule.kind === 'once' && s.schedule.at <= Date.now()) throw new Error('missed');
      arm(s);
    } catch { state.schedules.delete(s.id); state.touch(); }
  }

  // ---------- helpers ----------
  const nameSet = () => new Set([...store.list(), ...store.list({ trash: true })].map((p) => p.name.trim().toLowerCase()));
  const needBody = async (req: IncomingMessage, max?: number) => obj(await readBody(req, max), 'body');
  const decodeSeg = (s: string) => { try { return decodeURIComponent(s); } catch { return bad('Invalid path'); } };
  const profileIds = (b: O, key = 'profileIds', max = MAX_PROFILES_PER_CALL) => {
    const ids = strArr(b, key, { max, itemMax: 100, min: 1 })!;
    if (new Set(ids).size !== ids.length) bad(`${key} contains duplicates`);
    return ids;
  };
  function createProfile(data: ProfileData, user?: string): Profile {
    const p = store.create(data);
    rec('created', p.id, { user, details: { name: p.name } });
    return p;
  }
  const entriesOf = (arrIn: unknown[], what: string): Array<{ proxy: ProxyConfig; status?: ProxyStatus }> => arrIn.map((x, i) => {
    let inner: unknown = x; let status: ProxyStatus | undefined;
    if (x && typeof x === 'object' && !Array.isArray(x) && 'proxy' in (x as O)) {
      const o = x as O; exact(o, ['proxy', 'status'], `${what}[${i}]`);
      inner = o.proxy; status = oneOf(o, 'status', ['working', 'dead', 'unknown'] as const);
    }
    return { proxy: proxyOrBad(inner, `${what}[${i}]`), status };
  });

  /**
   * Check the profile's SAVED proxy with the stored password (server-side only), through the same SSRF guard as /v1/proxies/check.
   * Persists and returns the sanitized summary; the proxy and its password are never part of the response.
   */
  async function profileProxyCheck(req: IncomingMessage, res: ServerResponse, id: string) {
    const p = requireProfile(id);
    exact(await needBody(req), [], 'body');
    if (!p.proxy) throw new HttpError(409, 'Profile has no proxy');
    const proxy = p.proxy;
    const pinned = await guardProxy(proxy);
    let summary: ProxyCheckSummary, error: string | undefined;
    if (!pinned) { summary = { at: Date.now(), ok: false }; error = CHECK_BLOCKED; }
    else {
      const [r] = await checkProxies([pinned], { ...(opts.proxyCheck ?? {}), concurrency: 1 });
      summary = { at: Date.now(), ok: r!.ok, ...(r!.ok ? {
        ...(r!.country ? { country: r!.country } : {}), ...(r!.exitIp ? { exitIp: r!.exitIp } : {}),
        ...((r as { city?: string }).city ? { city: (r as { city?: string }).city } : {}),
      } : {}), latencyMs: r!.latencyMs };
      if (!r!.ok) error = CHECK_FAILED;
    }
    // The proxy may have been replaced while the check ran: then the result belongs to the old one and is not stored.
    const now = store.get(id);
    if (now && JSON.stringify(now.proxy ?? null) === JSON.stringify(proxy)) store.update(id, { proxyCheck: summary });
    opts.audit?.record('proxy.check', { profileId: id, ok: summary.ok });
    send(res, 200, { ...summary, ...(error ? { error } : {}) });
  }

  // ---------- route groups ----------
  async function proxiesRoute(req: IncomingMessage, res: ServerResponse, method: string, sub: string | undefined) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const b = await needBody(req);
    if (sub === 'parse') {
      exact(b, ['text'], 'body');
      const text = str(b, 'text', { max: 1_000_000 })!;
      if (text.split('\n').length > 5000) bad('Too many lines (max 5000)');
      const { lines } = parseProxyList(text);
      return send(res, 200, {
        proxies: lines.filter((l) => l.proxy).map((l) => ({ line: l.line, proxy: maskProxy(l.proxy!) })),
        errors: lines.filter((l) => l.error).map((l) => ({ line: l.line, error: `Invalid proxy (${proxyReason(l.error!)})` })),
      });
    }
    if (sub === 'check') {
      exact(b, ['proxy', 'proxies', 'timeoutMs', 'concurrency'], 'body');
      if ((b.proxy === undefined) === (b.proxies === undefined)) bad('Provide exactly one of "proxy" or "proxies"');
      const list = b.proxy !== undefined ? [b.proxy] : arr(b, 'proxies', { max: 50, min: 1 })!;
      const parsed = list.map((x) => proxyFromInput(x));
      const valid = parsed.flatMap((p, index) => ('proxy' in p ? [{ index, proxy: p.proxy }] : []));
      const pinned = await Promise.all(valid.map((v) => guardProxy(v.proxy)));
      const allowed = valid.map((v, k) => ({ v, k })).filter((x) => pinned[x.k]);
      const raw = await checkProxies(allowed.map((x) => pinned[x.k]!), {
        ...(opts.proxyCheck ?? {}), timeoutMs: int(b, 'timeoutMs', { min: 1000, max: 30000, optional: true }) ?? opts.proxyCheck?.timeoutMs,
        concurrency: int(b, 'concurrency', { min: 1, max: 10, optional: true }) ?? 5,
      });
      const results: any[] = valid.map(() => ({ ok: false, latencyMs: 0, error: CHECK_BLOCKED }));
      allowed.forEach((x, j) => { const r = raw[j]!; results[x.k] = r.ok ? r : { ok: false, latencyMs: r.latencyMs, error: CHECK_FAILED }; });
      const out = parsed.map((p, index) => ('error' in p ? { index, ok: false, error: p.error } : null));
      valid.forEach((v, k) => { out[v.index] = { index: v.index, proxy: maskProxy(v.proxy), ...results[k] } as never; });
      return send(res, 200, { results: out });
    }
    if (sub === 'change-ip') return changeIpRoute(res, b);
    if (sub === 'assign') {
      exact(b, ['profileIds', 'proxies', 'mode', 'n', 'onlyWorking', 'manual', 'timeoutMs'], 'body');
      const ids = profileIds(b);
      const entries = entriesOf(arr(b, 'proxies', { max: 500, min: 1 })!, 'proxies');
      const mode = oneOf(b, 'mode', ['manual', 'random', 'everyN'] as const, false)!;
      const n = int(b, 'n', { min: 1, max: 10000, optional: true });
      const onlyWorking = bool(b, 'onlyWorking') === true;
      let manual: Record<string, number> | undefined;
      if (mode === 'manual') {
        const m = obj(b.manual, 'manual'); manual = {};
        for (const [k, v] of Object.entries(m)) {
          if (!ids.includes(k) || typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= entries.length) bad('manual must map profile ids to valid proxy indexes');
          manual[k] = v;
        }
      } else if (b.manual !== undefined) bad('manual is only valid with mode "manual"');
      let checked = false;
      if (onlyWorking && entries.some((e) => e.status === undefined)) {
        const need = entries.map((e, i) => ({ e, i })).filter((x) => x.e.status === undefined);
        if (need.length > 50) bad('onlyWorking can check at most 50 proxies without a status; check them first');
        const pin = await Promise.all(need.map((x) => guardProxy(x.e.proxy)));
        const okNeed = need.filter((_, k) => pin[k]);
        const okPin = pin.filter((x): x is ProxyConfig => !!x);
        const rs0 = await checkProxies(okPin, { ...(opts.proxyCheck ?? {}), timeoutMs: int(b, 'timeoutMs', { min: 1000, max: 30000, optional: true }) ?? opts.proxyCheck?.timeoutMs, concurrency: 10 });
        need.forEach((x) => { x.e.status = 'dead'; });
        okNeed.forEach((x, k) => { x.e.status = rs0[k]!.ok ? 'working' : 'dead'; });
        checked = true;
      }
      const existing = new Set(ids.filter((id) => { const p = store.get(id); return p && !p.deletedAt; }));
      const missing = ids.filter((id) => !existing.has(id));
      const result = assignProxies(ids.filter((id) => existing.has(id)), entries as ProxyEntry[], { mode, onlyWorking, n, manual });
      const assigned: Array<{ profileId: string; proxyIndex: number; proxy: ProxyConfig }> = [];
      const failedIds: string[] = [];
      for (const a of result.assignments) {
        try {
          const before = store.get(a.profileId)?.proxy;
          store.update(a.profileId, { proxy: a.proxy });
          rec('proxy_changed', a.profileId, { before: before ? maskProxy(before) : undefined, after: maskProxy(a.proxy) });
          assigned.push({ profileId: a.profileId, proxyIndex: a.proxyIndex, proxy: maskProxy(a.proxy) });
        } catch { failedIds.push(a.profileId); }
      }
      return send(res, 200, { assigned, unassigned: result.unassigned, missing, failed: failedIds, checked, statuses: checked ? entries.map((e) => e.status) : undefined });
    }
    throw new HttpError(404, 'Not found');
  }

  async function importRoute(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req, XLSX_BODY);
    exact(b, ['text', 'xlsx', 'sheet', 'columnMap', 'delimiter', 'hasHeader', 'defaultName', 'startCount', 'dryRun'], 'body');
    // Either `text` (CSV/TSV) or `xlsx` (base64 workbook, optional `sheet` name).
    if ((b.text === undefined) === (b.xlsx === undefined)) bad('Provide exactly one of text or xlsx');
    if (b.xlsx === undefined && b.sheet !== undefined) bad('sheet is only valid with xlsx');
    const text = b.text === undefined ? '' : str(b, 'text', { min: 1, max: 1_000_000 })!;
    const xlsxB64 = b.xlsx === undefined ? undefined : str(b, 'xlsx', { min: 1, max: XLSX_BODY })!;
    const sheetName = str(b, 'sheet', { optional: true, min: 1, max: 100 });
    let columnMap: Partial<Record<BulkField, string | number>> | undefined;
    if (b.columnMap !== undefined) {
      const m = obj(b.columnMap, 'columnMap'); columnMap = {};
      exact(m, BULK_FIELDS, 'columnMap');
      for (const [k, v] of Object.entries(m)) {
        if (typeof v === 'string' && v.length > 0 && v.length <= 100) columnMap[k as BulkField] = v;
        else if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1000) columnMap[k as BulkField] = v;
        else bad(`columnMap.${k.slice(0, 20)} must be a header name or a column index`);
      }
    }
    const delimiter = oneOf(b, 'delimiter', ['\t', ',', ';', '|'] as const);
    const dryRun = bool(b, 'dryRun') === true;
    let result;
    try {
      const bo = {
        columnMap, delimiter, hasHeader: bool(b, 'hasHeader'), defaultName: str(b, 'defaultName', { optional: true, max: 100 }),
        startCount: int(b, 'startCount', { min: 0, max: 1_000_000, optional: true }), existingNames: nameSet(),
      };
      if (xlsxB64 !== undefined) {
        if (!/^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(xlsxB64)) bad('xlsx must be base64');
        const wb = readXlsx(Buffer.from(xlsxB64, 'base64'), { sheet: sheetName });
        result = parseBulkRecords(wb.rows, ',', bo);
      } else result = parseBulkImport(text, bo);
    } catch (e) {
      if (e instanceof BulkImportError || e instanceof XlsxError) bad(e.message);
      throw e;
    }
    if (result.rows.length + result.errors.length > 1000) bad('Too many rows (max 1000)');
    const clean = (m: string) => (/proxy/i.test(m) ? `Invalid proxy (${proxyReason(m)})` : m);
    const errors = result.errors.map((e) => ({ line: e.line, message: clean(e.message) }));
    const created: Array<{ line: number; id?: string; name: string }> = [];
    for (const row of result.rows) {
      if (dryRun) { created.push({ line: row.line, name: row.data.name }); continue; }
      try {
        const p = createProfile({ ...row.data, ...(row.startTabs.length ? { startPages: row.startTabs } : {}) });
        created.push({ line: row.line, id: p.id, name: p.name });
      } catch { errors.push({ line: row.line, message: 'Could not create profile' }); }
    }
    send(res, 200, { dryRun, created, errors, duplicates: result.duplicates, delimiter: result.delimiter });
  }

  async function templatesRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined) {
    try {
      if (!id) {
        if (method === 'GET') return send(res, 200, { templates: state.templates.list() });
        if (method === 'POST') {
          const t = state.templates.create(validateTemplate(await needBody(req)));
          state.touch();
          return send(res, 201, t);
        }
        throw new HttpError(405, 'Method not allowed');
      }
      if (method === 'GET') { const t = state.templates.get(id); if (!t) throw new HttpError(404, 'No such template'); return send(res, 200, t); }
      if (method === 'DELETE') {
        if (!state.templates.delete(id)) throw new HttpError(404, 'No such template');
        state.touch();
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed');
    } catch (e) {
      if (e instanceof TemplateError) throw new HttpError(/already exists/.test(e.message) ? 409 : 400, e.message);
      throw e;
    }
  }

  async function fromTemplate(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req);
    exact(b, ['templateId', 'count', 'name', 'startCount', 'login', 'email', 'os'], 'body');
    const t = state.templates.get(str(b, 'templateId', { min: 1, max: 100 })!);
    if (!t) throw new HttpError(404, 'No such template');
    const count = int(b, 'count', { min: 1, max: 100, optional: true }) ?? 1;
    const name = str(b, 'name', { optional: true, min: 1, max: 100 });
    if (name !== undefined && count > 1) bad('name can only be used with count 1');
    const start = int(b, 'startCount', { min: 0, max: 1_000_000, optional: true }) ?? 1;
    const login = str(b, 'login', { optional: true, max: 200 }), email = str(b, 'email', { optional: true, max: 200 });
    const os = oneOf(b, 'os', ['windows', 'macos', 'linux'] as const);
    const names = nameSet();
    const created: Array<{ id: string; name: string }> = []; const errors: Array<{ index: number; message: string }> = [];
    for (let i = 0; i < count; i++) {
      try {
        const { data, startTabs } = applyTemplate(t, { counter: start + i, name, login, email, os, existingNames: names });
        const p = createProfile({ ...data, ...(startTabs.length ? { startPages: validateStartPages(startTabs) } : {}) });
        names.add(p.name.trim().toLowerCase());
        created.push({ id: p.id, name: p.name });
      } catch (e) {
        errors.push({ index: i, message: e instanceof TemplateError || e instanceof MacroError ? e.message : 'Could not create profile' });
      }
    }
    send(res, created.length ? 201 : 400, { created, errors });
  }

  function historyRoute(res: ServerResponse, method: string, url: URL) {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const q = url.searchParams;
    const lim = q.get('limit') === null ? 200 : Number(q.get('limit'));
    if (!Number.isInteger(lim) || lim < 1 || lim > 1000) bad('limit must be 1..1000');
    const ts = (k: string) => { const v = q.get(k); if (v === null) return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 0) bad(`${k} must be an epoch-ms integer`); return n; };
    const actions = q.get('action')?.split(',').filter(Boolean);
    if (actions?.some((a) => !HISTORY_ACTIONS.includes(a as HistoryAction))) bad('Unknown action filter');
    const profileId = q.get('profileId') ?? undefined, user = q.get('user') ?? undefined;
    if ((profileId && profileId.length > 100) || (user && user.length > 50)) bad('Filter too long');
    const events = state.history.query({ profileId, user, action: actions as HistoryAction[] | undefined, from: ts('from'), to: ts('to') });
    send(res, 200, { events: events.slice(-lim), total: events.length });
  }

  async function cookiesRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string, url: URL) {
    requireProfile(id);
    if (method === 'GET') {
      const format = (url.searchParams.get('format') ?? 'json') as CookieFormat;
      if (!['json', 'netscape', 'header'].includes(format)) bad('format must be json, netscape or header');
      const cookies = await withBrowser(id, (c) => exportCookies(c, { via: 'storage' }));
      rec('cookies_exported', id, { details: { count: cookies.length, format } });
      return send(res, 200, { format, count: cookies.length, data: serializeCookies(cookies, format) });
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const b = await needBody(req);
    exact(b, ['data', 'format', 'defaultDomain'], 'body');
    const data = str(b, 'data', { min: 1, max: 1_000_000 })!;
    const format = oneOf(b, 'format', ['json', 'netscape', 'header'] as const);
    const defaultDomain = str(b, 'defaultDomain', { optional: true, max: 255 });
    let cookies;
    try { cookies = parseCookies(data, { format, defaultDomain }); }
    catch (e) { if (e instanceof CookieParseError) bad('Could not parse cookies: ' + e.message.slice(0, 120)); throw e; }
    if (cookies.length > 5000) bad('Too many cookies (max 5000)');
    const n = await withBrowser(id, (c) => importCookies(c, cookies, { via: 'storage' }));
    rec('cookies_imported', id, { details: { count: n, format: format ?? 'auto' } });
    send(res, 200, { imported: n });
  }

  async function runRoute(req: IncomingMessage, res: ServerResponse, id: string, kind: 'robot' | 'workflow') {
    requireProfile(id);
    const b = await needBody(req);
    const input = kind === 'robot' ? validateRobot(b) : validateWorkflowInput(b);
    // Abort when the HTTP client goes away before we have answered.
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(); });
    // Recorded in the run history like every other run (legacy blocking API: no auto-start, same errors as before).
    const spec: RunSpec = kind === 'robot'
      ? { kind: 'robot', profileId: id, source: 'api', robot: input as RobotInput }
      : { kind: 'workflow', profileId: id, source: 'api', workflow: { input: input as WorkflowInput } };
    const { raw, err } = await runs.runNow(spec, gone.signal);
    if (err) throw err;
    send(res, 200, raw);
  }

  async function bundleExport(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req);
    exact(b, ['ids', 'password'], 'body');
    const ids = profileIds(b, 'ids');
    const password = str(b, 'password', { min: 8, max: 256 })!;
    const profiles = ids.map((id) => { const p = store.get(id); if (!p) throw new HttpError(404, 'No such profile'); return p; });
    const buf = await heavy(() => exportBundleAsync(profiles, password));
    send(res, 200, { bundle: buf.toString('base64'), profiles: profiles.length });
  }

  async function bundleImport(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req, BIG_BODY);
    exact(b, ['bundle', 'password'], 'body');
    const text = str(b, 'bundle', { min: 1, max: BIG_BODY })!;
    if (!/^[A-Za-z0-9+/]+=*$/.test(text)) bad('bundle must be base64');
    const password = str(b, 'password', { min: 1, max: 256 })!;
    let contents;
    try { contents = await heavy(() => importBundleAsync(Buffer.from(text, 'base64'), password)); }
    catch (e) { if (e instanceof BundleError) bad(e.message); throw e; }
    if (contents.profiles.length > 1000) bad('Bundle has too many profiles');
    const names = nameSet();
    const created: Array<{ id: string; name: string }> = []; const errors: Array<{ index: number; message: string }> = []; const notes: string[] = [];
    const deps = profileDeps();
    contents.profiles.forEach((src: any, index) => {
      try {
        const raw: O = { name: src.name, fingerprint: src.fingerprint, tags: src.tags };
        for (const k of ['group', 'notes', 'proxy', 'startPages', 'bookmarks'] as const) if (src[k] !== undefined && src[k] !== null) raw[k] = src[k];
        if (src.status !== undefined && deps.statuses?.has(src.status)) raw.status = src.status;
        if (Array.isArray(src.extensions)) {
          const known = src.extensions.filter((e: string) => deps.knownExtension?.(e));
          if (known.length !== src.extensions.length) notes.push(`profile ${index}: unknown extensions were dropped`);
          if (known.length) raw.extensions = known;
        }
        const data = validateProfileData(raw, false, deps) as ProfileData;
        let name = data.name, k = 1;
        while (names.has(name.trim().toLowerCase())) name = `${data.name} (imported${k > 1 ? ' ' + k : ''})`.slice(0, 200), k++;
        data.name = name;
        const p = createProfile(data);
        names.add(name.trim().toLowerCase());
        created.push({ id: p.id, name: p.name });
      } catch (e) { errors.push({ index, message: e instanceof HttpError ? e.message : 'Could not import profile' }); }
    });
    send(res, 200, { created, errors, notes, cookiesNotRestored: Object.keys(contents.extras ?? {}).length > 0 });
  }

  async function layoutRoute(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req);
    exact(b, ['count', 'screen', 'mode', 'profileIds'], 'body');
    const ids = b.profileIds !== undefined ? profileIds(b, 'profileIds', 100) : undefined;
    const count = int(b, 'count', { min: 0, max: 200, optional: ids !== undefined }) ?? ids!.length;
    const s = obj(b.screen, 'screen'); exact(s, ['width', 'height', 'x', 'y'], 'screen');
    const screen = { width: int(s, 'width', { min: 100, max: 20000 })!, height: int(s, 'height', { min: 100, max: 20000 })!, x: int(s, 'x', { min: -20000, max: 20000, optional: true }), y: int(s, 'y', { min: -20000, max: 20000, optional: true }) };
    const mode = oneOf(b, 'mode', ['grid', 'overlap'] as const) ?? 'grid';
    const rects = tileLayout(count, screen, mode);
    let applied = 0;
    if (ids) {
      for (const [i, id] of ids.entries()) {
        requireProfile(id);
        await withBrowser(id, async (c) => {
          const page = (await c.getTargets()).find((t) => t.type === 'page');
          if (!page || !rects[i]) return;
          await applyLayout(c as unknown as CdpClient, [page.targetId], [rects[i]!]);
          applied++;
        });
      }
    }
    send(res, 200, { rects, applied });
  }

  // ---------- statuses / extensions / audit ----------
  const notConfigured = (what: string) => new HttpError(501, `${what} is not enabled on this server`);

  async function statusesRoute(req: IncomingMessage, res: ServerResponse, method: string, rawName: string | undefined) {
    const st = opts.statuses; if (!st) throw notConfigured('Statuses');
    const allProfiles = () => [...store.list(), ...store.list({ trash: true })];
    if (!rawName) {
      if (method === 'GET') return send(res, 200, { statuses: st.list() });
      if (method === 'POST') {
        const b = await needBody(req); exact(b, ['name'], 'body');
        const name = str(b, 'name', { min: 1, max: 40 })!.trim();
        if (!name) bad('name is required');
        if (st.list().length >= 100) bad('Too many statuses');
        st.add(name);
        return send(res, 201, { statuses: st.list() });
      }
      throw new HttpError(405, 'Method not allowed');
    }
    const name = decodeSeg(rawName);
    if (!st.has(name)) throw new HttpError(404, 'No such status');
    if (method === 'PATCH') {
      const b = await needBody(req); exact(b, ['name'], 'body');
      const to = str(b, 'name', { min: 1, max: 40 })!.trim();
      if (!to) bad('name is required');
      if (to !== name && st.has(to)) throw new HttpError(409, 'Status already exists');
      st.rename(name, to);
      let updated = 0;
      for (const p of allProfiles()) if (p.status === name) { try { store.update(p.id, { status: to }); updated++; } catch { /* skip */ } }
      return send(res, 200, { statuses: st.list(), updated });
    }
    if (method === 'DELETE') {
      st.remove(name);
      let cleared = 0;
      for (const p of allProfiles()) if (p.status === name) { try { store.update(p.id, { status: undefined }); cleared++; } catch { /* skip */ } }
      return send(res, 200, { statuses: st.list(), cleared });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  async function extensionsRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined, action: string | undefined) {
    const ex = opts.extensions; if (!ex) throw notConfigured('Extensions');
    try {
      if (!id) {
        if (method === 'GET') return send(res, 200, { extensions: ex.list() });
        throw new HttpError(405, 'Method not allowed');
      }
      if (id === 'install') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await needBody(req); exact(b, ['zipPath', 'dir'], 'body');
        if ((b.zipPath === undefined) === (b.dir === undefined)) bad('Provide exactly one of "zipPath" or "dir"');
        const p = str(b, b.zipPath !== undefined ? 'zipPath' : 'dir', { min: 1, max: 1024 })!;
        if (!isAbsolute(p)) bad('Path must be absolute');
        const r = b.zipPath !== undefined ? ex.installFromZip(p) : ex.installFromDir(p);
        return send(res, 201, { extension: r.meta, warnings: r.warnings, similarTo: r.replacedOrSimilar });
      }
      if (!/^[a-p]{32}$/.test(id)) throw new HttpError(404, 'No such extension');
      if (action === 'verify') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        if (!ex.get(id)) throw new HttpError(404, 'No such extension');
        const v = ex.verify(id);
        return send(res, 200, { ok: v.ok, problems: v.problems.map((x) => (x.startsWith('cannot hash') ? 'cannot hash unpacked files' : x)) });
      }
      if (action !== undefined) throw new HttpError(404, 'Not found');
      if (method === 'GET') { const m = ex.get(id); if (!m) throw new HttpError(404, 'No such extension'); return send(res, 200, m); }
      if (method === 'DELETE') {
        if (!ex.get(id)) throw new HttpError(404, 'No such extension');
        const users = [...store.list(), ...store.list({ trash: true })].filter((p) => p.extensions?.includes(id)).length;
        if (users) throw new HttpError(409, `Extension is enabled in ${users} profile(s); remove it from them first`);
        ex.remove(id);
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed');
    } catch (e) {
      if (e instanceof ExtensionError) throw new HttpError({ invalid_source: 400, invalid_manifest: 400, unsafe: 400, not_found: 404, tampered: 409 }[e.code], e.message);
      throw e;
    }
  }

  function auditRoute(res: ServerResponse, method: string, url: URL) {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const audit = opts.audit; if (!audit) throw notConfigured('Audit log');
    const lim = url.searchParams.get('limit') === null ? 100 : Number(url.searchParams.get('limit'));
    if (!Number.isInteger(lim) || lim < 1 || lim > 1000) bad('limit must be 1..1000');
    const entries = audit.read();
    const verify = url.searchParams.get('verify') === '1' ? audit.verifyChain() : undefined;
    send(res, 200, { entries: entries.slice(-lim), total: entries.length, ...(verify ? { verify } : {}) });
  }

  // ---------- schedules ----------
  function validateSchedule(b: O): StoredSchedule {
    exact(b, ['name', 'schedule', 'task'], 'body');
    const sc = obj(b.schedule, 'schedule');
    const kind = oneOf(sc, 'kind', ['once', 'interval', 'daily'] as const, false)!;
    let schedule: Schedule;
    if (kind === 'once') { exact(sc, ['kind', 'at'], 'schedule'); const at = int(sc, 'at', { min: 1, max: 8.64e15 })!; if (at <= Date.now()) bad('at must be in the future'); schedule = { kind, at }; }
    else if (kind === 'interval') {
      exact(sc, ['kind', 'everyMs', 'startAt'], 'schedule');
      const startAt = int(sc, 'startAt', { min: 1, max: 8.64e15, optional: true });
      schedule = { kind, everyMs: int(sc, 'everyMs', { min: 10_000, max: 30 * 86_400_000 })!, ...(startAt !== undefined ? { startAt } : {}) };
    } else {
      exact(sc, ['kind', 'at'], 'schedule');
      const at = str(sc, 'at', { min: 3, max: 5 })!;
      const m = /^(\d{1,2}):(\d{2})$/.exec(at);
      if (!m || +m[1]! > 23 || +m[2]! > 59) bad('at must be HH:MM');
      schedule = { kind, at };
    }
    const t = obj(b.task, 'task');
    const type = oneOf(t, 'type', ['start', 'stop', 'robot', 'workflow'] as const, false)!;
    const profileId = str(t, 'profileId', { min: 1, max: 100 })!;
    const { type: _t, profileId: _p, ...rest } = t;
    let task: StoredTask;
    if (type === 'start') { exact(rest, ['headless'], 'task'); task = { type, profileId, headless: bool(rest, 'headless') === true }; }
    else if (type === 'stop') { exact(rest, [], 'task'); task = { type, profileId }; }
    else {
      // run options live next to the robot/workflow input in the task body
      const { autoStart, headless, stopAfter, workflowId, ...inputBody } = rest;
      const opt = { autoStart: bool(rest, 'autoStart') === true, headless: bool(rest, 'headless') === true, stopAfter: bool(rest, 'stopAfter') === true };
      if (type === 'robot') {
        if (workflowId !== undefined) bad('workflowId is only valid for workflow tasks');
        task = { type, profileId, input: validateRobot(inputBody) as unknown as Record<string, unknown>, ...opt };
      } else if (workflowId !== undefined) {
        const wid = str(rest, 'workflowId', { min: 1, max: 100 })!;
        const wf = state.workflows.get(wid);
        if (!wf) throw new HttpError(404, 'No such workflow');
        if (inputBody.workflow !== undefined) bad('Provide either workflow or workflowId');
        // validate the extras (vars/timeouts) against the saved workflow
        const checked = validateWorkflowInput({ workflow: { name: wf.name, ...(wf.vars ? { vars: wf.vars } : {}), steps: wf.steps }, ...inputBody });
        task = { type, profileId, workflowId: wid, input: { ...(checked.vars ? { vars: checked.vars } : {}), ...(checked.stepTimeoutMs ? { stepTimeoutMs: checked.stepTimeoutMs } : {}), ...(checked.timeoutMs ? { timeoutMs: checked.timeoutMs } : {}) }, ...opt };
      } else task = { type, profileId, input: validateWorkflowInput(inputBody) as unknown as Record<string, unknown>, ...opt };
    }
    return { id: randomUUID(), name: str(b, 'name', { optional: true, max: 100 }), schedule, task, createdAt: Date.now(), enabled: true };
  }

  function scheduleView(s: StoredSchedule) {
    const live = scheduler.list().find((j) => j.id === s.id);
    const last = runs.lastForSchedule(s.id);
    const t = s.task;
    return {
      id: s.id, name: s.name, schedule: s.schedule, task: { type: t.type, profileId: t.profileId },
      profileName: store.get(t.profileId)?.name,
      enabled: s.enabled !== false,
      ...('workflowId' in t && t.workflowId ? { workflowId: t.workflowId, workflowName: state.workflows.get(t.workflowId)?.name } : {}),
      ...(t.type === 'robot' || t.type === 'workflow' ? { options: { autoStart: t.autoStart === true, headless: t.headless === true, stopAfter: t.stopAfter === true } } : {}),
      nextRunAt: s.enabled === false ? undefined : live?.nextRunAt, running: live?.running ?? false,
      lastRuns: scheduler.history.filter((r) => r.jobId === s.id).slice(-5),
      // survives restarts (derived from the persisted run history)
      lastRun: last ? { runId: last.id, status: last.status, at: last.finishedAt ?? last.createdAt, durationMs: last.durationMs, error: last.error } : undefined,
    };
  }

  async function schedulesRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined, action?: string) {
    if (!id) {
      if (method === 'GET') return send(res, 200, { schedules: [...state.schedules.values()].map(scheduleView) });
      if (method === 'POST') {
        if (state.schedules.size >= 50) bad('Too many schedules (max 50)');
        const s = validateSchedule(await needBody(req));
        requireProfile(s.task.profileId);
        state.schedules.set(s.id, s);
        try { arm(s); } catch { state.schedules.delete(s.id); bad('Invalid schedule'); }
        state.touch();
        return send(res, 201, scheduleView(s));
      }
      throw new HttpError(405, 'Method not allowed');
    }
    const s = state.schedules.get(id);
    if (action === undefined) {
      if (method === 'GET') { if (!s) throw new HttpError(404, 'No such schedule'); return send(res, 200, scheduleView(s)); }
      if (method === 'PATCH') {
        if (!s) throw new HttpError(404, 'No such schedule');
        const b = await needBody(req); exact(b, ['name', 'enabled'], 'body');
        if (b.name !== undefined) s.name = str(b, 'name', { max: 100 });
        const en = bool(b, 'enabled');
        if (en !== undefined) setScheduleEnabled(s, en);
        state.touch();
        return send(res, 200, scheduleView(s));
      }
      if (method !== 'DELETE') throw new HttpError(405, 'Method not allowed');
      if (!state.schedules.delete(id)) throw new HttpError(404, 'No such schedule');
      scheduler.remove(id); state.touch();
      return send(res, 200, { ok: true });
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (!s) throw new HttpError(404, 'No such schedule');
    await readBody(req);
    if (action === 'pause') { setScheduleEnabled(s, false); state.touch(); return send(res, 200, scheduleView(s)); }
    if (action === 'resume') { setScheduleEnabled(s, true); state.touch(); return send(res, 200, scheduleView(s)); }
    if (action === 'run') {
      if (scheduler.list().find((j) => j.id === id)?.running) throw new HttpError(409, 'The schedule is already running');
      // run in the background; the outcome lands in the run history (and lastRun)
      void runStored(s, new AbortController().signal).catch(() => undefined);
      return send(res, 202, { ok: true });
    }
    throw new HttpError(404, 'Not found');
  }

  function setScheduleEnabled(s: StoredSchedule, enabled: boolean) {
    if (enabled === (s.enabled !== false)) return;
    if (!enabled) { scheduler.remove(s.id); s.enabled = false; return; }
    if (s.schedule.kind === 'once' && s.schedule.at <= Date.now()) throw new HttpError(409, 'The scheduled time has already passed');
    try { arm(s); } catch { bad('Invalid schedule'); }
    s.enabled = true;
  }

  // ---------- quick / password ----------
  async function quickRoute(req: IncomingMessage, res: ServerResponse) {
    const b = await needBody(req);
    exact(b, ['name', 'os', 'proxy', 'tags', 'startPages', 'start', 'headless'], 'body');
    const base: O = {};
    for (const k of ['proxy', 'tags', 'startPages'] as const) if (b[k] !== undefined) base[k] = b[k];
    const probe = validateProfileData({ name: 'x', fingerprint: { seed: 1, os: 'windows' }, ...base }, false, profileDeps());
    const os = oneOf(b, 'os', ['windows', 'macos', 'linux'] as const);
    const data: Partial<ProfileData> = {
      tags: probe.tags ?? [], fingerprint: { seed: randomInt(1, 2 ** 31 - 1), os: os ?? 'windows' },
      ...(probe.proxy ? { proxy: probe.proxy } : {}), ...(probe.startPages ? { startPages: probe.startPages } : {}),
    };
    const name = str(b, 'name', { optional: true, min: 1, max: 200 });
    if (name !== undefined) data.name = name;
    try {
      if (bool(b, 'start')) {
        const r = await startQueued(() => launcher.startQuick(data, { headless: bool(b, 'headless') === true }));
        rec('created', r.profile.id, { details: { quick: true } }); rec('started', r.profile.id);
        return send(res, 201, { profile: maskedProfile(r.profile), run: { port: r.info.port, wsEndpoint: r.info.wsEndpoint, pid: r.info.pid } });
      }
      const p = launcher.createQuick(data);
      rec('created', p.id, { details: { quick: true } });
      send(res, 201, { profile: maskedProfile(p) });
    } catch (e) { if (e instanceof LauncherError) throw launcherHttpError(e); throw e; }
  }
  const maskedProfile = (p: Profile): Profile => (p.proxy?.password ? { ...p, proxy: maskProxy(p.proxy) } : p);

  async function passwordRoute(req: IncomingMessage, res: ServerResponse, id: string) {
    requireProfile(id);
    const b = await needBody(req);
    exact(b, ['newPassword', 'oldPassword', 'remove'], 'body');
    throttle(id, req);
    const oldPassword = str(b, 'oldPassword', { optional: true, max: 256 });
    try {
      if (bool(b, 'remove') === true) {
        if (b.newPassword !== undefined) bad('Use either remove or newPassword');
        if (store.isPasswordProtected(id)) {
          if (oldPassword === undefined) bad('oldPassword is required to remove the password');
          await store.removePasswordAsync(id, oldPassword!);
        }
      } else {
        await store.setPasswordAsync(id, str(b, 'newPassword', { min: 8, max: 256 })!, oldPassword);
      }
    } catch (e) {
      if (e instanceof ProfilePasswordError) { failed(id, req); throw new HttpError(403, 'Wrong profile password'); }
      throw e;
    }
    clearFails(id, req);
    send(res, 200, { ok: true, passwordProtected: store.isPasswordProtected(id) });
  }

  // ---------- settings / one-by-one start queue / trash expiry ----------
  const defaults: ApiSettings = {
    oneByOne: opts.settingsDefaults?.oneByOne === true,
    trashRetentionDays: Number.isInteger(opts.settingsDefaults?.trashRetentionDays) && opts.settingsDefaults!.trashRetentionDays! >= 0 && opts.settingsDefaults!.trashRetentionDays! <= MAX_TRASH_DAYS
      ? opts.settingsDefaults!.trashRetentionDays! : DEFAULT_TRASH_DAYS,
  };
  const effective = (): ApiSettings => ({
    oneByOne: state.settings.oneByOne ?? defaults.oneByOne,
    trashRetentionDays: state.settings.trashRetentionDays ?? defaults.trashRetentionDays,
  });
  try { opts.onSettingsChange?.(effective()); } catch { /* ignore */ } // tell the listener the effective values at startup
  /** allowPrivateChangeIp is operator-level (ApiOptions / ABX_ALLOW_PRIVATE_CHANGE_IP) and read-only here on purpose. */
  const settingsView = () => ({ ...effective(), allowPrivateChangeIp: opts.changeIp?.allowPrivate === true });

  // One-by-one launching is enforced here (API layer) so it can be toggled at runtime without touching the launcher.
  let startChain: Promise<unknown> = Promise.resolve();
  function startQueued<T>(fn: () => Promise<T>): Promise<T> {
    if (!effective().oneByOne) return fn();
    const p = startChain.then(fn, fn);
    startChain = p.catch(() => undefined);
    return p;
  }

  async function settingsRoute(req: IncomingMessage, res: ServerResponse, method: string) {
    if (method === 'GET') return send(res, 200, settingsView());
    if (method !== 'PATCH') throw new HttpError(405, 'Method not allowed');
    const b = await needBody(req);
    exact(b, ['oneByOne', 'trashRetentionDays'], 'body');
    const patch: StoredSettings = {};
    const oneByOne = bool(b, 'oneByOne'); if (oneByOne !== undefined) patch.oneByOne = oneByOne;
    const days = int(b, 'trashRetentionDays', { min: 0, max: MAX_TRASH_DAYS, optional: true }); if (days !== undefined) patch.trashRetentionDays = days;
    if (!Object.keys(patch).length) bad('Nothing to update');
    Object.assign(state.settings, patch);
    state.touch();
    const now = effective();
    try { opts.onSettingsChange?.(now); } catch { /* a listener failure must not fail the request */ }
    opts.audit?.record('settings.update', { fields: Object.keys(patch), ...now });
    send(res, 200, settingsView());
  }

  /** Permanently delete trash older than the retention (0 = never). Never throws. */
  function sweepTrash(): string[] {
    const days = effective().trashRetentionDays;
    if (days <= 0) return [];
    let ids: string[] = [];
    try { ids = store.purgeExpiredTrash(days, opts.trashSweep?.now?.()); } catch { return []; }
    if (ids.length) opts.audit?.record('trash.expired_purge', { count: ids.length, days });
    return ids;
  }
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  if (opts.trashSweep) {
    sweepTrash(); // at startup
    sweepTimer = setInterval(sweepTrash, opts.trashSweep.intervalMs ?? 3_600_000);
    sweepTimer.unref?.();
  }

  // ---------- change-IP rotations ----------
  const rclock = opts.changeIp?.clock ?? systemClock;
  const rotSched = new Map<string, RotationScheduler>();
  const rotStatus = new Map<string, { ok: boolean; status?: number; error?: 'blocked' | 'failed'; at: number }>();
  const rotInflight = new Set<string>();
  const rotLastCall = new Map<string, number>();
  const hostOf = (u: string) => { try { return new URL(u).host; } catch { return ''; } };

  function rotationView(r: StoredRotation) {
    const sch = rotSched.get(r.id);
    const u = (() => { try { const x = new URL(r.changeIpUrl); return `${x.protocol}//${x.host}/***`; } catch { return '***'; } })();
    return {
      id: r.id, ...(r.profileId ? { profileId: r.profileId } : {}), ...(r.proxy ? { proxy: r.proxy } : {}),
      changeIpUrl: u, // host only: path and query usually carry the provider token
      ...(r.intervalSec ? { intervalSec: r.intervalSec } : {}),
      running: sch?.isRunning === true, nextRotationAt: sch?.nextRotationAt ?? undefined,
      lastResult: rotStatus.get(r.id),
    };
  }

  type RotationOutcome = { ok: boolean; status?: number; error?: 'blocked' | 'failed' };
  async function runRotation(r: StoredRotation, user: string, cooldown: boolean): Promise<RotationOutcome> {
    if (rotInflight.has(r.id)) throw new HttpError(409, 'A change-IP call for this rotation is already in progress');
    const last = rotLastCall.get(r.id);
    if (cooldown && last !== undefined && rclock.now() - last < CHANGE_IP_COOLDOWN_MS) throw new HttpError(429, 'Change-IP was just called; wait a few seconds');
    rotInflight.add(r.id); rotLastCall.set(r.id, rclock.now());
    try {
      const call = opts.changeIp?.call ?? ((u: string, o: ChangeIpOptions) => callChangeIpUrl(u, 20_000, o));
      let res: ChangeIpResult;
      try { res = await call(r.changeIpUrl, { allowPrivate: opts.changeIp?.allowPrivate === true, dnsLookup: opts.changeIp?.dnsLookup }); }
      catch { res = { ok: false, error: 'failed' }; }
      if (!res || typeof res !== 'object') res = { ok: false, error: 'failed' };
      // Only fixed codes leave this function: the provider's body and raw error text are never exposed.
      const out: RotationOutcome = res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: res.error === BLOCKED_TARGET ? 'blocked' : 'failed' };
      rotStatus.set(r.id, { ...out, at: rclock.now() });
      opts.audit?.record('proxy.change_ip', { profileId: r.profileId, host: hostOf(r.changeIpUrl), ok: out.ok, status: out.status, user });
      return out;
    } finally { rotInflight.delete(r.id); }
  }

  function dropRotation(id: string) {
    rotSched.get(id)?.stop(); rotSched.delete(id); rotStatus.delete(id); rotLastCall.delete(id);
    state.rotations.delete(id); state.touch();
  }

  function armRotation(r: StoredRotation) {
    if (!r.intervalSec) return;
    const sch = new RotationScheduler({
      intervalSec: r.intervalSec, clock: rclock,
      rotate: async () => {
        if (r.profileId) {
          const p = store.get(r.profileId);
          if (!p) { dropRotation(r.id); return; }      // profile was purged: the rotation goes with it
          if (p.deletedAt) return;                     // trashed profiles are not rotated
        }
        await runRotation(r, 'schedule', false);
      },
      onError: () => undefined,
    });
    rotSched.set(r.id, sch); sch.start();
  }
  for (const r of [...state.rotations.values()]) {
    if (r.profileId && !store.get(r.profileId)) { state.rotations.delete(r.id); state.touch(); continue; }
    try { armRotation(r); } catch { state.rotations.delete(r.id); state.touch(); }
  }

  const sameProxy = (r: StoredRotation, p?: ProxyConfig) => !!(r.proxy && p && r.proxy.host === p.host.toLowerCase() && r.proxy.port === p.port);
  function changeIpUrlOrBad(raw: string) {
    try { validateChangeIpUrl(raw, { allowPrivate: opts.changeIp?.allowPrivate === true }); }
    catch (e) {
      if (e instanceof ChangeIpUrlError) bad(e.message === BLOCKED_TARGET ? 'changeIpUrl targets a private, loopback or internal address (blocked)' : `changeIpUrl: ${e.message}`);
      throw e;
    }
  }

  async function rotationsRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string | undefined) {
    if (!id) {
      if (method === 'GET') return send(res, 200, { rotations: [...state.rotations.values()].map(rotationView) });
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const b = await needBody(req);
      exact(b, ['profileId', 'proxy', 'changeIpUrl', 'intervalSec'], 'body');
      if ((b.profileId === undefined) === (b.proxy === undefined)) bad('Provide exactly one of "profileId" or "proxy"');
      if (state.rotations.size >= MAX_ROTATIONS) bad(`Too many rotations (max ${MAX_ROTATIONS})`);
      const url = str(b, 'changeIpUrl', { min: 1, max: 2048 })!;
      changeIpUrlOrBad(url);
      const intervalSec = int(b, 'intervalSec', { min: MIN_ROTATION_SEC, max: MAX_ROTATION_SEC, optional: true });
      let rot: StoredRotation;
      if (b.profileId !== undefined) {
        const pid = str(b, 'profileId', { min: 1, max: 100 })!;
        if (requireProfile(pid).deletedAt) bad('Profile is in the trash');
        if ([...state.rotations.values()].some((r) => r.profileId === pid)) throw new HttpError(409, 'A rotation already exists for this target');
        rot = { id: randomUUID(), profileId: pid, changeIpUrl: url, ...(intervalSec ? { intervalSec } : {}), createdAt: Date.now() };
      } else {
        const px = obj(b.proxy, 'proxy'); exact(px, ['host', 'port'], 'proxy');
        const host = str(px, 'host', { min: 1, max: 255 })!.trim().toLowerCase();
        const port = int(px, 'port', { min: 1, max: 65535 })!;
        if ([...state.rotations.values()].some((r) => r.proxy?.host === host && r.proxy.port === port)) throw new HttpError(409, 'A rotation already exists for this target');
        rot = { id: randomUUID(), proxy: { host, port }, changeIpUrl: url, ...(intervalSec ? { intervalSec } : {}), createdAt: Date.now() };
      }
      state.rotations.set(rot.id, rot); armRotation(rot); state.touch();
      opts.audit?.record('rotation.add', { profileId: rot.profileId, host: hostOf(url), intervalSec: rot.intervalSec });
      return send(res, 201, rotationView(rot));
    }
    if (method !== 'DELETE') throw new HttpError(405, 'Method not allowed');
    const r = state.rotations.get(id);
    if (!r) throw new HttpError(404, 'No such rotation');
    dropRotation(id);
    opts.audit?.record('rotation.remove', { profileId: r.profileId, host: hostOf(r.changeIpUrl) });
    send(res, 200, { ok: true });
  }

  async function changeIpRoute(res: ServerResponse, b: O) {
    exact(b, ['rotationId', 'profileId'], 'body');
    if ((b.rotationId === undefined) === (b.profileId === undefined)) bad('Provide exactly one of "rotationId" or "profileId"');
    let r: StoredRotation | undefined;
    if (b.rotationId !== undefined) {
      r = state.rotations.get(str(b, 'rotationId', { min: 1, max: 100 })!);
      if (!r) throw new HttpError(404, 'No such rotation');
    } else {
      const pid = str(b, 'profileId', { min: 1, max: 100 })!;
      const prof = requireProfile(pid);
      r = [...state.rotations.values()].find((x) => x.profileId === pid) ?? [...state.rotations.values()].find((x) => sameProxy(x, prof.proxy));
      if (!r) throw new HttpError(404, 'No change-IP URL is configured for this profile');
    }
    const out = await runRotation(r, 'api', true);
    if (!out.ok) throw new HttpError(out.error === 'blocked' ? 403 : 502, out.error === 'blocked' ? 'Change-IP target is blocked (private address)' : 'Change-IP request failed');
    send(res, 200, { ok: true, status: out.status, rotationId: r.id });
  }

  // ---------- localStorage (RUNNING profile) ----------
  function validOrigin(v: unknown, what: string): string {
    const msg = `${what} must be a bare http(s) origin such as https://example.com`;
    if (typeof v !== 'string' || v.length === 0 || v.length > 200) bad(msg);
    let u: URL;
    try { u = new URL(v as string); } catch { return bad(msg); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') bad(msg);
    if (u.username || u.password || u.search || u.hash) bad(msg);
    const lc = (v as string).toLowerCase();
    if (lc !== u.origin && lc !== u.origin + '/') bad(msg);
    return u.origin;
  }

  async function localStorageRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string, url: URL) {
    requireProfile(id);
    if (method === 'GET') {
      const raw = url.searchParams.get('origins');
      if (!raw) bad('origins is required (comma-separated origins)');
      const list = raw!.split(',').map((x) => x.trim()).filter(Boolean);
      if (!list.length || list.length > LS_MAX_ORIGINS) bad(`origins: 1..${LS_MAX_ORIGINS} origins`);
      const origins = [...new Set(list.map((o) => validOrigin(o, 'origins')))];
      const entries = await exclusive([id], 'localstorage', 120_000, undefined, (signal) => withBrowser(id, async (c) => {
        const page = await c.firstPage();
        try { return await exportLocalStorage(page, origins); }
        finally { await page.close().catch(() => undefined); }
      }, signal));
      // Whatever the page returned is untrusted: keep only string values in plain objects, and cap the size.
      let bytes = 0, count = 0;
      const clean = entries.map((e) => {
        const items: Record<string, string> = {};
        if (e.items && typeof e.items === 'object' && !Array.isArray(e.items)) {
          for (const [k, v] of Object.entries(e.items)) if (typeof v === 'string') { items[k] = v; bytes += k.length + v.length; count++; }
        }
        return { origin: e.origin, items };
      });
      if (bytes > LS_MAX_EXPORT_BYTES) throw new HttpError(413, 'localStorage data is too large to export (max 4 MB)');
      rec('localstorage_exported', id, { details: { origins: origins.length, items: count } });
      return send(res, 200, { count, entries: clean });
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const b = await needBody(req, LS_MAX_BYTES + 64 * 1024);
    exact(b, ['entries'], 'body');
    const raw = arr(b, 'entries', { max: LS_MAX_ORIGINS, min: 1 })!;
    const seen = new Set<string>(); let bytes = 0;
    const entries = raw.map((x, i) => {
      const e = obj(x, `entries[${i}]`); exact(e, ['origin', 'items'], `entries[${i}]`);
      const origin = validOrigin(e.origin, `entries[${i}].origin`);
      if (seen.has(origin)) bad('entries contains a duplicate origin');
      seen.add(origin);
      const it = obj(e.items, `entries[${i}].items`);
      const keys = Object.keys(it);
      if (keys.length > LS_MAX_ITEMS) bad(`entries[${i}].items: at most ${LS_MAX_ITEMS} items`);
      const items: Record<string, string> = {};
      for (const k of keys) {
        const v = it[k];
        if (k === '__proto__' || k.length > 1000) bad('localStorage key not allowed');
        if (typeof v !== 'string') bad('localStorage values must be strings');
        bytes += k.length + (v as string).length;
        if (bytes > LS_MAX_BYTES) bad('localStorage data too large (max 1 MB)');
        items[k] = v as string;
      }
      return { origin, items };
    });
    const n = await exclusive([id], 'localstorage', 120_000, undefined, (signal) => withBrowser(id, async (c) => {
      const page = await c.firstPage();
      try { return await importLocalStorage(page, entries); }
      finally { await page.close().catch(() => undefined); }
    }, signal));
    rec('localstorage_imported', id, { details: { origins: entries.length, items: n } });
    send(res, 200, { imported: n, origins: entries.length });
  }

  // ---------- dispatch ----------
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, segs: string[], method: string): Promise<boolean> {
    const [r1, r2, r3] = segs;
    const n = segs.length;
    switch (r1) {
      case 'proxies': if (n !== 2) return false; await proxiesRoute(req, res, method, r2); return true;
      case 'templates': if (n > 2) return false; await templatesRoute(req, res, method, r2); return true;
      case 'history': if (n !== 1) return false; historyRoute(res, method, url); return true;
      case 'export': if (n !== 1) return false; if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await bundleExport(req, res); return true;
      case 'store': {
        if (n !== 2 || r2 !== 'upgrade-kdf') return false;
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await needBody(req); exact(b, ['password'], 'body');
        const password = str(b, 'password', { min: 1, max: 256 })!; // master password: never logged/audited/echoed
        try {
          const r = await heavy(() => store.upgradeKdf(password));
          send(res, 200, { kdf: store.kdfName(), upgraded: r.upgraded, backup: r.backupPath ? basename(r.backupPath) : undefined });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          if (/wrong master password/i.test((e as Error).message)) throw new HttpError(403, 'Wrong master password');
          throw e;
        }
        return true;
      }
      case 'import-bundle': if (n !== 1) return false; if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await bundleImport(req, res); return true;
      case 'layout': if (n !== 2 || r2 !== 'tile') return false; if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await layoutRoute(req, res); return true;
      case 'schedules': if (n > 3) return false; await schedulesRoute(req, res, method, r2, r3); return true;
      case 'statuses': if (n > 2) return false; await statusesRoute(req, res, method, r2); return true;
      case 'extensions': if (n > 3) return false; await extensionsRoute(req, res, method, r2, r3); return true;
      case 'settings': if (n !== 1) return false; await settingsRoute(req, res, method); return true;
      case 'rotations': if (n > 2) return false; await rotationsRoute(req, res, method, r2); return true;
      case 'audit': if (n !== 1) return false; auditRoute(res, method, url); return true;
      case 'sync': {
        if (n === 1 && method === 'GET') { send(res, 200, syncStatus()); return true; }
        if (n !== 2) return false;
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        if (r2 === 'start') {
          const b = await needBody(req); exact(b, ['master', 'followers'], 'body');
          const master = str(b, 'master', { min: 1, max: 100 })!;
          const followers = strArr(b, 'followers', { max: 50, itemMax: 100, min: 1 })!;
          if (new Set([master, ...followers]).size !== followers.length + 1) bad('master and followers must be distinct profiles');
          await startSync(master, followers);
          send(res, 200, { ok: true, master, followers }); return true;
        }
        if (r2 === 'stop') { await readBody(req); send(res, 200, { ok: true, wasRunning: await stopSync() }); return true; }
        if (r2 === 'pause' || r2 === 'resume') {
          await readBody(req);
          const s = syncSession; if (!s) throw new HttpError(409, 'No sync session is running');
          if (r2 === 'pause') s.sync.pause(); else s.sync.resume();
          s.rec.log(r2 === 'pause' ? 'paused' : 'resumed');
          send(res, 200, syncStatus()); return true;
        }
        if (r2 === 'text') {
          const b = await needBody(req); exact(b, ['profileId', 'text'], 'body');
          const s = syncSession; if (!s) throw new HttpError(409, 'No sync session is running');
          const pid = str(b, 'profileId', { min: 1, max: 100 })!;
          if (!s.ids.includes(pid)) throw new HttpError(404, 'That profile is not part of the sync session');
          const text = str(b, 'text', { max: 1000 })!;
          s.sync.setText(pid, text);
          if (text) s.texts.add(pid); else s.texts.delete(pid);
          send(res, 200, syncStatus()); return true;
        }
        if (r2 === 'type' || r2 === 'broadcast') {
          const b = await needBody(req); exact(b, r2 === 'type' ? ['includeMaster', 'humanize'] : ['text'], 'body');
          const s = syncSession; if (!s) throw new HttpError(409, 'No sync session is running');
          // typing is slow with humanize on: the call returns when every window has finished
          if (r2 === 'type') {
            s.rec.log(`typed designated text into ${s.texts.size} window(s)`);
            await s.sync.typeDesignated({ includeMaster: bool(b, 'includeMaster') === true, humanize: bool(b, 'humanize') });
          } else {
            const text = str(b, 'text', { min: 1, max: 1000 })!;
            s.rec.log(`broadcast ${text.length} character(s) to ${s.ids.length - 1} follower(s)`);
            await s.sync.broadcastText(text);
          }
          send(res, 200, { ok: true }); return true;
        }
        return false;
      }
      case 'profiles': {
        if (r2 === 'import' && n === 2) { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await importRoute(req, res); return true; }
        if (r2 === 'quick' && n === 2) { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await quickRoute(req, res); return true; }
        if (r2 === 'from-template' && n === 2) { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await fromTemplate(req, res); return true; }
        if (n !== 3 || !r2) return false;
        switch (r3) {
          case 'cookies': await cookiesRoute(req, res, method, r2, url); return true;
          case 'localstorage': await localStorageRoute(req, res, method, r2, url); return true;
          case 'robot': case 'workflow':
            if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
            await runRoute(req, res, r2, r3); return true;
          case 'proxy-check':
            if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
            await profileProxyCheck(req, res, r2); return true;
          case 'abort':
            if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
            requireProfile(r2); await readBody(req);
            send(res, 200, { ok: true, wasBusy: busy.has(r2) }); abortProfile(r2); return true;
          case 'password':
            if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
            await passwordRoute(req, res, r2); return true;
          case 'save-regular': {
            if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
            requireProfile(r2);
            const b = await needBody(req); exact(b, ['name'], 'body');
            const name = str(b, 'name', { optional: true, min: 1, max: 200 });
            send(res, 200, maskedProfile(launcher.saveAsRegular(r2, name))); return true;
          }
        }
        return false;
      }
    }
    return false;
  }

  return {
    handle, record: rec, throttle, failedPassword: failed, clearFailures: clearFails, abortProfile,
    profileDeps, state, startQueued, sweepTrash, settings: effective,
    /** Automation plug-in (api/ext-automation.ts): run history + queue, screenshot folder. */
    runs, shotDir, busyKind: (id: string) => busy.get(id)?.kind,
    /** Task runner plug-in (api/ext-tasks.ts): profile lease + CDP page, launch through the normal queue, interrupt a leased profile. */
    taskHost: {
      session: <T,>(id: string, signal: AbortSignal, timeoutMs: number, fn: (s: { page: CdpTransport; tabs?: TabHost }) => Promise<T>): Promise<T> =>
        exclusive([id], 'task', timeoutMs, signal, (sig) => withBrowser(id, async (c) => {
          const page = await c.firstPage();
          const tabs: TabHost | undefined = c.createPage ? { open: async (url): Promise<TabHandle> => { const p = await c.createPage!(url); return { page: p, close: () => p.close(true), detach: () => p.close(false) }; } } : undefined;
          try { return await fn({ page, ...(tabs ? { tabs } : {}) }); } finally { await page.close().catch(() => undefined); }
        }, sig, true)),
      start: async (id: string, headless: boolean): Promise<void> => {
        try { await startQueued(() => launcher.start(id, { headless })); }
        catch (e) { if (e instanceof LauncherError) throw new Error(`launch failed: ${e.code}`); throw e; }
        state.record({ profileId: id, action: 'started', user: 'automation', details: { headless, task: true } });
      },
      stop: async (id: string): Promise<void> => { if (await launcher.stop(id)) state.record({ profileId: id, action: 'stopped', user: 'automation' }); },
    },
    /** Plug-ins register cleanup here (called first on close). */
    addCloser: (fn: () => Promise<void> | void) => { closers.push(fn); },
    async close() {
      for (const fn of closers) await Promise.resolve(fn()).catch(() => undefined);
      runs.abortAll();
      scheduler.stop();
      if (sweepTimer) clearInterval(sweepTimer);
      for (const sch of rotSched.values()) sch.stop();
      for (const b of new Set(busy.values())) b.ac.abort();
      await stopSync();
      await Promise.all([...openClients].map((c) => c.close().catch(() => undefined)));
      state.flush();
    },
  };
}

export type Features = ReturnType<typeof createFeatures>;
