import { describe, expect, it } from 'vitest';
import { canonicalTimezone } from '../src/proxy/geo.js';
import {
  BulkCountryError, COUNTRIES, classifyCountry, conflictKeys, entryCountries, findDuplicateIps, getCountry, maxExistingNumber, normalizeIp, normalizePersonas,
  planBulkCountry, toCountryCode, validateNameTemplate, type LibEntry,
} from '../src/data/bulkCountry.js';

let seq = 0;
const lib = (cc: string, extra: Partial<LibEntry> = {}): LibEntry => { seq++; return { id: 'lib' + seq, name: `${cc}-${seq}`, type: 'http', host: `h${seq}.example.net`, port: 8000 + seq, username: 'u' + seq, tags: [], country: cc, ...extra }; };
const many = (cc: string, n: number) => Array.from({ length: n }, () => lib(cc));
const base = { existingNames: [] as string[], taken: [] as Array<{ type: string; host: string; port: number; username?: string }> };

describe('country table', () => {
  it('covers 40+ countries with valid IANA zones, languages, accept-language and coordinates', () => {
    expect(COUNTRIES.length).toBeGreaterThanOrEqual(40);
    for (const c of COUNTRIES) {
      expect(c.code, c.code).toMatch(/^[A-Z]{2}$/);
      expect(c.name.length, c.code).toBeGreaterThan(2);
      expect(c.timezones.length, c.code).toBeGreaterThan(0);
      for (const z of c.timezones) expect(canonicalTimezone(z), `${c.code} ${z}`).toBeTruthy();
      expect(c.languages.length, c.code).toBeGreaterThan(0);
      expect(c.acceptLanguage.startsWith(c.languages[0]!), c.code).toBe(true);
      expect(c.geolocation.lat).toBeGreaterThanOrEqual(-90); expect(c.geolocation.lat).toBeLessThanOrEqual(90);
      expect(c.geolocation.lon).toBeGreaterThanOrEqual(-180); expect(c.geolocation.lon).toBeLessThanOrEqual(180);
    }
    expect(new Set(COUNTRIES.map((c) => c.code)).size).toBe(COUNTRIES.length);
    expect(getCountry('us')!.languages).toEqual(['en-US', 'en']);
    expect(getCountry('CA')!.languages[0]).toBe('en-CA');
    expect(getCountry('US')!.acceptLanguage).toBe('en-US,en;q=0.9');
    for (const must of ['US', 'CA', 'GB', 'DE', 'FR', 'BR', 'IN', 'JP', 'AU', 'RU']) expect(getCountry(must), must).toBeTruthy();
  });
  it('maps labels (codes, names, aliases, prefixed tags) to ISO codes', () => {
    expect(toCountryCode('us')).toBe('US'); expect(toCountryCode('United Kingdom')).toBe('GB'); expect(toCountryCode('UK')).toBe('GB');
    expect(toCountryCode('country:de')).toBe('DE'); expect(toCountryCode('Germany')).toBe('DE'); expect(toCountryCode('residential')).toBeUndefined();
    expect(entryCountries(lib('', { country: undefined, tags: ['res', 'cc=fr'] }))).toEqual(['FR']);
    expect(entryCountries(lib('Canada'))).toEqual(['CA']);
  });
});

