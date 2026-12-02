import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { TestManager, closeStack, fakeBuild, mkStack, sha, type Stack } from './eng-support.js';

describe('per-profile engine: assignment, launcher resolution, pin/drift, side by side (fake engines)', () => {
  let s: Stack; let mgr: TestManager;
  let e148: ReturnType<typeof fakeBuild>, e150: ReturnType<typeof fakeBuild>;
  const mk = async (name: string) => (await s.call('POST', '/v1/profiles', { name, preset: 'Win11_Nvidia_RTX3060' })).j.id as string;
  beforeAll(async () => {
    s = await mkStack({ mgr: (dir, e) => (mgr = new TestManager({ dataDir: dir, enginesDirs: [e], installDir: e, includeStock: false, env: {} })) });
    e148 = fakeBuild(s.enginesDir, '148.0.7778.215', 'exe-148', true);
    e150 = fakeBuild(s.enginesDir, '150.0.7871.186', 'exe-150');
  });
  afterAll(() => closeStack(s));

  it('POST /profiles/:id/engine validates, pins and re-pins to the chosen engine (no false drift)', async () => {
    const id = await mk('assign');
    expect((await s.call('POST', `/v1/profiles/${id}/engine`, {})).s).toBe(400);
    expect((await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: 5 })).s).toBe(400);
    expect((await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: 'fc-nope' })).s).toBe(404);
    expect((await s.call('POST', '/v1/profiles/00000000-0000-0000-0000-000000000000/engine', { engineId: null })).s).toBe(404);
    const r = await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: 'fc-148.0.7778.215' });
    expect(r.s).toBe(200);
    expect(r.j).toMatchObject({ engineId: 'fc-148.0.7778.215', effectiveEngineId: 'fc-148.0.7778.215', missing: false, drift: null, version: '148.0.7778.215' });
    expect(r.j.pin).toMatchObject({ sha256: sha('exe-148'), engineRef: 'fc-148.0.7778.215', id: 'fingerprint-chromium' });
    expect(s.store.get(id)!.engineId).toBe('fc-148.0.7778.215');
    expect((await s.call('GET', `/v1/profiles/${id}/engine`)).j.engineId).toBe('fc-148.0.7778.215');
    // the generic PATCH cannot set it (the validator drops unknown keys; only the engine routes pin + re-pin together)
    await s.call('PATCH', `/v1/profiles/${id}`, { engineId: 'fc-150.0.7871.186' });
    expect(s.store.get(id)!.engineId).toBe('fc-148.0.7778.215');
    expect((await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: null })).j.engineId).toBeNull();
  });

  it('two profiles on different engines (and one on the default) run side by side; each used its own adapter', async () => {
    const a = await mk('A-148'), b = await mk('B-150'), c = await mk('C-default');
    await s.call('POST', `/v1/profiles/${a}/engine`, { engineId: 'fc-148.0.7778.215' });
    await s.call('POST', `/v1/profiles/${b}/engine`, { engineId: 'fc-150.0.7871.186' });
    const [ra, rb, rc] = await Promise.all([a, b, c].map((id) => s.call('POST', `/v1/profiles/${id}/start`, { headless: true })));
    expect([ra.s, rb.s, rc.s], JSON.stringify([ra.j, rb.j, rc.j])).toEqual([200, 200, 200]);
    const run = s.launcher.list();
    expect(run).toHaveLength(3);
    expect(run.find((r) => r.profileId === a)!.engineId).toBe('fc-148.0.7778.215');
    expect(run.find((r) => r.profileId === b)!.engineId).toBe('fc-150.0.7871.186');
    expect(run.find((r) => r.profileId === c)!.engineId).toBeUndefined(); // no registry default in this stack: plain default adapter
    expect(mgr.built.get('fc-148.0.7778.215')!.some((x) => x.profileId === a)).toBe(true);
    expect(mgr.built.get('fc-150.0.7871.186')!.some((x) => x.profileId === b)).toBe(true);
    expect(mgr.built.get('fc-148.0.7778.215')!.some((x) => x.profileId === b)).toBe(false);
    // distinct debugging ports, all alive
    expect(new Set(run.map((r) => r.port)).size).toBe(3);
    // the 150 start carries the known-issue warning; the 148 start does not; neither drifts
    expect(rb.j.warnings.map((w: any) => w.code)).toContain('engine_known_issue');
    expect((ra.j.warnings ?? []).map((w: any) => w.code)).not.toContain('engine_drift');
    // /v1/engines shows live usage
    const list = (await s.call('GET', '/v1/engines')).j.engines;
    expect(list.find((e: any) => e.id === 'fc-148.0.7778.215')).toMatchObject({ runningProfiles: 1, profileCount: 1 });
    // an engine in use cannot be removed
    const rm = await s.call('DELETE', '/v1/engines/fc-148.0.7778.215');
    expect(rm.s).toBe(409);
    // assigning while running is refused
    expect((await s.call('POST', `/v1/profiles/${a}/engine`, { engineId: null })).s).toBe(409);
    await s.launcher.stopAll();
    expect(existsSync(e148.dir)).toBe(true);
  }, 60000);

  it('bulk assign reports per profile (running / unknown ids fail individually)', async () => {
    const x = await mk('bulk-x'), y = await mk('bulk-y');
    const r = await s.call('POST', '/v1/engines/assign', { ids: [x, y, '00000000-0000-0000-0000-000000000000'], engineId: 'fc-150.0.7871.186' });
    expect(r.s).toBe(200);
    expect(r.j.results.map((q: any) => q.ok)).toEqual([true, true, false]);
    expect(s.store.get(x)!.engineId).toBe('fc-150.0.7871.186');
    expect((await s.call('POST', '/v1/engines/assign', { ids: [], engineId: null })).s).toBe(400);
    expect((await s.call('POST', '/v1/engines/assign', { ids: [x], engineId: 'bad id' })).s).toBe(400);
    const clear = await s.call('POST', '/v1/engines/assign', { ids: [x, y], engineId: null });
    expect(clear.j.results.every((q: any) => q.ok)).toBe(true);
    expect(s.store.get(x)!.engineId).toBeUndefined();
  });

  it('drift of the SAME engine is detected and re-pin clears it; strict mode refuses only real drift', async () => {
    const id = await mk('drift');
    await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: 'fc-148.0.7778.215' });
    process.env.ABX_ENGINE_STRICT = '1';
    try {
      expect((await s.call('POST', `/v1/profiles/${id}/start`, { headless: true })).s, 'a freshly assigned engine must not look like drift').toBe(200);
      await s.launcher.stop(id);
      writeFileSync(e148.exe, 'exe-148-patched'); // the binary changes on disk
      const d = await s.call('GET', `/v1/profiles/${id}/engine`);
      expect(d.j.drift).toMatchObject({ expected: sha('exe-148'), actual: sha('exe-148-patched') });
      const refused = await s.call('POST', `/v1/profiles/${id}/start`, { headless: true });
      expect(refused.s).toBe(409); expect(refused.j.error).toMatch(/Engine binary changed/);
      const rp = await s.call('POST', `/v1/profiles/${id}/engine/repin`, {});
      expect(rp.s).toBe(200); expect(rp.j.drift).toBeNull(); expect(rp.j.pin.sha256).toBe(sha('exe-148-patched'));
      expect((await s.call('POST', `/v1/profiles/${id}/start`, { headless: true })).s).toBe(200);
    } finally { delete process.env.ABX_ENGINE_STRICT; await s.launcher.stopAll(); writeFileSync(e148.exe, 'exe-148'); }
    expect((await s.call('GET', '/v1/profiles/' + id + '/engine/repin')).s).toBe(405);
  }, 60000);

  it('a pin taken for ANOTHER engine (profile created with an engineId in the store) is re-pinned once, not reported as drift', async () => {
    const p = s.store.create({ name: 'dup', tags: [], fingerprint: { seed: 5, os: 'windows', preset: 'Win11_Nvidia_RTX3060' }, engineId: 'fc-150.0.7871.186' });
    await new Promise((r) => setTimeout(r, 50));
    process.env.ABX_ENGINE_STRICT = '1';
    try {
      const r = await s.call('POST', `/v1/profiles/${p.id}/start`, { headless: true });
      expect(r.s, JSON.stringify(r.j)).toBe(200);
      expect((r.j.warnings ?? []).map((w: any) => w.code)).not.toContain('engine_drift');
      expect(s.store.get(p.id)!.engine).toMatchObject({ engineRef: 'fc-150.0.7871.186', sha256: sha('exe-150') });
    } finally { delete process.env.ABX_ENGINE_STRICT; await s.launcher.stopAll(); }
  }, 60000);

  it('a profile pinned to an engine that is gone fails with a clear message instead of using the default silently', async () => {
    const gone = fakeBuild(s.enginesDir, '149.5.5.5', 'exe-149', true);
    const id = await mk('gone');
    await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: 'fc-149.5.5.5' });
    await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: null });
    s.store.update(id, { engineId: 'fc-149.5.5.5' });
    expect((await s.call('DELETE', '/v1/engines/fc-149.5.5.5')).s).toBe(409); // pinned by a profile: refused
    expect(existsSync(gone.dir)).toBe(true);
    await mgr.remove('fc-149.5.5.5'); // operator removes it behind the API's back
    const r = await s.call('POST', `/v1/profiles/${id}/start`, { headless: true });
    expect(r.s).toBe(503); expect(r.j.error).toMatch(/not installed/);
    const info = await s.call('GET', `/v1/profiles/${id}/engine`);
    expect(info.j.missing).toBe(true);
  });
});

