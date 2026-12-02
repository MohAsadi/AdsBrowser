import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineManager, KNOWN_ISSUES, knownIssuesFor } from '../src/engine/registry.js';
import { PINNED_RELEASES as TS_PINS, DEFAULT_TAG as TS_DEFAULT } from '../src/engine/installer.js';
// @ts-expect-error plain .mjs helpers without type declarations
import * as lib from '../../../scripts/lib/engine-setup.mjs';
import { KEY, TestManager, closeStack, fakeBuild, mkStack, sha, type Stack } from './eng-support.js';

describe('registry discovery (fake engine trees, nothing is executed)', () => {
  let root: string, enginesDir: string;
  beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'abx-reg-')); enginesDir = join(root, 'engines'); mkdirSync(enginesDir); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('lists builds with version, chrome major, lock verification and known issues', async () => {
    fakeBuild(enginesDir, '148.0.7778.215', 'exe-148', true);
    fakeBuild(enginesDir, '150.0.7871.186', 'exe-150'); // no lock
    const m = new EngineManager({ dataDir: root, enginesDirs: [enginesDir], includeStock: false, env: {} });
    const l = await m.list();
    expect(l.map((e) => e.id)).toEqual(['fc-148.0.7778.215', 'fc-150.0.7871.186']);
    const [a, b] = l;
    expect(a).toMatchObject({ kind: 'fingerprint-chromium', version: '148.0.7778.215', chromeMajor: 148, hashStatus: 'verified', pinned: true, removable: true, source: 'installed', adapterId: 'fingerprint-chromium' });
    expect(a!.sha256).toBe(sha('exe-148'));
    expect(a!.knownIssues).toEqual([]);
    expect(a!.autoDisabled).toEqual([]);
    // the 150 build has no lock: reported as unverifiable (never "verified"), with the canvas-hang issue and the automatic workaround
    expect(b).toMatchObject({ chromeMajor: 150, hashStatus: 'no-lock', pinned: false });
    expect(b!.knownIssues.map((k) => k.id)).toEqual(['fc-150-canvas-hang']);
    expect(b!.autoDisabled).toEqual(['canvas']);
    expect(a!.capabilities.kind).toBe('patched');
    expect(a!.capabilities.notApplied).toContain('deviceMemory');
    expect(a!.capabilities.counts['engine-flag']).toBeGreaterThan(3);
  });

  it('ABX_ENGINE_KNOWN_ISSUES=0 turns the automatic workaround off', async () => {
    const m = new EngineManager({ dataDir: root, enginesDirs: [enginesDir], includeStock: false, env: { ABX_ENGINE_KNOWN_ISSUES: '0' } });
    const e = (await m.list()).find((x) => x.version === '150.0.7871.186')!;
    expect(e.autoDisabled).toEqual([]);
    expect(e.knownIssues).toHaveLength(1); // still reported
    const a: any = m.adapterFor(e);
    expect(a.buildLaunchArgs({ profileId: 'p', userDataDir: 'x', fingerprint: { seed: 1, os: 'windows' } }).join(' ')).not.toContain('--disable-spoofing');
  });

  it('the adapter of a build carries its OWN workaround (150 canvas off, 148 untouched)', async () => {
    const m = new EngineManager({ dataDir: root, enginesDirs: [enginesDir], includeStock: false, env: {} });
    const l = await m.list();
    const args = (id: string) => (m.adapterFor(l.find((e) => e.id === id)!) as any).buildLaunchArgs({ profileId: 'p', userDataDir: 'x', fingerprint: { seed: 1, os: 'windows' } }) as string[];
    expect(args('fc-150.0.7871.186')).toContain('--disable-spoofing=canvas');
    expect(args('fc-148.0.7778.215').some((a) => a.startsWith('--disable-spoofing'))).toBe(false);
  });

  it('knows exactly one issue, scoped to that version only', () => {
    expect(KNOWN_ISSUES.map((k) => k.id)).toEqual(['fc-150-canvas-hang']);
    expect(knownIssuesFor('fingerprint-chromium', '148.0.7778.215')).toEqual([]);
    expect(knownIssuesFor('stock-chrome', '150.0.7871.186')).toEqual([]);
  });

  it('ABX_ENGINE_PATH is de-duplicated against an installed build and otherwise becomes a custom entry', async () => {
    const dup = new EngineManager({ dataDir: root, enginesDirs: [enginesDir], includeStock: false, env: { ABX_ENGINE_PATH: join(enginesDir, 'fingerprint-chromium-148.0.7778.215', 'ungoogled-chromium_148.0.7778.215-1.1_windows_x64', 'chrome.exe') } });
    expect((await dup.list()).filter((e) => e.version === '148.0.7778.215')).toHaveLength(1);
    const other = join(root, 'elsewhere', 'chrome.exe'); mkdirSync(join(root, 'elsewhere')); writeFileSync(other, 'x');
    const custom = new EngineManager({ dataDir: root, enginesDirs: [enginesDir], includeStock: false, env: { ABX_ENGINE_PATH: other } });
    const l = await custom.list();
    const c = l.find((e) => e.source === 'env')!;
    expect(c).toMatchObject({ kind: 'fingerprint-chromium', removable: false, hashStatus: 'no-lock' });
    expect(c.id).toMatch(/^custom-[0-9a-f]{8}$/);
    // with ABX_ENGINE=stock the same path is a STOCK-adapter entry
    const stock = new EngineManager({ dataDir: root, enginesDirs: [enginesDir], includeStock: false, env: { ABX_ENGINE_PATH: other, ABX_ENGINE: 'stock' } });
    const s = (await stock.list()).find((e) => e.source === 'env')!;
    expect(s).toMatchObject({ kind: 'stock-chrome', adapterId: 'stock-chromium', hashStatus: 'not-applicable' });
  });

  it('the root engine-lock.json written by scripts/setup-engine.mjs belongs to the build it names', async () => {
    const r2 = mkdtempSync(join(root, 'rootlock-'));
    const { exe } = fakeBuild(r2, '147.0.1.2', 'exe-147');
    writeFileSync(join(r2, 'engine-lock.json'), JSON.stringify({ chromeExe: 'fingerprint-chromium-147.0.1.2/ungoogled-chromium_147.0.1.2-1.1_windows_x64/chrome.exe', chromeExeSha256: sha('exe-147'), pinned: false }));
    fakeBuild(r2, '146.0.1.2', 'exe-146'); // not named by the lock
    const m = new EngineManager({ dataDir: root, enginesDirs: [r2], includeStock: false, env: {} });
    const l = await m.list();
    expect(l.find((e) => e.version === '147.0.1.2')).toMatchObject({ hashStatus: 'verified', pinned: false });
    expect(l.find((e) => e.version === '146.0.1.2')).toMatchObject({ hashStatus: 'no-lock' });
    expect(exe).toBeTruthy();
  });

  it('verify re-hashes (bypassing the cache) and detects a changed executable; never executes it', async () => {
    const r3 = mkdtempSync(join(root, 'verify-'));
    const { exe } = fakeBuild(r3, '148.1.1.1', 'orig', true);
    const m = new EngineManager({ dataDir: root, enginesDirs: [r3], includeStock: false, env: {} });
    expect((await m.verify('fc-148.1.1.1'))!.status).toBe('verified');
    writeFileSync(exe, 'tampered');
    const v = (await m.verify('fc-148.1.1.1'))!;
    expect(v).toMatchObject({ status: 'mismatch', sha256: sha('tampered'), expected: sha('orig'), file: 'chrome.exe' });
    expect(await m.verify('nope')).toBeUndefined();
    expect((await m.get('fc-148.1.1.1'))!.hashStatus).toBe('mismatch');
  });

  it('default engine config: persisted in the data dir, validated at startup, falls back to env', async () => {
    const r4 = mkdtempSync(join(root, 'cfg-'));
    const eng = join(r4, 'e'); mkdirSync(eng);
    fakeBuild(eng, '148.2.2.2', 'a'); fakeBuild(eng, '149.2.2.2', 'b');
    const m = new EngineManager({ dataDir: r4, enginesDirs: [eng], includeStock: false, env: {} });
    const none = await m.startup();
    expect(none.source).toBe('env'); expect(none.stock).toBe(true); // no ABX_ENGINE_PATH: legacy default is the stock adapter
    m.setDefault('fc-149.2.2.2');
    expect(JSON.parse(readFileSync(join(r4, 'engine-config.json'), 'utf8')).defaultEngine).toBe('fc-149.2.2.2');
    const l1 = await m.list(); expect(l1.find((e) => e.id === 'fc-149.2.2.2')!.pendingDefault).toBe(true); // not effective until the next start
    const m2 = new EngineManager({ dataDir: r4, enginesDirs: [eng], includeStock: false, env: {} });
    const boot = await m2.startup();
    expect(boot).toMatchObject({ source: 'config', stock: false });
    expect(boot.entry!.id).toBe('fc-149.2.2.2'); expect(boot.adapter.id).toBe('fingerprint-chromium');
    expect((await m2.list()).find((e) => e.isDefault)!.id).toBe('fc-149.2.2.2');
    m.setDefault('fc-gone'); // a stale id falls back to the env behaviour
    expect((await new EngineManager({ dataDir: r4, enginesDirs: [eng], includeStock: false, env: {} }).startup()).source).toBe('env');
    m.setDefault(null);
    expect(m.readConfig().defaultEngine).toBeUndefined();
  });

  it('remove deletes only a plain fingerprint-chromium-* folder of an engines dir', async () => {
    const r5 = mkdtempSync(join(root, 'rm-'));
    const keep = fakeBuild(r5, '148.3.3.3', 'k'); const gone = fakeBuild(r5, '149.3.3.3', 'g');
    const m = new EngineManager({ dataDir: root, enginesDirs: [r5], includeStock: false, env: {} });
    expect(await m.remove('fc-149.3.3.3')).toEqual({ removed: 'fingerprint-chromium-149.3.3.3' });
    expect(existsSync(gone.dir)).toBe(false); expect(existsSync(keep.dir)).toBe(true);
    await expect(m.remove('fc-149.3.3.3')).rejects.toThrow(/No such engine/);
    // an ABX_ENGINE_PATH-only entry cannot be removed
    const lone = join(root, 'lone', 'chrome.exe'); mkdirSync(join(root, 'lone')); writeFileSync(lone, 'x');
    const m2 = new EngineManager({ dataDir: root, enginesDirs: [r5], includeStock: false, env: { ABX_ENGINE_PATH: lone } });
    await expect(m2.remove((await m2.list()).find((e) => e.source === 'env')!.id)).rejects.toThrow(/installed under an engines folder/);
    expect(existsSync(lone)).toBe(true);
  });

  it('a symlinked/junctioned build folder is not listed (so it can never be deleted through it)', async () => {
    const r6 = mkdtempSync(join(root, 'link-'));
    const real = mkdtempSync(join(root, 'real-')); fakeBuild(real, '148.4.4.4', 'x');
    try { symlinkSync(join(real, 'fingerprint-chromium-148.4.4.4'), join(r6, 'fingerprint-chromium-148.4.4.4'), 'junction'); }
    catch (e: any) { if (e?.code === 'EPERM') return; throw e; }
    const m = new EngineManager({ dataDir: root, enginesDirs: [r6], includeStock: false, env: {} });
    expect(await m.list()).toEqual([]);
  });
});

