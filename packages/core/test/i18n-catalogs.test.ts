import { describe, expect, it } from 'vitest';
// @ts-ignore: plain node ESM tool, no type declarations
import { check, collect, extractJs, extractHtml, PENDING, LOCALES } from '../../../scripts/i18n-check.mjs';
import { readUi } from './ui-support.js';
import { LOCALE_META, availableLocales, detectLocale, fmtBytes, fmtNumber, getLocale, intlLocale, localeDir, registerCatalog, setLocale, t, tn } from '../src/ui/public/js/core/i18n.js';

// Catalog completeness for the localized modules. Scope is configurable: I18N_CHECK_SCOPE=<csv of path prefixes under js/>
// (default: the whole js tree; no folder is exempt: PENDING is empty;
// I18N_CHECK_STRICT=1 includes them, which is what `npm run i18n:check --strict` does).
const strict = process.env.I18N_CHECK_STRICT === '1';
const scope = (process.env.I18N_CHECK_SCOPE ?? '').split(',').map((s) => s.trim()).filter(Boolean);

describe('i18n catalogs', () => {
  it('every catalog covers every extracted key (no missing, no extra, no empty, placeholders and plural forms match)', async () => {
    const rep = await check({ scope: scope.length ? scope : undefined, exclude: [], strict });
    expect(PENDING).toEqual([]);
    expect(rep.total).toBeGreaterThan(1000);
    expect(rep.problems.slice(0, 40)).toEqual([]);
    for (const l of LOCALES as string[]) expect(rep.perLocale[l].present, l).toBe(rep.total);
  });

  it('catalog files are pure data (a header, one exported object of strings, nothing executable) with the review notice', () => {
    for (const l of LOCALES as string[]) {
      const src = readUi(`js/locales/${l}.js`);
      expect(src.split('\n')[0], l).toMatch(/machine-assisted translation, review welcome/);
      const body = src.replace(/^\/\/.*$/gm, '').replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
      expect(body.trim(), l).toMatch(/^export const [a-z]{2} = \{(?:\s*""\s*:\s*(?:""|\{(?:\s*""\s*:\s*""\s*,?)*\s*\})\s*,?)*\s*\};$/);
    }
  });

  it('extracts keys from the code and the markup and flags non-literal calls', () => {
    const js = extractJs("x(t('a.b', 'Hello {name}'), tn('a.c', n, { one: '{n} item', other: '{n} items' }), t(k, 'x'))", 'x.js');
    expect(js.entries.map((e: { key: string }) => e.key)).toEqual(['a.b', 'a.c']);
    expect(js.entries[1].forms).toEqual({ one: '{n} item', other: '{n} items' });
    expect(js.problems.length).toBe(1);
    const html = extractHtml('<b data-i18n="a.x">Save</b><input data-i18n-placeholder="a.y" placeholder="Name">', 'index.html');
    expect(html.entries.map((e: { key: string; en: string }) => [e.key, e.en])).toEqual([['a.x', 'Save'], ['a.y', 'Name']]);
    expect(extractHtml('<p data-i18n="a.z">a <b>b</b></p>', 'index.html').problems.length).toBe(1);
  });

  it('keys are unique per English text and namespaced', () => {
    const { keys, problems } = collect({});
    expect(problems).toEqual([]);
    for (const k of keys.keys()) expect(k, k).toMatch(/^[a-z][A-Za-z0-9]*\.[A-Za-z0-9_.-]+$/);
  });
});

describe('i18n runtime', () => {
  it('falls back to the English default when a catalog lacks a key, and fills {vars}', () => {
    registerCatalog('es', { 'test.hello': 'Hola {name}' });
    expect(setLocale('es')).toBe(true);
    expect(t('test.hello', 'Hello {name}', { name: 'Ana' })).toBe('Hola Ana');
    expect(t('test.absent', 'Only English {x}', { x: 1 })).toBe('Only English 1');
    expect(setLocale('xx')).toBe(false);
    expect(getLocale()).toBe('es');
    setLocale('en');
    expect(t('test.hello', 'Hello {name}', { name: 'Ana' })).toBe('Hello Ana');
  });

  it('plurals follow the locale rules (ru has one/few/many/other, zh only other)', () => {
    registerCatalog('ru', { 'test.n': { one: '{n} профиль', few: '{n} профиля', many: '{n} профилей', other: '{n} профиля' } });
    registerCatalog('zh', { 'test.n': { other: '{n} 个配置文件' } });
    const forms = { one: '{n} profile', other: '{n} profiles' };
    expect(tn('test.n', 1, forms)).toBe('1 profile');
    expect(tn('test.n', 5, forms)).toBe('5 profiles');
    setLocale('ru');
    expect([1, 2, 5, 21].map((n) => tn('test.n', n, forms))).toEqual(['1 профиль', '2 профиля', '5 профилей', '21 профиль']);
    setLocale('zh');
    expect(tn('test.n', 3, forms)).toBe('3 个配置文件');
    setLocale('en');
  });

  it('formats numbers with the active locale and exposes the RTL flag', () => {
    registerCatalog('ru', {});
    setLocale('ru');
    expect(intlLocale()).toBe('ru');
    expect(fmtNumber(1234.5)).toBe(new Intl.NumberFormat('ru').format(1234.5));
    expect(fmtBytes(1536)).toContain('KB');
    setLocale('en');
    expect(fmtNumber(1234.5)).toBe('1,234.5');
    for (const l of availableLocales()) expect(['ltr', 'rtl']).toContain(LOCALE_META[l as keyof typeof LOCALE_META].dir);
    expect(localeDir('en')).toBe('ltr');
    // an RTL locale is one catalog + one meta line away (Arabic is deliberately not shipped now)
    (LOCALE_META as Record<string, unknown>).ar = { name: 'العربية', dir: 'rtl', intl: 'ar' };
    registerCatalog('ar', { 'test.hello': 'مرحبا' });
    expect(setLocale('ar')).toBe(true);
    expect(localeDir()).toBe('rtl');
    setLocale('en');
    delete (LOCALE_META as Record<string, unknown>).ar;
  });

  it('detects the best catalog from the browser language list', () => {
    registerCatalog('pt', {}); registerCatalog('es', {}); registerCatalog('zh', {});
    expect(detectLocale(['pt-PT', 'en'])).toBe('pt');
    expect(detectLocale(['zh-TW'])).toBe('zh');
    expect(detectLocale(['fr-FR', 'es-MX'])).toBe('es');
    expect(detectLocale(['de'])).toBe('en');
    expect(detectLocale([])).toBe('en');
  });
});
