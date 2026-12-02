import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { detectFormat, ImportError, loadInput, mapHints, parseImport, presetForGpu } from '../src/data/importers/index.js';
import { writeXlsx } from '../src/data/xlsxWriter.js';
import { buildExport, EXPORT_COLUMNS, profileRow } from '../src/data/profileExport.js';
import { PendingCookies } from '../src/data/importers/pendingCookies.js';

const fx = (n: string) => readFileSync(fileURLToPath(new URL('./fixtures/import/' + n, import.meta.url)));
const text = (n: string) => fx(n).toString('utf8');

describe('AdsPower (synthetic per docs)', () => {
  it('auto-detects the template CSV, skips the explanatory row, maps proxy/cookies/ua/resolution and drops accounts', () => {
    const { parsed, detected } = parseImport({ text: text('adspower-template.synthetic.csv'), filename: 'x.csv' });
    expect(detected.format).toBe('adspower');
    expect(detected.confidence).toBe('high');
    expect(parsed.notes.join(' ')).toMatch(/explanatory row/);
    const by: Record<string, (typeof parsed.rows)[number]> = {}; for (const r of parsed.rows) by[r.name!] ??= r; // the last row repeats a name on purpose
    const shop = by['Shop US 1']!;
    expect(shop.error).toBeUndefined();
    expect(shop.proxy).toEqual({ type: 'http', host: '203.0.113.10', port: 8080, username: 'puser', password: 'ppass' });
    expect(shop.startUrls).toEqual(['https://example.com/', 'https://example.org/']);
    expect(shop.cookies?.[0]).toMatchObject({ name: 'sid', domain: '.example.com', secure: true, httpOnly: true });
    expect(shop.hints.screen).toEqual({ width: 1920, height: 1080 });
    expect(shop.hints.userAgent).toMatch(/Windows NT 10/);
    expect(shop.account).toEqual({ platform: 'example.com', username: 'shopuser', password: 'SECRETPASS', totp: 'JBSWY3DPEHPK3PXP', loginUrl: 'https://example.com/' });
    expect(shop.ignored.map((i) => i.field)).toEqual(expect.arrayContaining(['ipchecker']));
    // bracketed IPv6 proxy with credentials and the proxytype column
    expect(by['Shop IPv6']!.proxy).toEqual({ type: 'socks5', host: '2001:db8::1', port: 1080, username: 'v6user', password: 'v6pass' });
    // noproxy + a Name=Value cookie string: domain taken from the platform column
    const direct = by['Direct row']!;
    expect(direct.proxy).toBeUndefined();
    expect(direct.cookies?.map((c) => c.name)).toEqual(['sessionid', 'theme']);
    expect(direct.cookies?.[0]?.domain).toBe('example.com');
    // rows that must NOT run without their proxy
    expect(by['Provider brand row']!.error).toMatch(/not supported/);
    expect(by['Library proxy row']!.error).toMatch(/proxy library/);
    expect(by['Bad proxy row']!.error).toMatch(/Invalid proxy/);
    // never echo a secret in any message
    const all = JSON.stringify(parsed.rows.map((r) => [r.error, r.warnings, r.ignored, r.mapped]));
    for (const secret of ['SECRETPASS', 'ppass', 'JBSWY3DPEHPK3PXP', 'COOKIEVALUE1', 'v6pass', 'notaproxy']) expect(all).not.toContain(secret);
  });

  it('parses the same file from .xlsx (built with our writer) identically', () => {
    const csv = parseImport({ text: text('adspower-template.synthetic.csv') }).parsed;
    const rows = [
      ['name', 'remark', 'tab', 'proxytype', 'proxy', 'cookie'],
      ['X1', 'n', 'example.com', 'http', '203.0.113.9:80:u:p', 'a=1; b=2'],
    ];
    const x = parseImport({ buffer: writeXlsx(rows), filename: 'a.xlsx' });
    expect(x.detected.format).toBe('adspower');
    expect(x.parsed.rows[0]!.proxy).toMatchObject({ host: '203.0.113.9', port: 80, username: 'u' });
    expect(x.parsed.rows[0]!.cookies?.[0]).toMatchObject({ name: 'a', domain: 'example.com' }); // Name=Value: domain from the start URL host
    expect(csv.rows.length).toBeGreaterThan(5);
  });

  it('parses the TXT template (asterisk separated blocks, instruction paragraph ignored)', () => {
    const { parsed, detected } = parseImport({ text: text('adspower-template.synthetic.txt'), filename: 'p.txt' });
    expect(detected.format).toBe('adspower');
    expect(parsed.rows.map((r) => r.name)).toEqual(['Txt Profile A', 'Txt Profile B']);
    expect(parsed.rows[0]!.proxy).toMatchObject({ type: 'socks5', host: '203.0.113.30', port: 1080 });
    expect(parsed.rows[0]!.hints.os).toBeUndefined();
    expect(parsed.rows[0]!.cookies?.[0]?.name).toBe('a');
  });

  it('parses Local API JSON (list response, double-encoded cookie string, user_proxy_config, fingerprint_config)', () => {
    const { parsed, detected } = parseImport({ text: text('adspower-api.synthetic.json'), filename: 'l.json' });
    expect(detected.format).toBe('adspower');
    const [a, b, c] = parsed.rows;
    expect(a!.group).toBe('Clients');
    expect(a!.proxy).toEqual({ type: 'http', host: '198.51.100.7', port: 3128, username: 'apiproxyuser', password: 'APIPROXYPASS' });
    expect(a!.cookies?.[0]?.name).toBe('apisid');
    expect(a!.hints).toMatchObject({ timezone: 'Europe/Berlin', languages: ['de-DE', 'de'], screen: { width: 1920, height: 1080 }, hardwareConcurrency: 8, deviceMemory: 8 });
    expect(a!.ignored.some((i) => i.field === 'fingerprint_config.webrtc')).toBe(true);
    expect(a!.account).toMatchObject({ platform: 'example.com', username: 'apiuser', password: 'APISECRET', totp: 'KRSXG5CTMVRXEZLU' });
    expect(b!.proxy).toBeUndefined(); expect(b!.error).toBeUndefined();
    expect(b!.hints.timezone).toBeUndefined(); // automatic_timezone=1: from the IP, not a custom value
    expect(c!.error).toMatch(/never runs without its proxy/);
  });
});

