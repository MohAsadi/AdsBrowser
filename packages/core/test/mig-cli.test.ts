import { describe, expect, it } from 'vitest';
import { ApiClient } from '../src/cli/client.js';
import { runCli, EXIT } from '../src/cli/cli.js';

const PW = 'cli passphrase 123456';
class Rec extends ApiClient {
  calls: Array<{ m: string; p: string; b: any }> = [];
  constructor() { super({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }); }
  async request<T = any>(m: string, p: string, b?: unknown): Promise<T> {
    this.calls.push({ m, p, b });
    if (p.endsWith('/export')) return { profiles: 2, bytes: 10, path: 'x.abxmove', secrets: { cookies: 1, passwords: 1, skippedCookies: 0, skippedPasswords: 0 }, warnings: ['w'] } as T;
    if (p.endsWith('/inspect')) return { createdAt: 'c', appVersion: '1', verified: 'manifest', profiles: [{ id: 'a', name: 'A' }], warnings: [] } as T;
    if (p.endsWith('/import')) return { profiles: [{ status: 'ok', sourceId: 'a', newId: 'b', newName: 'A', warnings: [] }], warnings: [] } as T;
    return { phase: 'idle', busy: false, aborted: false } as T;
  }
}
async function cli(args: string[], env: Record<string, string> = {}, stdin?: string) {
  const c = new Rec(); const out: string[] = [], err: string[] = [];
  const code = await runCli(args, { client: c, out: { write: (s) => out.push(s), error: (s) => err.push(s) }, env, ...(stdin !== undefined ? { stdin: () => stdin } : {}) });
  return { code, c, out: out.join('\n'), err: err.join('\n') };
}

describe('abx migrate', () => {
  it('export: passphrase from env, never printed; flags map onto the API body', async () => {
    const r = await cli(['migrate', 'export', '--all', '--file', 'x.abxmove', '--no-secrets', '--include-trash', '--max-gb', '5'], { ABX_MOVE_PASSWORD: PW });
    expect(r.code).toBe(EXIT.OK);
    expect(r.c.calls[0]!.b).toMatchObject({ all: true, path: 'x.abxmove', password: PW, wait: true, includeSecrets: false, includeTrash: true, maxGB: 5 });
    expect(r.out + r.err).not.toContain(PW);
  });
  it('the passphrase is refused as an argument value, accepted from a file-like stdin', async () => {
    const a = await cli(['migrate', 'inspect', '--file', 'x.abxmove', '--password', PW]);
    expect(a.code).toBe(EXIT.USAGE); expect(a.c.calls.length).toBe(0); expect(a.out + a.err).not.toContain(PW);
    const b = await cli(['migrate', 'inspect', '--file', 'x.abxmove', '--password', '-'], {}, PW + '\n');
    expect(b.code).toBe(EXIT.OK); expect(b.c.calls[0]!.b.password).toBe(PW);
    const c = await cli(['migrate', 'inspect', '--file', 'x.abxmove']);
    expect(c.code).toBe(EXIT.USAGE);
  });
  it('export needs exactly one of --ids/--all; import maps --state and --profiles', async () => {
    expect((await cli(['migrate', 'export', '--file', 'x.abxmove'], { ABX_MOVE_PASSWORD: PW })).code).toBe(EXIT.USAGE);
    expect((await cli(['migrate', 'export', '--all', '--ids', 'a', '--file', 'x.abxmove'], { ABX_MOVE_PASSWORD: PW })).code).toBe(EXIT.USAGE);
    const r = await cli(['migrate', 'import', '--file', 'x.abxmove', '--profiles', 'a,b', '--state', 'templates,accounts'], { ABX_MOVE_PASSWORD: PW });
    expect(r.code).toBe(EXIT.OK);
    expect(r.c.calls[0]!.b).toMatchObject({ mode: 'merge', options: { profiles: ['a', 'b'], state: { templates: true, accounts: true } } });
    expect((await cli(['migrate', 'import', '--file', 'x', '--state', 'bogus'], { ABX_MOVE_PASSWORD: PW })).code).toBe(EXIT.USAGE);
    expect((await cli(['migrate', 'status'])).code).toBe(EXIT.OK);
    expect((await cli(['migrate', 'nope'])).code).toBe(EXIT.USAGE);
  });
});
