import { describe, expect, it } from 'vitest';
import { ApiClient } from '../src/cli/client.js';
import { runCli, EXIT } from '../src/cli/cli.js';

class Mem extends ApiClient {
  calls: string[] = []; polls = 0; failed = 0;
  constructor() { super({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }); }
  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push(`${method} ${path} ${body === undefined ? '' : JSON.stringify(body)}`.trim());
    const view = (status: string) => ({ id: 'r1', status, counts: { done: status === 'finished' ? 1 : 0, running: status === 'finished' ? 0 : 1, failed: this.failed }, profiles: [{ profileId: 'p1', name: 'P', status: status === 'finished' ? 'done' : 'running', stepIndex: 1, stepTotal: 2 }] });
    if (path === '/v1/tasks/plan') return ((body as any).prompt.includes('wobble') ? { ok: false, errors: [{ phrase: 'wobble', message: 'I don\'t understand "wobble"' }] } : { ok: true, plan: [{ depth: 0, text: 'Open https://example.com/' }, { depth: 1, text: 'Scroll' }], estimate: { minSec: 5, maxSec: 20 }, warnings: ['w1'] }) as T;
    if (path === '/v1/tasks/run') return view('active') as T;
    if (path === '/v1/tasks/runs/r1' && method === 'GET') return view(++this.polls > 1 ? 'finished' : 'active') as T;
    if (path.includes('/abort') || path.includes('/pause') || path.includes('/resume')) return view('active') as T;
    throw new Error('unexpected ' + method + ' ' + path);
  }
}
async function cli(args: string[], c: Mem, files: Record<string, string> = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await runCli(args, { client: c, env: { ABX_POLL_MS: '1' }, out: { write: (s) => out.push(s), error: (s) => err.push(s) }, fs: { readFile: (p) => { if (!(p in files)) throw new Error('nofile'); return files[p]!; }, writeFile: () => undefined } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('abx task', () => {
  it('plan: prompt words or --file; prints steps, estimate and warnings; reports parse errors', async () => {
    const c = new Mem();
    const r = await cli(['task', 'plan', 'open', 'example.com', 'then', 'scroll'], c);
    expect(r.code).toBe(EXIT.OK); expect(r.out).toContain('Open https://example.com/'); expect(r.out).toContain('warning: w1');
    expect(c.calls[0]).toContain('"prompt":"open example.com then scroll"');
    const f = await cli(['task', 'plan', '--file', 'p.txt', '--engine', 'bing'], c, { 'p.txt': 'scroll down\n' });
    expect(c.calls[1]).toContain('"engine":"bing"'); expect(f.code).toBe(EXIT.OK);
    expect((await cli(['task', 'plan', 'wobble'], c)).out).toContain('wobble');
    expect((await cli(['task', 'plan'], c)).code).toBe(EXIT.USAGE);
    expect((await cli(['task', 'plan', 'x', '--engine', 'yahoo'], c)).code).toBe(EXIT.USAGE);
  });
  it('run: builds the options body, waits until finished', async () => {
    const c = new Mem();
    const r = await cli(['task', 'run', 'scroll down', '--profiles', 'p1,p2', '--concurrent', '2', '--start-min', '5', '--start-max', '30', '--pace', 'slow', '--typo-rate', '0.01', '--allow-no-proxy'], c);
    expect(r.code).toBe(EXIT.OK);
    const body = JSON.parse(c.calls[0]!.replace('POST /v1/tasks/run ', ''));
    expect(body).toMatchObject({ prompt: 'scroll down', profileIds: ['p1', 'p2'], options: { maxConcurrent: 2, startDelay: { minSec: 5, maxSec: 30 }, actionPace: 'slow', typoRate: 0.01, allowNoProxy: true } });
    expect(r.out).toContain('finished');
  });
  it('run needs --profiles; --no-wait returns at once; failures give exit 1', async () => {
    const c = new Mem();
    expect((await cli(['task', 'run', 'scroll down'], c)).code).toBe(EXIT.USAGE);
    await cli(['task', 'run', 'scroll down', '--profiles', 'p1', '--no-wait'], c);
    expect(c.polls).toBe(0);
    const d = new Mem(); d.failed = 1;
    expect((await cli(['task', 'run', 'scroll down', '--profiles', 'p1'], d)).code).toBe(EXIT.ERROR);
  });
  it('status / abort / pause / resume (run and profile level)', async () => {
    const c = new Mem();
    await cli(['task', 'status', 'r1'], c); await cli(['task', 'abort', 'r1'], c); await cli(['task', 'resume', 'r1', '--profile', 'p1'], c);
    expect(c.calls).toEqual(['GET /v1/tasks/runs/r1', 'POST /v1/tasks/runs/r1/abort {}', 'POST /v1/tasks/runs/r1/profiles/p1/resume {}']);
    expect((await cli(['task', 'bogus'], c)).code).toBe(EXIT.USAGE);
  });
});
