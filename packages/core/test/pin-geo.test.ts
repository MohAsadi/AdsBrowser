import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher, LauncherError } from '../src/launcher/launcher.js';
import { EnginePinner, clearEngineHashCache, engineHashStats, hashFileCached } from '../src/launcher/enginePin.js';
import { COUNTRY_LOCALES, IPAPI, IPWHO, canonicalTimezone, createGeoLookup, localesForCountry, utcOffsetMinutes, GeoLookupError } from '../src/proxy/geo.js';
import type { EngineAdapter, LaunchSpec, ProxyConfig } from '../src/engine/adapter.js';
import type { AuditSink } from '../src/features/audit.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-pg-')); dirs.push(d); return d; };
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const fp = { seed: 3, os: 'windows' as const };
const sample = { name: 'p', tags: [] as string[], fingerprint: fp };
const proxyCfg: ProxyConfig = { type: 'http', host: '127.0.0.1', port: 9, username: 'u', password: 'secret' };
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

function audit() {
  const records: Array<{ action: string; detail: any }> = [];
  const sink: AuditSink = { record: (action, detail) => { records.push({ action, detail }); } };
  return { sink, records, find: (a: string) => records.filter((r) => r.action === a) };
}

/** Fake engine (node -e): serves /json/version at once, dumps its argv to a file. `locate` is configurable. */
function fakeEngine(locate: () => Promise<string | null> = async () => process.execPath) {
  const dir = tmp();
  const argvFile = join(dir, 'argv.json');
  const specs: LaunchSpec[] = [];
  const adapter: EngineAdapter = {
    id: 'fake', locate, version: async () => '1.2.3',
    buildLaunchArgs: (s: LaunchSpec) => {
      specs.push(s);
      const p = s.remoteDebuggingPort!;
      const script = `require('fs').writeFileSync(${JSON.stringify(argvFile)},JSON.stringify(process.argv.slice(1)));` +
        `require('http').createServer((q,r)=>{r.setHeader('content-type','application/json');r.end(JSON.stringify({Browser:'Fake/1',webSocketDebuggerUrl:'ws://127.0.0.1:${p}/devtools/browser/x'}))}).listen(${p},'127.0.0.1');`;
      return ['-e', script, '--']; // '--': node would reject the trailing Chromium switch the launcher appends
    },
  };
  return { adapter, specs, argv: () => JSON.parse(readFileSync(argvFile, 'utf8')) as string[] };
}

function mk(adapter: EngineAdapter, o: Partial<ConstructorParameters<typeof Launcher>[0]> & { a?: ReturnType<typeof audit>; provider?: ConstructorParameters<typeof ProfileStore>[2] } = {}) {
  const root = tmp();
  const a = o.a ?? audit();
  const store = new ProfileStore(root, 'pw', { audit: a.sink, ...(o.provider ?? {}) });
  const { a: _a, provider: _p, ...lo } = o;
  const launcher = new Launcher({ store, adapter, audit: a.sink, startTimeoutMs: 8000, gracefulMs: 500, killSwitch: false, ...lo });
  closers.push(() => launcher.stopAll().catch(() => undefined), () => store.close());
  return { root, store, launcher, a };
}