describe('name template', () => {
  it('defaults to {CC}_pc{n} starting at 1', () => {
    const p = planBulkCountry({ ...base, countries: [{ code: 'US', count: 2 }, { code: 'CA', count: 1 }], library: [...many('US', 2), ...many('CA', 1)] });
    expect(p.rows.map((r) => r.name)).toEqual(['US_pc1', 'US_pc2', 'CA_pc1']);
  });
  it('continues after existing names (trash included by the caller) and never collides', () => {
    const p = planBulkCountry({ ...base, existingNames: ['US_pc1', 'us_PC7', 'CA_pc2', 'other'], countries: [{ code: 'US', count: 2 }, { code: 'CA', count: 2 }], library: [...many('US', 2), ...many('CA', 2)] });
    expect(p.rows.map((r) => r.name)).toEqual(['US_pc8', 'US_pc9', 'CA_pc3', 'CA_pc4']);
    expect(maxExistingNumber('{CC}_pc{n}', getCountry('US')!, ['US_pc12', 'US_pc3x'])).toBe(12);
  });
  it('zero padding, other tokens and startAt', () => {
    const p = planBulkCountry({ ...base, nameTemplate: '{country} {cc}-{n}', pad: 3, startAt: 9, countries: [{ code: 'GB', count: 2 }], library: many('GB', 2) });
    expect(p.rows.map((r) => r.name)).toEqual(['United Kingdom gb-009', 'United Kingdom gb-010']);
  });
  it('a template without a country token shares one counter across countries (no duplicates)', () => {
    const p = planBulkCountry({ ...base, nameTemplate: 'pc{n}', countries: [{ code: 'US', count: 2 }, { code: 'CA', count: 2 }], library: [...many('US', 2), ...many('CA', 2)] });
    expect(p.rows.map((r) => r.name)).toEqual(['pc1', 'pc2', 'pc3', 'pc4']);
  });
  it('rejects bad templates', () => {
    for (const t of ['abc', '{n}{n}', '{x}_{n}', '', 'a\u0001{n}']) expect(() => validateNameTemplate(t), t).toThrow(BulkCountryError);
  });
});

