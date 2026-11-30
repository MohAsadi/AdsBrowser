import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
// @ts-expect-error plain .mjs helpers without type declarations
import * as lib from '../../../scripts/lib/engine-setup.mjs';
import { findStockBrowser } from '../src/engine/stockChromium.js';

const SCRIPT = join(__dirname, '..', '..', '..', 'scripts', 'setup-engine.mjs');
const REAL = lib.PINNED_RELEASES[lib.DEFAULT_TAG];

const rel = (tag: string, assets: object[], extra: object = {}) => ({ tag_name: tag, draft: false, prerelease: false, published_at: '2026-10-02T14:02:29Z', assets, ...extra });
const asset = (name: string, size: number, sha: string) => ({ name, size, digest: `sha256:${sha}`, browser_download_url: `https://github.com/adryfish/fingerprint-chromium/releases/download/X/${name}` });
const realAsset = () => ({ ...asset(REAL.asset, REAL.size, REAL.sha256), browser_download_url: `https://github.com/${lib.REPO}/releases/download/${lib.DEFAULT_TAG}/${REAL.asset}` });
const fixture = () => [
  rel('151.0.1.1', [asset('ungoogled-chromium_151.0.1.1-1.1_windows_x64.zip', 10, 'a'.repeat(64))], { prerelease: true }),
  rel(lib.DEFAULT_TAG, [{ ...asset('ungoogled-chromium_150.0.7871.186-1.1_windows_x64_installer.exe', 5, 'b'.repeat(64)) }, asset('ungoogled-chromium_150.0.7871.186-1.1_linux_x64.tar.xz', 5, 'c'.repeat(64)), realAsset()]),
];

describe('asset selection / digest / pin', () => {
  it('parses digests', async () => {
    expect(lib.parseDigest('sha256:' + 'AB'.repeat(32))).toBe('ab'.repeat(32));
    for (const bad of ['sha1:' + 'a'.repeat(40), 'sha256:xyz', '', undefined, 'sha256:' + 'a'.repeat(63)]) expect(lib.parseDigest(bad)).toBeNull();
  });
  it('selects the windows x64 zip, never the installer', async () => {
    const s = lib.selectAsset(fixture(), lib.DEFAULT_TAG);
    expect(s).toMatchObject({ tag: lib.DEFAULT_TAG, name: REAL.asset, size: REAL.size, sha256: REAL.sha256 });
    expect(lib.checkPin(s)).toEqual({ pinned: true, problems: [] });
  });
  it('latest skips prereleases; unknown tags and missing assets fail', async () => {
    expect(lib.selectAsset(fixture(), 'latest').tag).toBe(lib.DEFAULT_TAG);
    expect(() => lib.selectAsset(fixture(), '9.9.9.9')).toThrow(/not found/);
    expect(() => lib.selectAsset([rel('1.2.3.4', [])], '1.2.3.4')).toThrow(/exactly one/);
    expect(() => lib.selectAsset([rel('1.2.3.4', [{ ...realAsset(), name: 'ungoogled-chromium_1.2.3.4-1.1_windows_x64.zip', digest: 'md5:abc' }])], '1.2.3.4')).toThrow(/digest/);
  });
  it('pin mismatch is detected for size, digest and name', async () => {
    const s = lib.selectAsset(fixture(), lib.DEFAULT_TAG);
    expect(lib.checkPin({ ...s, sha256: 'f'.repeat(64) }).problems).toHaveLength(1);
    expect(lib.checkPin({ ...s, size: s.size + 1 }).problems).toHaveLength(1);
    expect(lib.checkPin({ ...s, tag: '1.1.1.1' }).pinned).toBe(false);
  });
});

