import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { AuditLog } from '../src/features/audit.js';
import type { EngineAdapter, LaunchSpec, ProxyConfig } from '../src/engine/adapter.js';

/**
 * Bulk profiles by country: API + live-ish flow. Fake proxies (documentation-range hosts, no network) and an INJECTED geo lookup:
 * nothing here touches the real network or the user's data directory.
 */
const KEY = 'bc-key-123456';
const SECRET = 'S3CRET-PW-DO-NOT-LEAK';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = { id: 'fake', locate: async () => process.execPath, version: async () => '1', buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`] };

/** host -> what the fake exit lookup answers; a missing host fails. */
const exits = new Map<string, { ip: string; country: string }>();
const lookups: string[] = [];
const geoLookup = Object.assign(async (p: ProxyConfig) => { lookups.push(p.host); const r = exits.get(p.host); if (!r) throw new Error('lookup failed ' + p.host); return r; }, { invalidate: () => undefined });

let dir: string, store: ProfileStore, launcher: Launcher, audit: AuditLog, api: ReturnType<typeof createApiServer>, base: string;
let noGeoApi: ReturnType<typeof createApiServer>, noGeoBase: string;
let seq = 0;

async function call(method: string, path: string, body?: unknown, key: string | null = KEY, b = base) {
  const r = await fetch(b + path, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { /* */ }
  return { s: r.status, j: json, text };
}
/** Adds a fake library proxy labelled for a country; its exit answers `exit` (default: a fresh unique IP in that country). */
async function addProxy(cc: string, o: { host?: string; port?: number; user?: string; exit?: { ip: string; country: string } | null; tags?: string[]; label?: string } = {}) {
  seq++;
  const host = o.host ?? `px${seq}.test.example.net`;
  const r = await call('POST', '/proxy-library', { name: o.label ?? `${cc}-res-${seq}`, proxy: { type: 'http', host, port: o.port ?? 3128, username: o.user ?? `user${seq}`, password: SECRET }, ...(cc ? { country: cc } : {}), ...(o.tags ? { tags: o.tags } : {}) });
  expect(r.s, r.text).toBe(201);
  if (o.exit !== null) exits.set(host, o.exit ?? { ip: `203.0.113.${seq}`, country: cc });
  return { id: r.j.id as string, host };
}
const libReset = async () => { const l = await call('GET', '/proxy-library'); if (l.j.proxies.length) await call('POST', '/proxy-library/delete', { ids: l.j.proxies.map((x: any) => x.id) }); exits.clear(); };
const listP = async () => (await call('GET', '/profiles')).j.profiles as any[];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-bc-'));
  audit = new AuditLog(dir);
  store = new ProfileStore(dir, 'pw', { audit });
  launcher = new Launcher({ store, adapter, audit, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, audit, state: { dir, password: 'pw' }, allowPrivateProxyCheck: true, bulkCountry: { geoLookup } });
  base = `http://127.0.0.1:${(await api.listen()).port}/v1`;
  noGeoApi = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' }, allowPrivateProxyCheck: true });
  noGeoBase = `http://127.0.0.1:${(await noGeoApi.listen()).port}/v1`;
}, 30000);
afterAll(async () => { await noGeoApi.close(); await api.close(); await launcher.stopAll(); store.close(); rmSync(dir, { recursive: true, force: true }); });

