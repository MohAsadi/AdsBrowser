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

function run(argv: string[], c: ApiClient | undefined | null = client(), env: Record<string, string> = {}) {
  const o: string[] = []; const e: string[] = [];
  return runCli(argv, { client: c ?? undefined, env, out: { write: (s) => o.push(s), error: (s) => e.push(s) } })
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
    expect(read).toEqual(['get_profile', 'list_profiles', 'profile_state']);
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
