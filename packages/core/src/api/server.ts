import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Launcher } from '../launcher/launcher.js';
import { LauncherError } from '../launcher/launcher.js';
import type { Profile, ProfileData, ProfileStore } from '../store/profileStore.js';
import type { AuditLog } from '../features/audit.js';
import type { StatusStore } from '../features/status.js';
import type { ExtensionManager } from '../features/extensions.js';
import type { CheckOptions } from '../proxy/check.js';
import type { ChangeIpOptions, ChangeIpResult, Clock } from '../proxy/rotation.js';
import { HttpError } from './http.js';
import { createExtHandlers } from './ext.js';
import { createFeatures, launcherHttpError, type ApiSettings, type CdpLike } from './features.js';
import { bad, maskProxy, obj, validateProfileData } from './validate.js';
import type { Vault } from '../vault/vault.js';
import { createVaultRoutes } from './vault.js';
import { describePresets, describeAllPresets } from '../fingerprint/presets.js';

export type BulkGeoLookup = ((proxy: import('../engine/adapter.js').ProxyConfig) => Promise<{ ip: string; country: string }>) & { invalidate?: (proxy: import('../engine/adapter.js').ProxyConfig) => void };

export interface ApiOptions {
  /**
   * Task runner (POST /v1/tasks/*). OPERATOR-level options, never settable through a request: `allowLocal` lets task prompts target
   * private/loopback addresses (tests, local development; ABX_TASKS_ALLOW_LOCAL=1); `searchPerMinute` is the global search-engine query
   * limit (default 6); `deps` replaces runner dependencies in tests.
   */
  tasks?: { allowLocal?: boolean; searchPerMinute?: number; deps?: Partial<import('../automation/taskprompt/runner.js').TaskRunnerDeps> };
  /**
   * Bulk profiles by country (POST /v1/profiles/bulk-country/verify): the exit-IP lookup used to compare a profile's real exit country
   * and IP with the intended ones. OPERATOR-level (main.ts passes the same createGeoLookup as the launcher unless ABX_GEO_MATCH=0; absent = the
   * verify action answers 409). Tests inject a fake. It is only ever called with a profile's own proxy and launches nothing.
   */
  bulkCountry?: { geoLookup?: BulkGeoLookup; /** test hook: total time one verify call may spend starting lookups (default 240 s) */ verifyBudgetMs?: number };
  launcher: Launcher;
  store: ProfileStore;
  apiKey: string;
  host?: string;            // loopback only
  port?: number;            // default 50400
  rateLimitPerMin?: number; // default 120
  /** Optional features (all disabled when omitted). */
  statuses?: StatusStore;
  extensions?: ExtensionManager;
  audit?: AuditLog;
  /** Persisted (encrypted) templates/history/schedules. Without it they live in memory only. */
  state?: { dir: string; password: string };
  /** Test hook: how to open a CDP connection to a running profile's browser endpoint. */
  connectCdp?: (wsEndpoint: string) => Promise<CdpLike>;
  /** Test hook / tuning for proxy checks (e.g. a fake fetchIpInfo). */
  proxyCheck?: CheckOptions;
  /** Startup defaults for runtime settings (e.g. from ABX_ONE_BY_ONE). Settings changed via PATCH /v1/settings override them and persist. */
  settingsDefaults?: Partial<ApiSettings>;
  /** Called at startup and whenever settings change (e.g. to mirror them elsewhere). */
  onSettingsChange?: (s: ApiSettings) => void;
  /**
   * Change-IP rotations. SSRF: private/loopback/link-local targets are refused unless the OPERATOR sets allowPrivate
   * here (ABX_ALLOW_PRIVATE_CHANGE_IP=1 in main.ts). It is deliberately not settable through the API, CLI, MCP or UI.
   * `call`, `clock`, `dnsLookup` are test hooks.
   */
  /**
   * Proxy checks (/v1/proxies/check, assign with onlyWorking) refuse private/loopback/link-local proxy hosts (SSRF /
   * internal port scan) unless the OPERATOR sets this (ABX_ALLOW_PRIVATE_PROXY_CHECK=1 in main.ts). Not settable via API.
   */
  allowPrivateProxyCheck?: boolean;
  changeIp?: { allowPrivate?: boolean; call?: (url: string, o: ChangeIpOptions) => Promise<ChangeIpResult>; clock?: Clock; dnsLookup?: ChangeIpOptions['dnsLookup'] };
  /** Profile-data vault + session bundles (routes /v1/vault/*, /v1/profiles/:id/vault, /v1/export-sessions, /v1/import-sessions). Off when omitted. */
  vault?: Vault;
  /** Directory session bundles are exported to / imported from (default ABX_EXPORT_DIR, else <state.dir>/exports). */
  exportDir?: string;
  /** Auto-expire trash per the trashRetentionDays setting: sweep at startup and every intervalMs (default 1 hour). Off when omitted. */
  trashSweep?: { intervalMs?: number; now?: () => number };
}

