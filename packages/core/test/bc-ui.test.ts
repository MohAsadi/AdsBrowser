import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { jsDir, publicDir, readUi, uiJsFiles } from './ui-support.js';

const mods = uiJsFiles().filter((f) => f.startsWith('js/features/bulkcountry/'));
const CATALOGS = ['en', 'es', 'ru', 'pt', 'zh', 'vi'];
const load = async () => import(pathToFileURL(join(jsDir, 'features/bulkcountry/logic.js')).href);

describe('Bulk by country UI (static audit)', () => {
  it('has the expected modules behind ONE index line in features/index.js', () => {
    expect(mods.sort()).toEqual(['js/features/bulkcountry/index.js', 'js/features/bulkcountry/logic.js', 'js/features/bulkcountry/view.js']);
    expect(readUi('js/features/index.js').split('\n').filter((l) => l.includes('./bulkcountry/index.js'))).toHaveLength(1);
  });
  it('modules are valid ES', () => {
    const d = mkdtempSync(join(tmpdir(), 'abx-bcui-'));
    try {
      for (const f of mods) {
        const p = join(d, f.replace(/\//g, '_').replace(/\.js$/, '.mjs'));
        writeFileSync(p, readUi(f));
        const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
        expect(r.status, `${f}: ${r.stderr}`).toBe(0);
      }
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  it('strict-CSP rules and imports', () => {
    for (const f of mods) {
      const src = readUi(f);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|localStorage|\.href\s*=|\.src\s*=|window\.open|style=|setAttribute\(\s*['"]style|\.style\./);
      for (const m of src.matchAll(/\btext:\s*'([^']*)'/g)) expect(/[A-Za-z]{3,}/.test(m[1]!), `${f}: untranslated literal "${m[1]}"`).toBe(false);
      for (const m of src.matchAll(/from '([^']+)'/g)) expect(/^\.\.\/\.\.\/(core\/|registry\.js)/.test(m[1]!) || /^\.\/[a-z-]+\.js$/.test(m[1]!), `${f} imports ${m[1]}`).toBe(true);
    }
    const css = readFileSync(join(publicDir, 'css', 'bulkcountry.css'), 'utf8');
    expect(css).not.toMatch(/@import|url\(|expression\(/);
    expect(readUi('js/features/bulkcountry/view.js')).toMatch(/loadCss\('bulkcountry'\)/);
    expect(existsSync(join(publicDir, 'css', 'bulkcountry.css'))).toBe(true);
  });
  it('registers the view + sidebar item; share-proxies is OFF by default and labelled as breaking IP isolation; the honest provider note is shown', () => {
    const v = readUi('js/features/bulkcountry/view.js');
    expect(v).toMatch(/registerView\(\{\s*id: 'bulkcountry'/);
    expect(v).toMatch(/registerSidebarItem\(\{ id: 'bulkcountry'/);
    expect(v).toMatch(/cb\('bc-share', t\('bc\.share', '[^']*BREAKS IP isolation[^']*'\)\)/);   // no third argument => unchecked
    expect(v).toMatch(/cb\('bc-allow-noproxy', t\('bc\.allowNoProxy', '[^']*'\)\)/);
    expect(v).toMatch(/provider can still route an IP elsewhere/);
    expect(v).toMatch(/snapshot/);
  });
  it('every t() key exists in all catalogs with identical placeholders', async () => {
    const src = mods.map((f) => readUi(f)).join('\n');
    const keys = [...new Set([...src.matchAll(/\b(?:t|tn)\('(bc\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]!))];
    expect(keys.length).toBeGreaterThan(60);
    const cats: Record<string, Record<string, any>> = {};
    for (const c of CATALOGS) cats[c] = (await import(pathToFileURL(join(jsDir, 'locales', c + '.js')).href))[c];
    const ph = (s: unknown) => [...new Set(JSON.stringify(s).match(/\{[A-Za-z0-9_]+\}/g) ?? [])].sort().join(',');
    for (const k of keys) for (const c of CATALOGS) { expect(cats[c]![k], `${c}:${k}`).toBeTruthy(); if (c !== 'en') expect(ph(cats[c]![k]), `${c}:${k}`).toBe(ph(cats.en![k])); }
  });
});

describe('Bulk by country UI logic', () => {
  it('cleanCountries / totalCount: drops empty rows, merges repeats, clamps', async () => {
    const L = await load();
    const c = L.cleanCountries([{ code: 'us', count: 5 }, { code: 'CA', count: '5' }, { code: 'US', count: 2 }, { code: '', count: 3 }, { code: 'GB', count: 0 }, { code: 'XYZ', count: 1 }, { code: 'DE', count: 9999 }]);
    expect(c).toEqual([{ code: 'US', count: 7 }, { code: 'CA', count: 5 }, { code: 'DE', count: 200 }]);
    expect(L.totalCount(c)).toBe(212);
  });
  it('buildBody: defaults are omitted and share-proxies is only sent when ticked', async () => {
    const L = await load();
    const b = L.buildBody({ rows: [{ code: 'US', count: 2 }], nameTemplate: '{CC}_pc{n}', pad: '0', startAt: '1', personas: '', baseTemplateId: '', os: '', allowNoProxy: false, shareProxies: false, spreadTimezones: false, createFolders: false });
    expect(b).toEqual({ countries: [{ code: 'US', count: 2 }] });
    const f = L.buildBody({ rows: [{ code: 'US', count: 2 }], nameTemplate: 'x{n}', pad: '3', startAt: '10', personas: 'Paul Smith\r\n\r\n  Ann   Lee \n', baseTemplateId: 'T', os: 'linux', allowNoProxy: true, shareProxies: true, spreadTimezones: true, createFolders: true, folderParent: ' Bulk ' });
    expect(f).toEqual({ countries: [{ code: 'US', count: 2 }], nameTemplate: 'x{n}', pad: 3, startAt: 10, personas: ['Paul Smith', 'Ann Lee'], baseTemplateId: 'T', os: 'linux', allowNoProxy: true, shareProxies: true, spreadTimezones: true, createFolders: true, folderParent: 'Bulk' });
    expect(L.buildBody({ rows: [{ code: 'US', count: 1 }], folderParent: 'X' }).folderParent).toBeUndefined(); // parent only with folders on
  });
  it('plan helpers: creatable / shortfall', async () => {
    const L = await load();
    const plan = { rows: [{ status: 'refused' }, { status: 'refused' }], countries: [{ shortfall: 2 }, { shortfall: 1 }] };
    expect(L.creatable(plan)).toBe(false); expect(L.shortfallTotal(plan)).toBe(3);
    expect(L.creatable({ rows: [{ status: 'no_proxy' }], countries: [] })).toBe(true);
    expect(L.creatable(null)).toBe(false);
    expect(L.rowTone('refused')).toBe('bad'); expect(L.rowTone('no_proxy')).toBe('warn'); expect(L.rowTone('ready')).toBe('ok');
  });
  it('verification chips and merging a verify response into the result table', async () => {
    const L = await load();
    expect(['verified', 'mismatch', 'unchecked'].map(L.countryTone)).toEqual(['ok', 'bad', 'muted']);
    expect(['unique', 'duplicate', 'shared', 'unchecked'].map(L.ipTone)).toEqual(['ok', 'bad', 'warn', 'muted']);
    const results = [{ id: 'a', name: 'A', ok: true, ipStatus: 'unchecked' }, { id: 'b', name: 'B', ok: true }, { name: 'C', ok: false, status: 'refused' }];
    expect(L.createdIds({ results })).toEqual(['a', 'b']);
    const m = L.mergeVerify(results, { results: [{ profileId: 'a', name: 'A', country: 'US', countryStatus: 'mismatch', ipStatus: 'duplicate', exitIp: '203.0.113.1', exitCountry: 'CA', sharedWith: ['B'], at: 1 }] });
    expect(m[0]).toMatchObject({ id: 'a', name: 'A', countryStatus: 'mismatch', ipStatus: 'duplicate', exitCountry: 'CA', sharedWith: ['B'] });
    expect(m[1]).toEqual(results[1]); expect(m[2]).toEqual(results[2]);
    expect(L.summaryCounts(m)).toEqual({ verified: 0, mismatch: 1, duplicate: 1, unique: 0 });
  });
  it('chunk, mergeStatus and the preset/os rule', async () => {
    const L = await load();
    expect(L.chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]); expect(L.chunk([], 3)).toEqual([]); expect(L.VERIFY_CHUNK).toBeLessThanOrEqual(25);
    const m = L.mergeStatus([{ id: 'a', name: 'A', ipStatus: 'unchecked' }, { name: 'C' }], [{ id: 'a', countryStatus: 'verified', ipStatus: 'duplicate', exitIp: '203.0.113.1', exitCountry: 'US', sharedWith: ['B'] }]);
    expect(m[0]).toMatchObject({ countryStatus: 'verified', ipStatus: 'duplicate', sharedWith: ['B'] }); expect(m[1]).toEqual({ name: 'C' });
    expect(L.buildBody({ rows: [{ code: 'US', count: 1 }], preset: 'Win11_Nvidia_RTX3060', os: 'macos' })).toEqual({ countries: [{ code: 'US', count: 1 }], preset: 'Win11_Nvidia_RTX3060' });
  });
  it('Create only sends the previewed body and is disabled after a change or a create', () => {
    const v = readUi('js/features/bulkcountry/view.js');
    expect(v).toMatch(/const body = st\.planBody;/);
    expect(v).not.toMatch(/api\('POST', '\/profiles\/bulk-country\/create', buildBody/);
    expect(v).toMatch(/container\.addEventListener\('input', invalidate\)/);
    expect(v).toMatch(/st\.plan = null; st\.planBody = null; createBtn\.disabled = true; \/\/ one create per preview/);
    expect(v).toMatch(/VERIFY_CHUNK/);
  });
  it('statusRows maps GET /status rows (shared proxies show as shared until verified)', async () => {
    const L = await load();
    const rows = L.statusRows({ profiles: [{ profileId: 'a', name: 'A', country: 'US', proxyLabel: 'p', sharedProxy: true }, { profileId: 'b', name: 'B', country: 'CA', noProxy: true, verify: { countryStatus: 'verified', ipStatus: 'unique', exitIp: '203.0.113.2', exitCountry: 'CA' } }] });
    expect(rows[0]).toMatchObject({ id: 'a', ipStatus: 'shared', countryStatus: 'unchecked', status: 'created' });
    expect(rows[1]).toMatchObject({ status: 'created_no_proxy', countryStatus: 'verified', ipStatus: 'unique', exitCountry: 'CA' });
  });
});
