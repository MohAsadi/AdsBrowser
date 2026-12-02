import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface UiOptions {
  apiUrl: string;     // e.g. http://127.0.0.1:50400
  apiKey: string;     // lives only in this process; added to proxied requests
  host?: string;      // loopback only
  port?: number;      // default 50401
  token?: string;     // session token (random per process if omitted)
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_BODY = 1024 * 1024;
const TOKEN_HEADER = 'x-abx-session';

const ASSETS: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

// ES modules live under public/js/. Only plain ".js" files with a conservative path shape are served; the
// path is matched against this pattern and re-checked to stay inside the js directory (no "..", no "%", no "\\").
const JS_PATH = /^\/js\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.js$/;
const JS_TYPE = 'text/javascript; charset=utf-8';
// Feature stylesheets (public/css/<name>.css), loaded at runtime by js/core/css.js via <link>; same strict path shape.
const CSS_PATH = /^\/css\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.css$/;

class HttpError extends Error { constructor(readonly status: number, msg: string) { super(msg); } }

function hostnameOf(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(hostHeader.trim());
  return m ? m[1].replace(/^\[|\]$/g, '').toLowerCase() : undefined;
}

function safeEqual(a: string, b: string) {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

function publicDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const local = join(here, 'public');
  // When compiled to dist/ the assets are not copied (no build step): fall back to the source tree.
  return existsSync(local) ? local : join(here, '..', '..', 'src', 'ui', 'public');
}

export function createUiServer(opts: UiOptions) {
  const host = opts.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) throw new Error(`UI must bind to loopback only (got "${host}")`);
  if (!opts.apiKey) throw new Error('apiKey is required');
  const api = new URL(opts.apiUrl);
  if (api.protocol !== 'http:') throw new Error('apiUrl must be http://');
  const token = opts.token ?? randomBytes(24).toString('base64url');
  const pub = publicDir();
  const jsRoot = resolve(pub, 'js');
  const cssRoot = resolve(pub, 'css');
  // The page only ever talks to this server (/api/* proxy), so connect-src is 'self'.
  const CSP = "default-src 'self'; connect-src 'self'; img-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const secHeaders = {
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'no-store',
  };

  function sendJson(res: ServerResponse, status: number, body: unknown) {
    const s = JSON.stringify(body);
    res.writeHead(status, { ...secHeaders, 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
    res.end(s);
  }

  async function readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw new HttpError(413, 'Body too large');
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks);
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    let file: string, type: string;
    const a = Object.prototype.hasOwnProperty.call(ASSETS, pathname) ? ASSETS[pathname] : undefined;
    if (a) { file = join(pub, a.file); type = a.type; }
    else if (JS_PATH.test(pathname) && !pathname.includes('..')) {
      file = resolve(pub, pathname.slice(1));
      if (!file.startsWith(jsRoot + sep)) throw new HttpError(404, 'Not found');
      type = JS_TYPE;
    } else if (CSS_PATH.test(pathname) && !pathname.includes('..')) {
      file = resolve(pub, pathname.slice(1));
      if (!file.startsWith(cssRoot + sep)) throw new HttpError(404, 'Not found');
      type = 'text/css; charset=utf-8';
    } else throw new HttpError(404, 'Not found');
    let data: Buffer;
    try { data = await readFile(file); } catch { throw new HttpError(404, 'Not found'); }
    res.writeHead(200, { ...secHeaders, 'content-type': type, 'content-length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  async function proxy(req: IncomingMessage, res: ServerResponse, rest: string, search: string) {
    const supplied = req.headers[TOKEN_HEADER];
    if (typeof supplied !== 'string' || !safeEqual(supplied, token)) throw new HttpError(401, 'Missing or invalid session token');
    // Same-origin browser requests carry Origin; anything else is cross-site.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const oh = (() => { try { return new URL(origin).host.toLowerCase(); } catch { return ''; } })();
      if (oh !== (req.headers.host ?? '').toLowerCase()) throw new HttpError(403, 'Cross-origin request refused');
    }
    const method = req.method ?? 'GET';
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) throw new HttpError(405, 'Method not allowed');
    const target = new URL('/v1/' + rest + search, api);
    if (!target.pathname.startsWith('/v1/') || target.origin !== api.origin) throw new HttpError(400, 'Bad path');
    const body = await readBody(req);

    // Only an explicit allow-list of headers is forwarded: no Origin, Cookie, session token or caller Authorization.
    const headers: Record<string, string> = { authorization: `Bearer ${opts.apiKey}` };
    if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type'];
    if (typeof req.headers.accept === 'string') headers.accept = req.headers.accept;
    if (body.length) headers['content-length'] = String(body.length);

    await new Promise<void>((resolve) => {
      const up = httpRequest({ hostname: api.hostname.replace(/^\[|\]$/g, ''), port: api.port || 80, method, path: target.pathname + target.search, headers }, (ures) => {
        res.writeHead(ures.statusCode ?? 502, { ...secHeaders, 'content-type': String(ures.headers['content-type'] ?? 'application/json') });
        ures.pipe(res);
        ures.on('end', resolve);
        ures.on('error', () => { res.destroy(); resolve(); });
      });
      up.on('error', () => {
        if (!res.headersSent) sendJson(res, 502, { error: 'API unreachable' }); else res.destroy();
        resolve();
      });
      up.end(body);
    });
  }

  const server: Server = createServer((req, res) => {
    (async () => {
      // DNS-rebinding protection: only loopback Host names are served.
      const hn = hostnameOf(req.headers.host);
      if (!hn || !LOOPBACK_HOSTS.has(hn)) throw new HttpError(403, 'Forbidden host');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        return proxy(req, res, url.pathname.slice('/api/'.length), url.search);
      }
      await serveStatic(req, res, url.pathname);
    })().catch((e) => {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message });
      sendJson(res, 500, { error: 'Internal error' });
    });
  });

  return {
    server,
    token,
    listen(): Promise<{ host: string; port: number; url: string }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port ?? 50401, host, () => {
          const port = (server.address() as AddressInfo).port;
          const h = host.includes(':') ? `[${host}]` : host;
          // Token travels in the URL fragment: never sent to any server or in a Referer.
          resolve({ host, port, url: `http://${h}:${port}/#token=${token}` });
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    },
  };
}
