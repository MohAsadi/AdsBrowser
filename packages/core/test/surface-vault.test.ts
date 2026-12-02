import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { ApiClient } from '../src/cli/client.js';
import { EXIT, runCli } from '../src/cli/cli.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createUiServer } from '../src/ui/index.js';
import { uiJs } from './ui-support.js';

const KEY = 'sek-key-123456';
const MASTER = 'MASTER-PW-xyz';
const BUNDLE_PW = 'bundle-pw-123';
interface Call { method: string; path: string; body: any }
let calls: Call[] = [];
let kdf = 'scrypt';
const fakeFetch = (async (url: string, init: any) => {
  const u = new URL(String(url));
  const body = init?.body ? JSON.parse(init.body) : undefined;
  calls.push({ method: init.method, path: u.pathname + u.search, body });
  const j = (s: number, o: unknown) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
  const p = u.pathname;
  if (p === '/v1/status') return j(200, { ok: true, engine: 'fake', running: 0, kdf });
  if (p === '/v1/vault/status' && init.method === 'GET') return j(200, { global: false, profiles: [{ id: 'p1', enabled: true, explicit: true, sealed: true, sealedBytes: 2048, open: false }, { id: 'p2', enabled: false, explicit: null, sealed: false, sealedBytes: 0, open: false }], needsAttention: [{ id: 'p9', reason: 'Unsealed plaintext leftover from a previous run' }] });
  if (p === '/v1/vault/status') return j(200, { global: body.enabled, profiles: [], needsAttention: [] });
  const m = /^\/v1\/profiles\/([^/]+)\/vault$/.exec(p);
  if (m) return j(200, { id: m[1], enabled: body.enabled === true, explicit: body.enabled, sealed: false, sealedBytes: 0, open: false });
  if (p === '/v1/export-sessions') return j(200, { path: body.path, profiles: body.ids.length, withData: body.includeData ? body.ids : [], skipped: [{ id: 'big', reason: 'exceeds size limit' }], bytes: 1234 });
  if (p === '/v1/import-sessions') return j(200, { created: [{ id: 'n1', name: 'Imp', sourceId: 'p1', dataRestored: true }], errors: [], exportedAt: 1 });
  if (p === '/v1/store/upgrade-kdf') { if (body.password !== MASTER) return j(403, { error: 'Wrong master password' }); const was = kdf; kdf = 'argon2id'; return j(200, { kdf, upgraded: was === 'scrypt', backup: was === 'scrypt' ? 'store.db.scrypt-backup' : undefined }); }
  return j(404, { error: 'nf' });
}) as unknown as typeof fetch;
const client = () => new ApiClient({ baseUrl: 'http://127.0.0.1:1', apiKey: KEY, fetch: fakeFetch });

function run(argv: string[], env: Record<string, string> = {}, files: Record<string, string> = {}) {
  const o: string[] = []; const e: string[] = [];
  const fs = { readFile: (p: string) => { if (!(p in files)) throw new Error('nope'); return files[p]!; }, writeFile: () => undefined };
  return runCli(argv, { client: client(), env, fs, out: { write: (s) => o.push(s), error: (s) => e.push(s) } }).then((code) => ({ code, out: o.join('\n'), err: e.join('\n') }));
}
const last = () => calls[calls.length - 1]!;