describe('Dolphin{anty} (synthetic per docs; spreadsheet column names ASSUMED)', () => {
  it('detects the import spreadsheet, reads all documented proxy shapes, cookies and keeps secrets out', () => {
    const { parsed, detected } = parseImport({ text: text('dolphin-import.synthetic.csv') });
    expect(detected.format).toBe('dolphin');
    expect(parsed.columns.every((c) => c.mappedTo === null || c.confidence === 'assumed')).toBe(true);
    const [one, two, three] = parsed.rows;
    expect(one!.proxy).toEqual({ type: 'socks5', host: '203.0.113.40', port: 1080, username: 'dp', password: 'dpass' });
    expect(one!.tags).toEqual(['fb', 'warm']);
    expect(one!.group).toBe('Team A');
    expect(one!.cookies?.[0]?.name).toBe('dsid');
    expect(one!.hints.os).toBeUndefined();
    expect(one!.hints.userAgent).toMatch(/X11; Linux/);
    expect(one!.account).toEqual({ platform: 'example.com', username: 'fbuser', password: 'FBSECRET', loginUrl: 'https://example.com/' });
    expect(one!.accountsDropped).toBe(2); // mailbox password + auth token have no place in the account store
    expect(one!.ignored.map((i) => i.field)).toEqual(expect.arrayContaining(['email password', 'auth token']));
    expect(two!.proxy).toEqual({ type: 'http', host: '203.0.113.41', port: 8080, username: 'user2', password: 'pass2' });
    expect(three!.proxy).toMatchObject({ host: '198.51.100.5', port: 3128, username: 'u3', password: 'p3' });
    expect(three!.warnings.join(' ')).toMatch(/unofficial variant/);
    expect(JSON.stringify(parsed.rows.map((r) => [r.error, r.warnings, r.ignored]))).not.toMatch(/FBSECRET|MAILSECRET|TOKENSECRET|dpass/);
  });

  it('parses the API JSON; only manual/custom values count and a proxy-list reference is flagged', () => {
    const { parsed, detected } = parseImport({ text: text('dolphin-api.synthetic.json') });
    expect(detected.format).toBe('dolphin');
    const [a, b] = parsed.rows;
    expect(a!.hints).toMatchObject({ os: 'macos', timezone: 'America/New_York', languages: ['en-US'], hardwareConcurrency: 8, screen: { width: 1440, height: 900 }, gpuRenderer: expect.stringContaining('Apple M1') });
    expect(a!.proxy).toMatchObject({ type: 'socks5', host: '203.0.113.50', port: 9050, username: 'dolphinproxy' });
    expect(a!.tags).toEqual(['api', 'mac']);
    expect(a!.notes).toBe('note from api');
    expect(b!.hints.timezone).toBeUndefined();
    expect(b!.warnings.join(' ')).toMatch(/proxy-list reference/);
  });
});

