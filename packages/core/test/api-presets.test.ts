import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import { PRESETS, describePresets, gpuMarketingName, DEFAULT_PRESET_ID } from '../src/fingerprint/presets.js';
import { ApiClient } from '../src/cli/client.js';
import { createMcpServer } from '../src/mcp/server.js';
import { runCli } from '../src/cli/cli.js';

const KEY = 'presets-test-key-0123456789abcdef';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const specs: LaunchSpec[] = [];
const adapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => { specs.push(s); return [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`]; },
};

let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, base: string;
let checks = 0;

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, json: text ? JSON.parse(text) : undefined };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-presets-'));
  store = new ProfileStore(dir, 'pw');
  launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({
    launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000,
    proxyCheck: { fetchIpInfo: async (p) => { checks++; if (p.host === '8.8.4.4') throw new Error(`boom ${p.password}`); return { ip: '203.0.113.9', country: 'DE', timezone: 'Europe/Berlin' }; } },
  });
  base = `http://127.0.0.1:${(await api.listen()).port}`;
});
afterAll(async () => {
  await launcher.stopAll(); await api.close(); store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /v1/presets', () => {
  it('requires auth, is GET only, and has the documented shape', async () => {
    expect((await fetch(`${base}/v1/presets`)).status).toBe(401);
    expect((await call('POST', '/v1/presets', {})).status).toBe(405);
    const r = await call('GET', '/v1/presets');
    expect(r.status).toBe(200);
    expect(Object.keys(r.json)).toEqual(['presets']);
    for (const p of r.json.presets) {
      expect(Object.keys(p).sort()).toEqual(['cores', 'default', 'dpr', 'family', 'gpu', 'id', 'label', 'laptop', 'memoryGb', 'os', 'screen'].sort());
      expect(['windows', 'macos', 'linux']).toContain(p.family);
      expect(p.os).toBe(p.family);
      expect(typeof p.label).toBe('string');
      expect(p.screen.width).toBeGreaterThan(0);
      expect(typeof p.laptop).toBe('boolean');
    }
    expect(r.json.presets).toHaveLength(Object.keys(PRESETS).length);
    expect(new Set(r.json.presets.map((p: any) => p.label)).size).toBe(r.json.presets.length);
  });
  it('exactly one default per family; the global default is a Windows 11 RTX 3060 preset', () => {
    const list = describePresets();
    for (const fam of ['windows', 'macos', 'linux']) expect(list.filter((p) => p.family === fam && p.default)).toHaveLength(1);
    const g = list.find((p) => p.id === DEFAULT_PRESET_ID)!;
    expect(g.default).toBe(true); expect(g.family).toBe('windows');
    expect(g.label).toBe('Windows 11 · NVIDIA RTX 3060');
    expect(g.gpu).toBe('NVIDIA GeForce RTX 3060');
  });
  it('marketing GPU names carry no ids, drivers or ANGLE details', () => {
    for (const p of describePresets()) {
      expect(p.gpu).not.toMatch(/ANGLE|0x|Direct3D|OpenGL|Mesa|\(R\)|\(TM\)|\/PCIe/);
      expect(p.label).not.toMatch(/GeForce/);
    }
    expect(gpuMarketingName(PRESETS.Linux_Intel_Mesa!.gpu.renderer)).toBe('Intel UHD Graphics 630');
    expect(describePresets().find((p) => p.id === 'MacOS_M2Pro_AppleGPU')!.gpu).toBe('Apple M2 Pro');
  });
  it('CLI `presets` and MCP `list_presets` return the same catalogue', async () => {
    const client = new ApiClient({ baseUrl: base, apiKey: KEY });
    const out: string[] = [];
    expect(await runCli(['presets', '--json'], { client, out: { write: (s) => out.push(s), error: () => undefined } })).toBe(0);
    expect(JSON.parse(out[0]!)).toEqual((await call('GET', '/v1/presets')).json.presets);
    const txt: string[] = [];
    await runCli(['presets'], { client, out: { write: (s) => txt.push(s), error: () => undefined } });
    expect(txt[0]).toContain(DEFAULT_PRESET_ID);
    const s = createMcpServer({ client, access: 'read' });
    expect(s.toolNames()).toContain('list_presets');
    const r: any = await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_presets', arguments: {} } });
    expect(JSON.parse(r.result.content[0].text)).toHaveLength(Object.keys(PRESETS).length);
  });
});