describe('CLI vault / sessions / store', () => {
  it('vault status shows global, profiles and needsAttention', async () => {
    calls = [];
    const r = await run(['vault', 'status']);
    expect(r.code).toBe(EXIT.OK);
    expect(r.out).toContain('global: off');
    expect(r.out).toContain('p1\tvault on\tsealed 2048B');
    expect(r.out).toContain('p2\tvault off (global)');
    expect(r.out).toContain('NEEDS ATTENTION p9');
    expect(last()).toMatchObject({ method: 'GET', path: '/v1/vault/status' });
  });
  it('vault enable / disable / follow-global / global', async () => {
    for (const [sub, want] of [['enable', true], ['disable', false], ['follow-global', null]] as const) {
      const r = await run(['vault', sub, 'p1']);
      expect(r.code, sub).toBe(0);
      expect(last()).toMatchObject({ method: 'POST', path: '/v1/profiles/p1/vault', body: { enabled: want } });
    }
    expect((await run(['vault', 'global', 'on'])).out).toContain('global vault: on');
    expect(last()).toMatchObject({ path: '/v1/vault/status', body: { enabled: true } });
    expect((await run(['vault', 'global', 'maybe'])).code).toBe(EXIT.USAGE);
    expect((await run(['vault', 'enable'])).code).toBe(EXIT.USAGE);
    expect((await run(['vault', 'bogus'])).code).toBe(EXIT.USAGE);
  });
  it('status prints the kdf', async () => {
    kdf = 'scrypt';
    expect((await run(['status'])).out).toContain('kdf=scrypt');
  });
  it('sessions export: password from env or file only, absolute path, never echoed', async () => {
    const r = await run(['sessions', 'export', '--ids', 'p1,p2', '--file', 'out.abxs', '--include-data', '--max-mb', '50', '--oversize', 'skip', '--overwrite'], { ABX_BUNDLE_PASSWORD: BUNDLE_PW });
    expect(r.code).toBe(0);
    expect(last().path).toBe('/v1/export-sessions');
    expect(last().body).toEqual({ ids: ['p1', 'p2'], path: resolve('out.abxs'), password: BUNDLE_PW, includeData: true, maxMBPerProfile: 50, oversize: 'skip', overwrite: true });
    expect(r.out).toContain('exported 2 profile(s) (2 with browser data');
    expect(r.out).toContain('skipped big');
    expect(r.out + r.err).not.toContain(BUNDLE_PW);
    // without --include-data the data is explicitly left out
    await run(['sessions', 'export', '--ids', 'p1', '--file', 'o.abxs', '--password-file', 'pw.txt'], {}, { 'pw.txt': BUNDLE_PW + '\n' });
    expect(last().body).toMatchObject({ includeData: false, password: BUNDLE_PW });
    expect('overwrite' in last().body).toBe(false);
  });
  it('sessions export: validation and missing secret are usage errors that never reach the API', async () => {
    calls = [];
    for (const argv of [['sessions', 'export', '--file', 'a.abxs'], ['sessions', 'export', '--ids', 'p1'], ['sessions', 'export', '--ids', 'p1', '--file', 'a.abxs'],
      ['sessions', 'export', '--ids', 'p1', '--file', 'a.abxs', '--max-mb', 'x'], ['sessions', 'export', '--ids', 'p1', '--file', 'a.abxs', '--oversize', 'drop'], ['sessions', 'bogus'], ['sessions', 'import']]) {
      expect((await run(argv, argv.includes('--oversize') || argv.includes('--max-mb') ? { ABX_BUNDLE_PASSWORD: BUNDLE_PW } : {})).code, argv.join(' ')).toBe(EXIT.USAGE);
    }
    expect(calls).toHaveLength(0);
  });
  it('a --password VALUE on argv warns without echoing it', async () => {
    const r = await run(['sessions', 'import', '--file', 'x.abxs', '--password', BUNDLE_PW]);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/--password on the command line/);
    expect(r.err + r.out).not.toContain(BUNDLE_PW);
  });
  it('sessions import', async () => {
    const r = await run(['sessions', 'import', '--file', 'in.abxs'], { ABX_BUNDLE_PASSWORD: BUNDLE_PW });
    expect(r.code).toBe(0);
    expect(last()).toMatchObject({ path: '/v1/import-sessions', body: { path: resolve('in.abxs'), password: BUNDLE_PW } });
    expect(r.out).toContain('imported 1, errors 0');
    expect(r.out).toContain('(data restored)');
  });
  it('store upgrade-kdf: master password from ABX_PASSWORD / file / stdin; wrong password => auth exit', async () => {
    kdf = 'scrypt';
    const r = await run(['store', 'upgrade-kdf'], { ABX_PASSWORD: MASTER });
    expect(r.code).toBe(0);
    expect(r.out).toContain('upgraded to argon2id');
    expect(r.out).toContain('store.db.scrypt-backup');
    expect(last()).toMatchObject({ path: '/v1/store/upgrade-kdf', body: { password: MASTER } });
    expect(r.out + r.err).not.toContain(MASTER);
    expect((await run(['store', 'upgrade-kdf'], { ABX_PASSWORD: MASTER })).out).toContain('already argon2id');
    kdf = 'scrypt';
    expect((await run(['store', 'upgrade-kdf', '--password-file', 'm.txt'], {}, { 'm.txt': 'nope\n' })).code).toBe(EXIT.AUTH);
    expect((await run(['store', 'upgrade-kdf'])).code).toBe(EXIT.USAGE);
    expect((await run(['store', 'nope'])).code).toBe(EXIT.USAGE);
  });
});

