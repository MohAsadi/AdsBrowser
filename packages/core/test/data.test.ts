import { describe, it, expect } from 'vitest';
import {
  parseCookies, serializeCookies, detectCookieFormat, toCdpCookies, fromCdpCookies, CookieParseError,
  parseLocalStorage, serializeLocalStorage, localStorageRestoreScript,
  expandMacros, MacroError,
  parseBulkImport, parseProxy, parseDelimited, detectDelimiter, BulkImportError, MAX_START_TABS,
  TemplateStore, applyTemplate, TemplateError,
  HistoryLog,
  exportBundle, importBundle, BundleError,
  filterProfiles, sortProfiles, bulkAddTags, bulkRemoveTags, bulkSetTags, bulkSetGroup, bulkSetStatus, listGroups, listTags,
  type Cookie, type OrganizedProfile,
} from '../src/data/index.js';
import type { Profile } from '../src/store/profileStore.js';

const cookies: Cookie[] = [
  { name: 'sid', value: 'abc=123', domain: '.example.com', path: '/', expires: 1900000000, httpOnly: true, secure: true, sameSite: 'lax' },
  { name: 'host', value: 'v', domain: 'www.example.com', path: '/a', httpOnly: false, secure: false },
  { name: 'x', value: '1', domain: '.foo.org', path: '/', expires: 1800000000, httpOnly: false, secure: true, sameSite: 'none' },
  { name: 's', value: '1', domain: '.foo.org', path: '/', httpOnly: false, secure: false, sameSite: 'strict' },
];

describe('cookies', () => {
  it('round-trips JSON', () => {
    const t = serializeCookies(cookies, 'json');
    expect(detectCookieFormat(t)).toBe('json');
    expect(parseCookies(t)).toEqual(cookies);
    expect(JSON.parse(t)[2].sameSite).toBe('no_restriction');
  });
  it('round-trips Netscape incl. HttpOnly and session cookies', () => {
    const t = serializeCookies(cookies, 'netscape');
    expect(t).toContain('#HttpOnly_.example.com');
    expect(detectCookieFormat(t)).toBe('netscape');
    const back = parseCookies(t);
    // Netscape has no SameSite
    expect(back).toEqual(cookies.map(({ sameSite: _s, ...c }) => c));
  });
  it('parses EditThisCookie JSON variants', () => {
    const c = parseCookies(JSON.stringify({ cookies: [{ name: 'a', value: 5, domain: 'X.com', hostOnly: false, expirationDate: 1900000000.5, sameSite: 'no_restriction', session: false }] }));
    expect(c).toEqual([{ name: 'a', value: '5', domain: '.x.com', path: '/', expires: 1900000000, httpOnly: false, secure: false, sameSite: 'none' }]);
    expect(parseCookies('[{"name":"a","value":"v","domain":".a.com","session":true,"expirationDate":5,"sameSite":"unspecified"}]')[0].expires).toBeUndefined();
  });
  it('parses Name=Value with default domain', () => {
    const c = parseCookies('a=1; b=x=y\nc=3', { defaultDomain: 'Example.com' });
    expect(c.map((x) => [x.name, x.value, x.domain])).toEqual([['a', '1', 'example.com'], ['b', 'x=y', 'example.com'], ['c', '3', 'example.com']]);
    expect(() => parseCookies('a=1')).toThrow(CookieParseError);
    expect(serializeCookies(c, 'header')).toBe('a=1; b=x=y; c=3');
  });
  it('rejects malformed input', () => {
    expect(() => parseCookies('{not json')).toThrow(CookieParseError);
    expect(() => parseCookies('{"a":1}')).toThrow(/array/);
    expect(() => parseCookies('[{"value":"x","domain":"a.com"}]')).toThrow(/name/);
    expect(() => parseCookies('[{"name":"a"}]')).toThrow(/domain/);
    expect(() => parseCookies('a.com\tTRUE\t/\tFALSE\n', { format: 'netscape' })).toThrow(/7/);
    expect(() => parseCookies('a.com\tTRUE\t/\tFALSE\tnotnum\tn\tv', { format: 'netscape' })).toThrow(/expiry/);
    expect(() => parseCookies('garbage', { defaultDomain: 'a.com' })).toThrow(/Name=Value/);
  });
  it('converts to/from CDP', () => {
    const cdp = toCdpCookies(cookies);
    expect(cdp[0]).toEqual({ name: 'sid', value: 'abc=123', domain: '.example.com', path: '/', expires: 1900000000, httpOnly: true, secure: true, sameSite: 'Lax' });
    expect(cdp[1].expires).toBe(-1);
    expect(cdp[1].sameSite).toBeUndefined();
    expect(cdp[2].sameSite).toBe('None');
    expect(fromCdpCookies(cdp.map((c) => ({ ...c, session: c.expires === -1 })))).toEqual(cookies);
    expect(fromCdpCookies([{ name: 'n', value: 'v', domain: 'A.com', path: '', expires: -1, httpOnly: false, secure: false, sameSite: 'Strict', session: true }]))
      .toEqual([{ name: 'n', value: 'v', domain: 'a.com', path: '/', httpOnly: false, secure: false, sameSite: 'strict' }]);
  });
  it('localStorage shapes', () => {
    const e = parseLocalStorage('{"https://a.com/x":{"k":"v","n":1}}');
    expect(e).toEqual([{ origin: 'https://a.com', items: { k: 'v', n: '1' } }]);
    expect(parseLocalStorage(serializeLocalStorage(e))).toEqual(e);
    expect(parseLocalStorage('[{"origin":"https://b.com","localStorage":{"a":"b"}}]')[0].items.a).toBe('b');
    expect(() => parseLocalStorage('{"notaurl":{}}')).toThrow(CookieParseError);
    expect(() => parseLocalStorage('[{"items":{}}]')).toThrow(/origin/);
    expect(() => parseLocalStorage('3')).toThrow();
    const script = localStorageRestoreScript({ origin: 'https://a.com', items: { 'k"</script>': "v'\n" } });
    const store: Record<string, string> = {};
    const r = new Function('localStorage', `return ${script}`)({ setItem: (k: string, v: string) => { store[k] = v; } });
    expect(r).toBe(1);
    expect(store).toEqual({ 'k"</script>': "v'\n" });
  });
});