describe('URL allow-list', () => {
  const ok = `https://github.com/${lib.REPO}/releases/download/T/a.zip`;
  it('accepts only the exact github release path', async () => {
    expect(lib.validateDownloadUrl(ok, 'T', 'a.zip').host).toBe('github.com');
    for (const bad of [
      ok.replace('https', 'http'), ok.replace('github.com', 'evil.com'), ok.replace('github.com', 'github.com.evil.com'),
      ok.replace('https://', 'https://user:pw@'), ok.replace('github.com', 'github.com:8443'), ok + '?x=1', ok + '#f',
      `https://github.com/${lib.REPO}/releases/download/T/../T/a.zip`.replace('/../T', '/%2e%2e/T'),
      `https://github.com/other/repo/releases/download/T/a.zip`, `https://github.com/${lib.REPO}/releases/download/T/b.zip`,
      ok.replace('/a.zip', '\\a.zip'),
    ]) expect(() => lib.validateDownloadUrl(bad, 'T', 'a.zip')).toThrow(/not allowed|invalid|credentials/);
  });
  it('redirects only to github.com / *.githubusercontent.com over https', async () => {
    for (const good of ['https://github.com/x', 'https://objects.githubusercontent.com/a?b=c', 'https://release-assets.githubusercontent.com/z']) expect(() => lib.validateRedirect(good)).not.toThrow();
    for (const bad of ['http://github.com/x', 'https://githubusercontent.com.evil.com/x', 'https://evilgithubusercontent.com/x', 'https://.githubusercontent.com/x', 'https://a:b@github.com/x', 'https://127.0.0.1/x', 'https://github.com:444/x']) expect(() => lib.validateRedirect(bad)).toThrow();
  });
  it('api base: https, or http only on 127.0.0.1', async () => {
    expect(lib.validateApiBase('https://api.github.com/')).toBe('https://api.github.com');
    expect(lib.validateApiBase('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    for (const bad of ['http://api.github.com', 'http://localhost:1', 'ftp://x', 'https://u:p@x.com', 'nope']) expect(() => lib.validateApiBase(bad)).toThrow();
  });
});

describe('.env merge', () => {
  it('appends missing keys and preserves unrelated lines', async () => {
    const text = '# comment\nABX_PASSWORD=secret\n\nFOO=bar\n';
    const { text: out, conflicts } = lib.mergeEnv(text, { ABX_ENGINE: 'fingerprint-chromium', ABX_ENGINE_PATH: 'C:\\Program Files\\x\\chrome.exe' });
    expect(conflicts).toEqual([]);
    expect(out.startsWith(text)).toBe(true);
    expect(lib.parseEnv(out)).toMatchObject({ ABX_PASSWORD: 'secret', FOO: 'bar', ABX_ENGINE: 'fingerprint-chromium', ABX_ENGINE_PATH: 'C:\\Program Files\\x\\chrome.exe' });
  });
  it('does not override a differing value unless allowed; keeps CRLF', async () => {
    const text = 'ABX_ENGINE_PATH=D:\\old\\chrome.exe\r\nOTHER=1\r\n';
    const a = lib.mergeEnv(text, { ABX_ENGINE_PATH: 'E:\\new.exe' });
    expect(a.conflicts).toEqual(['ABX_ENGINE_PATH']);
    expect(a.text).toBe(text);
    const b = lib.mergeEnv(text, { ABX_ENGINE_PATH: 'E:\\new.exe' }, new Set(['ABX_ENGINE_PATH']));
    expect(b.text).toBe('ABX_ENGINE_PATH=E:\\new.exe\r\nOTHER=1\r\n');
    expect(lib.mergeEnv(text, { ABX_ENGINE_PATH: 'D:\\old\\chrome.exe' }).conflicts).toEqual([]);
  });
  it('parses quotes/comments; ignores commented keys', async () => {
    expect(lib.parseEnv('# ABX_X=1\nA="q v"\nB=\'s\'\nexport C=3\n')).toEqual({ A: 'q v', B: 's', C: '3' });
  });
});

describe('listener parsers', () => {
  const ns = `  Proto  Local Address          Foreign Address        State           PID
  TCP    127.0.0.1:9222         0.0.0.0:0              LISTENING       4242
  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4
  TCP    [::]:9223              [::]:0                 LISTENING       4243
  TCP    [::1]:9224             [::]:0                 LISTENING       4244
  TCP    127.0.0.1:9222         127.0.0.1:5555         ESTABLISHED     4242`;
  const ss = `State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process
LISTEN 0      4096       127.0.0.1:9222      0.0.0.0:*    users:(("chrome",pid=4242,fd=9))
LISTEN 0      4096         0.0.0.0:9223      0.0.0.0:*    users:(("chrome",pid=4243,fd=9))
LISTEN 0      4096            [::]:9225         [::]:*`;
  it('netstat', async () => {
    const l = lib.parseNetstat(ns);
    expect(l.map((x: any) => [x.host, x.port, x.pid])).toEqual([['127.0.0.1', 9222, 4242], ['0.0.0.0', 445, 4], ['::', 9223, 4243], ['::1', 9224, 4244]]);
    expect(lib.assessListeners(l, 9222, new Set([4242])).ok).toBe(true);
    expect(lib.assessListeners(l, 9223, new Set([4243])).reasons[0]).toMatch(/non-loopback/);
    expect(lib.assessListeners(l, 9224, new Set([4244])).ok).toBe(true);
    expect(lib.assessListeners(l, 9222, new Set([1])).reasons[0]).toMatch(/not our process tree/);
    expect(lib.assessListeners(l, 1234, new Set([1])).ok).toBe(false);
  });
  it('ss', async () => {
    const l = lib.parseSs(ss);
    expect(l.map((x: any) => [x.host, x.port, x.pid])).toEqual([['127.0.0.1', 9222, 4242], ['0.0.0.0', 9223, 4243], ['::', 9225, null]]);
    expect(lib.assessListeners(l, 9222, new Set([4242])).ok).toBe(true);
    expect(lib.assessListeners(l, 9223, new Set([4243])).ok).toBe(false);
    expect(lib.assessListeners(l, 9225, new Set([1])).ok).toBe(false);
  });
  it('version from dir', async () => {
    expect(lib.versionFromDir(['chrome.exe', '150.0.7871.186', 'Locales', '99.1.1.1', 'x.dll'])).toBe('150.0.7871.186');
    expect(lib.versionFromDir(['a'])).toBeNull();
  });
});

describe('tree validation', () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'abx-tree-')); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const fresh = () => { const d = mkdtempSync(join(root, 't-')); mkdirSync(join(d, 'sub', '1.2.3.4'), { recursive: true }); writeFileSync(join(d, 'sub', 'chrome.exe'), 'x'); writeFileSync(join(d, 'a.txt'), 'abc'); return d; };
  it('accepts a normal tree and finds chrome.exe', async () => {
    const r = lib.validateTree(fresh());
    expect(r.files).toBe(2);
    expect(r.chromeExe).toMatch(/sub[\\/]chrome\.exe$/);
  });
  it('enforces count and size caps', async () => {
    expect(() => lib.validateTree(fresh(), { maxFiles: 1 })).toThrow(/more than/);
    expect(() => lib.validateTree(fresh(), { maxBytes: 2 })).toThrow(/expands/);
  });
  it('rejects symlinks/junctions and names with a colon', async () => {
    const d = fresh();
    const outside = mkdtempSync(join(root, 'out-'));
    try { symlinkSync(outside, join(d, 'link'), 'junction'); expect(() => lib.validateTree(d)).toThrow(/symlink|escapes/); } catch (e: any) { if (e?.code === 'EPERM') return; throw e; }
  });
  it('rejects a colon name (alternate data stream style)', async () => {
    if (process.platform === 'win32') return; // cannot create such a file on NTFS via the normal API
    const d = fresh(); writeFileSync(join(d, 'a:b'), 'x');
    expect(() => lib.validateTree(d)).toThrow(/unsafe name/);
  });
});