describe('MCP vault / sessions / kdf tools', () => {
  const rpc = (s: ReturnType<typeof createMcpServer>, name: string, args: any = {}) => s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as Promise<any>;
  const READ = ['vault_status', 'get_kdf'];
  const FULL = ['set_vault_global', 'set_profile_vault'];
  const SECRET = ['export_sessions', 'import_sessions', 'upgrade_kdf'];

  it('access levels: reads at read, vault toggles at full, session/kdf tools need full AND allowSecrets', () => {
    const names = (a: 'read' | 'readwrite' | 'full', allowSecrets = false) => createMcpServer({ client: client(), access: a, allowSecrets }).toolNames();
    for (const t of READ) { expect(names('read')).toContain(t); }
    for (const t of [...FULL, ...SECRET]) { expect(names('read')).not.toContain(t); expect(names('readwrite')).not.toContain(t); }
    for (const t of FULL) expect(names('full')).toContain(t);
    for (const t of SECRET) {
      expect(names('full')).not.toContain(t);
      expect(names('readwrite', true)).not.toContain(t);
      expect(names('full', true)).toContain(t);
    }
  });
  it('secret tools are refused and never reach the API when not allowed', async () => {
    calls = [];
    const s = createMcpServer({ client: client(), access: 'full' });
    for (const t of SECRET) expect((await rpc(s, t, { ids: ['p1'], path: '/x.abxs', password: BUNDLE_PW })).error, t).toBeDefined();
    expect(calls).toHaveLength(0);
  });
  it('descriptions document the opt-in', async () => {
    const s = createMcpServer({ client: client(), access: 'full', allowSecrets: true });
    const tools = ((await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as any).result.tools;
    for (const t of SECRET) expect(tools.find((x: any) => x.name === t).description).toMatch(/ABX_MCP_ALLOW_SECRETS/);
  });
  it('tools call the right routes', async () => {
    const s = createMcpServer({ client: client(), access: 'full', allowSecrets: true });
    const text = (r: any) => JSON.parse(r.result.content[0].text);
    expect(text(await rpc(s, 'vault_status')).needsAttention).toHaveLength(1);
    kdf = 'scrypt';
    expect(text(await rpc(s, 'get_kdf'))).toEqual({ kdf: 'scrypt' });
    await rpc(s, 'set_profile_vault', { id: 'p1', enabled: null });
    expect(last()).toMatchObject({ path: '/v1/profiles/p1/vault', body: { enabled: null } });
    await rpc(s, 'set_vault_global', { enabled: true });
    expect(last()).toMatchObject({ path: '/v1/vault/status', body: { enabled: true } });
    const ex = await rpc(s, 'export_sessions', { ids: ['p1'], path: '/b/x.abxs', password: BUNDLE_PW, includeData: true, maxMBPerProfile: 10, oversize: 'skip', junk: 1 });
    expect(last().body).toEqual({ ids: ['p1'], path: '/b/x.abxs', password: BUNDLE_PW, includeData: true, maxMBPerProfile: 10, oversize: 'skip' });
    expect(JSON.stringify(ex)).not.toContain(BUNDLE_PW);
    await rpc(s, 'import_sessions', { path: '/b/x.abxs', password: BUNDLE_PW });
    expect(last()).toMatchObject({ path: '/v1/import-sessions' });
    const up = await rpc(s, 'upgrade_kdf', { password: MASTER });
    expect(text(up).upgraded).toBe(true);
    expect(JSON.stringify(up)).not.toContain(MASTER);
  });
  it('validates arguments', async () => {
    calls = [];
    const s = createMcpServer({ client: client(), access: 'full', allowSecrets: true });
    for (const [t, a] of [['set_profile_vault', { id: 'p1', enabled: 'yes' }], ['set_profile_vault', { enabled: true }], ['set_vault_global', {}], ['export_sessions', { ids: [], path: '/x', password: 'p' }],
      ['export_sessions', { ids: ['p1'], password: 'p' }], ['import_sessions', { path: '/x' }], ['upgrade_kdf', {}]] as const) {
      const r = await rpc(s, t, a);
      expect(r.result.isError, t + JSON.stringify(a)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });
  it('a wrong master password surfaces the API error without echoing the password', async () => {
    const s = createMcpServer({ client: client(), access: 'full', allowSecrets: true });
    const r = await rpc(s, 'upgrade_kdf', { password: 'wrong-wrong' });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toBe('Wrong master password');
  });
});

// ------------------------------------------------------------------ UI
const API_KEY = 'real-api-key-xyz';
const TOKEN = 'session-token-abc';
interface Seen { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }
let seen: Seen[] = [];
let fake: Server, ui: ReturnType<typeof createUiServer>, uiPort: number;
function call(method: string, path: string, opt: { headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; text: string }>((resolveP, reject) => {
    const r = request({ host: '127.0.0.1', port: uiPort, method, path, headers: opt.headers ?? {} }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolveP({ status: res.statusCode!, text: t }));
    });
    r.on('error', reject); r.end(opt.body);
  });
}
beforeAll(async () => {
  fake = createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  ui = createUiServer({ apiUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`, apiKey: API_KEY, port: 0, token: TOKEN });
  uiPort = (await ui.listen()).port;
});
afterAll(async () => { await ui.close(); await new Promise((r) => fake.close(r)); });

describe('UI vault / sessions / security dialogs', () => {
  it('ships the dialogs, secret inputs are password fields, and the code is textContent-only and CSP-clean', async () => {
    const html = (await call('GET', '/')).text;
    const js = uiJs();
    for (const id of ['dlg-vault', 'va-attention', 'va-list', 'va-global-on', 'dlg-sessions', 'ss-export', 'ss-import', 'ss-path', 'ss-ipath', 'ss-max', 'ss-over', 'dlg-security', 'sc-kdf', 'sc-upgrade']) {
      expect(html, id).toContain(`id="${id}"`);
    }
    for (const id of ['btn-vault', 'btn-sessions', 'btn-security']) expect(js, id).toContain(`domId: '${id}'`); // sidebar buttons come from the registry
    for (const id of ['ss-pw', 'ss-ipw', 'sc-pw']) expect(html, id).toMatch(new RegExp(`<input id="${id}" type="password"`));
    expect(html).toMatch(/Upgrade to Argon2id/);
    expect(html).toMatch(/must be stopped/i);
    expect(html).toMatch(/Max size per profile/);
    for (const route of ['/vault/status', '/vault`', '/export-sessions', '/import-sessions', '/store/upgrade-kdf', "'/status'"]) expect(js, route).toContain(route);
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/<input[^>]*type="password"[^>]*value=/i);
    // secrets are cleared after use, and every dialog's close wipes password inputs
    for (const w of ["$('ss-pw').value = ''", "$('ss-ipw').value = ''", "$('sc-pw').value = ''"]) expect(js, w).toContain(w);
    expect(js).toContain("input[type=password]");
    // the confirm text goes through t() since the localization work: key + English default
    expect(js).toContain("confirm(t('dlg.security.confirm', 'Upgrade the store key derivation to Argon2id?");
  });
  it('the proxy forwards the new routes with the real key injected', async () => {
    seen = [];
    const h = { 'x-abx-session': TOKEN, 'content-type': 'application/json' };
    const routes: Array<[string, string]> = [['GET', '/api/vault/status'], ['POST', '/api/vault/status'], ['POST', '/api/profiles/p1/vault'], ['POST', '/api/export-sessions'], ['POST', '/api/import-sessions'], ['POST', '/api/store/upgrade-kdf'], ['GET', '/api/status']];
    for (const [m, p] of routes) expect((await call(m, p, { headers: h, body: m === 'GET' ? undefined : '{}' })).status, p).toBe(200);
    expect(seen.map((s) => s.url)).toEqual(['/v1/vault/status', '/v1/vault/status', '/v1/profiles/p1/vault', '/v1/export-sessions', '/v1/import-sessions', '/v1/store/upgrade-kdf', '/v1/status']);
    for (const s of seen) expect(s.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect((await call('GET', '/api/vault/status')).status).toBe(401);
  });
});