export type { CdpLike };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_BODY = 1024 * 1024;

function safeEqual(a: string, b: string) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function hostnameOf(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(hostHeader.trim());
  if (!m) return undefined;
  return m[1].replace(/^\[|\]$/g, '').toLowerCase();
}

export function maskProfile(p: Profile): Profile {
  return p.proxy?.password ? { ...p, proxy: maskProxy(p.proxy) } : p;
}

export function createApiServer(opts: ApiOptions) {
  const host = opts.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new Error(`API must bind to loopback only (got "${host}")`);
  if (!opts.apiKey) throw new Error('apiKey is required');
  const limit = opts.rateLimitPerMin ?? 120;
  const hits = new Map<string, { start: number; n: number }>();

  /** Fixed-window counter; the map is pruned so rotating client ids cannot grow it without bound. */
  function bump(bucket: string, max: number): boolean {
    const now = Date.now();
    const h = hits.get(bucket);
    if (!h || now - h.start >= 60_000) {
      if (!h && hits.size >= 512) for (const [k, v] of hits) if (now - v.start >= 60_000) hits.delete(k);
      hits.set(bucket, { start: now, n: 1 });
      return false;
    }
    h.n++;
    return h.n > max;
  }
  /**
   * Buckets are per client (User-Agent) and per endpoint class (reads vs writes), so a UI poller cannot starve the
   * CLI/MCP; a global ceiling (4x) still bounds a client that rotates its User-Agent.
   */
  function rateLimited(req: IncomingMessage): boolean {
    const cls = (req.method ?? 'GET') === 'GET' ? 'r' : 'w';
    const ua = createHash('sha256').update(String(req.headers['user-agent'] ?? '')).digest('hex').slice(0, 16);
    const a = bump(`${cls}:${ua}`, limit);
    const b = bump('all', limit * 4);
    return a || b;
  }

  // Failed-auth handling. The key compare ALWAYS runs first, so a correct key is never rejected because of earlier
  // failures (no lockout => no DoS of the legitimate client by a local process). Failed attempts only pay a small
  // constant delay with bounded concurrency; counters feed a rate-limited audit record (counts only, no secrets).
  const AUTH_DELAY_MS = 100, AUTH_MAX_PENDING = 32;
  const auth = { pending: 0, failures: 0, lastLog: 0 };
  async function authFailed(): Promise<never> {
    auth.failures++;
    const now = Date.now();
    if (now - auth.lastLog > 60_000) { auth.lastLog = now; opts.audit?.record('auth.failed', { failuresSinceStart: auth.failures }); }
    if (auth.pending >= AUTH_MAX_PENDING) throw new HttpError(429, 'Too many failed authentications');
    auth.pending++;
    try { await new Promise((r) => setTimeout(r, AUTH_DELAY_MS)); } finally { auth.pending--; }
    throw new HttpError(401, 'Unauthorized');
  }

  function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s), ...extra });
    res.end(s);
  }

  async function readBody(req: IncomingMessage, max = MAX_BODY): Promise<any> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > max) throw new HttpError(413, 'Body too large');
      chunks.push(c as Buffer);
    }
    if (!size) return {};
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('bad');
      return v;
    } catch { throw new HttpError(400, 'Invalid JSON body'); }
  }

  function requireProfile(id: string): Profile {
    const p = opts.store.get(id);
    if (!p) throw new HttpError(404, 'No such profile');
    return p;
  }

  const features = createFeatures({ opts, send, readBody, requireProfile });
  const extHandlers = createExtHandlers({ opts, send, readBody, requireProfile, features });
  const validateData = (b: unknown, partial: boolean) => validateProfileData(obj(b, 'body'), partial, features.profileDeps());
  const exportDir = resolve(opts.exportDir ?? process.env.ABX_EXPORT_DIR ?? (opts.state?.dir ? join(opts.state.dir, 'exports') : join(tmpdir(), 'abx-exports')));
  const vaultApi = opts.vault ? createVaultRoutes({ exportDir, vault: opts.vault, store: opts.store, launcher: opts.launcher, audit: opts.audit, send, readBody, requireProfile, validateProfile: (raw) => validateData(raw, false) as ProfileData }) : undefined;

  /** Map a PATCH onto history events (never throws). */
  function recordDiff(a: Profile, b: Profile) {
    const j = (v: unknown) => JSON.stringify(v ?? null);
    const m = (p?: Profile['proxy']) => (p ? maskProxy(p) : undefined);
    if (a.name !== b.name) features.record('renamed', b.id, { before: a.name, after: b.name });
    if (j(a.tags) !== j(b.tags)) features.record('tags_changed', b.id, { before: a.tags, after: b.tags });
    if ((a.notes ?? '') !== (b.notes ?? '')) features.record('notes_changed', b.id, { details: { length: (b.notes ?? '').length } });
    if ((a.group ?? '') !== (b.group ?? '')) features.record('group_changed', b.id, { before: a.group, after: b.group });
    if (j(a.proxy) !== j(b.proxy)) features.record('proxy_changed', b.id, { before: m(a.proxy), after: m(b.proxy) });
    if ((a.status ?? '') !== (b.status ?? '')) features.record('status_changed', b.id, { before: a.status, after: b.status });
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'v1') throw new HttpError(404, 'Not found');
    const [, r1, id, action] = parts;

    if (r1 === 'status' && parts.length === 2 && method === 'GET') {
      const running = opts.launcher.list().length;
      return send(res, 200, { ok: true, engine: opts.launcher.engineId, running, runningProfiles: running, kdf: opts.store.kdfName(), exportDir });
    }
    if (r1 === 'presets' && parts.length === 2) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      // ?mobile=1 (Batch 5, opt-in so the default catalogue contract is unchanged): desktop + mobile device presets (family android|ios, mobile:true)
      return send(res, 200, { presets: url.searchParams.get('mobile') === '1' ? describeAllPresets() : describePresets() });
    }
    if (vaultApi && (await vaultApi.handle(req, res, url, parts.slice(1), method))) return;
    if (await features.handle(req, res, url, parts.slice(1), method)) return;
    for (const h of extHandlers) if (await h(req, res, url, parts.slice(1), method)) return;
    if (r1 !== 'profiles') throw new HttpError(404, 'Not found');

    if (!id) {
      if (method === 'GET') return send(res, 200, { profiles: opts.store.list({ trash: url.searchParams.get('trash') === '1' }).map((p) => ({ ...maskProfile(p), state: opts.launcher.status(p.id) })) });
      if (method === 'POST') {
        const data = validateData(await readBody(req), false) as ProfileData;
        if (data.proxy?.password === '***') bad('A masked password ("***") is not a real password');
        const created = opts.store.create(data);
        features.record('created', created.id, { details: { name: created.name } });
        return send(res, 201, maskProfile(created));
      }
      throw new HttpError(405, 'Method not allowed');
    }

    if (!action) {
      if (method === 'GET') return send(res, 200, maskProfile(requireProfile(id)));
      if (method === 'PATCH') {
        const cur = requireProfile(id);
        const patch = validateData(await readBody(req), true);
        // A masked password echoed back from GET means "unchanged" -- but only while the destination is unchanged,
        // otherwise the stored credential would be re-sent to an attacker-chosen host.
        if (patch.proxy && patch.proxy.password === '***') {
          const c = cur.proxy, n = patch.proxy;
          if (!c?.password || c.type !== n.type || c.host !== n.host || c.port !== n.port || (c.username ?? '') !== (n.username ?? '')) bad('Re-enter the proxy password');
          patch.proxy = { ...n, password: c.password };
        }
        const next = opts.store.update(id, patch);
        recordDiff(cur, next);
        return send(res, 200, maskProfile(next));
      }
      if (method === 'DELETE') {
        requireProfile(id);
        if (opts.launcher.busy(id)) throw new HttpError(409, 'Profile is running; stop it first');
        if (url.searchParams.get('purge') === '1') opts.store.purge(id); else { opts.store.trash(id); features.record('trashed', id); }
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed');
    }

    if (parts.length !== 4) throw new HttpError(404, 'Not found');
    if (action === 'state' && method === 'GET') { requireProfile(id); return send(res, 200, opts.launcher.status(id)); }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (action === 'restore') { requireProfile(id); opts.store.restore(id); features.record('restored', id); return send(res, 200, maskProfile(requireProfile(id))); }
    if (action === 'start') {
      requireProfile(id);
      const b = await readBody(req);
      if (b.password !== undefined && (typeof b.password !== 'string' || b.password.length > 256)) bad('password must be a string');
      features.throttle(id, req);
      try {
        const i = await features.startQueued(() => opts.launcher.start(id, { headless: b.headless === true, password: b.password }));
        features.clearFailures(id, req);
        features.record('started', id, { details: { headless: b.headless === true } });
        return send(res, 200, { port: i.port, wsEndpoint: i.wsEndpoint, pid: i.pid, ...(i.warnings?.length ? { warnings: i.warnings } : {}), ...(i.geo ? { geo: i.geo } : {}), ...(i.emulationLimitations?.length ? { emulationLimitations: i.emulationLimitations } : {}), windowMode: i.windowMode });
      } catch (e) {
        if (e instanceof LauncherError) {
          if (e.code === 'locked') features.failedPassword(id, req);
          throw launcherHttpError(e);
        }
        throw e;
      }
    }
    if (action === 'stop') {
      requireProfile(id);
      features.abortProfile(id);
      const stopped = await opts.launcher.stop(id);
      if (stopped) features.record('stopped', id);
      return send(res, 200, { ok: true, wasRunning: stopped });
    }
    throw new HttpError(404, 'Not found');
  }

  const server: Server = createServer((req, res) => {
    (async () => {
      // DNS-rebinding protection: only loopback Host names are served.
      const hn = hostnameOf(req.headers.host);
      if (!hn || !LOOPBACK_HOSTS.has(hn)) throw new HttpError(403, 'Forbidden host');
      // This API is for programs, not browsers: refuse any cross-origin / preflight traffic.
      if (req.headers.origin !== undefined || req.method === 'OPTIONS') throw new HttpError(403, 'Browser requests are not allowed');
      const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      if (!m) throw new HttpError(401, 'Unauthorized'); // no credential presented: not a guess, not counted
      if (!safeEqual(m[1], opts.apiKey)) await authFailed();
      if (rateLimited(req)) throw new HttpError(429, 'Rate limit exceeded');
      await route(req, res);
    })().catch((e) => {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return send(res, e.status, { error: e.message }, e.status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      send(res, 500, { error: 'Internal error' }); // never leak internals/secrets
    });
  });

  return {
    server,
    /** Run the trash expiry sweep now; returns the purged profile ids. */
    sweepTrash: () => features.sweepTrash(),
    settings: () => features.settings(),
    listen(): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port ?? 50400, host, () => resolve({ host, port: (server.address() as AddressInfo).port }));
      });
    },
    async close(): Promise<void> {
      await features.close();
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    },
  };
}