describe('profile creation from a preset', () => {
  it('{name, preset, color, proxy, notes, tags} works without seed/os', async () => {
    const r = await call('POST', '/v1/profiles', { name: 'p1', preset: 'MacOS_M2_AppleGPU', color: '#AABBCC', proxy: 'http://u:secret@8.8.8.8:3128', notes: 'n', tags: ['a'] });
    expect(r.status).toBe(201);
    expect(r.json.fingerprint.os).toBe('macos');
    expect(r.json.fingerprint.preset).toBe('MacOS_M2_AppleGPU');
    expect(Number.isInteger(r.json.fingerprint.seed)).toBe(true);
    expect(r.json.fingerprint.seed).toBeGreaterThanOrEqual(0);
    expect(r.json.fingerprint.seed).toBeLessThan(2 ** 31);
    expect(r.json.color).toBe('#aabbcc');
    expect(r.json.proxy.password).toBe('***');
    expect(r.json.tags).toEqual(['a']);
    const again = await call('POST', '/v1/profiles', { name: 'p2', preset: 'MacOS_M2_AppleGPU' });
    expect(again.json.fingerprint.seed).not.toBe(r.json.fingerprint.seed);
    const list = await call('GET', '/v1/profiles');
    expect(list.json.profiles.find((p: any) => p.id === r.json.id).color).toBe('#aabbcc');
  });
  it('fingerprint.preset without seed/os is filled in; explicit seed/os stay (backward compatible)', async () => {
    const a = await call('POST', '/v1/profiles', { name: 'a', fingerprint: { preset: 'Win10_Intel_UHD630' } });
    expect(a.status).toBe(201);
    expect(a.json.fingerprint).toMatchObject({ os: 'windows', preset: 'Win10_Intel_UHD630' });
    const b = await call('POST', '/v1/profiles', { name: 'b', fingerprint: { seed: 77, os: 'linux' } });
    expect(b.status).toBe(201);
    expect(b.json.fingerprint).toEqual({ seed: 77, os: 'linux' });
    expect(b.json.windowMode).toBeUndefined();
  });
  it('rejects unknown presets, a preset/os mismatch, and a missing fingerprint', async () => {
    expect((await call('POST', '/v1/profiles', { name: 'x', preset: 'Nope' })).status).toBe(400);
    expect((await call('POST', '/v1/profiles', { name: 'x', preset: 5 })).status).toBe(400);
    expect((await call('POST', '/v1/profiles', { name: 'x', fingerprint: { preset: 'MacOS_M1_AppleGPU', os: 'windows' } })).status).toBe(400);
    expect((await call('POST', '/v1/profiles', { name: 'x' })).status).toBe(400);
  });
});

describe('color and windowMode', () => {
  it('color is strict #rrggbb on create and PATCH; null clears', async () => {
    for (const bad of ['red', '#fff', '#12345g', '#1234567', 'aabbcc', 5, '#aabbcc ', '']) {
      expect((await call('POST', '/v1/profiles', { name: 'c', preset: DEFAULT_PRESET_ID, color: bad })).status).toBe(400);
    }
    const id = (await call('POST', '/v1/profiles', { name: 'c', preset: DEFAULT_PRESET_ID })).json.id;
    expect((await call('PATCH', `/v1/profiles/${id}`, { color: '#00FF7f' })).json.color).toBe('#00ff7f');
    expect((await call('PATCH', `/v1/profiles/${id}`, { color: 'nope' })).status).toBe(400);
    expect((await call('PATCH', `/v1/profiles/${id}`, { color: null })).json.color).toBeUndefined();
    // the colour is part of the encrypted record
    expect(store.get(id)?.color).toBeUndefined();
  });
  it('windowMode is natural|emulated (default natural = absent), null resets', async () => {
    expect((await call('POST', '/v1/profiles', { name: 'w', preset: DEFAULT_PRESET_ID, windowMode: 'fullscreen' })).status).toBe(400);
    const id = (await call('POST', '/v1/profiles', { name: 'w', preset: DEFAULT_PRESET_ID, windowMode: 'emulated' })).json.id;
    expect(store.get(id)?.windowMode).toBe('emulated');
    expect((await call('PATCH', `/v1/profiles/${id}`, { windowMode: 'natural' })).json.windowMode).toBe('natural');
    expect((await call('PATCH', `/v1/profiles/${id}`, { windowMode: 'x' })).status).toBe(400);
    expect((await call('PATCH', `/v1/profiles/${id}`, { windowMode: null })).json.windowMode).toBeUndefined();
  });
  it('proxyCheck / engine cannot be written through create or PATCH', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 'z', preset: DEFAULT_PRESET_ID, proxyCheck: { at: 1, ok: true } })).json.id;
    expect(store.get(id)?.proxyCheck).toBeUndefined();
    await call('PATCH', `/v1/profiles/${id}`, { proxyCheck: { at: 1, ok: true, country: 'XX' } });
    expect(store.get(id)?.proxyCheck).toBeUndefined();
  });
});