describe('macros', () => {
  const ctx = { counter: 7, now: new Date('2026-03-05T23:59:00Z'), login: 'bob', email: 'Al.ice@mail.example.com' };
  it('expands all macros, case/space-insensitive', () => {
    expect(expandMacros('{{COUNT.ID}}-{{ date }}-{{auth.login}}-{{EMAIL.LOGIN}}@{{EMAIL.DOMAIN}}', ctx)).toBe('7-2026-03-05-bob-Al.ice@mail.example.com');
  });
  it('errors on unknown or data-less macros', () => {
    expect(() => expandMacros('{{NOPE}}', ctx)).toThrow(MacroError);
    expect(() => expandMacros('{{AUTH.LOGIN}}', { counter: 1 })).toThrow(MacroError);
    expect(() => expandMacros('{{EMAIL.LOGIN}}', { counter: 1, login: 'noat' })).toThrow(MacroError);
    expect(expandMacros('{{EMAIL.LOGIN}}', { counter: 1, login: 'x@y.z' })).toBe('x');
    expect(expandMacros('no macros { }', ctx)).toBe('no macros { }');
  });
});

describe('proxy parsing', () => {
  it('handles formats', () => {
    expect(parseProxy('1.2.3.4:8080')).toEqual({ type: 'http', host: '1.2.3.4', port: 8080 });
    expect(parseProxy('socks5://u:p%40ss@h.com:1080')).toEqual({ type: 'socks5', host: 'h.com', port: 1080, username: 'u', password: 'p@ss' });
    expect(parseProxy('h.com:80:user:pw')).toEqual({ type: 'http', host: 'h.com', port: 80, username: 'user', password: 'pw' });
    expect(parseProxy('user:pw@h.com:3128')).toMatchObject({ username: 'user', password: 'pw', port: 3128 });
    expect(parseProxy('http://[::1]:9')).toEqual({ type: 'http', host: '::1', port: 9 });
  });
  it('rejects bad proxies', () => {
    for (const bad of ['', 'host', 'h:99999', 'h:0', 'h:abc', 'ftp://h:1', 'a:b:c', ':80']) expect(() => parseProxy(bad), bad).toThrow();
  });
});

