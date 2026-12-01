import { createServer, type Server } from 'node:http';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiClient, ApiError } from '../src/cli/client.js';
import { runCli, EXIT } from '../src/cli/cli.js';
import { createMcpServer } from '../src/mcp/server.js';

const KEY = 'secret-key-123';
let server: Server; let base: string;
let profiles: Map<string, any>; let calls: string[];

beforeEach(() => {
  calls = [];
  profiles = new Map([['p1', { id: 'p1', name: 'One', tags: [], fingerprint: { seed: 1, os: 'windows' }, proxy: { type: 'http', host: 'h', port: 1, password: 'hunter2' } }]]);
});

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const send = (s: number, b: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'Unauthorized' });
      const url = new URL(req.url!, 'http://x');
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      calls.push(`${req.method} ${url.pathname}${url.search}`);
      const parts = url.pathname.split('/').filter(Boolean);
      const [, r, id, action] = parts;
      if (r === 'status') return send(200, { ok: true, engine: 'fake', running: 0 });
      // new feature routes: echo what the client sent so the tests can assert on it
      const echo = () => send(200, { echo: { method: req.method, path: url.pathname, query: url.search, body }, proxy: { host: 'h', password: 'leaky-secret' } });
      if (r && r !== 'profiles') return echo();
      if (r === 'profiles' && ['import', 'quick', 'from-template'].includes(id)) return echo();
      if (r === 'profiles' && action === 'localstorage' && req.method === 'GET') return send(200, { count: 2, entries: [{ origin: 'https://a.test', items: { k: 'v', password: 'raw-ls-value' } }], seen: calls[calls.length - 1] });
      if (r === 'profiles' && ['cookies', 'localstorage', 'robot', 'workflow', 'abort', 'password', 'save-regular'].includes(action)) return echo();
      if (!id) {
        if (req.method === 'GET') return send(200, { profiles: [...profiles.values()] });
        const p = { id: 'p' + (profiles.size + 1), tags: [], ...body }; profiles.set(p.id, p); return send(201, p);
      }
      const p = profiles.get(id);
      if (!p) return send(404, { error: 'No such profile' });
      if (!action) {
        if (req.method === 'GET') return send(200, p);
        if (req.method === 'PATCH') { Object.assign(p, body); return send(200, p); }
        if (req.method === 'DELETE') return send(200, { ok: true });
      }
      if (action === 'state') return send(200, { running: false });
      if (action === 'start') return send(200, { port: 9222, wsEndpoint: 'ws://x', pid: 42, headless: body.headless });
      if (action === 'stop') return send(200, { ok: true, wasRunning: true });
      if (action === 'restore') return send(200, p);
      send(404, { error: 'Not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

const client = (key = KEY) => new ApiClient({ baseUrl: base, apiKey: key });

describe('ApiClient', () => {
  it('wraps routes', async () => {
    const c = client();
    expect((await c.status()).engine).toBe('fake');
    expect(await c.listProfiles()).toHaveLength(1);
    expect((await c.getProfile('p1')).name).toBe('One');
    await c.createProfile({ name: 'N', fingerprint: { seed: 1, os: 'linux' } });
    await c.updateProfile('p1', { name: 'Two' });
    expect((await c.startProfile('p1', { headless: true })).pid).toBe(42);
    await c.stopProfile('p1'); await c.trashProfile('p1'); await c.purgeProfile('p1'); await c.restoreProfile('p1');
    expect(calls).toContain('DELETE /v1/profiles/p1?purge=1');
    expect(calls).toContain('GET /v1/profiles/p1');
  });
  it('maps errors and never exposes the key', async () => {
    await expect(client('bad').status()).rejects.toMatchObject({ status: 401 });
    await expect(client().getProfile('zzz')).rejects.toBeInstanceOf(ApiError);
    expect(JSON.stringify(client())).not.toContain(KEY);
    await expect(new ApiClient({ baseUrl: 'http://127.0.0.1:1', apiKey: KEY }).status()).rejects.toMatchObject({ status: 0 });
  });
});

function run(argv: string[], c: ApiClient | undefined | null = client(), env: Record<string, string> = {}, fs?: { files: Record<string, string>; written: Record<string, string> }) {
  const o: string[] = []; const e: string[] = [];
  const cfs = fs && { readFile: (p: string) => { if (!(p in fs.files)) throw new Error('nope'); return fs.files[p]!; }, writeFile: (p: string, d: string) => { fs.written[p] = d; } };
  return runCli(argv, { client: c ?? undefined, env, fs: cfs, out: { write: (s) => o.push(s), error: (s) => e.push(s) } })
    .then((code) => ({ code, out: o.join('\n'), err: e.join('\n') }));
}

describe('CLI', () => {
  it('status/list/get/create/update', async () => {
    expect((await run(['status'])).out).toContain('engine=fake');
    expect((await run(['profiles', 'list'])).out).toContain('p1\tOne');
    const g = await run(['--json', 'profiles', 'get', 'p1']);
    expect(g.code).toBe(0);
    expect(JSON.parse(g.out).proxy.password).toBe('***');
    expect(g.out).not.toContain('hunter2');
    const cr = await run(['profiles', 'create', '--name', 'Foo', '--os', 'linux', '--tags', 'a,b']);
    expect(cr.code).toBe(0);
    expect(profiles.get('p2').tags).toEqual(['a', 'b']);
    expect((await run(['profiles', 'update', 'p1', '--name', 'Renamed'])).code).toBe(0);
    expect(profiles.get('p1').name).toBe('Renamed');
  });
  it('start/stop/state/trash/restore/purge', async () => {
    expect((await run(['start', 'p1', '--headless'])).out).toContain('pid=42');
    expect((await run(['stop', 'p1'])).out).toBe('stopped');
    expect((await run(['state', 'p1'])).code).toBe(0);
    expect((await run(['profiles', 'trash', 'p1'])).code).toBe(0);
    expect((await run(['profiles', 'restore', 'p1'])).code).toBe(0);
    expect((await run(['profiles', 'purge', 'p1'])).code).toBe(0);
  });
  it('exit codes', async () => {
    expect((await run([])).code).toBe(EXIT.USAGE);
    expect((await run(['bogus'])).code).toBe(EXIT.USAGE);
    expect((await run(['start'])).code).toBe(EXIT.USAGE);
    expect((await run(['profiles', 'create'])).code).toBe(EXIT.USAGE);
    expect((await run(['status'], null, {})).code).toBe(EXIT.USAGE); // no key
    expect((await run(['state', 'nope'])).code).toBe(EXIT.NOT_FOUND);
    const bad = await run(['status'], client('wrong'));
    expect(bad.code).toBe(EXIT.AUTH);
    expect(bad.err).not.toContain('wrong');
    expect((await run(['status'], null, { ABX_API_KEY: KEY, ABX_API_URL: 'http://127.0.0.1:1' })).code).toBe(EXIT.UNREACHABLE);
    expect((await run(['status', '--key', KEY, '--url', base], null)).code).toBe(0);
  });
});

describe('MCP', () => {
  const rpc = (s: ReturnType<typeof createMcpServer>, method: string, params?: any, id: number | undefined = 1) =>
    s.handle({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params }) as Promise<any>;
  const names = async (a: 'read' | 'readwrite' | 'full') =>
    (await rpc(createMcpServer({ client: client(), access: a }), 'tools/list')).result.tools.map((t: any) => t.name).sort();

  it('handshake over stdio streams', async () => {
    const s = createMcpServer({ client: client() });
    const input = new PassThrough(); const output = new PassThrough();
    const lines: any[] = []; output.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    const done = s.serve(input, output);
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
    input.write('not json\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_profiles', arguments: {} } }) + '\n');
    input.end(); await done;
    expect(lines.find((l) => l.id === 1).result.capabilities.tools).toBeDefined();
    expect(lines.find((l) => l.id === 2).result).toEqual({});
    expect(lines.find((l) => l.id === null).error.code).toBe(-32700);
    expect(lines.filter((l) => l.id === undefined)).toHaveLength(0); // no reply to notification
    const text = lines.find((l) => l.id === 3).result.content[0].text;
    expect(text).toContain('One'); expect(text).not.toContain('hunter2');
  });
  it('tools/list per access level', async () => {
    const read = await names('read');
    expect(read).toEqual(['get_audit_log', 'get_kdf', 'get_profile', 'get_settings', 'list_extensions', 'list_history', 'list_presets', 'list_profiles', 'list_rotations', 'list_statuses', 'list_templates', 'profile_state', 'sync_status', 'vault_status', 'verify_extension']);
    const rw = await names('readwrite');
    expect(rw).toContain('start_profile'); expect(rw).toContain('update_profile'); expect(rw).not.toContain('purge_profile');
    expect(await names('full')).toContain('purge_profile');
    expect((await rpc(createMcpServer({ client: client() }), 'tools/list')).result.tools.map((t: any) => t.name)).toEqual(rw.length ? expect.arrayContaining(rw) : []);
  });
  it('safety note in descriptions', async () => {
    const t = (await rpc(createMcpServer({ client: client() }), 'tools/list')).result.tools.find((x: any) => x.name === 'get_profile');
    expect(t.description).toMatch(/untrusted data/);
  });
  it('tools/call works and reports api errors', async () => {
    const s = createMcpServer({ client: client() });
    const r = await rpc(s, 'tools/call', { name: 'start_profile', arguments: { id: 'p1', headless: true } });
    expect(JSON.parse(r.result.content[0].text).pid).toBe(42);
    const e = await rpc(s, 'tools/call', { name: 'get_profile', arguments: { id: 'nope' } });
    expect(e.result.isError).toBe(true);
    const bad = await rpc(s, 'tools/call', { name: 'get_profile', arguments: {} });
    expect(bad.result.isError).toBe(true);
  });
  it('rejects disallowed tools', async () => {
    const before = calls.length;
    const ro = createMcpServer({ client: client(), access: 'read' });
    expect((await rpc(ro, 'tools/call', { name: 'start_profile', arguments: { id: 'p1' } })).error).toBeDefined();
    expect((await rpc(ro, 'tools/call', { name: 'trash_profile', arguments: { id: 'p1' } })).error).toBeDefined();
    const rw = createMcpServer({ client: client(), access: 'readwrite' });
    expect((await rpc(rw, 'tools/call', { name: 'purge_profile', arguments: { id: 'p1' } })).error).toBeDefined();
    expect(calls.length).toBe(before);
    const full = createMcpServer({ client: client(), access: 'full' });
    expect((await rpc(full, 'tools/call', { name: 'purge_profile', arguments: { id: 'p1' } })).result.isError).toBeUndefined();
    expect(calls).toContain('DELETE /v1/profiles/p1?purge=1');
    expect((await rpc(rw, 'bogus')).error.code).toBe(-32601);
  });
});

