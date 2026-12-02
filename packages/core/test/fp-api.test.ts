import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'fp-api-test-key-0123456789abcdef';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const specs: LaunchSpec[] = [];
const generic: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => { specs.push(s); return [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`]; },
};

interface Stack { dir: string; store: ProfileStore; launcher: Launcher; api: ReturnType<typeof createApiServer>; base: string }
async function mk(adapter: EngineAdapter, spawnPrefixArgs?: string[]): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'abx-fpapi-'));
  const store = new ProfileStore(dir, 'pw');
  const launcher = new Launcher({ store, adapter, ...(spawnPrefixArgs ? { spawnPrefixArgs } : {}), gracefulMs: 500, startTimeoutMs: 15000 });
  const api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000 });
  return { dir, store, launcher, api, base: `http://127.0.0.1:${(await api.listen()).port}` };
}
const caller = (s: Stack) => async (method: string, path: string, body?: unknown, auth = true) => {
  const r = await fetch(s.base + path, { method, headers: { ...(auth ? { authorization: `Bearer ${KEY}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return { s: r.status, j: t ? JSON.parse(t) : undefined };
};
const close = async (s: Stack) => { await s.launcher.stopAll(); await s.api.close(); s.store.close(); rmSync(s.dir, { recursive: true, force: true }); };

describe('fingerprint API (patched engine adapter, no launch)', () => {
  let s: Stack; let call: ReturnType<typeof caller>; let id: string;
  beforeAll(async () => {
    s = await mk(new FingerprintChromiumAdapter('Z:\\nope\\chrome.exe'));
    call = caller(s);
    id = (await call('POST', '/v1/profiles', { name: 'fp', preset: 'Win11_Nvidia_RTX3060' })).j.id;
  });
  afterAll(() => close(s));

  it('requires auth and the right methods', async () => {
    expect((await call('GET', '/v1/fingerprint/capabilities', undefined, false)).s).toBe(401);
    expect((await call('GET', `/v1/profiles/${id}/fingerprint`, undefined, false)).s).toBe(401);
    expect((await call('POST', '/v1/fingerprint/capabilities', {})).s).toBe(405);
    expect((await call('DELETE', `/v1/profiles/${id}/fingerprint`)).s).toBe(405);
    expect((await call('GET', `/v1/profiles/${id}/fingerprint/reroll`)).s).toBe(405);
    expect((await call('GET', '/v1/profiles/nope/fingerprint')).s).toBe(404);
    expect((await call('GET', '/v1/fingerprint/capabilities?windowMode=x')).s).toBe(400);
  });

  it('GET capabilities describes the active engine', async () => {
    const r = await call('GET', '/v1/fingerprint/capabilities');
    expect(r.s).toBe(200);
    expect(r.j.engine).toBe('fingerprint-chromium'); expect(r.j.kind).toBe('patched');
    expect(r.j.params.deviceMemory.applied).toBe('not-applied'); expect(r.j.params.canvas.applied).toBe('engine-flag');
    expect(r.j.params.screen.applied).toBe('cdp');
  });

  it('GET effective view has sources and a coherence report', async () => {
    const r = await call('GET', `/v1/profiles/${id}/fingerprint`);
    expect(r.s).toBe(200);
    expect(r.j.coherence.ok).toBe(true); expect(r.j.overrides).toEqual({});
    const by = Object.fromEntries(r.j.effective.map((p: any) => [p.param, p]));
    expect(by.deviceMemory.source).toBe('not-applied'); expect(by.timezone.source).toBe('auto'); expect(by.canvas.source).toBe('engine');
  });

  it('PATCH stores validated overrides, merges, and clears with auto/null', async () => {
    let r = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { doNotTrack: { mode: 'on' }, timezone: { mode: 'custom', value: 'Europe/Berlin' } } });
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    expect(r.j.overrides).toEqual({ doNotTrack: { mode: 'on' }, timezone: { mode: 'custom', value: 'Europe/Berlin' } });
    r = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { timezone: { mode: 'auto' }, canvas: { mode: 'real' } } });
    expect(r.j.overrides).toEqual({ doNotTrack: { mode: 'on' }, canvas: { mode: 'real' } });
    r = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { doNotTrack: null, canvas: null } });
    expect(r.j.overrides).toEqual({});
    expect((await call('GET', `/v1/profiles/${id}`)).j.fingerprintOverrides).toBeUndefined();
  });

  it('PATCH rejects bad input with precise messages', async () => {
    const p = (b: unknown) => call('PATCH', `/v1/profiles/${id}/fingerprint`, b);
    expect((await p({ overrides: { timezone: { mode: 'custom', value: 'Nope/Zone' } } })).j.error).toMatch(/IANA/);
    expect((await p({ overrides: { zzz: {} } })).j.error).toMatch(/unknown fingerprint parameter/);
    expect((await p({ overrides: 5 })).s).toBe(400);
    expect((await p({ nonsense: 1 })).j.error).toMatch(/unknown field/);
    expect((await p({ preset: 'nope' })).j.error).toMatch(/preset/);
    expect((await p({ force: 'yes' })).s).toBe(400);
  });

  it('rejects incoherent combos with problems[] + hints, unless force', async () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
    const r = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { userAgent: { mode: 'custom', value: mac } } });
    expect(r.s).toBe(400);
    expect(r.j.problems[0]).toMatchObject({ param: 'userAgent' }); expect(r.j.problems[0].message).toMatch(/macos/i); expect(r.j.problems[0].hint).toBeTruthy();
    expect((await call('GET', `/v1/profiles/${id}`)).j.fingerprintOverrides).toBeUndefined(); // nothing stored
    const f = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { userAgent: { mode: 'custom', value: mac } }, force: true });
    expect(f.s).toBe(200); expect(f.j.overrides.force).toBe(true); expect(f.j.coherence.ok).toBe(false);
    const clear = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { userAgent: null } });
    expect(clear.s).toBe(200); expect(clear.j.overrides).toEqual({}); // force flag dropped when nothing needs it
  });

  it('refuses controls that this engine can never apply, unless forced (then they are reported not applied)', async () => {
    const r = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { deviceMemory: { mode: 'custom', value: 4 } } });
    expect(r.s).toBe(400); expect(r.j.error).toMatch(/Not applied by the fingerprint-chromium/); expect(r.j.notApplied[0].param).toBe('deviceMemory');
    const f = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { deviceMemory: { mode: 'custom', value: 4 } }, force: true });
    expect(f.s).toBe(200); expect(f.j.notApplied.map((n: any) => n.param)).toEqual(['deviceMemory']);
    expect(f.j.effective.find((e: any) => e.param === 'deviceMemory').source).toBe('not-applied');
    await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { deviceMemory: null } });
  });

  it('a custom screen in natural window mode is accepted but reported as not applied', async () => {
    const r = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { screen: { mode: 'custom', width: 1600, height: 900 } } });
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    expect(r.j.windowMode).toBe('natural'); expect(r.j.notApplied[0]).toMatchObject({ param: 'screen' }); expect(r.j.notApplied[0].reason).toMatch(/emulated/);
    await call('PATCH', `/v1/profiles/${id}`, { windowMode: 'emulated' });
    expect((await call('GET', `/v1/profiles/${id}/fingerprint`)).j.notApplied).toEqual([]);
    await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { screen: null } });
  });

  it('validate is a dry run; preset change re-checks coherence', async () => {
    const r = await call('POST', `/v1/profiles/${id}/fingerprint/validate`, { overrides: { hardwareConcurrency: { mode: 'custom', value: 6 } } });
    expect(r.j.ok).toBe(true); expect(r.j.applied).toEqual(['hardwareConcurrency']);
    expect((await call('GET', `/v1/profiles/${id}`)).j.fingerprintOverrides).toBeUndefined();
    const bad = await call('POST', `/v1/profiles/${id}/fingerprint/validate`, { overrides: { screen: { mode: 'custom', width: 1280, height: 800, dpr: 3.7 } }, preset: 'MacOS_M1_AppleGPU' });
    expect(bad.s).toBe(200); expect(bad.j.ok).toBe(true); // mac + DPR 3.7 is coherent (>= 2)
    const mix = await call('PATCH', `/v1/profiles/${id}/fingerprint`, { overrides: { userAgent: { mode: 'custom', value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36' } }, preset: 'MacOS_M1_AppleGPU' });
    expect(mix.s).toBe(400); expect(mix.j.problems[0].message).toMatch(/windows.*macos/i);
  });

  it('reroll: noise seed independent of the generation seed; preset; bad surfaces rejected', async () => {
    const before = (await call('GET', `/v1/profiles/${id}/fingerprint`)).j;
    const r = await call('POST', `/v1/profiles/${id}/fingerprint/reroll`, { surfaces: ['canvas'] });
    expect(r.s, JSON.stringify(r.j)).toBe(200);
    expect(typeof r.j.overrides.noiseSeed).toBe('number'); expect(r.j.seed).toBe(before.seed); expect(r.j.preset).toBe(before.preset);
    expect(r.j.note).toMatch(/ONE noise seed/);
    const hw = await call('POST', `/v1/profiles/${id}/fingerprint/reroll`, { surfaces: ['preset'] });
    expect(hw.j.os).toBe('windows'); expect(hw.j.coherence.ok).toBe(true);
    expect((await call('POST', `/v1/profiles/${id}/fingerprint/reroll`, { surfaces: ['bogus'] })).s).toBe(400);
    expect((await call('POST', `/v1/profiles/${id}/fingerprint/reroll`, { surfaces: [] })).s).toBe(400);
  });

  it('profile create/PATCH accept fingerprintOverrides through the normal profile routes (create modal path)', async () => {
    const c = await call('POST', '/v1/profiles', { name: 'x', preset: 'Win11_Nvidia_RTX3060', fingerprintOverrides: { doNotTrack: { mode: 'on' }, canvas: { mode: 'auto' } } });
    expect(c.s, JSON.stringify(c.j)).toBe(201); expect(c.j.fingerprintOverrides).toEqual({ doNotTrack: { mode: 'on' } });
    expect((await call('POST', '/v1/profiles', { name: 'x', preset: 'Win11_Nvidia_RTX3060', fingerprintOverrides: { doNotTrack: { mode: 'bad' } } })).s).toBe(400);
  });
});

describe('launcher reports applied / not-applied overrides (generic engine)', () => {
  let s: Stack; let call: ReturnType<typeof caller>;
  beforeAll(async () => { s = await mk(generic, [fake]); call = caller(s); });
  afterAll(() => close(s));
  it('a generic engine applies nothing: every override is listed as notApplied on the state route', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 'g', preset: 'Win11_Nvidia_RTX3060', fingerprintOverrides: { timezone: { mode: 'custom', value: 'Asia/Tokyo' }, doNotTrack: { mode: 'on' } } })).j.id;
    const st = await call('POST', `/v1/profiles/${id}/start`, {});
    expect(st.s, JSON.stringify(st.j)).toBe(200);
    const state = (await call('GET', `/v1/profiles/${id}/state`)).j;
    expect(state.appliedOverrides).toEqual([]);
    expect(state.notApplied.map((n: any) => n.param).sort()).toEqual(['doNotTrack', 'timezone']);
    const v = (await call('GET', `/v1/profiles/${id}/fingerprint`)).j;
    expect(v.running.notApplied.length).toBe(2);
    await call('POST', `/v1/profiles/${id}/stop`, {});
  });
  it('a stored UA override that the engine cannot apply is not fatal on a generic engine', async () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
    const id = (await call('POST', '/v1/profiles', { name: 'g2', preset: 'Win11_Nvidia_RTX3060' })).j.id;
    s.store.update(id, { fingerprintOverrides: { userAgent: { mode: 'custom', value: mac } } });
    // generic engine: the UA override is not applied, so it cannot make the launch incoherent
    expect((await call('POST', `/v1/profiles/${id}/start`, {})).s).toBe(200);
    await call('POST', `/v1/profiles/${id}/stop`, {});
  });
});

describe('launch coherence with applicable overrides (cdpEmulation engine, emulation off so the fake engine can run)', () => {
  const stockLike: EngineAdapter = { ...generic, id: 'fake-stock', capabilities: { cdpEmulation: true } };
  let s: Stack; let call: ReturnType<typeof caller>;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'abx-fpapi2-'));
    const store = new ProfileStore(dir, 'pw');
    const launcher = new Launcher({ store, adapter: stockLike, emulation: false, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
    const api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000 });
    s = { dir, store, launcher, api, base: `http://127.0.0.1:${(await api.listen()).port}` }; call = caller(s);
  });
  afterAll(() => close(s));
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
  it('refuses the launch for an incoherent applicable override, and downgrades it to a warning only when force-stored', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 'c', preset: 'Win11_Nvidia_RTX3060' })).j.id;
    s.store.update(id, { fingerprintOverrides: { userAgent: { mode: 'custom', value: mac } } });
    const r = await call('POST', `/v1/profiles/${id}/start`, {});
    expect(r.s).toBeGreaterThanOrEqual(400); expect(JSON.stringify(r.j)).toMatch(/Incoherent fingerprint/);
    s.store.update(id, { fingerprintOverrides: { userAgent: { mode: 'custom', value: mac }, force: true } });
    const ok = await call('POST', `/v1/profiles/${id}/start`, {});
    expect(ok.s, JSON.stringify(ok.j)).toBe(200);
    expect(ok.j.warnings.map((w: any) => w.code)).toContain('fingerprint_incoherent');
    const st = (await call('GET', `/v1/profiles/${id}/state`)).j;
    expect(st.appliedOverrides).toContain('userAgent');
    await call('POST', `/v1/profiles/${id}/stop`, {});
  });
  it('an applicable override is applied: prefs written for DNT/languages before the engine spawns', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 'p', preset: 'Win11_Nvidia_RTX3060', fingerprintOverrides: { doNotTrack: { mode: 'on' }, languages: { mode: 'custom', value: ['de-DE', 'de'] } } })).j.id;
    expect((await call('POST', `/v1/profiles/${id}/start`, {})).s).toBe(200);
    const { readChromePrefs } = await import('../src/engine/chromePrefs.js');
    expect(readChromePrefs(s.store.userDataDir(id))).toMatchObject({ enable_do_not_track: true, intl: { accept_languages: 'de-DE,de' } });
    await call('POST', `/v1/profiles/${id}/stop`, {});
  });
});