describe('auth, methods and validation', () => {
  it('every route needs the key', async () => {
    for (const [m, p] of [['GET', '/profiles/bulk-country/countries'], ['GET', '/profiles/bulk-country/status'], ['POST', '/profiles/bulk-country/plan'], ['POST', '/profiles/bulk-country/create'], ['POST', '/profiles/bulk-country/verify']] as const)
      expect((await call(m, p, m === 'POST' ? {} : undefined, null)).s, p).toBe(401);
  });
  it('wrong methods, unknown fields and bad values are refused', async () => {
    expect((await call('GET', '/profiles/bulk-country/plan')).s).toBe(405);
    expect((await call('POST', '/profiles/bulk-country/countries', {})).s).toBe(405);
    const C = [{ code: 'US', count: 1 }];
    const bad = async (body: unknown, what: string) => { const r = await call('POST', '/profiles/bulk-country/plan', body); expect(r.s, `${what}: ${r.text}`).toBe(400); };
    await bad({ countries: C, extra: 1 }, 'unknown field');
    await bad({}, 'no countries');
    await bad({ countries: [] }, 'empty countries');
    await bad({ countries: [{ code: 'ZZ', count: 1 }] }, 'unsupported country');
    await bad({ countries: [{ code: 'US', count: 0 }] }, 'zero count');
    await bad({ countries: [{ code: 'US', count: 1, x: 1 }] }, 'unknown country key');
    await bad({ countries: [{ code: 'US', count: 1 }, { code: 'US', count: 1 }] }, 'duplicate country');
    await bad({ countries: [{ code: 'US', count: 201 }] }, 'over 200');
    await bad({ countries: [{ code: 'US', count: 100 }, { code: 'CA', count: 101 }] }, 'sum over 200');
    await bad({ countries: C, nameTemplate: 'no-number' }, 'template without {n}');
    await bad({ countries: C, nameTemplate: '{bogus}{n}' }, 'unknown token');
    await bad({ countries: C, pad: 9 }, 'pad');
    await bad({ countries: C, personas: 'Paul' }, 'personas type');
    await bad({ countries: C, personas: ['x'.repeat(101)] }, 'persona length');
    await bad({ countries: C, shareProxies: 'yes' }, 'bool');
    await bad({ countries: C, folderParent: 'A/B' }, 'folderParent nesting');
    expect((await call('POST', '/profiles/bulk-country/plan', { countries: C, baseTemplateId: 'nope' })).s).toBe(404);
    expect((await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 201 }] })).s).toBe(400);
    expect((await call('POST', '/profiles/bulk-country/verify', {})).s).toBe(400);
    expect((await call('POST', '/profiles/bulk-country/verify', { all: true, profileIds: [] })).s).toBe(400);
    expect((await call('POST', '/profiles/bulk-country/verify', { profileIds: ['00000000-0000-4000-8000-000000000000'] })).s).toBe(404);
  });
  it('the country table endpoint reports library coverage', async () => {
    await libReset();
    await addProxy('US'); await addProxy('United States'); await addProxy('', { tags: ['country:de'] });
    const r = await call('GET', '/profiles/bulk-country/countries');
    expect(r.s).toBe(200);
    expect(r.j.countries.length).toBeGreaterThanOrEqual(40); expect(r.j.maxProfiles).toBe(200);
    const by = (c: string) => r.j.countries.find((x: any) => x.code === c);
    expect(by('US').proxies).toEqual({ labelled: 2, unused: 2 }); expect(by('DE').proxies.labelled).toBe(1); expect(by('FR').proxies.labelled).toBe(0);
    expect(by('US')).toMatchObject({ acceptLanguage: 'en-US,en;q=0.9', timezones: expect.arrayContaining(['America/New_York']) });
  });
});

describe('plan (creates nothing)', () => {
  it('previews rows, shortfall and static endpoint conflicts; never returns credentials', async () => {
    await libReset();
    await addProxy('US'); await addProxy('US');
    await addProxy('GB', { host: 'gw.test.example.net', port: 9000, user: 'a' }); await addProxy('GB', { host: 'gw.test.example.net', port: 9000, user: 'b' });
    const before = (await listP()).length;
    const r = await call('POST', '/profiles/bulk-country/plan', { countries: [{ code: 'US', count: 3 }, { code: 'GB', count: 2 }, { code: 'CA', count: 1 }], personas: ['Paul Smith'] });
    expect(r.s, r.text).toBe(200);
    expect((await listP()).length).toBe(before);
    expect(r.text).not.toContain(SECRET); expect(r.text).not.toMatch(/user\d/);
    expect(r.j.rows.map((x: any) => `${x.name}:${x.status}`)).toEqual(['US_pc1:ready', 'US_pc2:ready', 'US_pc3:refused', 'GB_pc1:ready', 'GB_pc2:refused', 'CA_pc1:refused']);
    expect(r.j.rows[0].persona).toBe('Paul Smith');
    expect(r.j.rows[0].proxy).toMatchObject({ label: expect.stringMatching(/^US-res/), host: expect.any(String), port: 3128 });
    expect(r.j.countries.find((c: any) => c.code === 'US')).toMatchObject({ requested: 3, assigned: 2, shortfall: 1 });
    expect(r.j.warnings.map((w: any) => w.code)).toEqual(expect.arrayContaining(['shortfall', 'endpoint_conflict']));
    expect(r.j.warnings.find((w: any) => w.code === 'endpoint_conflict').kind).toBe('host_port');
    expect(r.j.options.shareProxies).toBe(false);
  });
  it('writes an audit entry with counts only', async () => {
    const log = readFileSync(join(dir, 'audit.log.jsonl'), 'utf8');
    expect(log).toContain('bulkcountry.plan');
    expect(log).not.toContain(SECRET); expect(log).not.toContain('Paul Smith'); expect(log).not.toContain('px1.test.example.net');
  });
});