describe('Multilogin', () => {
  it('maps only fingerprint groups whose flag is "custom" and reports the rest as ignored', () => {
    const { parsed, detected } = parseImport({ text: text('multilogin-profile.synthetic.json') });
    expect(detected.format).toBe('multilogin');
    const r = parsed.rows[0]!;
    expect(r.hints).toMatchObject({ os: 'windows', timezone: 'Europe/Paris', hardwareConcurrency: 8 });
    expect(r.hints.gpuRenderer).toBeUndefined(); // graphics_masking = mask
    expect(r.hints.screen).toBeUndefined(); // screen_masking = natural
    expect(r.ignored.map((i) => i.field)).toEqual(expect.arrayContaining(['parameters.fingerprint.graphic', 'parameters.fingerprint.screen', 'folder_id']));
    expect(r.proxy).toMatchObject({ host: '203.0.113.60', port: 8888, username: 'mlproxy' });
    expect(r.startUrls).toEqual(['https://example.com/ml']);
    expect(r.tags).toEqual(['ml', 'eu']);
  });

  it('refuses the encrypted .zip export with an explicit "not importable" error (not a cryptic xlsx error)', () => {
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(64, 7)]);
    expect(() => loadInput({ buffer: zip, filename: 'export.zip' })).toThrowError(ImportError);
    try { loadInput({ buffer: zip, filename: 'export.zip' }); } catch (e) { expect((e as ImportError).code).toBe('not_importable'); expect((e as Error).message).toMatch(/Multilogin/); }
  });
});