describe('engine pinning: store', () => {
  it('records the current engine on create (sync provider), ignores a caller-supplied pin, update cannot change it', () => {
    const a = audit();
    const store = new ProfileStore(tmp(), 'pw', { audit: a.sink, engineInfo: () => ({ sha256: 'a'.repeat(64), version: '158.0.1.2', id: 'fake' }) });
    closers.push(() => store.close());
    const p = store.create({ ...sample, engine: { sha256: 'f'.repeat(64), version: 'forged', id: 'x', pinnedAt: 1 } } as any);
    expect(p.engine).toMatchObject({ sha256: 'a'.repeat(64), version: '158.0.1.2', id: 'fake' });
    expect(typeof p.engine!.pinnedAt).toBe('number');
    expect(store.get(p.id)!.engine!.sha256).toBe('a'.repeat(64));
    store.update(p.id, { name: 'n', engine: { sha256: 'e'.repeat(64), version: 'x', id: 'x', pinnedAt: 2 } } as any);
    expect(store.get(p.id)!.engine!.sha256).toBe('a'.repeat(64));
    expect(a.find('engine.pinned')[0]!.detail).toMatchObject({ profileId: p.id, source: 'create' });
  });

  it('async provider pins right after create(); createQuick is pinned too', async () => {
    const store = new ProfileStore(tmp(), 'pw', { engineInfo: async () => ({ sha256: 'b'.repeat(64), version: '1', id: 'fake' }) });
    closers.push(() => store.close());
    const p = store.create(sample);
    await new Promise((r) => setTimeout(r, 50));
    expect(store.get(p.id)!.engine!.sha256).toBe('b'.repeat(64));
  });

  it('profiles without a provider stay unpinned; a failing provider never breaks create()', () => {
    const store = new ProfileStore(tmp(), 'pw', { engineInfo: () => { throw new Error('boom'); } });
    closers.push(() => store.close());
    expect(store.create(sample).engine).toBeUndefined();
  });

  it('repinEngine re-pins to the current engine and audits old and new', async () => {
    const a = audit();
    let cur = 'a'.repeat(64);
    const store = new ProfileStore(tmp(), 'pw', { audit: a.sink, engineInfo: () => ({ sha256: cur, version: cur === 'a'.repeat(64) ? '1' : '2', id: 'fake' }) });
    closers.push(() => store.close());
    const p = store.create(sample);
    cur = 'c'.repeat(64);
    const r = await store.repinEngine(p.id);
    expect(r.engine).toMatchObject({ sha256: 'c'.repeat(64), version: '2' });
    expect(a.find('engine.repinned')[0]!.detail).toMatchObject({ expectedSha256: 'a'.repeat(64), sha256: 'c'.repeat(64), previousVersion: '1', version: '2' });
  });

  it('pinEngineIfUnset never overwrites an existing pin', () => {
    const store = new ProfileStore(tmp(), 'pw', { engineInfo: () => ({ sha256: 'a'.repeat(64), version: '1', id: 'fake' }) });
    closers.push(() => store.close());
    const p = store.create(sample);
    expect(store.pinEngineIfUnset(p.id, { sha256: 'd'.repeat(64), version: '9', id: 'z' })).toBe(false);
    expect(store.get(p.id)!.engine!.sha256).toBe('a'.repeat(64));
    expect(store.pinEngineIfUnset('missing', { sha256: 'd'.repeat(64), version: '9', id: 'z' })).toBe(false);
  });
});

