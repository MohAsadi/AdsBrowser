import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createUiServer } from '../src/ui/index.js';
import { uiJs, uiJsFiles, readUi } from './ui-support.js';

const API_KEY = 'real-api-key-xyz';
const TOKEN = 'session-token-abc';

interface Seen { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }
let seen: Seen[] = [];
let fake: Server, ui: ReturnType<typeof createUiServer>, uiPort: number;

function call(method: string, path: string, opt: { headers?: Record<string, string>; body?: string; host?: string } = {}) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const headers: Record<string, string> = { ...(opt.headers ?? {}) };
    if (opt.host !== undefined) headers.host = opt.host;
    const r = request({ host: '127.0.0.1', port: uiPort, method, path, headers }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: t }));
    });
    r.on('error', reject);
    r.end(opt.body);
  });
}
const authed = (extra: Record<string, string> = {}) => ({ 'x-abx-session': TOKEN, ...extra });

beforeAll(async () => {
  fake = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ echoed: true }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  const apiPort = (fake.address() as AddressInfo).port;
  ui = createUiServer({ apiUrl: `http://127.0.0.1:${apiPort}`, apiKey: API_KEY, port: 0, token: TOKEN });
  uiPort = (await ui.listen()).port;
});
afterAll(async () => { await ui.close(); await new Promise((r) => fake.close(r)); });