describe('bulk import', () => {
  const now = new Date('2026-01-02T00:00:00Z');
  it('autodetects delimiters', () => {
    expect(detectDelimiter('a\tb\tc')).toBe('\t');
    expect(detectDelimiter('a;b;c')).toBe(';');
    expect(detectDelimiter('"a,b,c";x;y')).toBe(';');
    expect(detectDelimiter('single')).toBe(',');
  });
  it('parses quoted CSV, CRLF, BOM, embedded newlines', () => {
    const r = parseDelimited('﻿a,"b,1","c ""q"""\r\n\r\n"x\ny",2,\r\n', ',');
    expect(r).toEqual([{ line: 1, cells: ['a', 'b,1', 'c "q"'] }, { line: 3, cells: ['x\ny', '2', ''] }]);
    expect(() => parseDelimited('"open', ',')).toThrow(BulkImportError);
  });
  it('imports with header, macros, groups, tags, proxy and tabs', () => {
    const csv = [
      'Name,Group,Tags,Proxy,Urls,Login,Email,OS,Notes',
      'shop-{{COUNT.ID}}-{{DATE}},G1,"a, b;A",socks5://h:1080,"example.com  https://b.org/x",,,mac,note {{COUNT.ID}}',
      '{{AUTH.LOGIN}}-acct,,,,,carol,,,',
      'mail-{{EMAIL.LOGIN}},,,,,,dave@x.com,linux,',
    ].join('\n');
    const r = parseBulkImport(csv, { now, startCount: 10, seed: (i) => i + 1 });
    expect(r.errors).toEqual([]);
    expect(r.rows.map((x) => x.data.name)).toEqual(['shop-10-2026-01-02', 'carol-acct', 'mail-dave']);
    expect(r.rows[0].data).toMatchObject({ group: 'G1', tags: ['a', 'b'], notes: 'note 10', proxy: { type: 'socks5', host: 'h', port: 1080 }, fingerprint: { seed: 1, os: 'macos' } });
    expect(r.rows[0].startTabs).toEqual(['https://example.com/', 'https://b.org/x']);
    expect(r.rows[0].line).toBe(2);
    expect(r.rows[2].data.fingerprint.os).toBe('linux');
    expect(r.rows[1].data.fingerprint.os).toBe('windows');
  });
  it('reports per-row errors without aborting', () => {
    const urls = Array.from({ length: MAX_START_TABS + 1 }, (_, i) => `a${i}.com`).join(' ');
    const csv = [
      'name,proxy,urls,os,notes', 'ok1,,,,', 'badproxy,h:99999,,,', `tabs,,${urls},,`, 'badmacro-{{WAT}},,,,', 'badurl,,ftp://x.com,,', 'bados,,,beos,', 'ok2,1.1.1.1:80,,,',
    ].join('\n');
    const r = parseBulkImport(csv);
    expect(r.rows.map((x) => x.data.name)).toEqual(['ok1', 'ok2']);
    expect(r.errors.map((e) => e.line)).toEqual([3, 4, 5, 6, 7]);
    expect(r.errors[1].message).toMatch(/Too many start tabs/);
    expect(r.errors[2].message).toMatch(/Unknown macro/);
  });
  it('allows exactly 10 start tabs', () => {
    const urls = Array.from({ length: 10 }, (_, i) => `a${i}.com`).join(' ');
    expect(parseBulkImport(`name,urls\nx,${urls}`).rows[0].startTabs).toHaveLength(10);
  });
  it('detects duplicates in file and against existing, case-insensitively', () => {
    const r = parseBulkImport('name\nA\na\nB\nexisting', { existingNames: ['Existing'] });
    expect(r.rows.map((x) => x.data.name)).toEqual(['A', 'B']);
    expect(r.duplicates).toEqual([{ line: 3, name: 'a' }, { line: 5, name: 'existing' }]);
    expect(r.errors).toHaveLength(2);
  });
  it('supports TSV, headerless defaults and columnMap by index/name', () => {
    expect(parseBulkImport('p1\tgrp\tt1;t2\nsecond\t\t').rows.map((x) => [x.data.name, x.data.group, x.data.tags])).toEqual([['p1', 'grp', ['t1', 't2']], ['second', undefined, []]]);
    const m = parseBulkImport('x,y\n1,P{{COUNT.ID}}', { hasHeader: true, columnMap: { name: 'y' } });
    expect(m.rows[0].data.name).toBe('P1');
    const n = parseBulkImport('ignored;NAME\n', { delimiter: ';', hasHeader: false, columnMap: { name: 1 } });
    expect(n.rows[0].data.name).toBe('NAME');
    expect(() => parseBulkImport('a,b\n1,2', { columnMap: { name: 'zzz' } })).toThrow(BulkImportError);
    expect(() => parseBulkImport('a,b', { hasHeader: false, columnMap: { name: 'a' } })).toThrow(BulkImportError);
  });
  it('proxy-only TXT lines get default names; empty input is empty', () => {
    const r = parseBulkImport('1.1.1.1:80\n2.2.2.2:80', { columnMap: { proxy: 0 }, defaultName: 'px-{{COUNT.ID}}', delimiter: '\t' });
    expect(r.rows.map((x) => x.data.name)).toEqual(['px-1', 'px-2']);
    expect(parseBulkImport('').rows).toEqual([]);
    expect(parseBulkImport('\n \n').rows).toEqual([]);
  });
  it('rejects over-long names', () => {
    expect(parseBulkImport('name\n' + 'x'.repeat(101)).errors[0].message).toMatch(/longer/);
  });
});