describe('remove guards key on the BINARY (ABX_ENGINE=stock + ABX_ENGINE_PATH inside an engines folder shares chrome.exe with a removable build)', () => {
  let s: Stack; let mgr: TestManager; let b: ReturnType<typeof fakeBuild>;
  beforeAll(async () => {
    s = await mkStack({ mgr: (dir, e) => {
      b = fakeBuild(e, '148.0.7778.215', 'exe-148', true);
      return (mgr = new TestManager({ dataDir: dir, enginesDirs: [e], installDir: e, includeStock: false, env: { ABX_ENGINE: 'stock', ABX_ENGINE_PATH: b.exe } }));
    } });
  });
  afterAll(() => closeStack(s));

  it('the shared binary shows up twice; neither the default nor a running profile on the other entry lets fc-148 be deleted', async () => {
    const boot = await mgr.startup();
    const list = (await s.call('GET', '/v1/engines')).j.engines;
    const custom = list.find((e: any) => e.source === 'env');
    expect(custom, JSON.stringify(list.map((e: any) => [e.id, e.source]))).toBeTruthy();
    expect(custom.path).toBe(list.find((e: any) => e.id === 'fc-148.0.7778.215').path);
    expect(boot.entry!.id).toBe(custom.id);
    // 1) the stock-adapter default entry owns the same chrome.exe
    const d = await s.call('DELETE', '/v1/engines/fc-148.0.7778.215');
    expect(d.s).toBe(409); expect(d.j.error).toMatch(/default engine/);
    expect(existsSync(b.dir)).toBe(true);
    // 2) a profile RUNNING on the other entry
    const id = (await s.call('POST', '/v1/profiles', { name: 'shared', preset: 'Win11_Nvidia_RTX3060' })).j.id;
    expect((await s.call('POST', `/v1/profiles/${id}/engine`, { engineId: custom.id })).s).toBe(200);
    expect((await s.call('POST', `/v1/profiles/${id}/start`, { headless: true })).s).toBe(200);
    const r = await s.call('DELETE', '/v1/engines/fc-148.0.7778.215');
    expect(r.s).toBe(409);
    expect(existsSync(b.dir)).toBe(true);
    await s.launcher.stop(id);
    // 3) a profile merely pinned to the other entry
    const p = await s.call('DELETE', '/v1/engines/fc-148.0.7778.215');
    expect(p.s).toBe(409);
  }, 60000);
});