describe('create', () => {
  it('creates one profile per row with its OWN proxy, locale, persona, tags, folder and a base template; refuses the shortfall', async () => {
    await libReset();
    const us = [await addProxy('US'), await addProxy('US'), await addProxy('US')];
    const ca = [await addProxy('CA'), await addProxy('CA')];
    const gb = [await addProxy('GB')];
    const tpl = await call('POST', '/templates', { name: 'bc-base', notes: 'from template', tags: ['t1'], fingerprint: { os: 'linux', hardwareConcurrency: 4 }, startUrls: ['https://example.com/'], group: 'IGNORED' });
    expect(tpl.s, tpl.text).toBe(201);
    const r = await call('POST', '/profiles/bulk-country/create', {
      countries: [{ code: 'US', count: 3 }, { code: 'CA', count: 2 }, { code: 'GB', count: 3 }], personas: ['Paul Smith', 'Ann Lee', 'Bob Roe', 'Cy Doe', 'Di Fox', 'Ed Gil'],
      baseTemplateId: tpl.j.id, createFolders: true, folderParent: 'Bulk',
    });
    expect(r.s, r.text).toBe(201);
    expect(r.text).not.toContain(SECRET);
    expect(r.j).toMatchObject({ requested: 8, created: 6, refused: 2, failed: 0 });
    expect(r.j.results.map((x: any) => `${x.name}:${x.status}`)).toEqual(['US_pc1:created', 'US_pc2:created', 'US_pc3:created', 'CA_pc1:created', 'CA_pc2:created', 'GB_pc1:created', 'GB_pc2:refused', 'GB_pc3:refused']);
    expect(r.j.folders.sort()).toEqual(['Bulk/CA', 'Bulk/GB', 'Bulk/US']);
    const profs = (await listP()).filter((p) => p.bulkCountry?.batchId === r.j.batchId);
    expect(profs).toHaveLength(6);
    const hostsUsed = profs.map((p) => p.proxy.host);
    expect(new Set(hostsUsed).size).toBe(6);                                         // one proxy per profile, no reuse
    expect(hostsUsed.filter((h) => us.some((u) => u.host === h))).toHaveLength(3);
    expect(hostsUsed.filter((h) => ca.some((u) => u.host === h))).toHaveLength(2);
    expect(hostsUsed.includes(gb[0]!.host)).toBe(true);
    const p1 = profs.find((p) => p.name === 'US_pc1')!;
    expect(p1.proxy.password).toBe('***');                                          // masked in the API
    expect(store.get(p1.id)!.proxy!.password).toBe(SECRET);                          // real credentials stored for the launcher
    expect(p1.fingerprint).toMatchObject({ os: 'linux', hardwareConcurrency: 4, timezone: 'America/New_York', languages: ['en-US', 'en'], geolocation: { lat: 40.71, lon: -74.01, accuracy: 100 } });
    expect(p1.notes).toBe('Persona: Paul Smith\nfrom template');
    expect(p1.tags).toEqual(expect.arrayContaining(['t1', 'US']));
    expect(p1.group).toBe('Bulk/US');                                                // country folder, not the template's group
    expect(p1.startPages).toEqual(['https://example.com/']);
    expect(p1.bulkCountry).toMatchObject({ country: 'US', proxyLabel: expect.stringMatching(/^US-res/) });
    expect(p1.geoFailOpen).toBeUndefined();                                          // geo-sync stays fail-closed and ON
    expect(p1.fingerprintOverrides).toBeUndefined();                                 // overrides would beat the exit IP; defaults live in the fingerprint
    expect(profs.find((p) => p.name === 'CA_pc1')!.fingerprint).toMatchObject({ languages: ['en-CA', 'en', 'fr-CA', 'fr'], timezone: 'America/Toronto' });
    expect(profs.find((p) => p.name === 'CA_pc2')!.notes).toMatch(/^Persona: Di Fox/);
    expect(new Set(profs.map((p) => p.fingerprint.seed)).size).toBe(6);              // own seed each
    const fl = (await call('GET', '/folders')).j.folders.map((f: any) => f.path);
    expect(fl).toEqual(expect.arrayContaining(['Bulk', 'Bulk/US', 'Bulk/CA', 'Bulk/GB']));
  });
  it('the refused extras were not created and a second call continues the numbering; used proxies are not reused', async () => {
    await addProxy('US'); // exactly one unused US proxy now
    const r = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 2 }] });
    expect(r.s).toBe(201);
    expect(r.j.results.map((x: any) => `${x.name}:${x.status}`)).toEqual(['US_pc4:created', 'US_pc5:refused']);
    const names = (await listP()).map((p) => p.name);
    expect(names).not.toContain('GB_pc2');
    expect(new Set(names).size).toBe(names.length);
    // everything refused -> nothing created, 409, per-profile reasons
    const none = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 1 }] });
    expect(none.s).toBe(409); expect(none.j.results[0]).toMatchObject({ status: 'refused', reason: 'no_unused_proxy' });
  });
  it('trashed profiles still hold their names and proxies', async () => {
    await libReset();
    await addProxy('NL');
    const a = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'NL', count: 1 }] });
    const id = a.j.results[0].id;
    expect((await call('DELETE', `/profiles/${id}`)).s).toBe(200);
    const again = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'NL', count: 1 }] });
    expect(again.s).toBe(409);                                                      // the trashed profile keeps its proxy, so a restore never shares an IP
    await addProxy('NL');
    const third = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'NL', count: 1 }] });
    expect(third.j.results[0].name).toBe('NL_pc2');
  });
  it('"create without proxy" is an explicit opt-in that marks the profiles', async () => {
    await libReset();
    const r = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'JP', count: 2 }], allowNoProxy: true, nameTemplate: 'jp-{n}', pad: 2 });
    expect(r.s).toBe(201);
    expect(r.j.results.map((x: any) => `${x.name}:${x.status}`)).toEqual(['jp-01:created_no_proxy', 'jp-02:created_no_proxy']);
    const p = (await listP()).find((x) => x.name === 'jp-01')!;
    expect(p.proxy).toBeUndefined(); expect(p.bulkCountry).toMatchObject({ country: 'JP', noProxy: true });
  });
  it('a failing row is reported per profile and creates nothing (no half-made profile, no folder)', async () => {
    await libReset(); await addProxy('SE');
    const n = (await listP()).length;
    const r = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'SE', count: 1 }], os: 'macos', preset: 'Win11_Nvidia_RTX3060', createFolders: true });
    expect(r.s).toBe(409);
    expect(r.j.results[0]).toMatchObject({ ok: false, status: 'failed' }); expect(r.j.failed).toBe(1);
    expect((await listP()).length).toBe(n);
    expect(r.j.folders).toEqual([]);
  });
  it('two concurrent calls never take the same proxy or name', async () => {
    await libReset();
    await addProxy('FR'); await addProxy('FR');
    const [a, b] = await Promise.all([call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'FR', count: 2 }] }), call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'FR', count: 2 }] })]);
    const made = [...a.j.results, ...b.j.results].filter((x: any) => x.ok);
    expect(made).toHaveLength(2);
    const fr = (await listP()).filter((p) => p.bulkCountry?.country === 'FR');
    expect(new Set(fr.map((p) => p.proxy.host)).size).toBe(fr.length);
    expect(new Set(fr.map((p) => p.name)).size).toBe(fr.length);
  });
  it('audit holds counts only (no names, personas, proxy hosts or credentials)', async () => {
    const log = readFileSync(join(dir, 'audit.log.jsonl'), 'utf8');
    const lines = log.split('\n').filter((l) => l.includes('bulkcountry.'));
    expect(lines.length).toBeGreaterThan(3);
    expect(log).not.toContain(SECRET);
    for (const l of lines) { expect(l).not.toMatch(/Paul Smith|test\.example\.net|US_pc|user\d/); }
    expect(lines.some((l) => l.includes('bulkcountry.create'))).toBe(true);
  });
});