describe('templates', () => {
  it('enforces limits and unique names, round-trips', () => {
    const s = new TemplateStore({ maxTemplates: 2, maxTags: 2, maxStartUrls: 1 }, () => 1000);
    const a = s.create({ name: 'A', tags: ['x'] });
    expect(() => s.create({ name: 'a' })).toThrow(TemplateError);
    expect(() => s.create({ name: 'B', tags: ['1', '2', '3'] })).toThrow(/tags/);
    expect(() => s.create({ name: 'B', startUrls: ['https://a.com', 'https://b.com'] })).toThrow(/start URLs/);
    s.create({ name: 'B' });
    expect(() => s.create({ name: 'C' })).toThrow(/limit/);
    expect(() => s.create({ name: '  ' })).toThrow();
    const u = s.update(a.id, { notes: 'n', name: 'A2' });
    expect(u.name).toBe('A2');
    expect(() => s.update(a.id, { name: 'B' })).toThrow(/exists/);
    expect(() => s.update('nope', {})).toThrow(/No such/);
    const loaded = TemplateStore.load(s.serialize(), { maxTemplates: 2, maxTags: 2, maxStartUrls: 1 });
    expect(loaded.list()).toEqual(s.list());
    expect(s.delete(a.id)).toBe(true);
    expect(s.list()).toHaveLength(1);
    expect(() => TemplateStore.load('{"v":2}')).toThrow(TemplateError);
    expect(() => TemplateStore.load('nope')).toThrow(TemplateError);
    expect(() => TemplateStore.load('{"v":1,"templates":[{"x":1}]}')).toThrow(/Malformed/);
  });
  it('returns copies', () => {
    const s = new TemplateStore();
    const t = s.create({ name: 'T', tags: ['a'] });
    t.tags.push('mutated');
    expect(s.get(t.id)!.tags).toEqual(['a']);
  });
  it('applies a template to a new profile', () => {
    const s = new TemplateStore();
    const t = s.create({
      name: 'Shop', namePattern: 'shop-{{COUNT.ID}}', group: 'G', tags: ['t'], notes: 'made {{DATE}}',
      proxy: { type: 'http', host: 'h', port: 1 }, fingerprint: { os: 'linux', timezone: 'UTC' }, startUrls: ['https://a.com/'],
    });
    const now = new Date('2026-05-06T00:00:00Z');
    const r1 = applyTemplate(t, { counter: 3, now, seed: 99 });
    expect(r1.data).toEqual({
      name: 'shop-3', group: 'G', tags: ['t'], notes: 'made 2026-05-06', proxy: { type: 'http', host: 'h', port: 1 },
      fingerprint: { os: 'linux', timezone: 'UTC', seed: 99 },
    });
    expect(r1.startTabs).toEqual(['https://a.com/']);
    r1.data.tags.push('z'); r1.startTabs.push('q');
    expect(t.tags).toEqual(['t']);
    expect(t.startUrls).toEqual(['https://a.com/']);
    const a = applyTemplate(t, { counter: 1 }), b = applyTemplate(t, { counter: 2 });
    expect(a.data.fingerprint.seed).not.toBe(b.data.fingerprint.seed);
    expect(applyTemplate(t, { name: 'custom' }).data.name).toBe('custom');
    expect(() => applyTemplate(t, { counter: 3, existingNames: ['SHOP-3'] })).toThrow(/already exists/);
    expect(applyTemplate(s.create({ name: 'Bare' }), {}).data).toMatchObject({ name: 'Profile 1', tags: [], fingerprint: { os: 'windows' } });
  });
});