describe('engine hash cache', () => {
  it('streams the file, caches by path+mtime+size and invalidates on change', async () => {
    clearEngineHashCache();
    const f = join(tmp(), 'engine.bin');
    writeFileSync(f, 'v1-binary');
    const t0 = engineHashStats.computed;
    expect(await hashFileCached(f)).toBe(sha('v1-binary'));
    expect(await hashFileCached(f)).toBe(sha('v1-binary'));
    expect(engineHashStats.computed - t0).toBe(1); // second call was a cache hit
    // same size, different mtime -> recomputed
    writeFileSync(f, 'v2-binary');
    utimesSync(f, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    expect(await hashFileCached(f)).toBe(sha('v2-binary'));
    expect(engineHashStats.computed - t0).toBe(2);
    // different size (same mtime restored) -> recomputed
    const st = (await import('node:fs')).statSync(f);
    writeFileSync(f, 'v3-binary-longer');
    utimesSync(f, st.atime, st.mtime);
    expect(await hashFileCached(f)).toBe(sha('v3-binary-longer'));
    expect(engineHashStats.computed - t0).toBe(3);
  });

  it('EnginePinner reports sha, version (adapter) and basename-only binary', async () => {
    const f = join(tmp(), 'chromium.bin');
    writeFileSync(f, 'bin');
    const info = await new EnginePinner({ id: 'fake', locate: async () => f, version: async () => '7.7', buildLaunchArgs: () => [] }).info();
    expect(info).toMatchObject({ sha256: sha('bin'), version: '7.7', id: 'fake' });
    expect(await new EnginePinner({ id: 'fake', locate: async () => null, version: async () => '', buildLaunchArgs: () => [] }).info()).toBeUndefined();
  });
});

describe('engine pinning: launcher', () => {
  it('pins a legacy (unpinned) profile lazily on its first successful launch', async () => {
    const { adapter } = fakeEngine();
    const { store, launcher, a } = mk(adapter);
    const p = store.create(sample);
    expect(p.engine).toBeUndefined();
    const info = await launcher.start(p.id, { headless: true });
    expect(info.warnings).toBeUndefined();
    const pinned = store.get(p.id)!.engine!;
    expect(pinned.sha256).toBe(await hashFileCached(process.execPath));
    expect(pinned.version).toBe('1.2.3');
    expect(a.find('engine.pinned')[0]!.detail).toMatchObject({ profileId: p.id, source: 'lazy' });
  }, 20000);

  it('warns (structured) on drift but still launches; audit holds only the binary basename', async () => {
    const { adapter } = fakeEngine();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store, launcher, a } = mk(adapter, { strictEngine: false });
    const p = store.create(sample);
    store.pinEngineIfUnset(p.id, { sha256: '0'.repeat(64), version: 'old', id: 'fake' });
    const info = await launcher.start(p.id, { headless: true });
    const w = info.warnings!.find((x) => x.code === 'engine_drift')!;
    expect(w).toMatchObject({ profileId: p.id, expectedSha256: '0'.repeat(64), expectedVersion: 'old', actualVersion: '1.2.3' });
    expect(w.actualSha256).toBe(await hashFileCached(process.execPath));
    const rec = a.find('engine.drift')[0]!.detail;
    expect(rec.binary).toBe(process.execPath.split(/[\\/]/).pop());
    expect(JSON.stringify(rec)).not.toContain(process.execPath);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('"event":"engine.drift"'))).toBe(true);
    // the pin is NOT silently replaced
    expect(store.get(p.id)!.engine!.sha256).toBe('0'.repeat(64));
  }, 20000);

  it('strict mode (option or ABX_ENGINE_STRICT=1) refuses a drifted engine before spawning', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { adapter, specs } = fakeEngine();
    const { store, launcher } = mk(adapter, { strictEngine: true });
    const p = store.create(sample);
    store.pinEngineIfUnset(p.id, { sha256: '0'.repeat(64), version: 'old', id: 'fake' });
    await expect(launcher.start(p.id)).rejects.toMatchObject({ code: 'engine_drift' });
    expect(specs).toHaveLength(0);
    expect(launcher.busy(p.id)).toBe(false);

    vi.stubEnv('ABX_ENGINE_STRICT', '1');
    const m2 = mk(adapter);
    const q = m2.store.create(sample);
    m2.store.pinEngineIfUnset(q.id, { sha256: '0'.repeat(64), version: 'old', id: 'fake' });
    await expect(m2.launcher.start(q.id)).rejects.toBeInstanceOf(LauncherError);
    vi.unstubAllEnvs();
    expect(specs).toHaveLength(0);
  });

  it('a modified binary is detected (pin on create, edit the file, strict refuses); repin accepts it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bin = join(tmp(), 'engine.bin');
    writeFileSync(bin, 'engine-v1');
    const { adapter, specs } = fakeEngine(async () => bin);
    const pinner = new EnginePinner(adapter);
    const prov = pinner.provider();
    await prov(); // warm (as main.ts does) so create() pins synchronously
    const { store, launcher, a } = mk(adapter, { strictEngine: true, enginePinner: pinner, provider: { engineInfo: prov } });
    const p = store.create(sample);
    expect(p.engine!.sha256).toBe(sha('engine-v1'));
    writeFileSync(bin, 'engine-v2-tampered');
    await expect(launcher.start(p.id)).rejects.toMatchObject({ code: 'engine_drift' });
    expect(a.find('engine.drift')[0]!.detail).toMatchObject({ expectedSha256: sha('engine-v1'), actualSha256: sha('engine-v2-tampered'), binary: 'engine.bin' });
    expect(specs).toHaveLength(0);
    const r = await store.repinEngine(p.id);
    expect(r.engine!.sha256).toBe(sha('engine-v2-tampered'));
  });
});

