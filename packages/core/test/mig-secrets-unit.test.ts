import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretsAdapter, SecretsError, decryptV10, encryptV10, schemeOf, chromeUsToUnixMs, unixMsToChromeUs, DPAPI_ARGS, dpapiChildEnv } from '../src/migrate/secrets/index.js';
import type { BrowserSession, Dpapi } from '../src/migrate/secrets/index.js';
import { collectPasswordsOffline, writePasswords } from '../src/migrate/secrets/passwords.js';
import { collectCookiesOffline } from '../src/migrate/secrets/cookies.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dirs: string[] = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'abx-msu-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const KEY = randomBytes(32);
const fakeDpapi = (key: Buffer = KEY): Dpapi => ({ unprotect: async () => Buffer.from(key) });
const localState = (dir: string) => writeFileSync(join(dir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), randomBytes(20)]).toString('base64') } }));

function loginDb(dir: string, extraCols = '', rows: Array<Record<string, unknown>> = []) {
  mkdirSync(join(dir, 'Default'), { recursive: true });
  const db = new DatabaseSync(join(dir, 'Default', 'Login Data'));
  db.exec(`CREATE TABLE logins (origin_url VARCHAR NOT NULL, action_url VARCHAR, username_element VARCHAR, username_value VARCHAR, password_element VARCHAR, password_value BLOB, signon_realm VARCHAR NOT NULL, date_created INTEGER NOT NULL, blacklisted_by_user INTEGER NOT NULL, scheme INTEGER NOT NULL${extraCols}, UNIQUE (origin_url, username_element, username_value, password_element, signon_realm))`);
  for (const r of rows) {
    const k = Object.keys(r);
    db.prepare(`INSERT INTO logins (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...(Object.values(r) as never[]));
  }
  db.close();
}
const row = (over: Record<string, unknown>) => ({ origin_url: 'https://a.test/', signon_realm: 'https://a.test/', username_value: 'u', date_created: 13300000000000000n, blacklisted_by_user: 0, scheme: 0, ...over });

describe('crypto helpers', () => {
  it('v10 round trip, tampering, schemes, chrome time', () => {
    const blob = encryptV10(Buffer.from('FAKE-secret'), KEY);
    expect(schemeOf(blob)).toBe('v10');
    expect(decryptV10(blob, KEY).toString()).toBe('FAKE-secret');
    blob[blob.length - 1] ^= 1;
    expect(() => decryptV10(blob, KEY)).toThrow();
    expect(() => decryptV10(Buffer.from('v10abc'), KEY)).toThrow();
    expect(schemeOf(Buffer.from('v20xxxx'))).toBe('v20');
    expect(schemeOf(Buffer.alloc(0))).toBe('empty');
    expect(schemeOf(Buffer.from([1, 0, 0, 0, 0xd0]))).toBe('legacy-dpapi');
    expect(chromeUsToUnixMs(unixMsToChromeUs(1700000000123))).toBe(1700000000123);
    expect(chromeUsToUnixMs(0)).toBeUndefined();
  });
  it('dpapi child gets fixed argv without data and an allow-listed env', () => {
    expect(DPAPI_ARGS.join(' ')).not.toMatch(/FAKE/);
    const env = dpapiChildEnv({ PATH: 'x', SystemRoot: 'C:\\Windows', MY_API_KEY: 'FAKE-key' } as NodeJS.ProcessEnv);
    expect(env.MY_API_KEY).toBeUndefined();
    expect(env.PATH).toBe('x');
  });
});

describe('passwords offline', () => {
  it('reads v10, counts v20/corrupt, carries blocked rows, handles missing optional columns', () => {
    const d = mk();
    loginDb(d, '', [
      row({ username_value: 'ok', password_value: encryptV10(Buffer.from('FAKE-pw'), KEY) }),
      row({ username_value: 'v20', password_value: Buffer.from('v20' + 'x'.repeat(40)) }),
      row({ username_value: 'bad', password_value: encryptV10(Buffer.from('FAKE'), randomBytes(32)) }),
      row({ origin_url: 'https://n.test/', signon_realm: 'https://n.test/', username_value: '', password_value: Buffer.alloc(0), blacklisted_by_user: 1 }),
    ]);
    const r = collectPasswordsOffline(join(d, 'Default', 'Login Data'), KEY, tmpdir());
    expect(r.entries.map((e) => e.usernameValue).sort()).toEqual(['', 'ok']);
    expect(r.entries.find((e) => e.usernameValue === 'ok')?.password).toBe('FAKE-pw');
    expect(r.skippedV20).toBe(1);
    expect(r.skippedOther).toBe(1);
    expect(JSON.stringify(r.warnings)).not.toContain('FAKE');
  });
  it('missing table, missing columns, no key', () => {
    const d = mk();
    mkdirSync(join(d, 'Default'));
    const db = new DatabaseSync(join(d, 'Default', 'Login Data')); db.exec('CREATE TABLE meta(key,value)'); db.close();
    expect(collectPasswordsOffline(join(d, 'Default', 'Login Data'), KEY, tmpdir()).warnings[0]).toMatch(/no "logins" table/);
    const d2 = mk();
    mkdirSync(join(d2, 'Default'));
    const db2 = new DatabaseSync(join(d2, 'Default', 'Login Data')); db2.exec('CREATE TABLE logins(origin_url TEXT)'); db2.close();
    expect(collectPasswordsOffline(join(d2, 'Default', 'Login Data'), KEY, tmpdir()).warnings[0]).toMatch(/unexpected schema/);
    const d3 = mk();
    loginDb(d3, '', [row({ password_value: encryptV10(Buffer.from('FAKE'), KEY) })]);
    expect(collectPasswordsOffline(join(d3, 'Default', 'Login Data'), undefined, tmpdir()).skippedOther).toBe(1);
  });
  it('writePasswords writes only existing columns, replaces duplicates, and cleans temp copies', () => {
    const d = mk();
    loginDb(d, ', date_last_used INTEGER NOT NULL DEFAULT 0');
    const e = { originUrl: 'https://a.test/', signonRealm: 'https://a.test/', usernameValue: 'u', password: 'FAKE-1', dateCreated: 1700000000000 };
    const f = join(d, 'Default', 'Login Data');
    expect(writePasswords(f, [e, { ...e, password: 'FAKE-2' }], KEY, Date.now())).toBe(2);
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith('abx-sec-')).length;
    const r = collectPasswordsOffline(f, KEY, tmpdir());
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]!.password).toBe('FAKE-2');
    expect(r.entries[0]!.dateCreated).toBe(1700000000000);
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith('abx-sec-')).length).toBe(before);
  });
});

describe('cookies offline', () => {
  it('strips the v24 host hash, skips v20 and partitioned cookies', async () => {
    const { createHash } = await import('node:crypto');
    const d = mk();
    mkdirSync(join(d, 'Default', 'Network'), { recursive: true });
    const db = new DatabaseSync(join(d, 'Default', 'Network', 'Cookies'));
    db.exec('CREATE TABLE meta(key,value); INSERT INTO meta VALUES(\'version\',\'24\'); CREATE TABLE cookies(host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, samesite INTEGER)');
    const ins = db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    const enc = (host: string, v: string) => encryptV10(Buffer.concat([createHash('sha256').update(host).digest(), Buffer.from(v)]), KEY);
    ins.run('.a.test', '', 'c1', '', enc('.a.test', 'FAKE-v'), '/', 13400000000000000n, 1, 1, 1, 1);
    ins.run('.a.test', '', 'c2', '', Buffer.from('v20' + 'y'.repeat(40)), '/', 13400000000000000n, 0, 0, 1, -1);
    ins.run('.a.test', 'https://top.test', 'c3', '', enc('.a.test', 'FAKE-p'), '/', 13400000000000000n, 0, 0, 1, -1);
    db.close();
    const r = collectCookiesOffline(join(d, 'Default', 'Network', 'Cookies'), KEY, tmpdir());
    expect(r.cookies).toHaveLength(1);
    expect(r.cookies[0]).toMatchObject({ name: 'c1', value: 'FAKE-v', domain: '.a.test', secure: true, httpOnly: true, sameSite: 'lax' });
    expect(r.skippedV20).toBe(1);
    expect(r.skippedOther).toBe(1);
  });
});

describe('adapter with fakes', () => {
  const fakeBrowser = (cookies: unknown[], log: string[] = []) => async () => {
    const s: BrowserSession = {
      send: async (m: string, p?: Record<string, unknown>) => { log.push(m); if (m === 'Storage.getCookies') return { cookies }; if (m === 'Storage.setCookies') { cookies.push(...((p as any).cookies as unknown[])); } return {}; },
      close: async () => { log.push('close'); },
    };
    return s;
  };

  it('refuses a running profile; collect of an empty profile is empty', async () => {
    const d = mk();
    const a = createSecretsAdapter({ dpapi: fakeDpapi(), launchBrowser: fakeBrowser([]), isRunning: () => true });
    await expect(a.collect({ profileId: 'p', userDataDir: d, engineBinary: 'x' })).rejects.toMatchObject({ code: 'browser_running' });
    await expect(a.apply({ profileId: 'p', userDataDir: d, engineBinary: 'x' }, { cookies: [], passwords: [], warnings: [], stats: { cookies: 0, passwords: 0, skippedCookies: 0, skippedPasswords: 0 } })).rejects.toBeInstanceOf(SecretsError);
    const b = createSecretsAdapter({ dpapi: fakeDpapi(), launchBrowser: fakeBrowser([]), isRunning: () => false, platform: 'win32' });
    const p = await b.collect({ profileId: 'p', userDataDir: d, engineBinary: 'x' });
    expect(p.stats).toEqual({ cookies: 0, passwords: 0, skippedCookies: 0, skippedPasswords: 0 });
  });

  it('browser failure falls back to offline; apply sends chunks, extends session cookies, no secrets leak', async () => {
    const d = mk();
    localState(d);
    loginDb(d, '', [row({ password_value: encryptV10(Buffer.from('FAKE-pw'), KEY) })]);
    const progress: string[] = [];
    const a = createSecretsAdapter({
      dpapi: fakeDpapi(), isRunning: () => false, platform: 'win32',
      launchBrowser: async () => { throw new SecretsError('browser_start_failed', 'nope'); },
    });
    const p = await a.collect({ profileId: 'p', userDataDir: d, engineBinary: 'x', onProgress: (m) => progress.push(m) });
    expect(p.passwords[0]?.password).toBe('FAKE-pw');
    expect(p.warnings.join(' ')).toMatch(/falling back/);
    expect(JSON.stringify([progress, p.warnings])).not.toContain('FAKE');

    const sent: unknown[] = [];
    const calls: string[] = [];
    const nowMs = 1_700_000_000_000;
    const b = createSecretsAdapter({ dpapi: fakeDpapi(), isRunning: () => false, platform: 'linux', launchBrowser: fakeBrowser(sent, calls), now: () => nowMs, cookieChunkSize: 2, sessionCookieTtlSeconds: 1000 });
    const ck = (name: string, expires?: number) => ({ name, value: 'FAKE-' + name, domain: 'a.test', path: '/', httpOnly: false, secure: false, ...(expires ? { expires } : {}) });
    const res = await b.apply({ profileId: 'p', userDataDir: mk(), engineBinary: 'x' }, { cookies: [ck('a', nowMs / 1000 + 50), ck('s'), ck('old', nowMs / 1000 - 5), ck('b', nowMs / 1000 + 60)], passwords: [], warnings: [], stats: { cookies: 4, passwords: 0, skippedCookies: 0, skippedPasswords: 0 } });
    expect(res.cookies).toBe(3);
    expect(calls.filter((c) => c === 'Storage.setCookies')).toHaveLength(2);
    expect((sent as Array<{ name: string; expires: number }>).find((c) => c.name === 's')!.expires).toBe(nowMs / 1000 + 1000);
    expect(res.warnings.join(' ')).toMatch(/expired/);
    expect(JSON.stringify(res)).not.toContain('FAKE');
  });

  it('describe reports schemes without secrets', async () => {
    const d = mk();
    localState(d);
    loginDb(d, '', [row({ password_value: encryptV10(Buffer.from('FAKE'), KEY) }), row({ username_value: 'z', password_value: Buffer.from('v20' + 'q'.repeat(30)) })]);
    const a = createSecretsAdapter({ dpapi: fakeDpapi(), platform: 'win32' });
    const r = await a.describe({ userDataDir: d, engineBinary: process.execPath });
    expect(r.passwords.scheme).toBe('v10+v20');
    expect(r.passwords.note).toMatch(/app-bound/);
    expect(JSON.stringify(r)).not.toContain('FAKE');
    expect(existsSync(d)).toBe(true);
  });
});