describe('POST /v1/profiles/:id/proxy-check', () => {
  it('checks the saved proxy with the stored password, persists a sanitized result, never returns the password', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 'pc', preset: DEFAULT_PRESET_ID, proxy: 'http://user:s3cr3t-pw@8.8.8.8:3128' })).json.id;
    const before = checks;
    const r = await call('POST', `/v1/profiles/${id}/proxy-check`, {});
    expect(r.status).toBe(200);
    expect(checks).toBe(before + 1);
    expect(r.json).toMatchObject({ ok: true, country: 'DE', exitIp: '203.0.113.9' });
    expect(typeof r.json.at).toBe('number'); expect(typeof r.json.latencyMs).toBe('number');
    expect(r.text).not.toContain('s3cr3t-pw');
    const got = await call('GET', `/v1/profiles/${id}`);
    expect(got.json.proxyCheck).toEqual(expect.objectContaining({ ok: true, country: 'DE', exitIp: '203.0.113.9' }));
    expect(got.text).not.toContain('s3cr3t-pw');
    expect(store.get(id)?.proxy?.password).toBe('s3cr3t-pw'); // the stored credential is untouched
    // changing the proxy drops the stale result
    const p = await call('PATCH', `/v1/profiles/${id}`, { proxy: 'http://8.8.8.8:3129' });
    expect(p.json.proxyCheck).toBeUndefined();
    // ... also when the proxy is replaced through another route (assign)
    await call('POST', `/v1/profiles/${id}/proxy-check`, {});
    expect(store.get(id)?.proxyCheck?.ok).toBe(true);
    const a = await call('POST', '/v1/proxies/assign', { profileIds: [id], proxies: ['http://8.8.8.8:3130'], mode: 'random' });
    expect(a.status).toBe(200);
    expect(store.get(id)?.proxy?.port).toBe(3130);
    expect(store.get(id)?.proxyCheck).toBeUndefined();
  });
  it('a failing check is stored as ok:false with a fixed error (no upstream text, no password)', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 'pf', preset: DEFAULT_PRESET_ID, proxy: 'http://user:hunter2@8.8.4.4:3128' })).json.id;
    const r = await call('POST', `/v1/profiles/${id}/proxy-check`, {});
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(false); expect(r.json.error).toBe('Proxy check failed');
    expect(r.text).not.toMatch(/hunter2|boom/);
    expect(store.get(id)?.proxyCheck?.ok).toBe(false);
  });
  it('is SSRF guarded (private/loopback proxy hosts are refused, nothing is probed), needs a proxy, a profile and POST', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 'pl', preset: DEFAULT_PRESET_ID, proxy: 'http://127.0.0.1:3128' })).json.id;
    const before = checks;
    const r = await call('POST', `/v1/profiles/${id}/proxy-check`, {});
    expect(r.json.ok).toBe(false); expect(r.json.error).toMatch(/not allowed/);
    expect(checks).toBe(before);
    const none = (await call('POST', '/v1/profiles', { name: 'np', preset: DEFAULT_PRESET_ID })).json.id;
    expect((await call('POST', `/v1/profiles/${none}/proxy-check`, {})).status).toBe(409);
    expect((await call('POST', '/v1/profiles/nope/proxy-check', {})).status).toBe(404);
    expect((await call('GET', `/v1/profiles/${id}/proxy-check`)).status).toBe(405);
    expect((await call('POST', `/v1/profiles/${id}/proxy-check`, { proxy: 'http://x:1' })).status).toBe(400);
  });
});

describe('status + start', () => {
  it('status reports runningProfiles; start returns windowMode and passes it to the adapter', async () => {
    const id = (await call('POST', '/v1/profiles', { name: 's', preset: DEFAULT_PRESET_ID })).json.id;
    expect((await call('GET', '/v1/status')).json.runningProfiles).toBe(0);
    const s = await call('POST', `/v1/profiles/${id}/start`, { headless: false });
    expect(s.status).toBe(200);
    expect(s.json.windowMode).toBe('natural');
    expect(specs.at(-1)).toMatchObject({ headless: false, windowMode: 'natural' });
    const st = await call('GET', '/v1/status');
    expect(st.json.runningProfiles).toBe(1); expect(st.json.running).toBe(1);
    expect((await call('GET', `/v1/profiles/${id}/state`)).json.windowMode).toBe('natural');
    await call('POST', `/v1/profiles/${id}/stop`, {});
    await call('PATCH', `/v1/profiles/${id}`, { windowMode: 'emulated' });
    expect((await call('POST', `/v1/profiles/${id}/start`, { headless: false })).json.windowMode).toBe('emulated');
    await call('POST', `/v1/profiles/${id}/stop`, {});
    // headless is always emulated, whatever the profile says
    await call('PATCH', `/v1/profiles/${id}`, { windowMode: 'natural' });
    const h = await call('POST', `/v1/profiles/${id}/start`, { headless: true });
    expect(h.json.windowMode).toBe('emulated');
    expect(specs.at(-1)).toMatchObject({ headless: true, windowMode: 'emulated' });
    await call('POST', `/v1/profiles/${id}/stop`, {});
  });
});