describe('static serving', () => {
  it('serves index.html with strict CSP and security headers', async () => {
    const r = await call('GET', '/');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    const csp = String(r.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toMatch(/https?:/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.text).toContain('<script src="/js/app.js" type="module"></script>');
    expect(r.text).not.toContain(API_KEY);
    expect(r.text).not.toContain(TOKEN);
  });

  it('serves js and css, 404s everything else, GET/HEAD only', async () => {
    expect((await call('GET', '/js/app.js')).headers['content-type']).toContain('text/javascript');
    expect((await call('GET', '/js/core/api.js')).headers['content-type']).toContain('text/javascript');
    expect((await call('GET', '/js/app.js')).headers['cache-control']).toBe('no-store');
    expect((await call('GET', '/app.js')).status).toBe(404); // the monolith is gone
    expect((await call('GET', '/style.css')).headers['content-type']).toContain('text/css');
    expect((await call('GET', '/../package.json')).status).toBe(404);
    expect((await call('GET', '/%2e%2e/package.json')).status).toBe(404);
    expect((await call('GET', '/nope')).status).toBe(404);
    expect((await call('HEAD', '/js/app.js')).status).toBe(200);
    expect((await call('POST', '/js/app.js')).status).toBe(405);
    for (const p of ['/js/../package.json', '/js/%2e%2e/index.ts', '/js/core/../../index.ts', '/js/core/%2e%2e/%2e%2e/index.js', '/js/..%2findex.js', '/js/core/..%5c..%5cindex.js', '/js//core/api.js', '/js/core/', '/js/', '/js', '/js/nope.js', '/js/core/api.js%00', '/js/core/api.mjs', '/js/core/api.js/', '/js/app.js.map', '/js/index.html']) {
      expect((await call('GET', p)).status, p).toBe(404);
    }
    for (const f of uiJsFiles()) expect((await call('GET', '/' + f)).headers['content-type'], f).toContain('text/javascript');
    expect((await call('POST', '/')).status).toBe(405);
    expect((await call('HEAD', '/')).status).toBe(200);
  });

  it('has no inline scripts, handlers or external URLs in the assets; app.js never uses innerHTML', async () => {
    const html = (await call('GET', '/')).text;
    const js = uiJs();
    const css = (await call('GET', '/style.css')).text;
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    for (const t of [html, css]) expect(t).not.toMatch(/(https?:)?\/\/[a-z0-9-]+\.[a-z]/i);
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });
});

describe('feature panels', () => {
  it('ships the panels, builds DOM with textContent only, and only talks to the /api proxy', async () => {
    const html = (await call('GET', '/')).text;
    const js = uiJs();
    for (const id of ['dlg-proxy', 'dlg-import', 'dlg-cookies', 'dlg-status', 'dlg-ext', 'dlg-pw', 'view-history', 'view-templates', 'view-audit', 'btn-quick', 'a-verify', 'p-startpages', 'p-bookmarks', 'p-status', 'p-ext', 'dlg-settings', 'se-onebyone', 'se-trash', 'rot-form', 'dlg-ls', 'dlg-create', 'cr-form', 'cr-name', 'cr-swatches', 'cr-preset', 'cr-proxy', 'cr-proxy-test', 'cr-launch', 'cr-create', 'cr-wm-natural', 'cr-wm-emulated', 'cards', 'toasts', 'statusbar', 'sb-engine', 'sb-running', 'btn-new', 'btn-view-grid', 'btn-view-list', 'f-sort', 'btn-empty-create']) {
      expect(html, id).toContain(`id="${id}"`);
    }
    // sidebar buttons are generated from the registry: each keeps its legacy DOM id
    for (const id of ['btn-settings','btn-proxies','btn-ext','tab-profiles','tab-trash','tab-history','tab-templates']) expect(js, id).toContain(`domId: '${id}'`);
    for (const route of ['/proxies/parse', '/proxies/check', '/proxies/assign', '/profiles/import', '/templates', '/history', '/audit', '/statuses', '/extensions', '/profiles/quick', '/save-regular', '/password', '/cookies', '/settings', '/rotations', '/proxies/change-ip', '/localstorage', '/presets', '/proxy-check', '/start', '/stop']) {
      expect(js, route).toContain(route);
    }
    expect(js).not.toMatch(/fetch\(\s*['"`]https?:/);
    expect(js).not.toMatch(/\.(innerHTML|outerHTML)|insertAdjacentHTML|document\.write|eval\(|new Function/);
    // secrets (cookies, passwords, tokens) are never persisted: the only browser storage use is the cards/list layout choice
    const store = readUi('js/core/store.js');
    for (const f of uiJsFiles()) if (f !== 'js/core/store.js') expect(readUi(f), f).not.toMatch(/prefStore/);
    for (const m of store.matchAll(/prefStore\(\)\.(?:get|set)Item\(([^)]*)\)/g)) expect(m[1]).toMatch(/keyOf\(|VIEW_KEY/);
    expect(store).toContain("export const VIEW_KEY = 'abx.view'");
    expect(store).toMatch(/cookie\|password\|secret\|token/); // runtime refusal of secret-looking keys
    expect(js).not.toMatch(/pref(?:Set|Get)\(\s*['"][^'"]*(?:cookie|password|secret|token)/i);
    // sessionStorage is used only by the session module (the idle-expiring session token)
    for (const f of uiJsFiles()) if (f !== 'js/core/session.js') expect(readUi(f), f).not.toMatch(/sessionStorage/);
    expect(html).not.toMatch(/<input[^>]*type="password"[^>]*value=/i);
    // the change-IP URL is a secret: its field is a password input and is cleared after use
    expect(html).toMatch(/<input id="rot-url" type="password"/);
    expect(js).toContain("$('rot-url').value = ''");
  });
  it('forwards the new feature routes through the proxy with the key injected', async () => {
    seen = [];
    for (const [m, p] of [['POST', '/api/proxies/check'], ['GET', '/api/history?limit=5'], ['GET', '/api/audit?verify=1'], ['POST', '/api/profiles/quick'], ['PATCH', '/api/statuses/a'], ['GET', '/api/profiles/x/cookies?format=json']] as const) {
      const r = await call(m, p, { headers: authed({ 'content-type': 'application/json' }), body: m === 'GET' ? undefined : '{}' });
      expect(r.status, p).toBe(201);
    }
    expect(seen.map((s) => s.url)).toEqual(['/v1/proxies/check', '/v1/history?limit=5', '/v1/audit?verify=1', '/v1/profiles/quick', '/v1/statuses/a', '/v1/profiles/x/cookies?format=json']);
    for (const s of seen) expect(s.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect((await call('GET', '/api/history')).status).toBe(401);
  });
});

describe('network guards', () => {
  it('refuses non-loopback bind addresses and missing key', () => {
    expect(() => createUiServer({ apiUrl: 'http://127.0.0.1:1', apiKey: 'k', host: '0.0.0.0' })).toThrow(/loopback/);
    expect(() => createUiServer({ apiUrl: 'http://127.0.0.1:1', apiKey: '' })).toThrow();
  });

  it('is bound to 127.0.0.1 only', () => {
    expect((ui.server.address() as AddressInfo).address).toBe('127.0.0.1');
  });

  it('rejects non-loopback Host headers (DNS rebinding) on static and api', async () => {
    expect((await call('GET', '/', { host: 'evil.example.com' })).status).toBe(403);
    expect((await call('GET', '/', { host: 'evil.example.com:50401' })).status).toBe(403);
    expect((await call('GET', '/api/status', { host: 'evil.example.com', headers: authed() })).status).toBe(403);
    expect((await call('GET', '/', { host: 'localhost:50401' })).status).toBe(200);
  });
});

describe('/api proxy', () => {
  it('requires the session token', async () => {
    seen = [];
    expect((await call('GET', '/api/v1/status')).status).toBe(401);
    expect((await call('GET', '/api/profiles', { headers: { 'x-abx-session': 'wrong' } })).status).toBe(401);
    expect((await call('GET', '/api/profiles', { headers: { authorization: `Bearer ${API_KEY}` } })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it('forwards to /v1/* injecting the API key and dropping client credentials', async () => {
    seen = [];
    const r = await call('POST', '/api/profiles?trash=1', {
      headers: authed({ 'content-type': 'application/json', authorization: 'Bearer attacker', cookie: 'a=b' }),
      body: '{"name":"x"}',
    });
    expect(r.status).toBe(201);
    expect(JSON.parse(r.text)).toEqual({ echoed: true });
    expect(seen).toHaveLength(1);
    const s = seen[0];
    expect(s.method).toBe('POST');
    expect(s.url).toBe('/v1/profiles?trash=1');
    expect(s.body).toBe('{"name":"x"}');
    expect(s.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(s.headers['x-abx-session']).toBeUndefined();
    expect(s.headers.cookie).toBeUndefined();
    expect(s.headers['content-type']).toBe('application/json');
  });

  it('strips Origin when same-origin and refuses cross-origin', async () => {
    seen = [];
    const ok = await call('GET', '/api/profiles', { headers: authed({ origin: `http://127.0.0.1:${uiPort}` }) });
    expect(ok.status).toBe(201);
    expect(seen[0].headers.origin).toBeUndefined();
    seen = [];
    const bad = await call('POST', '/api/profiles', { headers: authed({ origin: 'https://evil.example.com', 'content-type': 'application/json' }), body: '{}' });
    expect(bad.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('cannot escape /v1 and rejects unsupported methods', async () => {
    seen = [];
    await call('GET', '/api/../x', { headers: authed() });
    await call('GET', '/api/%2e%2e/%2e%2e/etc', { headers: authed() });
    for (const s of seen) expect(s.url!.startsWith('/v1/')).toBe(true);
    expect((await call('PUT', '/api/profiles', { headers: authed() })).status).toBe(405);
  });

  it('returns 502 when the API is unreachable', async () => {
    const dead = createUiServer({ apiUrl: 'http://127.0.0.1:1', apiKey: 'k', port: 0, token: TOKEN });
    const { port } = await dead.listen();
    const status = await new Promise<number>((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, path: '/api/status', headers: authed() }, (res) => { res.resume(); resolve(res.statusCode!); });
      r.on('error', reject); r.end();
    });
    await dead.close();
    expect(status).toBe(502);
  });

  it('generates a random token per process and puts it in the URL fragment', async () => {
    const a = createUiServer({ apiUrl: 'http://127.0.0.1:1', apiKey: 'k', port: 0 });
    const b = createUiServer({ apiUrl: 'http://127.0.0.1:1', apiKey: 'k', port: 0 });
    expect(a.token).not.toBe(b.token);
    expect(a.token.length).toBeGreaterThanOrEqual(24);
    const l = await a.listen();
    expect(l.url).toContain(`/#token=${a.token}`);
    await a.close();
  });
});

describe('manager redesign (cards, quick create, status bar)', () => {
  it('forwards presets, proxy-check, start/stop and status through the proxy', async () => {
    seen = [];
    for (const [m, p] of [['GET', '/api/presets'], ['POST', '/api/profiles/abc/proxy-check'], ['POST', '/api/profiles/abc/start'], ['POST', '/api/profiles/abc/stop'], ['GET', '/api/status'], ['POST', '/api/proxies/check']] as const) {
      const r = await call(m, p, { headers: authed({ 'content-type': 'application/json' }), body: m === 'GET' ? undefined : '{"headless":false}' });
      expect(r.status, p).toBe(201);
    }
    expect(seen.map((s) => s.url)).toEqual(['/v1/presets', '/v1/profiles/abc/proxy-check', '/v1/profiles/abc/start', '/v1/profiles/abc/stop', '/v1/status', '/v1/proxies/check']);
    expect(seen[2].body).toBe('{"headless":false}');
    for (const s of seen) expect(s.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('is CSP-clean: no style attributes or setAttribute(style), colors via CSSOM custom properties only', async () => {
    const html = (await call('GET', '/')).text;
    const js = uiJs();
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(js).not.toMatch(/setAttribute\(\s*['"]style['"]/);
    expect(js).not.toMatch(/\.cssText|\.on[a-z]+\s*=\s*function|\bon(click|change|input|submit)\s*=\s*['"]/);
    expect(js).toMatch(/style\.setProperty\('--av'/);
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    const csp = (await call('GET', '/')).headers['content-security-policy'] as string;
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
  });

  it('ships the quick-create contract: presets dropdown, proxy test, window modes, create + launch', async () => {
    const js = uiJs();
    expect(js).toContain("api('GET', '/presets')");
    expect(js).toContain("{ proxy: s }");
    expect(js).toMatch(/windowMode: \$\('cr-wm-emulated'\)\.checked \? 'emulated' : 'natural'/);
    expect(js).toContain("body.preset = pv");
    expect(js).toContain("headless: false");
    expect(js).toContain('proxy-check');
    for (const code of ['engine_drift', 'geo_lookup_failed']) expect(js).toContain(code);
    // a quick-create never sends seed/os when the server provides presets
    expect(js).toMatch(/pv\.startsWith\('os:'\)/);
  });

  it('draws OS icons and avatars with DOM APIs (no external assets)', async () => {
    const js = uiJs();
    expect(js).toContain('createElementNS');
    for (const i of ['windows', 'apple', 'linux']) expect(js).toContain(`${i}:`);
    const css = (await call('GET', '/style.css')).text;
    expect(css).toContain('prefers-color-scheme: dark');
    expect(css).toContain(':focus-visible');
    expect(css).toMatch(/@media \(max-width: 1000px\)/);
    expect(css).not.toMatch(/url\(/);
  });

  it('keeps the token flow: #token fragment, no login screen when present, manual fallback', async () => {
    const js = uiJs();
    const html = (await call('GET', '/')).text;
    expect(js).toContain('(?:^#|&)token=');
    expect(js).toContain("history.replaceState(null, '', location.pathname)");
    expect(js).toContain('state.token ? enter() : showLogin()');
    expect(html).toContain('id="login" hidden');
  });
});