describe('proxy pairing', () => {
  it('pairs each profile with its own unused proxy of the country; never one for two profiles', () => {
    const us = many('US', 3), ca = many('CA', 2);
    const p = planBulkCountry({ ...base, countries: [{ code: 'US', count: 3 }, { code: 'CA', count: 2 }], library: [...us, ...ca] });
    const ids = p.rows.map((r) => r.proxy!.libraryId);
    expect(new Set(ids).size).toBe(5);
    expect(p.rows.filter((r) => r.country === 'CA').every((r) => ca.some((e) => e.id === r.proxy!.libraryId))).toBe(true);
    expect(p.summary).toMatchObject({ total: 5, ready: 5, refused: 0, shared: 0 });
    expect(p.warnings).toEqual([]);
  });
  it('matches by tag when the country field is empty and ignores proxies already used by profiles', () => {
    const used = lib('US'); const free = lib('', { country: undefined, tags: ['US'] });
    const p = planBulkCountry({ ...base, taken: [{ type: 'http', host: used.host, port: used.port, username: used.username }], countries: [{ code: 'US', count: 1 }], library: [used, free] });
    expect(p.rows[0]!.proxy!.libraryId).toBe(free.id);
  });
  it('shortfall: extra profiles are REFUSED and the plan shows the numbers', () => {
    const p = planBulkCountry({ ...base, countries: [{ code: 'US', count: 4 }, { code: 'GB', count: 1 }], library: many('US', 2) });
    expect(p.rows.filter((r) => r.country === 'US').map((r) => r.status)).toEqual(['ready', 'ready', 'refused', 'refused']);
    expect(p.rows.find((r) => r.country === 'GB')).toMatchObject({ status: 'refused', reason: 'no_proxy_for_country' });
    expect(p.rows[2]!.reason).toBe('no_unused_proxy');
    expect(p.countries.find((c) => c.code === 'US')).toMatchObject({ requested: 4, matched: 2, available: 2, assigned: 2, shortfall: 2 });
    expect(p.warnings.filter((w) => w.code === 'shortfall').map((w) => w.country)).toEqual(['US', 'GB']);
    expect(p.summary).toMatchObject({ ready: 2, refused: 3, noProxy: 0 });
  });
  it('allowNoProxy is the explicit opt-in that creates them without a proxy', () => {
    const p = planBulkCountry({ ...base, allowNoProxy: true, countries: [{ code: 'US', count: 3 }], library: many('US', 1) });
    expect(p.rows.map((r) => r.status)).toEqual(['ready', 'no_proxy', 'no_proxy']);
    expect(p.rows[1]!.proxy).toBeUndefined();
    expect(p.countries[0]!.withoutProxy).toBe(2);
  });
  it('shareProxies (opt-in) reuses entries, marks the rows and warns that IP isolation is broken; default is off', () => {
    const only = lib('US');
    const off = planBulkCountry({ ...base, countries: [{ code: 'US', count: 2 }], library: [only] });
    expect(off.summary.refused).toBe(1);
    const on = planBulkCountry({ ...base, shareProxies: true, countries: [{ code: 'US', count: 3 }], library: [only] });
    expect(on.rows.map((r) => r.status)).toEqual(['ready', 'ready', 'ready']);
    expect(on.rows.map((r) => !!r.proxy!.shared)).toEqual([false, true, true]);
    expect(on.summary.shared).toBe(2);
    expect(on.warnings.filter((w) => w.code === 'shared_proxy')).toHaveLength(2);
    expect(on.warnings[0]!.message).toMatch(/SAME exit IP/);
  });
  it('static check: same host:port or same host+login are NOT paired (two chosen entries would not be independent)', () => {
    const a = lib('US', { host: 'gw.example.net', port: 9000, username: 'sess1' });
    const b = lib('US', { host: 'GW.example.net', port: 9000, username: 'sess2' }); // same endpoint, other login
    const c = lib('US', { host: 'gw.example.net', port: 9001, username: 'sess1' }); // same host + login
    const d = lib('US', { host: 'other.example.net', port: 9000, username: 'x' });
    const p = planBulkCountry({ ...base, countries: [{ code: 'US', count: 4 }], library: [a, b, c, d] });
    expect(p.rows.filter((r) => r.status === 'ready').map((r) => r.proxy!.libraryId)).toEqual([a.id, d.id]);
    expect(p.rows.filter((r) => r.status === 'refused')).toHaveLength(2);
    const kinds = p.warnings.filter((w) => w.code === 'endpoint_conflict').map((w) => w.kind).sort();
    expect(kinds).toEqual(['host_credentials', 'host_port']);
    // opting in to sharing is the only way to get those pairs
    const sh = planBulkCountry({ ...base, shareProxies: true, countries: [{ code: 'US', count: 4 }], library: [a, b, c, d] });
    expect(sh.summary.refused).toBe(0); expect(sh.summary.shared).toBe(2);
    expect(conflictKeys({ type: 'http', host: 'H.x', port: 1, username: 'u' })).toEqual(['hp:h.x:1', 'hu:h.x|u']);
  });
  it('an entry that shares an endpoint with an existing profile proxy is not used either', () => {
    const a = lib('US', { host: 'gw.example.net', port: 9000, username: 'a' }), b = lib('US', { host: 'gw.example.net', port: 9000, username: 'b' });
    const p = planBulkCountry({ ...base, taken: [{ type: 'http', host: 'gw.example.net', port: 9000, username: 'a' }], countries: [{ code: 'US', count: 1 }], library: [a, b] });
    expect(p.rows[0]!.status).toBe('refused');
    expect(p.warnings.some((w) => w.code === 'endpoint_conflict' && w.with === 'an existing profile')).toBe(true);
  });
  it('warns when a label disagrees with the last library check but still uses the entry', () => {
    const e = lib('US', { checkedOk: true, checkedCountry: 'DE' });
    const p = planBulkCountry({ ...base, countries: [{ code: 'US', count: 1 }], library: [e] });
    expect(p.rows[0]!.status).toBe('ready');
    expect(p.warnings.find((w) => w.code === 'label_mismatch')).toBeTruthy();
  });
  it('prefers entries whose last check did not fail', () => {
    const bad = lib('US', { checkedOk: false }), good = lib('US', { checkedOk: true });
    expect(planBulkCountry({ ...base, countries: [{ code: 'US', count: 1 }], library: [bad, good] }).rows[0]!.proxy!.libraryId).toBe(good.id);
  });
});