describe('pinned tables', () => {
  it('the TypeScript table equals scripts/lib/engine-setup.mjs (no drift between the CLI and the in-app installer)', () => {
    expect(TS_PINS).toEqual(lib.PINNED_RELEASES);
    expect(TS_DEFAULT).toBe(lib.DEFAULT_TAG);
  });
});

describe('GET /v1/engines and friends', () => {
  let s: Stack, enginesDir: string;
  beforeAll(async () => {
    s = await mkStack({ mgr: (dir, e) => new TestManager({ dataDir: dir, enginesDirs: [e], installDir: e, includeStock: false, env: {} }) });
    enginesDir = s.enginesDir;
    fakeBuild(enginesDir, '148.0.7778.215', 'exe-148', true);
    fakeBuild(enginesDir, '150.0.7871.186', 'exe-150');
  });
  afterAll(() => closeStack(s));

  it('requires auth and the right methods', async () => {
    expect((await fetch(`${s.base}/v1/engines`)).status).toBe(401);
    expect((await s.call('POST', '/v1/engines', {})).s).toBe(405);
    expect((await s.call('GET', '/v1/engines/verify')).s).toBe(405);
    expect((await s.call('GET', '/v1/engines/default')).s).toBe(405);
    expect((await s.call('POST', '/v1/engines/known-issues', {})).s).toBe(405);
    expect((await s.call('GET', '/v1/engines/install')).s).toBe(405);
    expect((await s.call('POST', '/v1/engines/install/status', {})).s).toBe(405);
    expect((await s.call('GET', '/v1/engines/assign')).s).toBe(405);
    expect((await s.call('GET', '/v1/engines/nope/extra')).s).toBe(404);
    expect(KEY.length).toBeGreaterThan(30);
  });

  it('lists the engines with verification state and capabilities', async () => {
    const r = await s.call('GET', '/v1/engines');
    expect(r.s).toBe(200);
    expect(r.j.engines.map((e: any) => [e.id, e.hashStatus])).toEqual([['fc-148.0.7778.215', 'verified'], ['fc-150.0.7871.186', 'no-lock']]);
    expect(r.j.engines[1].knownIssues[0].id).toBe('fc-150-canvas-hang');
    expect(r.j.engines[0]).toMatchObject({ runningProfiles: 0, profileCount: 0, removable: true });
    expect(r.j.installing).toBe(false);
    const nohash = await s.call('GET', '/v1/engines?hash=0');
    expect(nohash.j.engines[0].hashStatus).toBe('not-computed');
  });

  it('known-issues, verify and default', async () => {
    const k = await s.call('GET', '/v1/engines/known-issues');
    expect(k.j.issues).toHaveLength(1); expect(k.j.issues[0].versions).toEqual(['150.0.7871.186']);
    expect((await s.call('POST', '/v1/engines/verify', {})).s).toBe(400);
    expect((await s.call('POST', '/v1/engines/verify', { id: 'fc-0.0.0.0' })).s).toBe(404);
    const v = await s.call('POST', '/v1/engines/verify', { id: 'fc-148.0.7778.215' });
    expect(v.j).toMatchObject({ status: 'verified', sha256: sha('exe-148') });
    const v2 = await s.call('POST', '/v1/engines/verify', { id: 'fc-150.0.7871.186' });
    expect(v2.j.status).toBe('no-lock'); expect(v2.j.note).toMatch(/cannot be verified/);
    expect((await s.call('POST', '/v1/engines/default', { id: 'nope' })).s).toBe(404);
    expect((await s.call('POST', '/v1/engines/default', { id: '../x' })).s).toBe(400);
    const d = await s.call('POST', '/v1/engines/default', { id: 'fc-148.0.7778.215' });
    expect(d.j).toMatchObject({ ok: true, configuredDefault: 'fc-148.0.7778.215', appliesAt: 'next backend start' });
    expect((await s.call('GET', '/v1/engines')).j.configuredDefault).toBe('fc-148.0.7778.215');
    expect((await s.call('POST', '/v1/engines/default', { id: null })).j.configuredDefault).toBeNull();
  });

  it('refuses to remove an engine that is configured as default or pinned by profiles, then removes it', async () => {
    const x = fakeBuild(enginesDir, '147.9.9.9', 'exe-147', true);
    await s.call('POST', '/v1/engines/default', { id: 'fc-147.9.9.9' });
    expect((await s.call('DELETE', '/v1/engines/fc-147.9.9.9')).s).toBe(409);
    await s.call('POST', '/v1/engines/default', { id: null });
    const p = (await s.call('POST', '/v1/profiles', { name: 'pinned', preset: 'Win11_Nvidia_RTX3060' })).j;
    expect((await s.call('POST', `/v1/profiles/${p.id}/engine`, { engineId: 'fc-147.9.9.9' })).s).toBe(200);
    const blocked = await s.call('DELETE', '/v1/engines/fc-147.9.9.9');
    expect(blocked.s).toBe(409); expect(blocked.j.error).toMatch(/1 profile/);
    await s.call('POST', `/v1/profiles/${p.id}/engine`, { engineId: null });
    expect((await s.call('DELETE', '/v1/engines/fc-nope')).s).toBe(404);
    const ok = await s.call('DELETE', '/v1/engines/fc-147.9.9.9');
    expect(ok.s).toBe(200); expect(existsSync(x.dir)).toBe(false);
  });
});
