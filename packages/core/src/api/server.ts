import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Launcher } from '../launcher/launcher.js';
import { LauncherError } from '../launcher/launcher.js';
import type { Profile, ProfileData, ProfileStore } from '../store/profileStore.js';

export interface ApiOptions {
  launcher: Launcher;
  store: ProfileStore;
  apiKey: string;
  host?: string;            // loopback only
  port?: number;            // default 50400
  rateLimitPerMin?: number; // default 120
}

class HttpError extends Error { constructor(readonly status: number, msg: string) { super(msg); } }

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
  return p.proxy?.password ? { ...p, proxy: { ...p.proxy, password: '***' } } : p;
}

export function createApiServer(opts: ApiOptions) {
  const host = opts.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new Error(`API must bind to loopback only (got "${host}")`);
  if (!opts.apiKey) throw new Error('apiKey is required');
  const limit = opts.rateLimitPerMin ?? 120;
  const hits = new Map<string, { start: number; n: number }>();

  function rateLimited(keyId: string): boolean {
    const now = Date.now();
    const h = hits.get(keyId);
    if (!h || now - h.start >= 60_000) { hits.set(keyId, { start: now, n: 1 }); return false; }
    h.n++;
    return h.n > limit;
  }

  function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s), ...extra });
    res.end(s);
  }

  async function readBody(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, 'Body too large');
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

  function validateData(b: any, partial: boolean): Partial<ProfileData> {
    const out: any = {};
    if (!partial || 'name' in b) { if (typeof b.name !== 'string' || !b.name.trim()) throw new HttpError(400, 'name is required'); out.name = b.name; }
    if (!partial || 'fingerprint' in b) {
      const f = b.fingerprint;
      if (!f || typeof f !== 'object' || typeof f.seed !== 'number' || !['windows', 'macos', 'linux'].includes(f.os)) throw new HttpError(400, 'fingerprint {seed, os} is required');
      out.fingerprint = f;
    }
    if ('group' in b) out.group = b.group;
    if ('notes' in b) out.notes = b.notes;
    if ('tags' in b) { if (!Array.isArray(b.tags) || b.tags.some((t: unknown) => typeof t !== 'string')) throw new HttpError(400, 'tags must be string[]'); out.tags = b.tags; }
    else if (!partial) out.tags = [];
    if ('proxy' in b) {
      const p = b.proxy;
      if (p !== null && (typeof p !== 'object' || typeof p.host !== 'string' || typeof p.port !== 'number' || !['http', 'https', 'socks4', 'socks5'].includes(p.type))) throw new HttpError(400, 'invalid proxy');
      out.proxy = p ?? undefined;
    }
    return out;
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'v1') throw new HttpError(404, 'Not found');
    const [, r1, id, action] = parts;

    if (r1 === 'status' && parts.length === 2 && method === 'GET') {
      return send(res, 200, { ok: true, engine: opts.launcher.engineId, running: opts.launcher.list().length });
    }
    if (r1 !== 'profiles') throw new HttpError(404, 'Not found');

    if (!id) {
      if (method === 'GET') return send(res, 200, { profiles: opts.store.list({ trash: url.searchParams.get('trash') === '1' }).map((p) => ({ ...maskProfile(p), state: opts.launcher.status(p.id) })) });
      if (method === 'POST') {
        const data = validateData(await readBody(req), false) as ProfileData;
        return send(res, 201, maskProfile(opts.store.create(data)));
      }
      throw new HttpError(405, 'Method not allowed');
    }

    if (!action) {
      if (method === 'GET') return send(res, 200, maskProfile(requireProfile(id)));
      if (method === 'PATCH') {
        const cur = requireProfile(id);
        const patch = validateData(await readBody(req), true);
        // a masked password echoed back from GET means "unchanged"
        if (patch.proxy && patch.proxy.password === '***') patch.proxy = { ...patch.proxy, password: cur.proxy?.password };
        return send(res, 200, maskProfile(opts.store.update(id, patch)));
      }
      if (method === 'DELETE') {
        requireProfile(id);
        if (opts.launcher.status(id).running) throw new HttpError(409, 'Profile is running; stop it first');
        if (url.searchParams.get('purge') === '1') opts.store.purge(id); else opts.store.trash(id);
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed');
    }

    if (parts.length !== 4) throw new HttpError(404, 'Not found');
    if (action === 'state' && method === 'GET') { requireProfile(id); return send(res, 200, opts.launcher.status(id)); }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (action === 'restore') { requireProfile(id); opts.store.restore(id); return send(res, 200, maskProfile(requireProfile(id))); }
    if (action === 'start') {
      requireProfile(id);
      const b = await readBody(req);
      try {
        const i = await opts.launcher.start(id, { headless: b.headless === true });
        return send(res, 200, { port: i.port, wsEndpoint: i.wsEndpoint, pid: i.pid });
      } catch (e) {
        if (e instanceof LauncherError) {
          const st = { not_found: 404, already_running: 409, trashed: 409, no_engine: 503, start_failed: 502 }[e.code];
          throw new HttpError(st, e.message);
        }
        throw e;
      }
    }
    if (action === 'stop') {
      requireProfile(id);
      const stopped = await opts.launcher.stop(id);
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
      if (!m || !safeEqual(m[1], opts.apiKey)) throw new HttpError(401, 'Unauthorized');
      if (rateLimited('k')) throw new HttpError(429, 'Rate limit exceeded');
      await route(req, res);
    })().catch((e) => {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return send(res, e.status, { error: e.message }, e.status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      send(res, 500, { error: 'Internal error' }); // never leak internals/secrets
    });
  });

  return {
    server,
    listen(): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port ?? 50400, host, () => resolve({ host, port: (server.address() as AddressInfo).port }));
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    },
  };
}