describe('CLI: feature commands', () => {
  const last = () => calls[calls.length - 1]!;
  const body = async (argv: string[], files: Record<string, string> = {}, env: Record<string, string> = {}) => {
    const fs = { files, written: {} as Record<string, string> };
    const r = await run(['--json', ...argv], client(), env, fs);
    expect(r.code, r.err).toBe(0);
    return { r, fs, echo: JSON.parse(r.out).echo };
  };
  it('proxies parse/check/assign send the file text, never print passwords', async () => {
    const files = { 'p.txt': 'a:1\n# c\nsocks5://u:pw@b:2\n' };
    expect((await body(['proxies', 'parse', '--file', 'p.txt'], files)).echo.body).toEqual({ text: files['p.txt'] });
    const chk = await body(['proxies', 'check', '--file', 'p.txt', '--concurrency', '3'], files);
    expect(chk.echo.body).toEqual({ proxies: ['a:1', 'socks5://u:pw@b:2'], concurrency: 3 });
    expect(chk.r.out).not.toContain('leaky-secret'); // recursive redaction of any password field
    const as = await body(['proxies', 'assign', '--ids', 'p1,p2', '--file', 'p.txt', '--mode', 'random', '--only-working'], files);
    expect(as.echo.body).toMatchObject({ profileIds: ['p1', 'p2'], mode: 'random', onlyWorking: true });
    expect((await run(['proxies', 'parse'])).code).toBe(EXIT.USAGE);
    expect((await run(['proxies', 'assign', '--file', 'x'], client(), {}, { files: { x: 'a:1' }, written: {} })).code).toBe(EXIT.USAGE);
    expect((await run(['proxies', 'parse', '--file', 'missing'], client(), {}, { files: {}, written: {} })).code).toBe(EXIT.USAGE);
  });
  it('import, templates, quick, password', async () => {
    const imp = await body(['profiles', 'import', '--file', 'i.csv', '--map', 'name=0,proxy=Proxy', '--dry-run', '--delimiter', 'tab'], { 'i.csv': 'a\tb' });
    expect(imp.echo.body).toEqual({ text: 'a\tb', columnMap: { name: 0, proxy: 'Proxy' }, delimiter: '\t', dryRun: true });
    expect((await run(['profiles', 'import', '--file', 'i', '--map', 'bad'], client(), {}, { files: { i: 'x' }, written: {} })).code).toBe(EXIT.USAGE);
    expect((await body(['templates', 'create', '--file', 't.json'], { 't.json': '{"name":"T"}' })).echo.body).toEqual({ name: 'T' });
    expect((await run(['templates', 'create', '--file', 't.json'], client(), {}, { files: { 't.json': '[1]' }, written: {} })).code).toBe(EXIT.USAGE);
    expect((await run(['templates', 'list'])).out).toBe('(no templates)');
    expect((await body(['profiles', 'from-template', '--template', 'T1', '--count', '3', '--first', '5'])).echo.body).toEqual({ templateId: 'T1', count: 3, startCount: 5 });
    expect((await body(['profiles', 'quick', '--start', '--headless', '--os', 'linux'])).echo.body).toEqual({ os: 'linux', start: true, headless: true });
    expect((await body(['profiles', 'password', 'p1', '--new', 'n-pass', '--old', 'o-pass'])).echo.body).toEqual({ oldPassword: 'o-pass', newPassword: 'n-pass' });
    expect((await body(['profiles', 'password', 'p1', '--remove'], {}, { ABX_PROFILE_PASSWORD: 'envpw' })).echo.body).toEqual({ oldPassword: 'envpw', remove: true });
    expect((await body(['start', 'p1', '--password', 'pw'])).r.out).toContain('pid');
  });
  it('cookies export writes to a file / stdout, import reads a file', async () => {
    const fs = { files: { 'c.txt': 'a=1' }, written: {} as Record<string, string> };
    const ex = await run(['cookies', 'export', 'p1', '--format', 'header', '--out', 'o.txt'], client(), {}, fs);
    expect(ex.code).toBe(0);
    expect(last()).toBe('GET /v1/profiles/p1/cookies?format=header');
    const imp = await body(['cookies', 'import', 'p1', '--file', 'c.txt', '--format', 'header', '--domain', 'x.org'], fs.files);
    expect(imp.echo.body).toEqual({ data: 'a=1', format: 'header', defaultDomain: 'x.org' });
  });
  it('history, bundle, robot, workflow, abort, sync, layout, schedules, statuses, extensions, audit', async () => {
    await run(['history', '--profile', 'p1', '--action', 'started,stopped', '--limit', '5']);
    expect(last()).toBe('GET /v1/history?profileId=p1&action=started%2Cstopped&limit=5');
    const ex = await run(['bundle', 'export', '--ids', 'p1', '--out', 'b.abx'], client(), { ABX_BUNDLE_PASSWORD: 'pw-long-enough' }, { files: {}, written: {} });
    expect(ex.code).toBe(0);
    expect((await run(['bundle', 'export', '--ids', 'p1', '--out', 'b.abx'])).code).toBe(EXIT.USAGE); // no password
    expect((await body(['bundle', 'import', '--file', 'b.abx', '--password-file', 'pw'], { 'b.abx': 'QUJD\n', pw: 'secret-pw\n' })).echo.body).toEqual({ bundle: 'QUJD', password: '***' }) // the echo is redacted before printing;
    expect((await body(['robot', 'p1', '--sites', 'a.com,b.com', '--fraction', '0.5', '--dwell-min', '1', '--dwell-max', '2', '--no-scroll', '--block-media', '--timeout', '5000'])).echo.body)
      .toEqual({ sites: ['a.com', 'b.com'], fractionMode: 0.5, dwellMs: { min: 1, max: 2 }, scroll: false, blockMedia: true, timeoutMs: 5000 });
    expect((await run(['robot', 'p1'])).code).toBe(EXIT.USAGE);
    expect((await body(['workflow', 'p1', '--file', 'w.json'], { 'w.json': '{"steps":[]}' })).echo.body).toEqual({ workflow: { steps: [] } });
    expect((await body(['abort', 'p1'])).echo.path).toBe('/v1/profiles/p1/abort');
    expect((await body(['sync', 'start', '--master', 'a', '--followers', 'b,c'])).echo.body).toEqual({ master: 'a', followers: ['b', 'c'] });
    expect((await body(['sync', 'stop'])).echo.path).toBe('/v1/sync/stop');
    expect((await run(['sync', 'start', '--master', 'a'])).code).toBe(EXIT.USAGE);
    expect((await body(['layout', 'tile', '--count', '4', '--screen', '1920x1080', '--mode', 'overlap'])).echo.body).toEqual({ screen: { width: 1920, height: 1080 }, count: 4, mode: 'overlap' });
    expect((await run(['layout', 'tile', '--count', '4'])).code).toBe(EXIT.USAGE);
    expect((await body(['schedules', 'add', '--file', 's.json'], { 's.json': '{"schedule":{},"task":{}}' })).echo.body).toEqual({ schedule: {}, task: {} });
    expect((await body(['schedules', 'remove', 's1'])).echo.method).toBe('DELETE');
    expect((await body(['statuses', 'rename', 'a', 'b'])).echo).toMatchObject({ method: 'PATCH', path: '/v1/statuses/a', body: { name: 'b' } });
    expect((await body(['extensions', 'install', '--zip', 'C:\\e.zip'])).echo.body).toEqual({ zipPath: 'C:\\e.zip' });
    expect((await run(['extensions', 'install'])).code).toBe(EXIT.USAGE);
    await run(['audit', '--verify', '--limit', '3']);
    expect(last()).toBe('GET /v1/audit?verify=1&limit=3');
  });
});