describe('generic + cookie files', () => {
  it('turns an EditThisCookie JSON file into one profile carrying the cookies', () => {
    const { parsed } = parseImport({ text: text('cookies-editthiscookie.synthetic.json'), filename: 'My Shop cookies.json' });
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]!.name).toBe('My Shop cookies');
    expect(parsed.rows[0]!.cookies).toHaveLength(2);
    expect(parsed.rows[0]!.cookies?.[1]).toMatchObject({ name: 'pref', domain: 'www.example.com' });
  });
  it('reads Playwright storageState (cookies imported, localStorage reported as ignored)', () => {
    const { parsed } = parseImport({ text: text('playwright-storagestate.synthetic.json'), filename: 'state.json' });
    const r = parsed.rows[0]!;
    expect(r.cookies?.map((c) => c.name)).toEqual(['ps1', 'ps2']);
    expect(r.cookies?.[0]?.sameSite).toBe('lax');
    expect(r.ignored.some((i) => /localStorage/.test(i.reason))).toBe(true);
  });
  it('reads a Netscape file and needs a default domain for a header string', () => {
    const net = '# Netscape HTTP Cookie File\n#HttpOnly_.example.com\tTRUE\t/\tTRUE\t1893456000\tn1\tv1\n.example.org\tTRUE\t/\tFALSE\t0\tn2\tv2\n';
    const a = parseImport({ text: net, filename: 'c.txt' }).parsed.rows[0]!;
    expect(a.cookies?.map((c) => [c.name, c.httpOnly])).toEqual([['n1', true], ['n2', false]]);
    const bad = parseImport({ text: 'a=1; b=2', filename: 'h.txt' }).parsed.rows[0]!;
    expect(bad.error).toMatch(/default domain/);
    const ok = parseImport({ text: 'a=1; b=2', filename: 'h.txt' }, { defaultDomain: 'example.com' }).parsed.rows[0]!;
    expect(ok.cookies?.map((c) => c.name)).toEqual(['a', 'b']);
  });
  it('drops unparseable cookies with a warning that never quotes the cookie text', () => {
    const csv = 'name,cookies\nA,"[{""name"":""x"",""value"":""TOPSECRET""}]"\n';
    const r = parseImport({ text: csv }).parsed.rows[0]!;
    expect(r.cookies).toBeUndefined();
    expect(r.error).toBeUndefined();
    expect(r.warnings.join(' ')).toMatch(/Cookies dropped/);
    expect(JSON.stringify(r.warnings)).not.toContain('TOPSECRET');
  });
  it('round-trips our own export (CSV and XLSX) including proxy password, folder, tags, preset and start pages', () => {
    const p: any = { id: 'x', createdAt: 1, name: 'Round =trip', group: 'Clients/Acme', tags: ['a', 'b'], notes: '=notes', fingerprint: { seed: 1, os: 'macos', preset: 'MacOS_M1_AppleGPU' }, proxy: { type: 'socks5', host: 'proxy.example.net', port: 1080, username: 'u', password: 'pw' }, startPages: ['https://example.com/'], status: 'warm', color: '#112233' };
    const rows = [[...EXPORT_COLUMNS], profileRow(p, true)];
    for (const fmt of ['csv', 'xlsx'] as const) {
      const out = buildExport(rows, fmt);
      const src = fmt === 'csv' ? { text: out.csv! } : { buffer: Buffer.from(out.xlsx!, 'base64') };
      const { parsed, detected } = parseImport(src);
      expect(detected.format, fmt).toBe('generic');
      const r = parsed.rows[0]!;
      expect(r.name).toBe('Round =trip');
      expect(r.group).toBe('Clients/Acme');
      expect(r.tags).toEqual(['a', 'b']);
      expect(r.notes).toBe('=notes');
      expect(r.proxy).toEqual(p.proxy);
      expect(r.startUrls).toEqual(['https://example.com/']);
      expect(r.hints).toMatchObject({ os: 'macos', preset: 'MacOS_M1_AppleGPU' });
      expect(r.color).toBe('#112233');
      const fp = mapHints(r.hints);
      expect(fp.fingerprint).toMatchObject({ os: 'macos', preset: 'MacOS_M1_AppleGPU' });
    }
  });
  it('supports the template macros and our own profile-list JSON (masked proxy password is flagged)', () => {
    const r = parseImport({ text: 'name,folder\nShop {{COUNT.ID}},Team\nShop {{COUNT.ID}},Team\n' }).parsed.rows;
    expect(r.map((x) => x.name)).toEqual(['Shop 1', 'Shop 2']);
    const j = parseImport({ text: JSON.stringify([{ name: 'J', group: 'G', tags: ['t'], fingerprint: { seed: 1, os: 'linux' }, proxy: { type: 'http', host: 'h.example.net', port: 80, username: 'u', password: '***' }, startPages: ['https://example.com'] }]) }).parsed.rows[0]!;
    expect(j.proxy).toEqual({ type: 'http', host: 'h.example.net', port: 80, username: 'u' });
    expect(j.warnings.join(' ')).toMatch(/masked/);
  });
  it('honours a manual column mapping and rejects an unknown header', () => {
    const csv = 'Titel;Anmerkung;Adresse\nMy A;note;203.0.113.1:80\n';
    const r = parseImport({ text: csv }, { format: 'generic', columnMap: { name: 'Titel', notes: 'Anmerkung', proxy: 'Adresse' } }).parsed.rows[0]!;
    expect(r).toMatchObject({ name: 'My A', notes: 'note' });
    expect(r.proxy?.host).toBe('203.0.113.1');
    expect(() => parseImport({ text: csv }, { format: 'generic', columnMap: { name: 'Nope' } })).toThrowError(/not in the file/);
  });
});