describe('personas, locale, folders, limits', () => {
  it('assigns typed personas in order to the profiles that will be created only', () => {
    const p = planBulkCountry({ ...base, personas: ['Paul Smith', '  Ann   Lee ', ''], countries: [{ code: 'US', count: 2 }, { code: 'CA', count: 2 }], library: many('US', 2).concat(many('CA', 1)) });
    expect(p.rows.map((r) => r.persona)).toEqual(['Paul Smith', 'Ann Lee', undefined, undefined]);
    expect(p.warnings.some((w) => w.code === 'personas_unused')).toBe(false);
    const q = planBulkCountry({ ...base, personas: ['A', 'B', 'C', 'D'], countries: [{ code: 'US', count: 1 }], library: many('US', 1) });
    expect(q.warnings.find((w) => w.code === 'personas_unused')!.unused).toBe(3);
    const r = planBulkCountry({ ...base, personas: ['A'], countries: [{ code: 'US', count: 2 }], library: many('US', 2) });
    expect(r.warnings.find((w) => w.code === 'personas_short')!.missing).toBe(1);
    expect(() => normalizePersonas(['x'.repeat(101)])).toThrow(BulkCountryError);
    expect(() => normalizePersonas(['a\u0000b'])).toThrow(BulkCountryError);
  });
  it('sets zone / languages / accept-language / geolocation per country; spreadTimezones rotates zones', () => {
    const p = planBulkCountry({ ...base, spreadTimezones: true, countries: [{ code: 'US', count: 5 }], library: many('US', 5) });
    expect(p.rows.map((r) => r.locale.timezone)).toEqual(['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/New_York']);
    expect(p.rows[0]!.locale).toMatchObject({ languages: ['en-US', 'en'], acceptLanguage: 'en-US,en;q=0.9' });
    expect(planBulkCountry({ ...base, countries: [{ code: 'DE', count: 1 }], library: many('DE', 1) }).rows[0]!.locale.timezone).toBe('Europe/Berlin');
  });
  it('folder per country (optional) with optional parent', () => {
    const p = planBulkCountry({ ...base, folders: true, folderParent: 'Bulk', countries: [{ code: 'US', count: 1 }], library: many('US', 1) });
    expect(p.rows[0]!.folder).toBe('Bulk/US');
    expect(planBulkCountry({ ...base, countries: [{ code: 'US', count: 1 }], library: many('US', 1) }).rows[0]!.folder).toBeUndefined();
  });
  it('validates countries and counts (max 200 profiles per call)', () => {
    const t = (countries: Array<{ code: string; count: number }>) => () => planBulkCountry({ ...base, countries, library: [] });
    expect(t([{ code: 'ZZ', count: 1 }])).toThrow(/Unsupported/);
    expect(t([{ code: 'US', count: 1 }, { code: 'us', count: 1 }])).toThrow(/twice/);
    expect(t([{ code: 'US', count: 0 }])).toThrow(BulkCountryError);
    expect(t([{ code: 'US', count: 201 }])).toThrow(BulkCountryError);
    expect(t([{ code: 'US', count: 150 }, { code: 'CA', count: 51 }])).toThrow(/At most 200/);
    expect(t([])).toThrow(BulkCountryError);
    expect(planBulkCountry({ ...base, allowNoProxy: true, countries: [{ code: 'US', count: 120 }, { code: 'CA', count: 80 }], library: [] }).rows).toHaveLength(200);
  });
});

describe('exit classification and duplicate IPs', () => {
  it('country status', () => {
    expect(classifyCountry('US', 'us')).toBe('verified'); expect(classifyCountry('US', 'CA')).toBe('mismatch');
    expect(classifyCountry(undefined, 'CA')).toBe('unchecked'); expect(classifyCountry('US', undefined)).toBe('unchecked');
  });
  it('findDuplicateIps names the OTHER holders; IPv4-mapped IPv6 counts as the same address', () => {
    const d = findDuplicateIps([{ id: 'a', name: 'A', ip: '203.0.113.5' }, { id: 'b', name: 'B', ip: '::ffff:203.0.113.5' }, { id: 'c', name: 'C', ip: '203.0.113.6' }, { id: 'd', name: 'D', ip: '203.0.113.5' }]);
    expect(d.get('a')).toEqual(['B', 'D']); expect(d.get('b')).toEqual(['A', 'D']); expect(d.has('c')).toBe(false);
    expect(normalizeIp(' 2001:DB8::1%eth0 ')).toBe('2001:db8::1');
  });
});