// ---- CLI against a local fake releases/download server -----------------------------------------------------------------------
const TAR = process.platform === 'win32' && process.env.SystemRoot && existsSync(join(process.env.SystemRoot, 'System32', 'tar.exe')) ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
function haveTar() { return spawnSync(TAR, ['--version'], { windowsHide: true }).status === 0; }
// async: the fake API server lives in this process, so the child must not block the event loop
function run(args: string[], cwd: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((res) => {
    const c = spawn(process.execPath, [SCRIPT, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => c.kill(), 60000);
    c.on('close', (status) => { clearTimeout(t); res({ status, stdout, stderr }); });
  });
}

describe('CLI via local --api-base', () => {
  let srv: Server, base = '', work = '', goodZip = Buffer.alloc(0), zipSha = '';
  const TAG = '1.2.3.4', NAME = 'ungoogled-chromium_1.2.3.4-1.1_windows_x64.zip';
  let apiSize = 0, apiSha = '', serveBody: Buffer | null = null, pinnedLie = false;
  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'abx-setup-'));
    const src = join(work, 'src'); mkdirSync(join(src, '1.2.3.4'), { recursive: true });
    writeFileSync(join(src, 'chrome.exe'), 'MZ-not-a-real-exe'); writeFileSync(join(src, '1.2.3.4', 'x.dll'), 'd');
    if (haveTar()) { const r = spawnSync(TAR, ['-a', '-cf', join(work, 'f.zip'), '-C', src, '.'], { windowsHide: true }); if (r.status === 0) goodZip = readFileSync(join(work, 'f.zip')); }
    zipSha = createHash('sha256').update(goodZip).digest('hex'); apiSize = goodZip.length; apiSha = zipSha; serveBody = goodZip;
    srv = createServer((req, res) => {
      if (req.url?.startsWith('/repos/adryfish/fingerprint-chromium/releases')) {
        const a = pinnedLie
          ? { name: REAL.asset, size: REAL.size + 1, digest: 'sha256:' + REAL.sha256, browser_download_url: `${base}/adryfish/fingerprint-chromium/releases/download/${lib.DEFAULT_TAG}/${REAL.asset}` }
          : { name: NAME, size: apiSize, digest: 'sha256:' + apiSha, browser_download_url: `${base}/adryfish/fingerprint-chromium/releases/download/${TAG}/${NAME}` };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([rel(pinnedLie ? lib.DEFAULT_TAG : TAG, [a])]));
      } else if (req.url === `/adryfish/fingerprint-chromium/releases/download/${TAG}/${NAME}`) { res.end(serveBody); }
      else { res.statusCode = 404; res.end(); }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(srv.address() as any).port}`;
  });
  afterAll(async () => { await new Promise((r) => srv.close(r)); rmSync(work, { recursive: true, force: true }); });

  it('dry-run prints the plan and downloads nothing', async () => {
    const d = join(work, 'dry');
    const r = await run(['--dry-run', '--release', TAG, '--api-base', base, '--dir', d], work);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/NOT PINNED/);
    expect(r.stdout).toContain(NAME);
    expect(existsSync(d)).toBe(false);
  });
  it('aborts a pinned tag whose API metadata differs from the pin', async () => {
    pinnedLie = true;
    try { const r = await run(['--dry-run', '--api-base', base, '--dir', join(work, 'p')], work); expect(r.status).toBe(1); expect(r.stderr).toMatch(/does not match the embedded pin/); }
    finally { pinnedLie = false; }
  });
  it('refuses an unpinned release without --accept-unpinned or confirmation', async () => {
    expect((await run(['--release', TAG, '--api-base', base, '--dir', join(work, 'u')], work)).stderr).toMatch(/--accept-unpinned/);
    const r = await run(['--release', TAG, '--accept-unpinned', '--api-base', base, '--dir', join(work, 'u')], work);
    expect(r.status).toBe(1); expect(r.stderr).toMatch(/not confirmed/);
  });
  it('rejects non-https/non-loopback api base', async () => {
    expect((await run(['--dry-run', '--api-base', 'http://example.com'], work)).status).toBe(1);
  });
  it('deletes the download on a SHA-256 mismatch', async () => {
    const d = join(work, 'badsha'); apiSha = 'e'.repeat(64);
    try { const r = await run(['--release', TAG, '--accept-unpinned', '--yes', '--no-env', '--no-verify', '--api-base', base, '--dir', d], work); expect(r.status).toBe(1); expect(r.stderr).toMatch(/SHA-256 mismatch/); expect(readdirSync(d)).toEqual([]); }
    finally { apiSha = zipSha; }
  });
  it('aborts on a size mismatch (served body larger than API size)', async () => {
    const d = join(work, 'badsize'); serveBody = Buffer.concat([goodZip, Buffer.from('x')]);
    try { const r = await run(['--release', TAG, '--accept-unpinned', '--yes', '--no-env', '--no-verify', '--api-base', base, '--dir', d], work); expect(r.status).toBe(1); expect(r.stderr).toMatch(/Content-Length|exceeds|size mismatch/); expect(readdirSync(d)).toEqual([]); }
    finally { serveBody = goodZip; }
  });
  it.skipIf(!haveTar())('installs a verified zip: extracts, writes lock, keeps unrelated cwd untouched', async () => {
    const d = join(work, 'ok');
    const r = await run(['--release', TAG, '--accept-unpinned', '--yes', '--no-env', '--no-verify', '--api-base', base, '--dir', d], work);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    const lock = JSON.parse(readFileSync(join(d, 'engine-lock.json'), 'utf8'));
    expect(lock).toMatchObject({ engine: 'fingerprint-chromium', tag: TAG, asset: NAME, zipSha256: zipSha, pinned: false, version: '1.2.3.4' });
    expect(lock.chromeExeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(d, `fingerprint-chromium-${TAG}`, 'chrome.exe'))).toBe(true);
    expect(existsSync(join(d, NAME))).toBe(false); // zip removed
    expect(readdirSync(d).some((n) => n.includes('.extracting-') || n.endsWith('.part'))).toBe(false);
  });
  it('writes .env without clobbering (via --verify-less install in a temp cwd)', async () => {
    if (!haveTar()) return;
    const cwd = mkdtempSync(join(work, 'cwd-'));
    writeFileSync(join(cwd, '.env'), 'ABX_PASSWORD=keepme\nABX_ENGINE_PATH=D:\\other\\chrome.exe\n');
    const r = await run(['--release', TAG, '--accept-unpinned', '--yes', '--no-verify', '--api-base', base, '--dir', 'eng'], cwd);
    expect(r.status, r.stderr).toBe(0);
    const env = lib.parseEnv(readFileSync(join(cwd, '.env'), 'utf8'));
    expect(env.ABX_PASSWORD).toBe('keepme');
    expect(env.ABX_ENGINE).toBe('fingerprint-chromium');
    expect(env.ABX_ENGINE_PATH).toBe(join(cwd, 'eng', `fingerprint-chromium-${TAG}`, 'chrome.exe'));
  });
});

describe('--verify-only end to end', () => {
  const stock = findStockBrowser();
  it.skipIf(!stock)('launches stock Chrome/Edge, checks loopback listener and CDP', async () => {
    const r = await run(['--verify-only', '--path', stock as string], tmpdir());
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toMatch(/Launch verification OK/);
    expect(r.stdout).toMatch(/127\.0\.0\.1:\d+/);
    expect(r.stdout).toMatch(/user agent:/);
  }, 90000);
});