describe('HistoryLog', () => {
  it('records, filters and round-trips', () => {
    let t = 100;
    const log = new HistoryLog(() => t);
    log.record({ profileId: 'p1', action: 'created', user: 'alice' });
    t = 200; log.record({ profileId: 'p1', action: 'started', user: 'bob' });
    t = 300; log.record({ profileId: 'p2', action: 'tags_changed', before: ['a'], after: ['a', 'b'] });
    t = 400; log.record({ profileId: 'p1', action: 'cookies_imported', details: { count: 3 } });
    expect(log.forProfile('p1').map((e) => e.action)).toEqual(['created', 'started', 'cookies_imported']);
    expect(log.query({ user: 'bob' })).toHaveLength(1);
    expect(log.query({ user: 'local' }).map((e) => e.seq)).toEqual([3, 4]);
    expect(log.query({ action: ['created', 'started'] })).toHaveLength(2);
    expect(log.query({ action: 'created' })).toHaveLength(1);
    expect(log.query({ from: 200, to: 300 }).map((e) => e.seq)).toEqual([2, 3]);
    expect(log.query({ profileId: 'p1', from: 250 })).toHaveLength(1);
    expect(log.query({ profileId: 'zzz' })).toEqual([]);
    const loaded = HistoryLog.load(log.serialize());
    expect(loaded.query()).toEqual(log.query());
    loaded.record({ profileId: 'p3', action: 'trashed' });
    expect(loaded.query().at(-1)!.seq).toBe(5);
  });
  it('is append-only: returned events are copies', () => {
    const log = new HistoryLog();
    const e = log.record({ profileId: 'p', action: 'notes_changed', before: 'a', after: 'b' });
    e.after = 'tampered';
    log.query()[0].user = 'evil';
    expect(log.query()[0]).toMatchObject({ after: 'b', user: 'local' });
    expect('delete' in log).toBe(false);
  });
  it('redacts secrets in before/after', () => {
    const log = new HistoryLog();
    log.record({ profileId: 'p', action: 'proxy_changed', before: { host: 'a', password: 'hunter2' }, after: { host: 'b', username: 'u', password: 'swordfish' } });
    expect(log.serialize()).not.toMatch(/hunter2|swordfish/);
    expect(log.query()[0].after).toEqual({ host: 'b', username: 'u', password: '***' });
  });
  it('rejects bad input', () => {
    const log = new HistoryLog();
    expect(() => log.record({ profileId: '', action: 'created' })).toThrow();
    expect(() => log.record({ profileId: 'p', action: 'nope' as any })).toThrow(/Unknown/);
    expect(() => HistoryLog.load('x')).toThrow();
    expect(() => HistoryLog.load('{"v":1,"events":[{"seq":2}]}')).toThrow(/Malformed/);
  });
});