describe('CLI: settings, rotations, change-ip, localstorage', () => {
  const last = () => calls[calls.length - 1]!;
  const body = async (argv: string[], files: Record<string, string> = {}, env: Record<string, string> = {}) => {
    const fs = { files, written: {} as Record<string, string> };
    const r = await run(['--json', ...argv], client(), env, fs);
    expect(r.code, r.err).toBe(0);
    return { r, fs, echo: JSON.parse(r.out).echo };
  };
  it('settings get / set (valued on|off flags, strict)', async () => {
    expect((await body(['settings', 'get'])).echo).toMatchObject({ method: 'GET', path: '/v1/settings' });
    expect((await body(['settings', 'set', '--one-by-one', 'on', '--trash-days', '0'])).echo).toMatchObject({ method: 'PATCH', path: '/v1/settings', body: { oneByOne: true, trashRetentionDays: 0 } });
    expect((await body(['settings', 'set', '--one-by-one', 'off'])).echo.body).toEqual({ oneByOne: false });
    expect((await body(['settings', 'set', '--trash-days', '45'])).echo.body).toEqual({ trashRetentionDays: 45 });
    for (const bad of [['settings', 'set'], ['settings', 'set', '--one-by-one', 'maybe'], ['settings', 'set', '--trash-days', '-1'], ['settings', 'set', '--trash-days', 'x'], ['settings', 'bogus'], ['settings']]) {
      expect((await run(bad)).code, bad.join(' ')).toBe(EXIT.USAGE);
    }
    const human = await run(['settings', 'get']);
    expect(human.code).toBe(0);
  });
  it('rotations add/list/remove: URL only from env or --change-url, exactly one target', async () => {
    const env = { ABX_CHANGE_IP_URL: 'https://prov.test/r?t=abc' };
    expect((await body(['rotations', 'add', '--profile', 'p1', '--interval', '300'], {}, env)).echo.body).toEqual({ changeIpUrl: 'https://prov.test/r?t=abc', profileId: 'p1', intervalSec: 300 });
    expect((await body(['rotations', 'add', '--proxy', 'gate.test:7000', '--change-url', 'https://x.test/y'])).echo.body).toEqual({ changeIpUrl: 'https://x.test/y', proxy: { host: 'gate.test', port: 7000 } });
    expect((await body(['rotations', 'add', '--proxy', '[::1]:7000'], {}, env)).echo.body.proxy).toEqual({ host: '::1', port: 7000 });
    expect((await run(['rotations', 'add', '--profile', 'p1'])).code).toBe(EXIT.USAGE);                       // no URL
    expect((await run(['rotations', 'add', '--profile', 'p1', '--proxy', 'a:1'], client(), env)).code).toBe(EXIT.USAGE); // both
    expect((await run(['rotations', 'add'], client(), env)).code).toBe(EXIT.USAGE);                          // neither
    expect((await run(['rotations', 'add', '--proxy', 'nohostport'], client(), env)).code).toBe(EXIT.USAGE);
    expect((await run(['rotations', 'list'])).out).toBe('(no rotations)');
    expect((await body(['rotations', 'remove', 'r1'])).echo).toMatchObject({ method: 'DELETE', path: '/v1/rotations/r1' });
    expect((await run(['rotations', 'remove'])).code).toBe(EXIT.USAGE);
    expect((await run(['rotations', 'zzz'])).code).toBe(EXIT.USAGE);
  });
  it('proxies change-ip', async () => {
    expect((await body(['proxies', 'change-ip', '--rotation', 'r1'])).echo).toMatchObject({ method: 'POST', path: '/v1/proxies/change-ip', body: { rotationId: 'r1' } });
    expect((await body(['proxies', 'change-ip', '--profile', 'p1'])).echo.body).toEqual({ profileId: 'p1' });
    expect((await run(['proxies', 'change-ip'])).code).toBe(EXIT.USAGE);
    expect((await run(['proxies', 'change-ip', '--rotation', 'a', '--profile', 'b'])).code).toBe(EXIT.USAGE);
  });
  it('localstorage export to file / stdout, import from file in both shapes', async () => {
    const fs = { files: {} as Record<string, string>, written: {} as Record<string, string> };
    const ex = await run(['localstorage', 'export', 'p1', '--origins', 'https://a.test,https://b.test', '--out', 'o.json'], client(), {}, fs);
    expect(ex.code, ex.err).toBe(0);
    expect(last()).toBe('GET /v1/profiles/p1/localstorage?origins=https%3A%2F%2Fa.test%2Chttps%3A%2F%2Fb.test');
    expect(fs.written['o.json']).toContain('raw-ls-value'); // the export file holds the real data
    expect(ex.out).not.toContain('raw-ls-value');
    const so = await run(['localstorage', 'export', 'p1', '--origins', 'https://a.test']);
    expect(so.out).toContain('raw-ls-value');                // raw on stdout: this is the export
    const entries = [{ origin: 'https://a.test', items: { k: 'v' } }];
    expect((await body(['localstorage', 'import', 'p1', '--file', 'a.json'], { 'a.json': JSON.stringify(entries) })).echo).toMatchObject({ method: 'POST', path: '/v1/profiles/p1/localstorage', body: { entries } });
    expect((await body(['localstorage', 'import', 'p1', '--file', 'a.json'], { 'a.json': JSON.stringify({ entries }) })).echo.body).toEqual({ entries });
    for (const [argv, files] of [
      [['localstorage', 'export', 'p1'], {}], [['localstorage', 'import', 'p1'], {}], [['localstorage', 'import', 'p1', '--file', 'x'], { x: 'not json' }],
      [['localstorage', 'import', 'p1', '--file', 'x'], { x: '{"a":1}' }], [['localstorage', 'import', 'p1', '--file', 'missing'], {}], [['localstorage', 'zzz'], {}],
    ] as Array<[string[], Record<string, string>]>) {
      expect((await run(argv, client(), {}, { files, written: {} })).code, argv.join(' ')).toBe(EXIT.USAGE);
    }
  });
});

