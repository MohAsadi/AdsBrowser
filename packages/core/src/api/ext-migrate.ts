import type { IncomingMessage, ServerResponse } from 'node:http';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ExtCtx, ExtHandler } from './ext.js';
import { HttpError } from './http.js';
import { bad, bool, exact, int, obj, str, strArr, validateProfileData, type O } from './validate.js';
import { accountStoreFor } from './accounts/store.js';
import type { Profile, ProfileData } from '../store/profileStore.js';
import { decrypt, encrypt } from '../store/crypto.js';
import { plainDataIO } from '../vault/index.js';
import { proxyKey } from './profiles/common.js';
import { MAX_LIBRARY } from '../data/profileMeta.js';
import {
  BusyError, MOVE_EXT, MoveError, MoveProgress, PENDING_SECRETS_LABEL, PendingSecrets, GENERIC_OPEN_ERROR,
  confine, defaultAdapterLoader, exportMoveFile, inspectMove, mergeMoveFile, passphraseStrength, summarize, NOT_CARRIED,
  type AdapterLoader, type ExportDeps, type MergeDeps, type MergeOptions, type PortableState, type StateSink,
} from '../migrate/index.js';
import type { SecretsAdapter, SecretsPayload } from '../migrate/secrets-contract.js';

/**
 * "Move to another PC" routes (docs/MIGRATION.md). Every handler runs behind the global front door.
 *   GET  /v1/migrate/info            exportDir, limits, whether cookies/passwords can be exported on this PC, what does not travel
 *   POST /v1/migrate/export          {ids?|all, includeSecrets=true, includeTrash, includeState=true, includeAudit, maxGB, path, password, overwrite, wait}
 *   GET  /v1/migrate/status          progress of the running (or the last) operation; no secrets
 *   POST /v1/migrate/abort
 *   POST /v1/migrate/inspect         {path, password, deep?} manifest summary without importing
 *   POST /v1/migrate/import          {path, password, mode:'merge', options:{profiles:'all'|ids, state:{...}}, wait}
 * Profiles must be stopped (409 lists the busy ones). One operation at a time; heavy (Argon2) calls are rate limited.
 * Pending cookies/passwords of a RESTORED data dir are applied right before the profile's first start (launcher.start is wrapped once).
 */
let loader: AdapterLoader = defaultAdapterLoader;
/** Test hook: replace (or with undefined restore) the loader of the secrets adapter. */
export function setSecretsAdapterLoader(l: AdapterLoader | undefined): void { loader = l ?? defaultAdapterLoader; }

const require_ = createRequire(import.meta.url);
function appVersion(): string { try { return (require_('../../package.json') as { version?: string }).version ?? '0.0.0'; } catch { return '0.0.0'; } }

const STATUS_OF: Record<string, number> = { 'bad-input': 400, 'bad-format': 400, 'bad-path': 400, 'unsupported-version': 400, 'auth-failed': 403, 'too-large': 413, 'not-found': 400, busy: 409, exists: 409, io: 500, aborted: 409, 'target-not-empty': 409, unavailable: 501 };