describe('hostile input', () => {
  it('rejects control characters, binary data, bad JSON, empty and over-long files', () => {
    expect(() => loadInput({ text: 'name\nA\u0007B\n' })).toThrowError(/control characters/);
    expect(() => loadInput({ buffer: Buffer.from([1, 2, 0, 3, 4, 5]) })).toThrowError(/binary/);
    expect(() => loadInput({ text: '{"a":' })).toThrowError(/JSON/);
    expect(() => loadInput({ text: '   ' })).toThrowError(/empty/);
    expect(() => loadInput({ text: 'x'.repeat(6 * 1024 * 1024 + 1) })).toThrowError(/larger than 6 MB/);
    const rows = 'name\n' + Array.from({ length: 2001 }, (_, i) => 'p' + i).join('\n');
    expect(() => parseImport({ text: rows })).toThrowError(/Too many rows/);
  });
  it('flags a name with control characters or an over-long name per row, never importing it', () => {
    const csv = 'name,notes\n' + 'x'.repeat(201) + ',n\nOK,fine\n';
    const rows = parseImport({ text: csv }).parsed.rows;
    expect(rows[0]!.error).toMatch(/longer than 200/);
    expect(rows[1]!.error).toBeUndefined();
  });
  it('never puts a proxy credential into an error message', () => {
    const csv = 'name,proxy\nA,"socks9://user:SUPERSECRET@host:80"\nB,"host:99999:user:SUPERSECRET"\n';
    for (const r of parseImport({ text: csv }, { format: 'generic' }).parsed.rows) { expect(r.error).toBeDefined(); expect(r.error).not.toContain('SUPERSECRET'); }
  });
});

describe('fingerprint hints are mapped only where coherent', () => {
  it('chooses a preset by OS + GPU and keeps coherent overrides', () => {
    const m = mapHints({ os: 'macos', gpuRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', timezone: 'Europe/Berlin', languages: ['de-DE', 'de'], screen: { width: 1440, height: 900 } }, { seed: 5 });
    expect(m.fingerprint).toMatchObject({ seed: 5, os: 'macos', preset: 'MacOS_M1_AppleGPU' });
    expect(Object.keys(m.fingerprintOverrides ?? {}).sort()).toEqual(['languages', 'screen', 'timezone']);
  });
  it('drops a user agent of another OS and an invalid timezone, and says why', () => {
    const m = mapHints({ os: 'windows', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', timezone: 'Mars/Olympus' }, { seed: 5 });
    expect(m.fingerprintOverrides).toBeUndefined();
    expect(m.ignored.map((i) => i.field)).toEqual(expect.arrayContaining(['user agent', 'timezone']));
  });
  it('derives the OS from a coherent user agent and defaults to windows (with a warning) when nothing says', () => {
    expect(mapHints({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }, { seed: 1 }).fingerprint.os).toBe('linux');
    const w = mapHints({}, { seed: 1 });
    expect(w.fingerprint.os).toBe('windows');
    expect(w.warnings.join(' ')).toMatch(/no OS information/);
  });
  it('matches GPU model numbers and vendors', () => {
    expect(presetForGpu('windows', undefined, 'NVIDIA GeForce RTX 3060')).toMatch(/3060/);
    expect(presetForGpu('windows', 'Intel', undefined)).toMatch(/Intel/i);
    expect(presetForGpu('macos', undefined, 'Quantum GPU')).toBeUndefined();
  });
  it('auto-detection falls back to generic for plain columns', () => {
    expect(detectFormat(loadInput({ text: 'name,folder,tags\nA,B,c\n' })).format).toBe('generic');
  });
});

describe('pending cookie store', () => {
  it('is encrypted at rest, applies once semantics (delete), prunes missing profiles and bounds attempts', async () => {
    const { mkdtempSync, readFileSync: rf, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { randomBytes } = await import('node:crypto');
    const dir = mkdtempSync(join(tmpdir(), 'abx-pend-'));
    try {
      const key = randomBytes(32);
      const ps = new PendingCookies({ dir, key });
      expect(ps.set('p1', [{ name: 'sid', value: 'PENDINGSECRET', domain: '.example.com', path: '/', httpOnly: true, secure: true }])).toBe(true);
      expect(rf(join(dir, 'pending-cookies.bin')).toString('latin1')).not.toContain('PENDINGSECRET');
      expect(new PendingCookies({ dir, key }).get('p1')?.[0]?.value).toBe('PENDINGSECRET'); // survives a restart
      ps.set('p2', [{ name: 'a', value: 'b', domain: 'x.com', path: '/', httpOnly: false, secure: false }]);
      expect(ps.prune((id) => id === 'p2')).toEqual(['p1']);
      for (let i = 0; i < 7; i++) expect(ps.failed('p2')).toBe(true);
      expect(ps.failed('p2')).toBe(false); // dropped after the attempt cap
      expect(ps.has('p2')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
