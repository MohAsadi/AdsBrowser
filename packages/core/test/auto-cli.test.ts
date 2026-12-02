import { describe, expect, it } from 'vitest';
import { ApiClient } from '../src/cli/client.js';
import { runCli, EXIT } from '../src/cli/cli.js';
import { createMcpServer } from '../src/mcp/server.js';

/** ApiClient whose transport is an in-memory workflow/run store. */
class MemClient extends ApiClient {
  calls: string[] = [];
  wf = new Map<string, any>([['w1', { id: 'w1', name: 'Hello', stepCount: 1, steps: [{ type: 'reload' }], vars: { a: 'b' } }]]);
  runStates = ['running', 'ok'];
  constructor() { super({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }); }
  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push(`${method} ${path}`);
    const b = body as any;
    if (path === '/v1/workflows' && method === 'GET') return { workflows: [...this.wf.values()] } as T;
    if (path === '/v1/workflows' && method === 'POST') { const w = { id: 'w2', ...b }; this.wf.set('w2', w); return w as T; }
    if (path.startsWith('/v1/workflows/')) {
      const id = path.split('/')[3]!;
      if (method === 'GET') return this.wf.get(id) as T;
      if (method === 'DELETE') { this.wf.delete(id); return { ok: true } as T; }
      if (method === 'PATCH') { Object.assign(this.wf.get(id), b); return this.wf.get(id) as T; }
    }
    if (path === '/v1/runs' && method === 'POST') { this.calls.push('BODY ' + JSON.stringify(b)); return { batchId: 'b', runs: b.profileIds.map((p: string, i: number) => ({ id: 'r' + i, profileId: p, status: 'queued' })) } as T; }
    if (path.startsWith('/v1/runs/')) return { id: path.split('/')[3], profileId: 'p1', status: this.runStates.length > 1 ? this.runStates.shift() : this.runStates[0] } as T;
    throw new Error('unexpected ' + method + ' ' + path);
  }
}

async function cli(args: string[], c: MemClient, files: Record<string, string> = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await runCli(args, {
    client: c, env: { ABX_POLL_MS: '1' }, out: { write: (s) => out.push(s), error: (s) => err.push(s) },
    fs: { readFile: (p) => { if (!(p in files)) throw new Error('nofile'); return files[p]!; }, writeFile: (p, d) => { files[p] = String(d); }, readFileBase64: () => '' },
  });
  return { code, out: out.join('\n'), err: err.join('\n'), files };
}

describe('abx workflows', () => {
  it('list / get / export / import / delete', async () => {
    const c = new MemClient();
    expect((await cli(['workflows', 'list'], c)).out).toContain('Hello');
    expect(JSON.parse((await cli(['workflows', 'get', 'w1', '--json'], c)).out).name).toBe('Hello');
    const ex = await cli(['workflows', 'export', 'w1'], c);
    expect(JSON.parse(ex.out)).toEqual({ name: 'Hello', vars: { a: 'b' }, steps: [{ type: 'reload' }] });
    const files = { 'w.json': JSON.stringify({ name: 'Imp', steps: [{ type: 'reload' }] }) };
    const im = await cli(['workflows', 'import', '--file', 'w.json', '--name', 'Renamed'], c, files);
    expect(im.out).toContain('imported w2');
    expect(c.wf.get('w2').name).toBe('Renamed');
    const out = await cli(['workflows', 'export', 'w1', '--out', 'o.json'], c, files);
    expect(JSON.parse(out.files['o.json']!).name).toBe('Hello');
    expect((await cli(['workflows', 'delete', 'w1'], c)).out).toBe('deleted');
    expect((await cli(['workflows', 'nope'], c)).code).toBe(EXIT.USAGE);
  });
  it('run starts an async batch and waits for the result; exit code reflects failure', async () => {
    const c = new MemClient();
    const r = await cli(['workflows', 'run', 'w1', '--profiles', 'p1,p2', '--auto-start', '--headless'], c);
    expect(r.code).toBe(EXIT.OK);
    expect(r.out).toContain('ok');
    expect(c.calls.find((x) => x.startsWith('BODY'))).toContain('"autoStart":true');
    expect(c.calls.find((x) => x.startsWith('BODY'))).toContain('"source":"cli"');
    const bad = new MemClient(); bad.runStates = ['error'];
    expect((await cli(['workflows', 'run', 'w1', '--profiles', 'p1'], bad)).code).toBe(EXIT.ERROR);
    expect((await cli(['workflows', 'run', 'w1'], new MemClient())).code).toBe(EXIT.USAGE);
    const nw = await cli(['workflows', 'run', 'w1', '--profiles', 'p1', '--no-wait'], new MemClient());
    expect(nw.out).toContain('queued');
  });
});

describe('MCP workflow tools follow the access levels', () => {
  const rpc = (s: ReturnType<typeof createMcpServer>, method: string, params?: any) => s.handle({ jsonrpc: '2.0', id: 1, method, params }) as Promise<any>;
  const names = async (a: 'read' | 'readwrite' | 'full') => (await rpc(createMcpServer({ client: new MemClient(), access: a }), 'tools/list')).result.tools.map((t: any) => t.name);
  it('read: none; readwrite: list/get; full: run/save/delete', async () => {
    const read = await names('read'), rw = await names('readwrite'), full = await names('full');
    for (const t of ['list_saved_flows', 'get_saved_flow', 'get_run', 'save_workflow', 'delete_workflow', 'run_saved_workflow']) expect(read).not.toContain(t);
    expect(rw).toEqual(expect.arrayContaining(['list_saved_flows', 'get_saved_flow', 'get_run']));
    for (const t of ['save_workflow', 'delete_workflow', 'run_saved_workflow']) { expect(rw).not.toContain(t); expect(full).toContain(t); }
  });
  it('tools forward whitelisted fields only', async () => {
    const c = new MemClient();
    const s = createMcpServer({ client: c, access: 'full' });
    const r = await rpc(s, 'tools/call', { name: 'run_saved_workflow', arguments: { id: 'w1', profileIds: ['p1'], autoStart: true, evil: 1 } });
    expect(r.result.isError).toBeUndefined();
    const body = c.calls.find((x) => x.startsWith('BODY'))!;
    expect(body).toContain('"workflowId":"w1"'); expect(body).not.toContain('evil');
    expect((await rpc(s, 'tools/call', { name: 'save_workflow', arguments: { name: 'N', steps: [] } })).result.isError).toBeUndefined();
    expect((await rpc(s, 'tools/call', { name: 'save_workflow', arguments: { name: 'N' } })).result.isError).toBe(true);
    const rwS = createMcpServer({ client: c, access: 'readwrite' });
    expect((await rpc(rwS, 'tools/call', { name: 'run_saved_workflow', arguments: { id: 'w1', profileIds: ['p1'] } })).error).toBeDefined();
    expect((await rpc(rwS, 'tools/call', { name: 'list_saved_flows', arguments: {} })).result.isError).toBeUndefined();
  });
});