describe('MCP: settings, rotation and localStorage tools', () => {
  const rpc = (s: ReturnType<typeof createMcpServer>, name: string, args: any = {}) =>
    s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as Promise<any>;
  const lvl = (a: 'read' | 'readwrite' | 'full', allowSecrets = false) => createMcpServer({ client: client(), access: a, allowSecrets });
  const last = () => calls[calls.length - 1]!;
  it('levels: get_settings/list_rotations read; export_local_storage full + allowSecrets; the rest full', () => {
    for (const t of ['get_settings', 'list_rotations']) for (const a of ['read', 'readwrite', 'full'] as const) expect(lvl(a).toolNames()).toContain(t);
    expect(lvl('read').toolNames()).not.toContain('export_local_storage');
    expect(lvl('readwrite', true).toolNames()).not.toContain('export_local_storage');
    expect(lvl('full').toolNames()).not.toContain('export_local_storage');
    expect(lvl('full', true).toolNames()).toContain('export_local_storage');
    for (const t of ['set_settings', 'add_rotation', 'remove_rotation', 'change_ip', 'import_local_storage']) {
      expect(lvl('full').toolNames()).toContain(t);
      expect(lvl('readwrite').toolNames()).not.toContain(t);
      expect(lvl('read').toolNames()).not.toContain(t);
    }
  });
  it('lower levels cannot call them and nothing reaches the API', async () => {
    const before = calls.length;
    for (const [a, list] of [['read', ['set_settings', 'add_rotation', 'remove_rotation', 'change_ip', 'import_local_storage', 'export_local_storage']], ['readwrite', ['set_settings', 'add_rotation', 'remove_rotation', 'change_ip', 'import_local_storage', 'export_local_storage']]] as const) {
      for (const t of list) expect((await rpc(lvl(a), t, { id: 'p1', changeIpUrl: 'https://x.test', oneByOne: true, origins: ['https://a.test'], entries: [] })).error, `${a}:${t}`).toBeDefined();
    }
    expect(calls.length).toBe(before);
  });
  it('get_settings / set_settings forward only whitelisted fields; empty set is refused', async () => {
    await rpc(lvl('read'), 'get_settings');
    expect(last()).toBe('GET /v1/settings');
    const r = await rpc(lvl('full'), 'set_settings', { oneByOne: true, trashRetentionDays: 7, allowPrivateChangeIp: true, evil: 1 });
    expect(JSON.parse(r.result.content[0].text).echo).toMatchObject({ method: 'PATCH', body: { oneByOne: true, trashRetentionDays: 7 } });
    expect(JSON.parse(r.result.content[0].text).echo.body).not.toHaveProperty('allowPrivateChangeIp'); // operator-only flag can't even be forwarded
    const before = calls.length;
    expect((await rpc(lvl('full'), 'set_settings', {})).result.isError).toBe(true);
    expect((await rpc(lvl('full'), 'set_settings', { evil: 1 })).result.isError).toBe(true);
    expect(calls.length).toBe(before);
  });
  it('rotation tools and change_ip forward whitelisted fields; results are redacted', async () => {
    const full = lvl('full');
    const add = await rpc(full, 'add_rotation', { profileId: 'p1', changeIpUrl: 'https://prov.test/r', intervalSec: 120, evil: 1 });
    expect(JSON.parse(add.result.content[0].text).echo.body).toEqual({ profileId: 'p1', changeIpUrl: 'https://prov.test/r', intervalSec: 120 });
    expect(add.result.content[0].text).not.toContain('leaky-secret');
    expect((await rpc(full, 'add_rotation', { profileId: 'p1' })).result.isError).toBe(true);
    await rpc(lvl('read'), 'list_rotations'); expect(last()).toBe('GET /v1/rotations');
    await rpc(full, 'remove_rotation', { id: 'r1' }); expect(last()).toBe('DELETE /v1/rotations/r1');
    expect((await rpc(full, 'remove_rotation', {})).result.isError).toBe(true);
    const ci = await rpc(full, 'change_ip', { rotationId: 'r1', url: 'http://169.254.169.254/' });
    expect(JSON.parse(ci.result.content[0].text).echo.body).toEqual({ rotationId: 'r1' }); // no ad-hoc URL can be passed through
  });
  it('local storage tools: export is untrusted data, import validates input shape', async () => {
    const tools = (await (lvl('full', true).handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as Promise<any>)).result.tools;
    expect(tools.find((t: any) => t.name === 'export_local_storage').description).toMatch(/untrusted/);
    expect(tools.find((t: any) => t.name === 'add_rotation').description).toMatch(/private/);
    const ex = await rpc(lvl('full', true), 'export_local_storage', { id: 'p1', origins: ['https://a.test', 'https://b.test'] });
    expect(ex.result.isError).toBeUndefined();
    expect(last()).toBe('GET /v1/profiles/p1/localstorage?origins=https%3A%2F%2Fa.test%2Chttps%3A%2F%2Fb.test');
    expect(ex.result.content[0].text).not.toContain('raw-ls-value'); // redact() masks password-named keys in tool output
    expect((await rpc(lvl('full', true), 'export_local_storage', { id: 'p1' })).result.isError).toBe(true);
    expect((await rpc(lvl('full', true), 'export_local_storage', { id: 'p1', origins: [] })).result.isError).toBe(true);
    const imp = await rpc(lvl('full'), 'import_local_storage', { id: 'p1', entries: [{ origin: 'https://a.test', items: { k: 'v' } }], evil: 1 });
    expect(JSON.parse(imp.result.content[0].text).echo.body).toEqual({ entries: [{ origin: 'https://a.test', items: { k: 'v' } }] });
    expect((await rpc(lvl('full'), 'import_local_storage', { id: 'p1', entries: 'x' })).result.isError).toBe(true);
    expect((await rpc(lvl('full'), 'import_local_storage', { entries: [] })).result.isError).toBe(true);
  });
});