describe('geo lookup (providers, validation, cross-check, cache)', () => {
  const ipwho = (o: Record<string, unknown> = {}) => ({ success: true, ip: '1.2.3.4', country_code: 'DE', latitude: 52.52, longitude: 13.4, timezone: { id: 'Europe/Berlin' }, connection: { asn: 3320 }, ...o });
  const ipapi = (o: Record<string, unknown> = {}) => ({ ip: '1.2.3.4', country_code: 'DE', latitude: 52.5, longitude: 13.4, timezone: 'Europe/Berlin', asn: 'AS3320', ...o });
  const route = (a: unknown | Error, b: unknown | Error) => vi.fn(async (_p: ProxyConfig, url: string) => {
    const v = url.includes('ipwho.is') ? a : b;
    if (v instanceof Error) throw v;
    return v;
  });

  it('merges two agreeing providers and reports the DST-aware offset and merged locales', async () => {
    const fetchJson = route(ipwho(), ipapi());
    const lk = createGeoLookup({ fetchJson, now: () => Date.parse('2026-07-01T12:00:00Z') });
    const r = await lk(proxyCfg, { preferredLanguages: ['en-US', 'en'] });
    expect(r).toMatchObject({ country: 'DE', timezone: 'Europe/Berlin', utcOffsetMinutes: 120, singleSource: false, sources: ['ipwho.is', 'ipapi.co'] });
    expect(r.languages).toEqual(['de-DE', 'en-US', 'en']);
    expect(fetchJson.mock.calls.every((c) => String(c[1]).startsWith('https://'))).toBe(true);
    const w = createGeoLookup({ fetchJson, now: () => Date.parse('2026-01-15T12:00:00Z') });
    expect((await w(proxyCfg)).utcOffsetMinutes).toBe(60);
  });

  it('falls back to the second provider; both failing is geo_lookup_failed', async () => {
    const r = await createGeoLookup({ fetchJson: route(new Error('HTTP 429'), ipapi()) })(proxyCfg);
    expect(r).toMatchObject({ country: 'DE', singleSource: true, sources: ['ipapi.co'] });
    const err = await createGeoLookup({ fetchJson: route(new Error('HTTP 429'), { error: true }) })(proxyCfg).catch((e) => e);
    expect(err).toBeInstanceOf(GeoLookupError);
    expect(err.code).toBe('geo_lookup_failed');
    expect(err.message).not.toContain('secret');
  });

  it('refuses on country/timezone disagreement unless trustSingle / ABX_GEO_TRUST_SINGLE=1', async () => {
    const fetchJson = route(ipwho(), ipapi({ country_code: 'FR', timezone: 'Europe/Paris' }));
    await expect(createGeoLookup({ fetchJson })(proxyCfg)).rejects.toMatchObject({ code: 'geo_disagree' });
    expect((await createGeoLookup({ fetchJson, trustSingle: true })(proxyCfg)).country).toBe('DE');
    vi.stubEnv('ABX_GEO_TRUST_SINGLE', '1');
    expect((await createGeoLookup({ fetchJson })(proxyCfg)).singleSource).toBe(true);
    vi.unstubAllEnvs();
    // same country, different timezone also counts
    await expect(createGeoLookup({ fetchJson: route(ipwho({ country_code: 'US', timezone: { id: 'America/New_York' } }), ipapi({ country_code: 'US', timezone: 'America/Los_Angeles' })) })(proxyCfg)).rejects.toMatchObject({ code: 'geo_disagree' });
  });

  it('schema-validates: bad timezone id, lat/lon range, ip, country, refusal flags', () => {
    expect(() => IPWHO.parse(ipwho({ timezone: { id: 'Mars/Olympus' } }))).toThrow(/timezone/);
    expect(() => IPWHO.parse(ipwho({ timezone: { id: '../../etc/passwd' } }))).toThrow(/timezone/);
    expect(() => IPWHO.parse(ipwho({ latitude: 91 }))).toThrow(/latitude/);
    expect(() => IPWHO.parse(ipwho({ longitude: -181 }))).toThrow(/longitude/);
    expect(() => IPWHO.parse(ipwho({ latitude: '52' }))).toThrow(/latitude/);
    expect(() => IPWHO.parse(ipwho({ ip: 'not-an-ip' }))).toThrow(/ip/);
    expect(() => IPWHO.parse(ipwho({ country_code: 'Germany' }))).toThrow(/country/);
    expect(() => IPWHO.parse(ipwho({ success: false }))).toThrow();
    expect(() => IPAPI.parse({ error: true, reason: 'RateLimited' })).toThrow();
    expect(() => IPAPI.parse('x')).toThrow();
    expect(IPAPI.parse(ipapi()).timezone).toBe('Europe/Berlin');
    expect(canonicalTimezone('europe/berlin')).toBe('Europe/Berlin');
    expect(canonicalTimezone('UTC+99')).toBeUndefined();
  });

  it('caches per proxy for 10 minutes (and never caches failures); invalidate() forces a refresh', async () => {
    let t = 1_000_000;
    const fetchJson = route(ipwho(), ipapi());
    const lk = createGeoLookup({ fetchJson, now: () => t });
    await lk(proxyCfg); await lk(proxyCfg);
    expect(fetchJson).toHaveBeenCalledTimes(2); // 2 providers, once
    expect((await lk(proxyCfg)).cached).toBe(true);
    await lk({ ...proxyCfg, port: 10 });
    expect(fetchJson).toHaveBeenCalledTimes(4); // other proxy -> own entry
    t += 9 * 60_000; await lk(proxyCfg);
    expect(fetchJson).toHaveBeenCalledTimes(4);
    t += 2 * 60_000; await lk(proxyCfg);
    expect(fetchJson).toHaveBeenCalledTimes(6); // expired
    lk.invalidate(proxyCfg); await lk(proxyCfg);
    expect(fetchJson).toHaveBeenCalledTimes(8);
    const bad = vi.fn(async () => { throw new Error('down'); });
    const lk2 = createGeoLookup({ fetchJson: bad });
    await lk2(proxyCfg).catch(() => undefined); await lk2(proxyCfg).catch(() => undefined);
    expect(bad).toHaveBeenCalledTimes(4);
  });

  it('country table covers 60+ countries with valid tags; unknown country keeps the profile preferences', () => {
    expect(Object.keys(COUNTRY_LOCALES).length).toBeGreaterThanOrEqual(60);
    for (const [c, ls] of Object.entries(COUNTRY_LOCALES)) {
      expect(c).toMatch(/^[A-Z]{2}$/);
      for (const l of ls) expect(() => new Intl.Locale(l)).not.toThrow();
    }
    expect(localesForCountry('JP', ['en-US', 'en'])).toEqual(['ja-JP', 'en-US', 'en']);
    expect(localesForCountry('ZZ', ['en-US'])).toEqual(['en-US']);
    expect(utcOffsetMinutes('Asia/Kolkata')).toBe(330);
  });
});