const mk = (id: string, over: Partial<OrganizedProfile> = {}): OrganizedProfile => ({
  id, name: id, tags: [], createdAt: 1, fingerprint: { seed: 1, os: 'windows' }, ...over,
});

describe('encrypted bundle', () => {
  const profiles: Profile[] = [
    mk('11111111', { name: 'Shop One', tags: ['a'], proxy: { type: 'socks5', host: 'h', port: 1, username: 'u', password: 'PROXYSECRET' } }),
    mk('22222222', { name: 'Two', group: 'g', notes: 'ünïcode ✓' }),
  ];
  const extras = { '11111111': { cookies } };

  it('round-trips profiles and extras', () => {
    const b = exportBundle(profiles, 'pw', extras, 12345);
    const out = importBundle(b, 'pw');
    expect(out.profiles).toEqual(profiles);
    expect(out.extras).toEqual(extras);
    expect(out.exportedAt).toBe(12345);
  });
  it('is encrypted, salted and randomized', () => {
    const a = exportBundle(profiles, 'pw'), b = exportBundle(profiles, 'pw');
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(0, 4).toString()).toBe('ABXB');
    expect(a.toString('latin1')).not.toMatch(/PROXYSECRET|Shop One/);
  });
  it('rejects wrong password', () => {
    const b = exportBundle(profiles, 'pw');
    expect(() => importBundle(b, 'PW')).toThrow(BundleError);
    try { importBundle(b, 'nope'); } catch (e) { expect((e as BundleError).code).toBe('auth-failed'); }
    expect(() => importBundle(b, '')).toThrow(/Password/);
    expect(() => exportBundle(profiles, '')).toThrow(BundleError);
  });
  it('detects tampering at every region', () => {
    const b = exportBundle(profiles, 'pw');
    // salt (5..20), iv (21..32), tag (33..48), ciphertext (49..end)
    for (const pos of [5, 20, 21, 32, 33, 48, 49, b.length - 1, Math.floor(b.length / 2)]) {
      const t = Buffer.from(b); t[pos] ^= 0x01;
      expect(() => importBundle(t, 'pw'), `byte ${pos}`).toThrow(BundleError);
    }
    expect(() => importBundle(b.subarray(0, b.length - 1), 'pw')).toThrow(BundleError);
    expect(() => importBundle(Buffer.concat([b, Buffer.from([0])]), 'pw')).toThrow(BundleError);
  });
  it('rejects bad magic, version, and truncated input', () => {
    const b = exportBundle(profiles, 'pw');
    const badMagic = Buffer.from(b); badMagic[0] = 0x58;
    expect(() => importBundle(badMagic, 'pw')).toThrow(/Not an ABX/);
    const v = Buffer.from(b); v[4] = 9;
    try { importBundle(v, 'pw'); expect.unreachable(); } catch (e) { expect((e as BundleError).code).toBe('unsupported-version'); }
    expect(() => importBundle(Buffer.alloc(3), 'pw')).toThrow(/Not an ABX/);
    expect(() => importBundle(Buffer.from('ABXB'), 'pw')).toThrow(BundleError);
  });
  it('handles empty profile list', () => {
    expect(importBundle(exportBundle([], 'p'), 'p').profiles).toEqual([]);
  });
});