describe('MCP: feature tools and access levels', () => {
  const rpc = (s: ReturnType<typeof createMcpServer>, name: string, args: any = {}) =>
    s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as Promise<any>;
  const names = (a: 'read' | 'readwrite' | 'full') => createMcpServer({ client: client(), access: a, allowSecrets: true }).toolNames();
  const FULL_ONLY = ['assign_proxies', 'import_cookies', 'export_bundle', 'import_bundle', 'run_robot', 'run_workflow', 'abort_run', 'sync_start', 'sync_stop', 'layout_tile',
    'list_schedules', 'add_schedule', 'remove_schedule', 'install_extension', 'remove_extension', 'set_profile_extensions', 'rename_status', 'remove_status',
    'check_proxies', 'export_cookies', 'export_local_storage'];
  const RW_ONLY = ['parse_proxies', 'import_profiles', 'create_template', 'delete_template', 'create_from_template', 'create_quick_profile', 'save_quick_profile', 'add_status'];

  it('places tools at the right level', () => {
    const rw = names('readwrite'), read = names('read'), full = names('full');
    for (const t of RW_ONLY) { expect(rw).toContain(t); expect(read).not.toContain(t); }
    for (const t of FULL_ONLY) { expect(full).toContain(t); expect(rw).not.toContain(t); expect(read).not.toContain(t); }
    expect(read).toEqual(expect.arrayContaining(['list_history', 'list_templates']));
  });
  it('sensitive tools are described as returning untrusted data; nothing accepts profile passwords', async () => {
    const tools = (await (createMcpServer({ client: client(), access: 'full', allowSecrets: true }).handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as Promise<any>)).result.tools;
    for (const n of ['export_cookies', 'run_robot', 'run_workflow', 'list_history', 'check_proxies', 'get_audit_log', 'install_extension']) {
      expect(tools.find((t: any) => t.name === n).description, n).toMatch(/untrusted/);
    }
    expect(JSON.stringify(tools)).not.toMatch(/oldPassword|newPassword/);
    expect(tools.find((t: any) => t.name === 'start_profile').inputSchema.properties.password).toBeUndefined();
  });
  it('higher-level tools are refused (and never reach the API) at lower levels', async () => {
    const before = calls.length;
    for (const [lvl, list] of [['read', [...RW_ONLY, ...FULL_ONLY]], ['readwrite', FULL_ONLY]] as const) {
      const s = createMcpServer({ client: client(), access: lvl });
      for (const t of list) expect((await rpc(s, t, { id: 'p1' })).error, `${lvl}:${t}`).toBeDefined();
    }
    expect(calls.length).toBe(before);
  });
  it('forwards only whitelisted fields and redacts passwords in results', async () => {
    const s = createMcpServer({ client: client(), access: 'full', allowSecrets: true });
    const r = await rpc(s, 'run_robot', { id: 'p1', sites: ['a.com'], evil: 1, timeoutMs: 1000 });
    const out = JSON.parse(r.result.content[0].text);
    expect(out.echo.body).toEqual({ sites: ['a.com'], timeoutMs: 1000 });
    expect(r.result.content[0].text).not.toContain('leaky-secret');
    expect((await rpc(s, 'export_cookies', { id: 'p1', format: 'netscape' })).result.isError).toBeUndefined();
    expect(calls[calls.length - 1]).toBe('GET /v1/profiles/p1/cookies?format=netscape');
    expect((await rpc(s, 'run_workflow', { id: 'p1' })).result.isError).toBe(true); // missing workflow
    expect((await rpc(s, 'sync_start', { master: 'a', followers: [] })).result.isError).toBe(true);
    const h = await rpc(createMcpServer({ client: client(), access: 'read' }), 'list_history', { profileId: 'p1', limit: 5 });
    expect(h.result.isError).toBeUndefined();
    expect(calls[calls.length - 1]).toBe('GET /v1/history?profileId=p1&limit=5');
  });
});
