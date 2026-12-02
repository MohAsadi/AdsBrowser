import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiClient } from '../src/cli/client.js';
import { EXIT, runCli, writeSecretFile } from '../src/cli/cli.js';
import { createMcpServer } from '../src/mcp/server.js';
import { uiJs, uiJsFiles, readUi } from './ui-support.js';

const KEY = 'sek-key-123456';
const calls: string[] = [];
const fakeFetch = (async (url: string, init: any) => {
  calls.push(`${init?.method} ${String(url)}`);
  return new Response(JSON.stringify({ ok: true, engine: 'fake', running: 0, count: 0, data: 'x', cookies: [{ name: 's', value: 'SESSION-SECRET' }], results: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;
const client = () => new ApiClient({ baseUrl: 'http://127.0.0.1:1', apiKey: KEY, fetch: fakeFetch });

// ---------------------------------------------------------------- MCP (M3)
describe('MCP: secrets and network probing are not exposed at the default level', () => {
  const SECRET = ['export_cookies', 'export_local_storage', 'export_bundle'];
  const PROBE = ['check_proxies'];
  const rpc = (s: ReturnType<typeof createMcpServer>, name: string, args: any = {}) =>
    s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as Promise<any>;

  it('default (readwrite) lists none of them, and calling them is a protocol error that never reaches the API', async () => {
    const s = createMcpServer({ client: client() });
    expect(s.access).toBe('readwrite');
    const before = calls.length;
    for (const t of [...SECRET, ...PROBE]) {
      expect(s.toolNames()).not.toContain(t);
      expect((await rpc(s, t, { id: 'p1', origins: ['https://a.test'], proxies: ['a:1'], ids: ['p1'], password: 'longenough' })).error, t).toBeDefined();
    }
    const listed = ((await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })) as any).result.tools.map((t: any) => t.name);
    for (const t of [...SECRET, ...PROBE]) expect(listed).not.toContain(t);
    expect(calls.length).toBe(before);
  });

  it('full without allowSecrets: probing is available, secret exports are neither listed nor callable', async () => {
    const s = createMcpServer({ client: client(), access: 'full' });
    for (const t of SECRET) {
      expect(s.toolNames()).not.toContain(t);
      expect((await rpc(s, t, { id: 'p1', origins: ['https://a.test'], ids: ['p1'], password: 'longenough' })).error, t).toBeDefined();
    }
    for (const t of PROBE) expect(s.toolNames()).toContain(t);
  });

  it('full + allowSecrets exposes the secret exports, with the opt-in documented in the description', async () => {
    const s = createMcpServer({ client: client(), access: 'full', allowSecrets: true });
    const tools = ((await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as any).result.tools;
    for (const t of SECRET) {
      const d = tools.find((x: any) => x.name === t);
      expect(d, t).toBeDefined();
      expect(d.description).toMatch(/ABX_MCP_ALLOW_SECRETS/);
    }
    expect(tools.find((x: any) => x.name === 'check_proxies').description).toMatch(/full-access only/);
    // allowSecrets never widens a lower level
    for (const a of ['read', 'readwrite'] as const) for (const t of SECRET) expect(createMcpServer({ client: client(), access: a, allowSecrets: true }).toolNames()).not.toContain(t);
  });

  it('the default level exposes no tool whose output carries session secrets', async () => {
    const names = createMcpServer({ client: client() }).toolNames();
    expect(names.filter((n) => /cookie|local_storage|bundle|robot|workflow/.test(n) && !/^import_/.test(n))).toEqual([]);
  });
});

// ---------------------------------------------------------------- CLI (L11)
describe('CLI: secret handling', () => {
  afterEach(() => { vi.unstubAllGlobals(); calls.length = 0; });
  const exec = async (argv: string[], o: { env?: Record<string, string>; files?: Record<string, string>; stdin?: string } = {}) => {
    vi.stubGlobal('fetch', fakeFetch);
    const out: string[] = []; const err: string[] = [];
    const files = o.files ?? {};
    const code = await runCli(argv, {
      env: o.env ?? {},
      stdin: o.stdin !== undefined ? () => o.stdin! : undefined,
      fs: { readFile: (p) => { if (!(p in files)) throw new Error('nope'); return files[p]!; }, writeFile: () => { /* none */ } },
      out: { write: (s) => out.push(s), error: (s) => err.push(s) },
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('--key on argv warns on stderr but never echoes the secret; env / file / stdin do not warn', async () => {
    const a = await exec(['--key', KEY, 'status']);
    expect(a.code).toBe(0);
    expect(a.err).toMatch(/warning: --key .*process listings/);
    expect(a.err + a.out).not.toContain(KEY);
    for (const r of [
      await exec(['status'], { env: { ABX_API_KEY: KEY } }),
      await exec(['--key-file', 'k', 'status'], { files: { k: KEY + '\n' } }),
      await exec(['--key', '-', 'status'], { stdin: KEY + '\n' }),
      await exec(['--key-file', '-', 'status'], { stdin: KEY }),
    ]) { expect(r.code, r.err).toBe(0); expect(r.err).toBe(''); }
  });

  it('empty / missing secret sources are usage errors', async () => {
    expect((await exec(['--key-file', 'k', 'status'], { files: { k: '\n' } })).code).toBe(EXIT.USAGE);
    expect((await exec(['--key-file', 'missing', 'status'])).code).toBe(EXIT.USAGE);
    expect((await exec(['--key', '-', 'status'], { stdin: '' })).code).toBe(EXIT.USAGE);
    expect((await exec(['--key', KEY, '--key-file', 'k', 'status'], { files: { k: KEY } })).code).toBe(EXIT.USAGE);
  });

  it('every secret flag has a file/stdin form and warns when given on argv', async () => {
    const env = { ABX_API_KEY: KEY };
    const send = (c: string[]) => exec(c, { env, files: { o: 'old-pw\n', n: 'new-pw\n', pw: 'start-pw\n', u: 'https://prov.test/x\n' } });
    const o1 = await send(['profiles', 'password', 'p1', '--old-file', 'o', '--new-file', 'n']);
    expect(o1.code, o1.err).toBe(0); expect(o1.err).toBe('');
    const o2 = await send(['profiles', 'password', 'p1', '--old', 'old-pw', '--new', 'new-pw']);
    expect(o2.err).toMatch(/--old/); expect(o2.err).toMatch(/--new/);
    expect(o2.err + o2.out).not.toMatch(/old-pw|new-pw/);
    const s1 = await send(['start', 'p1', '--password-file', 'pw']);
    expect(s1.code, s1.err).toBe(0); expect(s1.err).toBe('');
    const s2 = await send(['start', 'p1', '--password', 'start-pw']);
    expect(s2.err).toMatch(/--password/); expect(s2.err + s2.out).not.toContain('start-pw');
    const r = await send(['rotations', 'add', '--profile', 'p1', '--change-url-file', 'u']);
    expect(r.code, r.err).toBe(0); expect(r.err).toBe('');
    // stdin carries the request body to the API, not to the terminal
    expect(calls.some((c) => c.startsWith('POST') && c.includes('/rotations'))).toBe(true);
    const t = await exec(['--token', 'x', 'status'], { env }); // unknown flags are not secrets-to-API, but the warning still applies to --token
    expect(t.err).toMatch(/--token/);
  });

  it('refuses a non-loopback --url (exit 2) unless --allow-remote, and nothing is sent', async () => {
    const env = { ABX_API_KEY: KEY };
    for (const u of ['http://example.com:50400', 'https://10.0.0.5', 'http://[2001:db8::1]:1', 'http://127.0.0.1.evil.test']) {
      const r = await exec(['--url', u, 'status'], { env });
      expect(r.code, u).toBe(EXIT.USAGE);
      expect(r.err).toMatch(/non-loopback/);
      expect(r.err).not.toContain(KEY);
    }
    expect(calls.length).toBe(0);
    expect((await exec(['--url', 'http://127.0.0.1:5', 'status'], { env })).code).toBe(0);
    expect((await exec(['--url', 'http://localhost:5', 'status'], { env })).code).toBe(0);
    expect((await exec(['--url', 'http://[::1]:5', 'status'], { env })).code).toBe(0);
    const remote = await exec(['--url', 'http://example.com:5', '--allow-remote', 'status'], { env });
    expect(remote.code).toBe(0);
    expect(remote.err).toMatch(/remote host example\.com.*plain http/);
    expect((await exec(['--url', 'file:///etc/passwd', 'status'], { env })).code).toBe(EXIT.USAGE);
  });

  it('help recommends env/file and documents the flags', async () => {
    const h = await exec(['help']);
    expect(h.out).toMatch(/--key-file/);
    expect(h.out).toMatch(/--allow-remote/);
    expect(h.out).toMatch(/visible in process listings/);
    expect(h.out).not.toMatch(/--key KEY/);
  });
});

describe('CLI: secret files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abx-sec-'));
  afterEach(() => { /* dir removed at the end */ });
  it('creates exclusively (wx), refuses to overwrite, honours overwrite, mode 0600 off Windows', () => {
    const f = join(dir, 'cookies.json');
    writeSecretFile(f, 'one', { platform: 'linux' });
    expect(readFileSync(f, 'utf8')).toBe('one');
    if (process.platform !== 'win32') expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(() => writeSecretFile(f, 'two', { platform: 'linux' })).toThrow(/Refusing to overwrite/);
    expect(readFileSync(f, 'utf8')).toBe('one');
    writeSecretFile(f, 'two', { platform: 'linux', overwrite: true });
    expect(readFileSync(f, 'utf8')).toBe('two');
  });
  it('warns on win32 about ACLs (icacls best effort, hostile user names are never passed on)', () => {
    const f = join(dir, 'b.abx');
    const warns: string[] = [];
    writeSecretFile(f, 'x', { platform: 'win32', user: 'bad&calc|name', warn: (s) => warns.push(s) });
    expect(existsSync(f)).toBe(true);
    expect(warns.join('\n')).toMatch(/modes are ignored on Windows/);
    expect(warns.join('\n')).toMatch(/could not restrict/);
  });
  it('the CLI export path refuses an existing --out file (default writer)', async () => {
    const f = join(dir, 'exists.json');
    writeFileSync(f, 'precious');
    vi.stubGlobal('fetch', (async () => new Response(JSON.stringify({ data: 'COOKIES', count: 1 }), { status: 200 })) as unknown as typeof fetch);
    const err: string[] = [];
    const code = await runCli(['cookies', 'export', 'p1', '--out', f], { env: { ABX_API_KEY: KEY }, out: { write: () => {}, error: (s) => err.push(s) } });
    vi.unstubAllGlobals();
    expect(code).toBe(EXIT.ERROR);
    expect(err.join('\n')).toMatch(/Refusing to overwrite/);
    expect(readFileSync(f, 'utf8')).toBe('precious');
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------- UI
describe('UI: static audit of js/** modules / index.html', () => {
  const root = join(__dirname, '..', 'src', 'ui', 'public');
  const js = uiJs();
  const html = readFileSync(join(root, 'index.html'), 'utf8');

  // Two tiny helpers legitimately call setAttribute('href'): the same-origin stylesheet loader (fixed '/css/<name>.css' path, name
  // validated by a strict regex) and the Blob download anchor (object URL created in-page, never a network or user-supplied URL).
  // They are excluded from the generic href/src sink rule and held to their own, stricter assertions below.
  const HELPERS = ['js/core/css.js', 'js/core/download.js'];
  const jsNoHelpers = uiJsFiles().filter((f) => !HELPERS.some((h) => f.endsWith(h))).map((f) => `// ==== ${f}\n${readUi(f)}`).join('\n');

  it('the two href helpers only ever set a fixed stylesheet path or an in-page object URL', () => {
    const css = readUi('js/core/css.js');
    expect(css).toMatch(/\^\[A-Za-z0-9_-\]\+/); // name is validated before use
    expect([...css.matchAll(/setAttribute\(\s*'href'\s*,\s*([^)]*)\)/g)].map((m) => m[1])).toEqual(["'/css/' + name + '.css'"]);
    const dl = readUi('js/core/download.js');
    expect(dl).toMatch(/URL\.createObjectURL\(/);
    expect([...dl.matchAll(/setAttribute\(\s*'href'\s*,\s*([^)]*)\)/g)].map((m) => m[1])).toEqual(['url']);
    expect(dl).not.toMatch(/\.href\s*=|window\.open|location/);
  });

  it('contains no HTML-injection or URL-assignment sinks', () => {
    for (const re of [/innerHTML/, /outerHTML/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new Function/, /srcdoc/, /createContextualFragment/, /DOMParser/, /\.href\s*=/, /\.src\s*=/, /window\.open/, /location\s*(\.href)?\s*=[^=]/, /setAttribute\(\s*['"](href|src|srcdoc|formaction|on\w+)['"]/i]) {
      expect(jsNoHelpers, String(re)).not.toMatch(re);
    }
    // generic el() helper: no caller may pass href/src/on* as a prop name except addEventListener-style onclick
    expect(js).not.toMatch(/el\([^)]*\{[^}]*\b(href|src|srcdoc|formaction)\s*:/);
    expect(html).not.toMatch(/\son\w+\s*=/i); // no inline handlers
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i); // no inline scripts
  });

  it('keeps the token out of the URL after load and out of storage other than sessionStorage', () => {
    expect(js).toMatch(/history\.replaceState\(null, '', location\.pathname\)/);
    expect(js).not.toMatch(/localStorage/);
    expect(js).not.toMatch(/\?token=|[?&]token=\$/);
    expect(js).toMatch(/location\.hash/);
  });

  it('logs out after 15 minutes idle and clears the stored token', () => {
    expect(js).toMatch(/IDLE_MS\s*=\s*15 \* 60 \* 1000/);
    expect(js).toMatch(/setTimeout\(\(\) => \{ logout\(\)/);
    expect(js).toMatch(/sessionStorage\.removeItem\(TOKEN_KEY\)/);
    for (const ev of ['pointerdown', 'keydown']) expect(js).toContain(`'${ev}'`);
  });

  it('wipes textareas / password fields / CDP url when any dialog closes (Esc included)', () => {
    expect(js).toMatch(/addEventListener\('close', \(\) => wipeDialog\(d\)\)/);
    expect(js).toMatch(/textarea, input\[type=password\], #cdp-url, #rot-url/);
    expect(js).toMatch(/dialog\[open\]/); // logout closes every open dialog
  });

  it('shows a visible warning banner for the stock engine, driven by GET /v1/status', () => {
    expect(html).toMatch(/id="engine-warn"[^>]*role="alert"[^>]*hidden/);
    expect(html).toMatch(/Stock engine in use/);
    expect(js).toMatch(/api\('GET', '\/status'\)/);
    expect(js).toMatch(/engine\.startsWith\('stock'\)|st\.engine\.startsWith\('stock'\)/);
  });
});