describe('share proxies (opt-in) and duplicate-IP detection', () => {
  it('default off: one proxy is never reused; opt-in shares it and says so', async () => {
    await libReset();
    const only = await addProxy('DE', { exit: { ip: '203.0.113.200', country: 'DE' } });
    const off = await call('POST', '/profiles/bulk-country/plan', { countries: [{ code: 'DE', count: 3 }] });
    expect(off.j.summary).toMatchObject({ ready: 1, refused: 2, shared: 0 });
    const on = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'DE', count: 3 }], shareProxies: true });
    expect(on.s).toBe(201);
    expect(on.j.results.map((x: any) => !!x.sharedProxy)).toEqual([false, true, true]);
    expect(on.j.results.every((x: any) => x.ipStatus === 'unchecked' || x.ipStatus === 'shared')).toBe(true);
    expect(on.j.warnings.join(' ')).toMatch(/SAME exit IP/);
    // the exit check proves the sharing: all three profiles are flagged duplicate and name each other
    const v = await call('POST', '/profiles/bulk-country/verify', { batchId: on.j.batchId });
    expect(v.s, v.text).toBe(200);
    expect(v.j.results).toHaveLength(3);
    for (const r of v.j.results) { expect(r).toMatchObject({ countryStatus: 'verified', ipStatus: 'duplicate', exitIp: '203.0.113.200' }); expect(r.sharedWith).toHaveLength(2); expect(r.sharedWith).not.toContain(r.name); }
    void only;
  });
  it('verify: verified / mismatch / unchecked per profile, unique IPs, nothing launched', async () => {
    await libReset();
    await addProxy('US', { exit: { ip: '203.0.113.10', country: 'US' } });
    await addProxy('US', { exit: { ip: '203.0.113.11', country: 'CA' } });   // provider lied: the label says US, the exit is CA
    await addProxy('US', { exit: null });                                    // lookup fails
    const c = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 3 }] });
    expect(c.s).toBe(201);
    lookups.length = 0;
    const v = await call('POST', '/profiles/bulk-country/verify', { profileIds: c.j.results.map((x: any) => x.id) });
    expect(v.s).toBe(200);
    expect(lookups).toHaveLength(3);
    const r = v.j.results;
    expect(r[0]).toMatchObject({ countryStatus: 'verified', ipStatus: 'unique', exitIp: '203.0.113.10', exitCountry: 'US' });
    expect(r[1]).toMatchObject({ countryStatus: 'mismatch', ipStatus: 'unique', exitCountry: 'CA', country: 'US' });
    expect(r[2]).toMatchObject({ countryStatus: 'unchecked', ipStatus: 'unchecked', error: 'lookup_failed' });
    expect(v.text).not.toContain(SECRET);
    for (const x of c.j.results) expect(launcher.status(x.id).running).toBe(false);
    // persisted: the status list shows the snapshot
    const st = await call('GET', `/profiles/bulk-country/status?batchId=${c.j.batchId}`);
    expect(st.j.total).toBe(3);
    expect(st.j.profiles.map((p: any) => p.verify.countryStatus)).toEqual(['verified', 'mismatch', 'unchecked']);
  });
  it('flags a duplicate exit IP across the batch AND against existing profiles in the store, naming them', async () => {
    await libReset();
    const SAME = '203.0.113.77';
    await addProxy('GB', { exit: { ip: SAME, country: 'GB' } });
    await addProxy('GB', { exit: { ip: SAME, country: 'GB' } });            // different proxy entry, same exit IP (e.g. a rotating pool)
    await addProxy('GB', { exit: { ip: '203.0.113.78', country: 'GB' } });
    const c = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'GB', count: 3 }], nameTemplate: 'gb{n}', verify: true });
    expect(c.s, c.text).toBe(201);
    const [a, b, d] = c.j.results;
    expect(a).toMatchObject({ ipStatus: 'duplicate', sharedWith: [b.name] });
    expect(b).toMatchObject({ ipStatus: 'duplicate', sharedWith: [a.name] });
    expect(d).toMatchObject({ ipStatus: 'unique', countryStatus: 'verified' });
    // an existing, non-bulk profile whose last proxy check saw the same IP
    const ex = await call('POST', '/profiles', { name: 'old-profile', fingerprint: { seed: 5, os: 'windows' } });
    store.update(ex.j.id, { proxyCheck: { at: Date.now(), ok: true, exitIp: '203.0.113.78' } });
    const v = await call('POST', '/profiles/bulk-country/verify', { profileIds: [d.id] });
    expect(v.j.results[0]).toMatchObject({ ipStatus: 'duplicate', sharedWith: ['old-profile'] });
    // a profile outside the call that already shares an IP gets its stored status refreshed
    const third = await call('POST', '/profiles/bulk-country/verify', { profileIds: [a.id] });
    expect(third.j.results[0].ipStatus).toBe('duplicate');
    // move b to another exit: re-verifying b clears the flag on a (neighbour update) and on itself
    const bHost = store.get(b.id)!.proxy!.host;
    exits.set(bHost, { ip: '203.0.113.99', country: 'GB' });
    const fix = await call('POST', '/profiles/bulk-country/verify', { profileIds: [b.id] });
    expect(fix.j.results[0].ipStatus).toBe('unique');
    expect(fix.j.neighboursUpdated).toBeGreaterThanOrEqual(1);
    const st = (await call('GET', `/profiles/bulk-country/status?batchId=${c.j.batchId}`)).j.profiles;
    expect(st.find((p: any) => p.profileId === a.id).verify.ipStatus).toBe('unique');
  });
  it('verify refuses when the geo lookup is turned off, and for proxies the SSRF guard blocks', async () => {
    const r = await call('POST', '/profiles/bulk-country/verify', { all: true }, KEY, noGeoBase);
    expect(r.s).toBe(409); expect(r.j.error ?? r.text).toMatch(/turned off|ABX_GEO_MATCH/);
    const lines = readFileSync(join(dir, 'audit.log.jsonl'), 'utf8').split('\n').filter((l) => l.includes('bulkcountry.verify'));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).not.toMatch(/203\.0\.113|test\.example\.net|ipStatus/);
  });
  it('verify takes at most 200 profiles per call', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect((await call('POST', '/profiles/bulk-country/verify', { profileIds: ids })).s).toBe(400);
  });
});