describe('organize helpers', () => {
  const ps: OrganizedProfile[] = [
    mk('1', { name: 'p10', group: 'B', tags: ['Red', 'vip'], status: 'active', createdAt: 30, notes: 'Alpha site' }),
    mk('2', { name: 'p2', group: 'A', tags: ['red'], status: 'banned', createdAt: 10 }),
    mk('3', { name: 'p1', tags: ['vip'], createdAt: 20 }),
    mk('4', { name: 'gone', group: 'A', tags: ['red'], createdAt: 5, deletedAt: 99 }),
  ];
  it('filters', () => {
    const ids = (f: Parameters<typeof filterProfiles>[1]) => filterProfiles(ps, f).map((p) => p.id);
    expect(ids({})).toEqual(['1', '2', '3']);
    expect(ids({ includeTrashed: true })).toEqual(['1', '2', '3', '4']);
    expect(ids({ group: 'A' })).toEqual(['2']);
    expect(ids({ group: null })).toEqual(['3']);
    expect(ids({ tags: ['RED', 'vip'] })).toEqual(['1']);
    expect(ids({ anyTag: ['vip', 'nope'] })).toEqual(['1', '3']);
    expect(ids({ status: 'banned' })).toEqual(['2']);
    expect(ids({ status: null })).toEqual(['3']);
    expect(ids({ search: 'ALPHA' })).toEqual(['1']);
    expect(ids({ search: 'p1' })).toEqual(['1', '3']);
  });
  it('sorts stably without mutating', () => {
    const before = ps.map((p) => p.id);
    expect(sortProfiles(ps, 'name').map((p) => p.name)).toEqual(['gone', 'p1', 'p2', 'p10']);
    expect(sortProfiles(ps, 'name', 'desc').map((p) => p.name)).toEqual(['p10', 'p2', 'p1', 'gone']);
    expect(sortProfiles(ps, 'createdAt', 'desc').map((p) => p.id)).toEqual(['1', '3', '2', '4']);
    expect(sortProfiles(ps, 'group').map((p) => p.id)).toEqual(['2', '4', '1', '3']);
    expect(sortProfiles(ps, 'group', 'desc').map((p) => p.id)).toEqual(['1', '2', '4', '3']);
    expect(sortProfiles(ps, 'status').map((p) => p.id)).toEqual(['1', '2', '3', '4']);
    expect(ps.map((p) => p.id)).toEqual(before);
  });
  it('bulk tag/group/status are pure and normalize', () => {
    const a = bulkAddTags(ps, ['1', '3', 'missing'], [' red ', 'new', 'NEW']);
    expect(a.find((p) => p.id === '1')!.tags).toEqual(['Red', 'vip', 'new']);
    expect(a.find((p) => p.id === '3')!.tags).toEqual(['vip', 'red', 'new']);
    expect(a.find((p) => p.id === '2')).toBe(ps[1]);
    expect(ps[0].tags).toEqual(['Red', 'vip']);
    expect(bulkRemoveTags(ps, ['1'], ['RED'])[0].tags).toEqual(['vip']);
    expect(bulkSetTags(ps, ['2'], ['x', 'X', ''])[1].tags).toEqual(['x']);
    expect(bulkSetGroup(ps, ['3'], 'Z')[2].group).toBe('Z');
    expect('group' in bulkSetGroup(ps, ['1'], '')[0]).toBe(false);
    expect(bulkSetStatus(ps, ['3'], 'active')[2].status).toBe('active');
    expect('status' in bulkSetStatus(ps, ['1'])[0]).toBe(false);
  });
  it('lists groups and tags (ignoring trashed)', () => {
    expect(listGroups(ps)).toEqual([{ group: 'A', count: 1 }, { group: 'B', count: 1 }, { group: null, count: 1 }]);
    expect(listTags(ps)).toEqual([{ tag: 'Red', count: 2 }, { tag: 'vip', count: 2 }]);
  });
});