export function create(ctx: ExtCtx): ExtHandler {
  const { opts, send, readBody, requireProfile } = ctx;
  const { store, launcher } = opts;
  const exportDir = resolve(opts.exportDir ?? process.env.ABX_EXPORT_DIR ?? (opts.state?.dir ? join(opts.state.dir, 'exports') : join(tmpdir(), 'abx-exports')));
  const dataDir = opts.state?.dir ?? dirname(dirname(store.userDataDir('x')));
  const prog = new MoveProgress();
  const f = ctx.features;
  const audit = (action: string, detail: Record<string, unknown>) => { try { opts.audit?.record(action, detail); } catch { /* never fails a request */ } };
  let last: { kind: string; ok: boolean; result?: unknown; error?: string } | undefined;
  const heavyHits: number[] = [];
  const heavyCheck = () => {
    const now = Date.now();
    while (heavyHits.length && now - heavyHits[0]! > 60_000) heavyHits.shift();
    if (prog.busy) throw new HttpError(409, 'Another move operation is running');
    if (heavyHits.length >= 10) throw new HttpError(429, 'Busy; try again shortly');
    heavyHits.push(now);
  };
  const toHttp = (e: unknown): never => {
    if (e instanceof HttpError) throw e;
    if (e instanceof MoveError) throw new HttpError(STATUS_OF[e.code] ?? 400, e.code === 'not-found' ? 'Cannot read the move file.' : e.message);
    throw e;
  };

  // ---- pending secrets of a restored data dir: applied before a profile's first start
  let pending: PendingSecrets | undefined;
  const io = () => (opts.vault ? opts.vault.dataIO() : plainDataIO((id) => store.userDataDir(id)));
  type EngInfo = { binary?: string; engineId?: string; version?: string; kind?: string };
  const engineOf = async (p: Profile | { id: string }): Promise<EngInfo> => {
    const prof = (p as Profile).fingerprint ? (p as Profile) : store.get(p.id);
    try {
      const a = prof ? await launcher.adapterFor(prof) : undefined;
      const binary = a ? await a.locate() : undefined;
      return { ...(binary ? { binary } : {}), engineId: prof?.engineId ?? launcher.engineManager?.defaultId ?? a?.id, version: prof?.engine?.version, kind: a?.id };
    } catch { return {}; }
  };
  if (opts.state) {
    try { pending = new PendingSecrets({ dir: dataDir, key: store.deriveSubKey(PENDING_SECRETS_LABEL) }); pending.prune((id) => !!store.get(id)); } catch { pending = undefined; }
  }
  const inflight = new Map<string, Promise<void>>();
  async function applyPending(id: string): Promise<void> {
    const payload = pending?.get(id);
    if (!pending || !payload) return;
    const adapter = await loader();
    if (!adapter) { pending.failed(id); audit('migrate.pending_unavailable', { profileId: id }); return; }
    const eng = await engineOf({ id });
    const sctx = (dir: string) => ({ profileId: id, userDataDir: dir, engineBinary: eng.binary ?? '', ...(eng.engineId ? { engineId: eng.engineId } : {}) });
    try {
      let res: { cookies: number; passwords: number; warnings: string[] };
      if (opts.vault?.isVaulted(id)) {
        const scratch = await mkdtemp(join(tmpdir(), 'abx-pend-'));
        try {
          await io().read(id, async (dir) => { await cp(dir, scratch, { recursive: true }); });
          res = await adapter.apply(sctx(scratch), payload);
          await io().write(id, async (dir) => { await rm(dir, { recursive: true, force: true }); await cp(scratch, dir, { recursive: true }); });
        } finally { await rm(scratch, { recursive: true, force: true }).catch(() => undefined); }
      } else {
        let r: typeof res | undefined;
        await io().read(id, async (dir) => { r = await adapter.apply(sctx(dir), payload); });
        res = r!;
      }
      pending.delete(id);
      audit('migrate.pending_applied', { profileId: id, cookies: res.cookies, passwords: res.passwords });
    } catch {
      const still = pending.failed(id);
      audit('migrate.pending_failed', { profileId: id, retry: still });
    }
  }
  const L = launcher as unknown as { start: (id: string, o?: unknown) => Promise<unknown>; __abxPendingWrapped?: boolean };
  if (pending && pending.size() > 0 && !L.__abxPendingWrapped) {
    L.__abxPendingWrapped = true;
    const orig = L.start.bind(launcher);
    L.start = (id: string, o?: unknown) => {
      if (!pending?.has(id) || launcher.busy(id)) return orig(id, o);
      let p = inflight.get(id);
      if (!p) { p = applyPending(id).finally(() => { inflight.delete(id); }); inflight.set(id, p); }
      return p.then(() => orig(id, o));
    };
  }

  // ---- building blocks over the live app
  const vaultConfigFor = async (ids: string[]): Promise<Buffer | undefined> => {
    const file = join(dataDir, 'vault', 'config.bin');
    if (!opts.vault || !existsSync(file)) return undefined;
    const key = store.deriveSubKey('vault');
    const c = JSON.parse(decrypt(key, readFileSync(file))) as { v: 1; global: boolean; profiles: Record<string, boolean> };
    const keep = new Set(ids);
    c.profiles = Object.fromEntries(Object.entries(c.profiles).filter(([k]) => keep.has(k)));
    return encrypt(key, JSON.stringify(c));
  };
  const portable = (ids: string[]): PortableState => {
    const sel = new Set(ids);
    const meta = (ctx as ExtCtx & { shared?: Record<string, any> }).shared?.meta?.data as { folders?: unknown[]; tagColors?: Record<string, string>; statusColors?: Record<string, string>; views?: unknown[]; proxies?: unknown[] } | undefined;
    const accStore = accountStoreFor(opts);
    const st = f.state;
    const all = ids.length === store.list().length + store.list({ trash: true }).length;
    return {
      accounts: ids.flatMap((id) => accStore.list(id)),
      templates: st.templates.list(),
      workflows: [...st.workflows.values()],
      schedules: [...st.schedules.values()].filter((s: { task: { profileId: string } }) => all || sel.has(s.task.profileId)),
      proxyLibrary: meta?.proxies ?? [], folders: meta?.folders ?? [], tagColors: meta?.tagColors ?? {}, statusColors: meta?.statusColors ?? {}, views: meta?.views ?? [],
      statuses: opts.statuses?.list() ?? [],
      extensions: (opts.extensions?.list() ?? []).map((m) => ({ id: m.id, name: m.name, version: m.version, treeSha256: m.treeSha256 })),
    };
  };

  async function runExport(b: O, signal: AbortSignal, out: string, profiles: Profile[], all: boolean): Promise<unknown> {
    const adapter = (await loader()) as SecretsAdapter | undefined;
    const deps: ExportDeps = {
      appVersion: appVersion(), dataDir, scratchDir: join(exportDir, '.migrate-tmp'), profiles, allProfiles: all,
      isBusy: (id) => launcher.busy(id), snapshotStore: (d) => store.snapshotTo(d),
      withData: (id, fn) => io().read(id, fn), isVaulted: (id) => opts.vault?.isVaulted(id) === true,
      ...(opts.vault ? { sealedPath: (id: string) => opts.vault!.sealedPath(id), vaultConfigFor } : {}),
      engineOf, ...(adapter ? { adapter } : {}), flushState: () => { try { f.state.flush(); } catch { /* best effort */ } },
      portable, extensionsDir: join(dataDir, 'extensions'), pendingKey: store.deriveSubKey(PENDING_SECRETS_LABEL), audit,
    };
    const maxGB = int(b, 'maxGB', { min: 1, max: 200, optional: true });
    return exportMoveFile(deps, {
      passphrase: str(b, 'password', { min: 1, max: 512 })!, outFile: out, signal, progress: prog,
      includeSecrets: bool(b, 'includeSecrets') !== false, includeState: bool(b, 'includeState') !== false, includeAudit: bool(b, 'includeAudit') === true,
      overwrite: bool(b, 'overwrite') === true, ...(maxGB ? { maxBytes: maxGB * 1024 ** 3 } : {}),
    });
  }

  const sink = (): StateSink => {
    const st = f.state;
    const metaOf = () => (ctx as ExtCtx & { shared?: Record<string, any> }).shared?.meta as { data: { proxies: any[] }; save(): void } | undefined;
    return {
      hasExtension: (id) => { try { return !!opts.extensions?.get(id); } catch { return false; } },
      hasStatus: (s) => !opts.statuses || opts.statuses.has(s),
      statuses(items) { let added = 0; for (const s of items) { try { if (typeof s === 'string' && opts.statuses && !opts.statuses.has(s)) { opts.statuses.add(s); added++; } } catch { /* skip */ } } return { added }; },
      extensions(stageDir, items) {
        const failed: string[] = []; const installedIds: string[] = []; let installed = 0;
        for (const it of items.slice(0, 200)) {
          try {
            if (!opts.extensions || !/^[a-p]{32}$/.test(it.id)) throw new Error('x');
            const before = new Set(opts.extensions.list().map((m) => m.id));
            const dir = join(stageDir, it.id, 'package');
            if (!existsSync(dir)) throw new Error('x');
            const r = opts.extensions.installFromDir(dir);
            if (r.meta.id !== it.id || r.meta.treeSha256 !== it.treeSha256) { if (!before.has(r.meta.id)) opts.extensions.remove(r.meta.id); throw new Error('hash'); }
            installed++; installedIds.push(it.id);
          } catch { failed.push(String(it.name ?? it.id).slice(0, 100)); }
        }
        return { installed, failed, installedIds };
      },
      templates(items) {
        let added = 0, skipped = 0;
        for (const t of items as Array<Record<string, any>>) {
          try { const { id: _i, createdAt: _c, ...input } = t; st.templates.create(input as never); added++; } catch { skipped++; }
        }
        if (added) st.touch();
        return { added, skipped };
      },
      workflows(items) {
        const idMap = new Map<string, string>(); let added = 0;
        for (const w of (items as Array<Record<string, any>>).slice(0, 200)) {
          if (!w || typeof w.id !== 'string' || typeof w.name !== 'string' || !Array.isArray(w.steps)) continue;
          const id = randomUUID(); const now = Date.now();
          st.workflows.set(id, { ...w, id, createdAt: now, updatedAt: now } as never); idMap.set(w.id, id); added++;
        }
        if (added) st.touch();
        return { added, idMap };
      },
      schedules(items, profileMap, wfMap) {
        let added = 0, skipped = 0;
        for (const s of items as Array<Record<string, any>>) {
          const pid = profileMap.get(s?.task?.profileId);
          if (!s || !s.schedule || !s.task || !pid || st.schedules.size >= 50) { skipped++; continue; }
          const task = { ...s.task, profileId: pid };
          if (task.workflowId) { const w = wfMap.get(task.workflowId); if (!w) { skipped++; continue; } task.workflowId = w; }
          const id = randomUUID();
          st.schedules.set(id, { ...s, id, task, enabled: false, createdAt: Date.now() } as never); added++; // paused: never armed behind the user's back
        }
        if (added) st.touch();
        return { added, skipped };
      },
      proxyLibrary(items) {
        const meta = metaOf(); if (!meta) return { added: 0, skipped: items.length };
        let added = 0, skipped = 0;
        const have = new Set(meta.data.proxies.map((p: { proxy: any }) => proxyKey(p.proxy)));
        for (const p of items as Array<Record<string, any>>) {
          try {
            if (!p?.proxy || have.has(proxyKey(p.proxy)) || meta.data.proxies.length >= MAX_LIBRARY) { skipped++; continue; }
            meta.data.proxies.push({ ...p, id: randomUUID(), createdAt: Date.now() }); have.add(proxyKey(p.proxy)); added++;
          } catch { skipped++; }
        }
        if (added) meta.save();
        return { added, skipped };
      },
    };
  };

  async function runImport(b: O, signal: AbortSignal, file: string): Promise<unknown> {
    const adapter = (await loader()) as SecretsAdapter | undefined;
    const accStore = accountStoreFor(opts);
    const o = (b.options ?? {}) as O;
    const sOpt = (o.state ?? {}) as Record<string, unknown>;
    const stateOpts: Record<string, boolean> = {};
    for (const k of ['templates', 'workflows', 'schedules', 'proxyLibrary', 'statuses', 'accounts', 'extensions']) stateOpts[k] = sOpt[k] === true;
    const deps: MergeDeps = {
      scratchDir: join(exportDir, '.migrate-tmp'),
      existingNames: () => new Set([...store.list(), ...store.list({ trash: true })].map((p) => p.name.trim().toLowerCase())),
      validateProfile: (raw) => validateProfileData(raw, false, f.profileDeps()) as ProfileData,
      createProfile: (d) => { const p = store.create(d); return { id: p.id, name: p.name }; },
      trash: (id) => store.trash(id), purge: (id) => store.purge(id),
      io: io(), ...(opts.vault ? { vaultEnable: (id: string) => opts.vault!.setProfileEnabled(id, true) } : {}),
      engineOf: (id) => engineOf({ id }), ...(adapter ? { adapter } : {}),
      accounts: {
        addMany: (pid, inputs) => accStore.addMany(pid, inputs as never),
        removeAll: (pid) => { for (const a of accStore.list(pid)) accStore.remove(pid, a.id); },
      },
      state: sink(), audit,
    };
    const profiles = o.profiles === undefined || o.profiles === 'all' ? 'all' : (strArr(o, 'profiles', { max: 5000, itemMax: 64 }) as string[]);
    const mo: MergeOptions = { passphrase: str(b, 'password', { min: 1, max: 512 })!, profiles, state: stateOpts, applySecrets: o.applySecrets !== false, signal, progress: prog };
    return mergeMoveFile(deps, file, mo);
  }

  function runBackground(kind: 'export' | 'import', fn: () => Promise<unknown>, wait: boolean, res: ServerResponse): Promise<void> | void {
    const p = (async () => {
      try { const r = await fn(); last = { kind, ok: true, result: r }; return r; }
      catch (e) {
        const msg = e instanceof BusyError ? e.message : e instanceof MoveError ? e.message : 'The operation failed.';
        last = { kind, ok: false, error: msg };
        if (!(e instanceof MoveError)) prog.end('error', msg);
        throw e;
      }
    })();
    if (wait) return p.then((r) => send(res, 200, r), toHttp);
    p.catch(() => undefined);
    send(res, 202, { started: true });
  }

  const needBody = async (req: IncomingMessage) => obj(await readBody(req, 512 * 1024), 'body');

  return async (req, res, _url, parts, method) => {
    if (parts[0] !== 'migrate' || parts.length !== 2) return false;
    const action = parts[1];
    try {
      if (action === 'info') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const ad = await loader();
        send(res, 200, { exportDir, extension: MOVE_EXT, minPassphrase: 12, maxGBDefault: 20, notCarried: NOT_CARRIED, secrets: { available: !!ad }, strengthSample: passphraseStrength('') });
        return true;
      }
      if (action === 'status') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        send(res, 200, { ...prog.snapshot(), busy: prog.busy, ...(last && !prog.busy ? { last } : {}) });
        return true;
      }
      if (action === 'abort') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        send(res, 200, { aborted: prog.abort() });
        return true;
      }
      if (action === 'export') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await needBody(req);
        exact(b, ['ids', 'all', 'includeSecrets', 'includeTrash', 'includeState', 'includeAudit', 'maxGB', 'path', 'password', 'overwrite', 'wait'], 'body');
        const all = bool(b, 'all') === true;
        const ids = strArr(b, 'ids', { max: 5000, itemMax: 64, optional: true });
        if (all === !!ids) bad('Give either ids or all:true');
        const includeTrash = bool(b, 'includeTrash') === true;
        const profiles = all ? [...store.list(), ...(includeTrash ? store.list({ trash: true }) : [])] : [...new Set(ids!)].map((id) => requireProfile(id)).filter((p) => includeTrash || !p.deletedAt);
        if (!profiles.length) bad('Nothing to export');
        const out = (() => { try { return confine(exportDir, str(b, 'path', { min: 1, max: 1024 })!, { create: true, requireExt: true }); } catch (e) { return toHttp(e); } })();
        // everything that can be checked up front fails synchronously (400/409), the long part runs in the background
        const busy = profiles.filter((p) => launcher.busy(p.id));
        if (busy.length) return send(res, 409, { error: 'Some profiles are running. Stop them first.', busy: busy.map((p) => ({ id: p.id, name: p.name })) }), true;
        if (existsSync(out) && bool(b, 'overwrite') !== true) throw new HttpError(409, 'The output file already exists.');
        try { (await import('../migrate/format.js')).checkNewPassphrase(b.password); } catch (e) { toHttp(e); }
        heavyCheck();
        const signal = prog.begin('export');
        prog.set({ profilesTotal: profiles.length });
        await runBackground('export', () => runExport(b, signal, out, profiles, all), bool(b, 'wait') === true, res);
        return true;
      }
      if (action === 'inspect') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await needBody(req); exact(b, ['path', 'password', 'deep'], 'body');
        const file = (() => { try { return confine(exportDir, str(b, 'path', { min: 1, max: 1024 })!, { create: false, requireExt: false }); } catch (e) { return toHttp(e); } })();
        const password = str(b, 'password', { min: 1, max: 512 })!;
        heavyCheck();
        const signal = prog.begin('inspect');
        try {
          const r = await inspectMove(file, password, { deep: bool(b, 'deep') === true, signal, onFileProgress: (read, total) => prog.set({ bytes: read, bytesTotal: total, phase: 'reading' }) });
          prog.end('done');
          audit('migrate.inspect', { profiles: r.manifest.profiles.length });
          send(res, 200, { ...summarize(r.manifest), verified: r.verified });
        } catch (e) { prog.end('error', e instanceof MoveError ? e.message : GENERIC_OPEN_ERROR); toHttp(e); }
        return true;
      }
      if (action === 'import') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await needBody(req); exact(b, ['path', 'password', 'mode', 'options', 'wait'], 'body');
        if (b.mode !== 'merge') bad('mode must be "merge" (restoring into a fresh data folder is done from the unlock screen of the desktop app)');
        const file = (() => { try { return confine(exportDir, str(b, 'path', { min: 1, max: 1024 })!, { create: false, requireExt: false }); } catch (e) { return toHttp(e); } })();
        str(b, 'password', { min: 1, max: 512 });
        const o = b.options === undefined ? {} : obj(b.options, 'options');
        exact(o, ['profiles', 'state', 'applySecrets'], 'options');
        if (o.state !== undefined) exact(obj(o.state, 'options.state'), ['templates', 'workflows', 'schedules', 'proxyLibrary', 'statuses', 'accounts', 'extensions'], 'options.state');
        if (o.profiles !== undefined && o.profiles !== 'all' && !Array.isArray(o.profiles)) bad('options.profiles must be "all" or an array of ids');
        heavyCheck();
        const signal = prog.begin('import');
        const bb: O = { ...b, options: { ...o, ...(Array.isArray(o.profiles) ? { profiles: o.profiles } : {}) } };
        await runBackground('import', () => runImport(bb, signal, file), bool(b, 'wait') === true, res);
        return true;
      }
    } catch (e) { toHttp(e); }
    return false;
  };
}

void mkdir;