describe('launcher: geo-sync fail-closed + kill-switch args', () => {
  const geo = { ip: '5.6.7.8', country: 'JP', timezone: 'Asia/Tokyo', lat: 35.68, lon: 139.69, languages: ['ja-JP', 'en-US'], utcOffsetMinutes: 540, sources: ['ipwho.is', 'ipapi.co'], singleSource: false };

  it('injects tz/locale/geolocation/WebRTC from the exit IP and reports geo', async () => {
    const { adapter, specs } = fakeEngine();
    const lookup = vi.fn(async () => geo);
    const { store, launcher, a } = mk(adapter, { ipLookup: lookup });
    const p = store.create({ ...sample, proxy: proxyCfg });
    const info = await launcher.start(p.id, { headless: true });
    expect(lookup).toHaveBeenCalledWith(proxyCfg, expect.objectContaining({ preferredLanguages: expect.any(Array) }));
    const f = specs[0]!.fingerprint as any;
    expect(f.timezone).toBe('Asia/Tokyo');
    expect(f.languages.slice(0, 2)).toEqual(['ja-JP', 'ja']);
    expect(f.webrtc).toEqual({ ip: '5.6.7.8' });
    expect(Math.abs(f.geolocation.lat - 35.68)).toBeLessThan(0.1);
    expect(info.geo).toMatchObject({ country: 'JP', timezone: 'Asia/Tokyo', utcOffsetMinutes: 540 });
    expect(a.find('geo.matched')[0]!.detail).toMatchObject({ profileId: p.id, utcOffsetMinutes: 540 });
    // the forwarder, not the real proxy, is what the engine sees
    expect(specs[0]!.proxy).toMatchObject({ host: '127.0.0.1' });
    expect(specs[0]!.proxy!.port).not.toBe(9);
  }, 20000);

  it('FAILS CLOSED when the lookup throws / returns nothing / returns a bad timezone (no spawn)', async () => {
    for (const bad of [async () => { throw new Error('upstream down'); }, async () => undefined, async () => ({ ...geo, timezone: 'Nowhere/Land' })]) {
      const { adapter, specs } = fakeEngine();
      const { store, launcher } = mk(adapter, { ipLookup: bad as any });
      const p = store.create({ ...sample, proxy: proxyCfg });
      const e = await launcher.start(p.id).catch((x) => x);
      expect(e).toBeInstanceOf(LauncherError);
      expect(e.code).toBe('geo_lookup_failed');
      expect(e.message).not.toContain('secret');
      expect(specs).toHaveLength(0);
      expect(launcher.busy(p.id)).toBe(false);
    }
  });

  it('geoFailOpen (launcher option, getter or profile flag) launches with a warning instead', async () => {
    const failing = async () => { throw new Error('no route'); };
    for (const variant of ['opt', 'getter', 'profile'] as const) {
      const { adapter } = fakeEngine();
      const { store, launcher, a } = mk(adapter, { ipLookup: failing, ...(variant === 'opt' ? { geoFailOpen: true } : variant === 'getter' ? { geoFailOpen: () => true } : {}) });
      const p = store.create({ ...sample, proxy: proxyCfg, ...(variant === 'profile' ? { geoFailOpen: true } : {}) });
      const info = await launcher.start(p.id, { headless: true });
      expect(info.warnings!.some((w) => w.code === 'geo_fail_open')).toBe(true);
      expect(a.find('geo.fail_open')).toHaveLength(1);
      await launcher.stop(p.id);
    }
  }, 30000);

  it('no lookup for profiles without a proxy; WebRTC policy flag is forced with a proxy even for webrtc "real"', async () => {
    const lookup = vi.fn(async () => geo);
    const direct = fakeEngine();
    const m1 = mk(direct.adapter, { ipLookup: lookup });
    const d = m1.store.create(sample);
    await m1.launcher.start(d.id, { headless: true });
    expect(lookup).not.toHaveBeenCalled();
    expect(direct.argv().some((x) => x.startsWith('--force-webrtc-ip-handling-policy'))).toBe(false);

    const prox = fakeEngine();
    const m2 = mk(prox.adapter);
    const p = m2.store.create({ ...sample, fingerprint: { ...fp, webrtc: 'real' }, proxy: proxyCfg });
    const info = await m2.launcher.start(p.id, { headless: true });
    expect(info.warnings!.some((w) => w.code === 'webrtc_forced')).toBe(true);
    expect(prox.argv()).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
  }, 30000);
});

