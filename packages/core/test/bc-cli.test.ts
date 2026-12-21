import { describe, expect, it } from 'vitest';
import { ApiClient } from '../src/cli/client.js';
import { runCli, EXIT } from '../src/cli/cli.js';

class Mem extends ApiClient {
  calls: string[] = [];
  constructor() { super({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k' }); }
  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    this.calls.push(`${method} ${path} ${body === undefined ? '' : JSON.stringify(body)}`.trim());
    const row = (name: string, status = 'ready') => ({ index: 0, name, country: name.slice(0, 2), status, proxy: status === 'refused' ? undefined : { label: 'res-1', host: 'h', port: 1 }, locale: { timezone: 'America/New_York', languages: ['en-US', 'en'], acceptLanguage: 'en-US,en;q=0.9' }, ...(status === 'refused' ? { reason: 'no_unused_proxy' } : {}), persona: 'Paul Smith' });
    if (path === '/v1/profiles/bulk-country/plan') return { rows: [row('US_pc1'), row('US_pc2', 'refused')], summary: { ready: 1, noProxy: 0, refused: 1 }, warnings: [{ code: 'shortfall', message: 'US: short by 1' }] } as T;
    if (path === '/v1/profiles/bulk-country/create') return { batchId: 'b1', requested: 2, created: (body as any).countries[0].count > 5 ? 0 : 1, refused: 1, failed: 0, results: [{ status: 'created', name: 'US_pc1', country: 'US', proxyLabel: 'res-1', ipStatus: 'duplicate', sharedWith: ['US_pc2'], countryStatus: 'verified', exitCountry: 'US' }, { status: 'refused', name: 'US_pc2', country: 'US', ipStatus: 'unchecked', reason: 'no_unused_proxy' }], warnings: ['w'] } as T;
    if (path === '/v1/profiles/bulk-country/verify') return { results: [{ name: 'A', country: 'US', countryStatus: 'mismatch', ipStatus: 'unique', exitCountry: 'CA', exitIp: '203.0.113.1' }], neighboursUpdated: 0 } as T;
    if (path.startsWith('/v1/profiles/bulk-country/status')) return { profiles: [{ name: 'A', country: 'US', proxyLabel: 'res-1', verify: { countryStatus: 'verified', ipStatus: 'unique' } }], total: 1 } as T;
    if (path === '/v1/profiles/bulk-country/countries') return { countries: [{ code: 'US', name: 'United States', timezones: ['America/New_York'], acceptLanguage: 'en-US,en;q=0.9', proxies: { labelled: 3, unused: 2 } }] } as T;
    throw new Error('unexpected ' + method + ' ' + path);
  }
}
async function cli(args: string[], c: Mem, files: Record<string, string> = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await runCli(args, { client: c, env: {}, out: { write: (s) => out.push(s), error: (s) => err.push(s) }, fs: { readFile: (p) => { if (!(p in files)) throw new Error('nofile'); return files[p]!; }, writeFile: () => undefined } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const body = (c: Mem, i: number) => JSON.parse(c.calls[i]!.replace(/^POST \S+ /, ''));

describe('abx profiles bulk-country', () => {
  it('plan: builds the body from flags and prints a table, summary and warnings', async () => {
    const c = new Mem();
    const r = await cli(['profiles', 'bulk-country', 'plan', '--countries', 'US=5,ca:3,GB=2', '--name-template', '{CC}_x{n}', '--pad', '2', '--start-at', '4', '--personas', 'Paul Smith,Ann Lee', '--template', 'T1', '--os', 'windows', '--folders', '--folder-parent', 'Bulk', '--spread-timezones', '--allow-no-proxy'], c);
    expect(r.code).toBe(EXIT.OK);
    expect(body(c, 0)).toEqual({ countries: [{ code: 'US', count: 5 }, { code: 'CA', count: 3 }, { code: 'GB', count: 2 }], nameTemplate: '{CC}_x{n}', pad: 2, startAt: 4, personas: ['Paul Smith', 'Ann Lee'], baseTemplateId: 'T1', os: 'windows', folderParent: 'Bulk', createFolders: true, spreadTimezones: true, allowNoProxy: true });
    expect(r.out).toContain('US_pc1'); expect(r.out).toContain('REFUSED'); expect(r.out).toContain('1 ready, 0 without proxy, 1 refused'); expect(r.out).toContain('warning: US: short by 1');
  });
  it('share-proxies is only sent when asked for (off by default); personas can come from a file', async () => {
    const c = new Mem();
    await cli(['profiles', 'bulk-country', 'plan', '--countries', 'US=1', '--personas-file', 'p.txt'], c, { 'p.txt': 'Paul Smith\r\n\r\n Ann Lee \n' });
    expect(body(c, 0)).toEqual({ countries: [{ code: 'US', count: 1 }], personas: ['Paul Smith', 'Ann Lee'] });
    expect(body(c, 0).shareProxies).toBeUndefined();
    await cli(['profiles', 'bulk-country', 'plan', '--countries', 'US=1', '--share-proxies'], c);
    expect(body(c, 1).shareProxies).toBe(true);
  });
  it('create: --verify, per-profile lines incl. unique / duplicate IP status; exit code reflects whether anything was created', async () => {
    const c = new Mem();
    const r = await cli(['profiles', 'bulk-country', 'create', '--countries', 'US=2', '--verify'], c);
    expect(r.code).toBe(EXIT.OK);
    expect(body(c, 0).verify).toBe(true);
    expect(r.out).toContain('created 1 of 2'); expect(r.out).toContain('DUPLICATE IP (with US_pc2)'); expect(r.out).toContain('no_unused_proxy');
    expect((await cli(['profiles', 'bulk-country', 'create', '--countries', 'US=9'], c)).code).toBe(EXIT.ERROR);
  });
  it('verify needs exactly one selector and exits 1 on mismatch or duplicate', async () => {
    const c = new Mem();
    expect((await cli(['profiles', 'bulk-country', 'verify'], c)).code).toBe(EXIT.USAGE);
    expect((await cli(['profiles', 'bulk-country', 'verify', '--all', '--batch', 'b'], c)).code).toBe(EXIT.USAGE);
    const r = await cli(['profiles', 'bulk-country', 'verify', '--profiles', 'a,b'], c);
    expect(body(c, 0)).toEqual({ profileIds: ['a', 'b'] });
    expect(r.code).toBe(EXIT.ERROR); expect(r.out).toContain('MISMATCH'); expect(r.out).toContain('exit CA');
    await cli(['profiles', 'bulk-country', 'verify', '--all'], c);
    expect(body(c, 1)).toEqual({ all: true });
  });
  it('status, countries and usage errors', async () => {
    const c = new Mem();
    expect((await cli(['profiles', 'bulk-country', 'status', '--batch', 'b1'], c)).out).toContain('verified / unique');
    expect(c.calls[0]).toBe('GET /v1/profiles/bulk-country/status?batchId=b1');
    expect((await cli(['profiles', 'bulk-country', 'countries'], c)).out).toContain('proxies 2/3 unused');
    for (const bad of [['plan'], ['plan', '--countries', 'USA=5'], ['plan', '--countries', 'US=x'], ['plan', '--countries', 'US=1', '--pad', 'x'], ['plan', '--countries', 'US=1', '--personas', 'a', '--personas-file', 'f'], ['bogus']])
      expect((await cli(['profiles', 'bulk-country', ...bad], c)).code, bad.join(' ')).toBe(EXIT.USAGE);
  });
});