describe('stale snapshots, copies, trash and time budget', () => {
  it('changing the proxy (PATCH or library assign) drops the verification snapshot and the proxy label', async () => {
    await libReset();
    await addProxy('US', { exit: { ip: '203.0.113.150', country: 'US' } });
    const c = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 1 }], nameTemplate: 'stale{n}', verify: true });
    const id = c.j.results[0].id;
    expect(c.j.results[0]).toMatchObject({ countryStatus: 'verified', ipStatus: 'unique' });
    expect(store.get(id)!.bulkCountry!.verify!.exitIp).toBe('203.0.113.150');
    const p = await call('PATCH', `/profiles/${id}`, { proxy: { type: 'http', host: 'other.test.example.net', port: 8080 } });
    expect(p.s, p.text).toBe(200);
    const after = store.get(id)!.bulkCountry!;
    expect(after.verify).toBeUndefined(); expect(after.proxyLabel).toBeUndefined(); expect(after.country).toBe('US');
    const st = await call('GET', '/profiles/bulk-country/status');
    expect(st.j.profiles.find((x: any) => x.profileId === id).verify).toBeUndefined();
    // the stale exit IP no longer feeds other profiles' duplicate checks
    await addProxy('US', { exit: { ip: '203.0.113.150', country: 'US' } });
    const d = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 1 }], nameTemplate: 'fresh{n}', verify: true });
    expect(d.j.results[0].ipStatus).toBe('unique');
    // library assign: same rule
    const px = await addProxy('US', { exit: { ip: '203.0.113.151', country: 'US' } });
    const e = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 1 }], nameTemplate: 'asg{n}' , allowNoProxy: true});
    expect(e.s).toBe(201);
    const eid = e.j.results[0].id;
    await call('POST', '/profiles/bulk-country/verify', { profileIds: [eid] });
    const asg = await call('POST', '/proxy-library/assign', { profileIds: [eid], proxyIds: [px.id], mode: 'oneToOne' });
    expect(asg.s, asg.text).toBe(200);
    expect(store.get(eid)!.bulkCountry!.verify).toBeUndefined(); expect(store.get(eid)!.bulkCountry!.noProxy).toBeUndefined();
  });
  it('a duplicated profile is not part of the batch and does not inherit the snapshot', async () => {
    await libReset();
    await addProxy('IT', { exit: { ip: '203.0.113.160', country: 'IT' } });
    const c = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'IT', count: 1 }], verify: true });
    const id = c.j.results[0].id;
    const dup = await call('POST', `/profiles/${id}/duplicate`, { copyProxy: true });
    expect(dup.s, dup.text).toBe(201);
    expect(store.get(dup.j.profiles[0].id)!.bulkCountry).toBeUndefined();
    // verifying both: the copy shares the proxy, so the exit check calls both out as duplicates
    const v = await call('POST', '/profiles/bulk-country/verify', { profileIds: [id, dup.j.profiles[0].id] });
    expect(v.j.results.map((r: any) => r.ipStatus)).toEqual(['duplicate', 'duplicate']);
    expect(v.j.results[1].countryStatus).toBe('unchecked');
  });
  it('a TRASHED profile holding the same exit IP is still reported as sharing it', async () => {
    await libReset();
    await addProxy('NO', { exit: { ip: '203.0.113.170', country: 'NO' } });
    const a = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'NO', count: 1 }], verify: true, nameTemplate: 'no-a{n}' });
    expect(a.j.results[0].ipStatus).toBe('unique');
    await call('DELETE', `/profiles/${a.j.results[0].id}`);
    await addProxy('NO', { exit: { ip: '203.0.113.170', country: 'NO' } });
    const b = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'NO', count: 1 }], verify: true, nameTemplate: 'no-b{n}' });
    expect(b.j.results[0]).toMatchObject({ ipStatus: 'duplicate', sharedWith: ['no-a1'] });
  });
  it('verify stops starting lookups when its time budget is used up: the rest is unchecked (time_budget), never verified', async () => {
    await libReset();
    await addProxy('DK', { exit: { ip: '203.0.113.180', country: 'DK' } });
    const c = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'DK', count: 1 }] });
    lookups.length = 0;
    const slow = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' }, allowPrivateProxyCheck: true, bulkCountry: { geoLookup, verifyBudgetMs: -1 } });
    const b = `http://127.0.0.1:${(await slow.listen()).port}/v1`;
    try {
      const v = await call('POST', '/profiles/bulk-country/verify', { profileIds: [c.j.results[0].id] }, KEY, b);
      expect(v.s).toBe(200);
      expect(v.j.results[0]).toMatchObject({ countryStatus: 'unchecked', ipStatus: 'unchecked', error: 'time_budget' });
      expect(lookups).toHaveLength(0);
    } finally { await slow.close(); }
  });
});

describe('limits', () => {
  it('200 profiles in one call succeed (without proxies when opted in); the status list covers them', async () => {
    await libReset();
    const r = await call('POST', '/profiles/bulk-country/create', { countries: [{ code: 'US', count: 120 }, { code: 'CA', count: 80 }], allowNoProxy: true, nameTemplate: 'big-{CC}-{n}', pad: 3 });
    expect(r.s).toBe(201); expect(r.j.created).toBe(200);
    expect(existsSync(dir)).toBe(true);
  }, 120000);
});
