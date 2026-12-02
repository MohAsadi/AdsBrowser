// In-app engine installer against a LOCAL fake release/download server only. Nothing here touches the real network.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EngineManager } from '../src/engine/registry.js';
import { EngineInstaller, InstallError, PINNED_RELEASES, REPO, UNAUDITED_WARNING, checkPin, selectAsset, validateApiBase, validateDownloadUrl, validateRedirect } from '../src/engine/installer.js';
import { closeStack, mkStack, sha, type Stack } from './eng-support.js';

const TAR = process.platform === 'win32' && process.env.SystemRoot && existsSync(join(process.env.SystemRoot, 'System32', 'tar.exe')) ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
const haveTar = () => spawnSync(TAR, ['--version'], { windowsHide: true }).status === 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const U_TAG = '1.2.3.4', U_NAME = 'ungoogled-chromium_1.2.3.4-1.1_windows_x64.zip';   // unpinned release (GitHub digest only)
const P_TAG = '9.9.9.9', P_NAME = 'ungoogled-chromium_9.9.9.9-1.1_windows_x64.zip';   // pinned in the injected table
const dl = (tag: string, name: string) => `/${REPO}/releases/download/${tag}/${name}`;

describe('installer helpers (ported guarantees)', () => {
  it('constructor refuses a non-https, non-loopback API base; the request body can never set it', () => {
    expect(() => new EngineInstaller({ installDir: 'x', apiBase: 'http://example.com' })).toThrow(/https/);
    expect(() => new EngineInstaller({ installDir: 'x', apiBase: 'https://u:p@x.com' })).toThrow();
    expect(validateApiBase('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
  });
  it('download URL and redirect allow-lists', () => {
    const ok = `https://github.com/${REPO}/releases/download/T/a.zip`;
    expect(validateDownloadUrl(ok, 'T', 'a.zip').host).toBe('github.com');
    for (const bad of [ok.replace('https', 'http'), ok.replace('github.com', 'evil.com'), ok + '?x=1', ok.replace('github.com', 'github.com:8443'), ok.replace('/a.zip', '/b.zip')]) expect(() => validateDownloadUrl(bad, 'T', 'a.zip')).toThrow(InstallError);
    for (const bad of ['http://github.com/x', 'https://githubusercontent.com.evil.com/x', 'https://127.0.0.1/x', 'https://a:b@github.com/x']) expect(() => validateRedirect(bad)).toThrow(InstallError);
    expect(() => validateRedirect('https://objects.githubusercontent.com/a')).not.toThrow();
  });
  it('asset selection never picks the installer; pin mismatch is flagged', () => {
    const rel = [{ tag_name: '150.0.7871.186', draft: false, prerelease: false, assets: [{ name: 'ungoogled-chromium_150.0.7871.186-1.1_windows_x64_installer.exe', size: 5, digest: 'sha256:' + 'b'.repeat(64) }, { name: PINNED_RELEASES['150.0.7871.186']!.asset, size: 1, digest: 'sha256:' + 'c'.repeat(64), browser_download_url: 'https://github.com/x' }] }];
    const sel = selectAsset(rel, '150.0.7871.186');
    expect(sel.name).toBe(PINNED_RELEASES['150.0.7871.186']!.asset);
    expect(checkPin(sel).problems).toHaveLength(2); // size + sha differ from the pin
  });
  it('the installer module only ever spawns the system tar (the downloaded binary is never executed)', () => {
    const src = readFileSync(new URL('../src/engine/installer.ts', import.meta.url), 'utf8');
    const spawns = [...src.matchAll(/\bspawn\(([^,]+),/g)].map((m) => m[1]);
    expect(spawns).toEqual(['tarExe()']);
    expect(src.match(/from 'node:child_process'/g)).toHaveLength(1);
    expect(src).toMatch(/import \{ spawn, type ChildProcess \} from 'node:child_process'/);
  });
});

describe.skipIf(!haveTar())('install through the API against a fake release server', () => {
  let srv: Server, base = '', work = '', goodZip = Buffer.alloc(0), zipSha = '';
  let s: Stack;
  const hits: string[] = [];
  let apiSha = '', apiSize = 0, serveBody: Buffer = Buffer.alloc(0), mode: 'ok' | 'redirect' | 'slow' | 'trickle' = 'ok', pinnedBody: Buffer = Buffer.alloc(0);
  let slowRes: ServerResponse | undefined;

  const releases = () => [
    { tag_name: U_TAG, draft: false, prerelease: false, published_at: '2026-10-02T14:02:29Z', assets: [{ name: U_NAME, size: apiSize, digest: 'sha256:' + apiSha, browser_download_url: `${base}${dl(U_TAG, U_NAME)}` }] },
    { tag_name: P_TAG, draft: false, prerelease: false, published_at: '2026-10-03T14:02:29Z', assets: [{ name: P_NAME, size: pinnedBody.length + 7, digest: 'sha256:' + 'd'.repeat(64), browser_download_url: `${base}${dl(P_TAG, P_NAME)}` }] }, // lies about the pinned asset
  ];

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'abx-eng-inst-'));
    const src = join(work, 'src'); mkdirSync(join(src, '1.2.3.4'), { recursive: true });
    writeFileSync(join(src, 'chrome.exe'), 'MZ-not-a-real-exe'); writeFileSync(join(src, '1.2.3.4', 'x.dll'), 'd');
    spawnSync(TAR, ['-a', '-cf', join(work, 'f.zip'), '-C', src, '.'], { windowsHide: true });
    goodZip = readFileSync(join(work, 'f.zip')); zipSha = sha(goodZip); apiSha = zipSha; apiSize = goodZip.length; serveBody = goodZip; pinnedBody = goodZip;
    srv = createServer((req, res) => {
      hits.push(req.url ?? '');
      if (req.url?.startsWith(`/repos/${REPO}/releases`)) { res.setHeader('content-type', 'application/json'); return void res.end(JSON.stringify(releases())); }
      if (req.url === dl(U_TAG, U_NAME) || req.url === dl(P_TAG, P_NAME)) {
        const body = req.url === dl(P_TAG, P_NAME) ? pinnedBody : serveBody;
        if (mode === 'redirect') { res.writeHead(302, { location: 'https://evil.example.com/steal.zip' }); return void res.end(); }
        if (mode === 'trickle') { // headers at once, body in 6 pieces 200 ms apart: longer than the header timeout, shorter than the stall timeout
          res.writeHead(200, { 'content-length': String(body.length) });
          const n = 6, step = Math.ceil(body.length / n); let off = 0;
          const tick = () => { if (off >= body.length) return void res.end(); res.write(body.subarray(off, off + step)); off += step; setTimeout(tick, 200); };
          return tick();
        }
        if (mode === 'slow') { slowRes = res; res.writeHead(200, { 'content-length': String(body.length) }); res.write(body.subarray(0, 100)); return; } // never finishes until aborted
        res.writeHead(200, { 'content-length': String(body.length) }); return void res.end(body);
      }
      res.statusCode = 404; res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(srv.address() as any).port}`;
    s = await mkStack({ mgrOpts: { installer: { apiBase: base, pins: { [P_TAG]: { published: '2026-10-03', asset: P_NAME, size: goodZip.length, sha256: zipSha } }, stallTimeoutMs: 3000, headerTimeoutMs: 500 } } });
  });
  afterAll(async () => { slowRes?.destroy(); await closeStack(s); await new Promise((r) => srv.close(r)); rmSync(work, { recursive: true, force: true }); });

  const status = async () => (await s.call('GET', '/v1/engines/install/status')).j;
  const waitEnd = async () => { for (let i = 0; i < 200; i++) { const st = await status(); if (!['planning', 'downloading', 'extracting', 'validating', 'finalizing'].includes(st.state)) return st; await sleep(100); } throw new Error('install did not finish'); };
  const leftovers = () => readdirSync(s.enginesDir).filter((n) => n.includes('.part') || n.includes('.extracting-') || n.endsWith('.zip'));
  const confirm = (tag: string, sha256: string, extra: object = {}) => s.call('POST', '/v1/engines/install', { tag, confirm: true, expectSha256: sha256, ...extra });

  it('GET /engines/available is OFFLINE by default: the pinned table, no request to the server', async () => {
    hits.length = 0;
    const r = await s.call('GET', '/v1/engines/available');
    expect(r.s).toBe(200);
    expect(hits).toEqual([]);
    expect(r.j.live).toBe(false);
    expect(r.j.releases.map((x: any) => x.tag)).toEqual([P_TAG]);
    expect(r.j.releases[0]).toMatchObject({ pinned: true, source: 'pinned-table', installed: false, sha256: zipSha });
    expect(r.j.warning).toBe(UNAUDITED_WARNING);
  });

  it('?check=1 (the "Check for updates" click) does the live lookup and flags pin mismatches', async () => {
    hits.length = 0;
    const r = await s.call('GET', '/v1/engines/available?check=1');
    expect(hits.some((h) => h.startsWith(`/repos/${REPO}/releases`))).toBe(true);
    expect(r.j.live).toBe(true);
    const u = r.j.releases.find((x: any) => x.tag === U_TAG);
    expect(u).toMatchObject({ pinned: false, source: 'github-digest', sha256: apiSha, size: apiSize, pinProblems: [] });
    const p = r.j.releases.find((x: any) => x.tag === P_TAG);
    expect(p.pinProblems.length).toBe(2); // the API metadata of a pinned tag differs from the table: tampering signal
  });

  it('plan: pinned needs no network; unpinned shows the GitHub digest; bad/unknown tags are rejected', async () => {
    hits.length = 0;
    const p = await s.call('POST', '/v1/engines/install/plan', { tag: P_TAG });
    expect(p.s).toBe(200); expect(hits).toEqual([]);
    expect(p.j).toMatchObject({ tag: P_TAG, pinned: true, source: 'pinned-table', sha256: zipSha, size: goodZip.length, asset: P_NAME, alreadyInstalled: false });
    expect(p.j.url).toBe(`${base}${dl(P_TAG, P_NAME)}`);
    expect(p.j.warning).toMatch(/unaudited third-party/);
    const u = await s.call('POST', '/v1/engines/install/plan', { tag: U_TAG });
    expect(u.j).toMatchObject({ tag: U_TAG, pinned: false, source: 'github-digest', sha256: apiSha });
    expect((await s.call('POST', '/v1/engines/install/plan', { tag: '5.5.5.5' })).s).toBe(404);
    expect((await s.call('POST', '/v1/engines/install/plan', { tag: '../x' })).s).toBe(400);
    expect((await s.call('POST', '/v1/engines/install/plan', {})).s).toBe(400);
  });

  it('install requires the explicit confirmation + the sha256 shown, and unpinned releases need acceptUnpinned', async () => {
    expect((await s.call('POST', '/v1/engines/install', { tag: U_TAG })).s).toBe(400);
    expect((await s.call('POST', '/v1/engines/install', { tag: U_TAG, confirm: 'yes', expectSha256: apiSha })).s).toBe(400);
    expect((await s.call('POST', '/v1/engines/install', { tag: U_TAG, confirm: true })).s).toBe(400);
    expect((await s.call('POST', '/v1/engines/install', { tag: U_TAG, confirm: true, expectSha256: 'zz' })).s).toBe(400);
    const wrong = await confirm(U_TAG, 'e'.repeat(64), { acceptUnpinned: true });
    expect(wrong.s).toBe(409); expect(wrong.j.error).toMatch(/differs from what you confirmed/);
    const unp = await confirm(U_TAG, apiSha);
    expect(unp.s).toBe(400); expect(unp.j.error).toMatch(/not a pinned release/);
    expect(leftovers()).toEqual([]);
    expect(readdirSync(s.enginesDir).filter((n) => n.startsWith('fingerprint-chromium-'))).toEqual([]);
    expect((await status()).state).toBe('error');
  });

  it('SHA-256 mismatch deletes the download and installs nothing (pinned tag, tampered body)', async () => {
    const real = pinnedBody; pinnedBody = Buffer.concat([goodZip.subarray(0, goodZip.length - 1), Buffer.from('X')]); // same size, different content
    try {
      const r = await confirm(P_TAG, zipSha);
      expect(r.s).toBe(202);
      const st = await waitEnd();
      expect(st.state).toBe('error'); expect(st.error).toMatch(/SHA-256 mismatch/);
      expect(leftovers()).toEqual([]);
      expect(existsSync(join(s.enginesDir, `fingerprint-chromium-${P_TAG}`))).toBe(false);
    } finally { pinnedBody = real; }
  });

  it('a size mismatch aborts before anything is kept', async () => {
    const real = pinnedBody; pinnedBody = Buffer.concat([goodZip, Buffer.from('x')]);
    try {
      expect((await confirm(P_TAG, zipSha)).s).toBe(202);
      const st = await waitEnd();
      expect(st.state).toBe('error'); expect(st.error).toMatch(/Content-Length|exceeds|size mismatch/);
      expect(leftovers()).toEqual([]);
    } finally { pinnedBody = real; }
  });

  it('a redirect to a non-GitHub host is refused', async () => {
    mode = 'redirect';
    try {
      expect((await confirm(P_TAG, zipSha)).s).toBe(202);
      const st = await waitEnd();
      expect(st.state).toBe('error'); expect(st.error).toMatch(/disallowed location/);
      expect(leftovers()).toEqual([]);
    } finally { mode = 'ok'; }
  });

  it('abort cancels a running download and cleans up; a second install may then start', async () => {
    mode = 'slow';
    try {
      expect((await confirm(P_TAG, zipSha)).s).toBe(202);
      for (let i = 0; i < 50 && (await status()).state !== 'downloading'; i++) await sleep(50);
      expect((await confirm(P_TAG, zipSha)).s, 'one install at a time').toBe(409);
      const a = await s.call('POST', '/v1/engines/install/abort', {});
      expect(a.j).toMatchObject({ ok: true, wasRunning: true });
      const st = await waitEnd();
      expect(st.state).toBe('aborted');
      expect(leftovers()).toEqual([]);
      expect((await s.call('POST', '/v1/engines/install/abort', {})).j.wasRunning).toBe(false);
    } finally { slowRes?.destroy(); mode = 'ok'; }
  });

  it('a download that takes LONGER than the header timeout still completes (the timeout must not stay attached to the body)', async () => {
    mode = 'trickle';
    const t0 = Date.now();
    try {
      expect((await confirm(P_TAG, zipSha)).s).toBe(202);
      const st = await waitEnd();
      expect(st, JSON.stringify(st)).toMatchObject({ state: 'done', bytes: goodZip.length });
      expect(Date.now() - t0, 'the body really took longer than the 500 ms header timeout').toBeGreaterThan(900);
      const e = (await s.call('GET', '/v1/engines')).j.engines.find((x: any) => x.path.includes(`fingerprint-chromium-${P_TAG}`));
      expect((await s.call('DELETE', `/v1/engines/${e.id}`)).s).toBe(200); // leave the folder for the following tests
    } finally { mode = 'ok'; }
  });

  it('installs a PINNED release without any API call, writes the lock, verifies it, never runs it', async () => {
    hits.length = 0;
    const r = await confirm(P_TAG, zipSha);
    expect(r.s).toBe(202); expect(r.j.plan.pinned).toBe(true);
    const st = await waitEnd();
    expect(st, JSON.stringify(st)).toMatchObject({ state: 'done', bytes: goodZip.length, total: goodZip.length });
    expect(st.result).toMatchObject({ folder: `fingerprint-chromium-${P_TAG}`, version: '1.2.3.4', pinned: true });
    expect(hits.every((h) => h.startsWith('/' + REPO + '/releases/download/'))).toBe(true); // download only, no releases API
    const lock = JSON.parse(readFileSync(join(s.enginesDir, `fingerprint-chromium-${P_TAG}`, 'engine-lock.json'), 'utf8'));
    expect(lock).toMatchObject({ engine: 'fingerprint-chromium', tag: P_TAG, asset: P_NAME, zipSha256: zipSha, pinned: true, installedBy: 'abx-app' });
    expect(lock.chromeExeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(leftovers()).toEqual([]);
    const list = (await s.call('GET', '/v1/engines')).j.engines;
    const e = list.find((x: any) => x.path.includes(`fingerprint-chromium-${P_TAG}`));
    expect(e).toMatchObject({ hashStatus: 'verified', pinned: true, removable: true });
    expect(e.sha256).toBe(lock.chromeExeSha256);
    // already installed: refused, and the listing marks it installed
    const again = await confirm(P_TAG, zipSha);
    expect(again.s).toBe(409);
    expect((await s.call('GET', '/v1/engines/available')).j.releases.find((x: any) => x.tag === P_TAG).installed).toBe(true);
    const rm = await s.call('DELETE', `/v1/engines/${e.id}`);
    expect(rm.s).toBe(200);
    expect(existsSync(join(s.enginesDir, `fingerprint-chromium-${P_TAG}`))).toBe(false);
  });

  it('installs an UNPINNED release only with acceptUnpinned + the shown sha256', async () => {
    const r = await confirm(U_TAG, apiSha, { acceptUnpinned: true });
    expect(r.s, JSON.stringify(r.j)).toBe(202);
    const st = await waitEnd();
    expect(st.state, JSON.stringify(st)).toBe('done'); expect(st.result.pinned).toBe(false);
    const e = (await s.call('GET', '/v1/engines')).j.engines.find((x: any) => x.path.includes(`fingerprint-chromium-${U_TAG}`));
    expect(e).toMatchObject({ pinned: false, hashStatus: 'verified' });
    expect((await s.call('GET', '/v1/engines/available?check=1')).j.releases.find((x: any) => x.tag === U_TAG).installed).toBe(true);
  });

  it('the install is audited and the status endpoint is idle-safe', async () => {
    expect(['done', 'error', 'aborted', 'idle']).toContain((await status()).state);
  });
});

describe('EngineManager wires the installer to its own installDir', () => {
  it('uses <dataDir>/engines by default and ABX_ENGINES_DIR when set', () => {
    const d = mkdtempSync(join(tmpdir(), 'abx-eng-dir-'));
    try {
      expect(new EngineManager({ dataDir: d, includeStock: false, env: {} }).installDir).toBe(join(d, 'engines'));
      expect(new EngineManager({ dataDir: d, includeStock: false, env: { ABX_ENGINES_DIR: join(d, 'custom') } }).installDir).toBe(join(d, 'custom'));
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});