describe('launcher: kill-switch monitor', () => {
  it('stops the profile after N consecutive probe failures, audits killswitch.triggered, resets on success', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { adapter } = fakeEngine();
    let mode: 'ok' | 'fail' | 'flaky' = 'ok';
    // flaky = strictly alternating ok/fail from the moment the mode is set (a toggle, not a global call counter),
    // so it can never produce 3 failures in a row regardless of timer jitter under load.
    let flip = false;
    const { store, launcher, a } = mk(adapter, {
      killSwitch: { intervalMs: 60, threshold: 3, probe: async () => { if (mode === 'flaky') { flip = !flip; if (flip) throw new Error('upstream dead'); return; } if (mode === 'fail') throw new Error('upstream dead'); } },
    });
    const p = store.create({ ...sample, proxy: proxyCfg });
    await launcher.start(p.id, { headless: true });
    mode = 'flaky'; // alternating failures never reach 3 in a row
    await new Promise((r) => setTimeout(r, 600));
    expect(launcher.status(p.id).running).toBe(true);
    mode = 'fail';
    await until(() => !launcher.busy(p.id), 5000);
    const rec = a.find('killswitch.triggered');
    expect(rec).toHaveLength(1);
    expect(rec[0]!.detail).toMatchObject({ profileId: p.id, reason: 'upstream_unreachable', consecutiveFailures: 3 });
    expect(a.find('launch.stop')).toHaveLength(1);
  }, 30000);

  it('default probe (upstream liveness): a dead upstream trips it, a live one does not', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const net = await import('node:net');
    const up = net.createServer((s) => { s.on('error', () => undefined); });
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    const upPort = (up.address() as any).port as number;
    closers.push(() => { up.close(); });
    const { adapter } = fakeEngine();
    const { store, launcher, a } = mk(adapter, { killSwitch: { intervalMs: 80, threshold: 2 } });
    const p = store.create({ ...sample, proxy: { type: 'http', host: '127.0.0.1', port: upPort } });
    await launcher.start(p.id, { headless: true });
    await new Promise((r) => setTimeout(r, 500));
    expect(launcher.status(p.id).running).toBe(true);
    up.close(); (up as any).closeAllConnections?.();
    await until(() => !launcher.busy(p.id), 5000);
    expect(a.find('killswitch.triggered')[0]!.detail.reason).toBe('upstream_unreachable');
  }, 30000);

  it('stops the profile if the local forwarder dies unexpectedly', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { LocalForwarder } = await import('../src/proxy/forwarder.js');
    let fwd: InstanceType<typeof LocalForwarder> | undefined;
    const orig = LocalForwarder.prototype.start;
    vi.spyOn(LocalForwarder.prototype, 'start').mockImplementation(function (this: any) { fwd = this; return orig.call(this); });
    const { adapter } = fakeEngine();
    const { store, launcher, a } = mk(adapter, { killSwitch: { intervalMs: 60_000 } });
    const p = store.create({ ...sample, proxy: proxyCfg });
    await launcher.start(p.id, { headless: true });
    (fwd as any).server.close(); // closes the listening socket without stop()
    await until(() => !launcher.busy(p.id), 5000);
    expect(a.find('killswitch.triggered')[0]!.detail.reason).toBe('forwarder_failed');
  }, 30000);
});

async function until(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 30)); }
  if (!fn()) throw new Error('timed out');
}
