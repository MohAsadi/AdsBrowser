// Tiny i18n layer. Every user-visible string goes through t(key, englishDefault, vars) (or tn for plurals).
//  - key: stable dotted id, e.g. 'profiles.launch'
//  - englishDefault: the English text (also the fallback when a catalog lacks the key). It MUST be a plain string literal:
//    scripts/i18n-check.mjs extracts calls statically.
//  - vars: optional { name: value } substituted for {name} placeholders (text only; callers set the result via textContent)
// Catalogs are plain objects registered with registerCatalog(locale, {key: text}); the active locale comes from setLocale().
// Missing keys fall back to the English default, never to the key, so an incomplete catalog degrades gracefully.
// This module touches no DOM at import time (it is unit-tested in node); DOM work lives in applyStatic()/setLocale() behind guards.
const catalogs = new Map();
let active = 'en';
const listeners = new Set();

/**
 * Locale metadata. dir: 'ltr' | 'rtl' (the <html dir> switch; an RTL language such as Arabic is added later by registering a
 * catalog plus one line here with dir: 'rtl'; the stylesheets use logical properties so the layout mirrors).
 * intl: BCP-47 tag handed to Intl.* for dates, numbers, plurals and relative times.
 */
export const LOCALE_META = {
  en: { name: 'English', dir: 'ltr', intl: 'en' },
  es: { name: 'Español', dir: 'ltr', intl: 'es' },
  ru: { name: 'Русский', dir: 'ltr', intl: 'ru' },
  pt: { name: 'Português (Brasil)', dir: 'ltr', intl: 'pt-BR' },
  zh: { name: '简体中文', dir: 'ltr', intl: 'zh-CN' },
  vi: { name: 'Tiếng Việt', dir: 'ltr', intl: 'vi' },
};

export function registerCatalog(locale, messages) {
  catalogs.set(locale, { ...(catalogs.get(locale) || {}), ...messages });
}
export function availableLocales() { return ['en', ...[...catalogs.keys()].filter((l) => l !== 'en' && LOCALE_META[l])]; }
export function getLocale() { return active; }
export function localeName(code) { return (LOCALE_META[code] || { name: code }).name; }
export function localeDir(code) { return (LOCALE_META[code || active] || LOCALE_META.en).dir; }
export function intlLocale() { return (LOCALE_META[active] || LOCALE_META.en).intl; }

function syncDocument() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('lang', intlLocale());
  root.setAttribute('dir', localeDir());
}
export function setLocale(locale) {
  if (locale !== 'en' && !(catalogs.has(locale) && LOCALE_META[locale])) return false;
  active = locale;
  syncDocument();
  for (const fn of listeners) { try { fn(locale); } catch (e) { if (typeof console !== 'undefined') console.error(e); } }
  return true;
}
export function onLocaleChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

/** Best catalog for the browser/OS language list (e.g. ['pt-PT','en'] -> 'pt'); 'en' when none matches. */
export function detectLocale(languages) {
  const have = availableLocales();
  for (const raw of languages || []) {
    const primary = String(raw).toLowerCase().split(/[-_]/)[0];
    if (have.includes(primary)) return primary;
  }
  return 'en';
}

function fill(text, vars) {
  if (!vars) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
}

export function t(key, englishDefault, vars) {
  const msg = (catalogs.get(active) || {})[key];
  return fill(typeof msg === 'string' && msg ? msg : englishDefault, vars);
}

/**
 * Plural helper: tn('profiles.count', n, { one: '{n} profile', other: '{n} profiles' }). Forms are CLDR categories
 * (zero/one/two/few/many/other); {n} is replaced with the locale-formatted count and other vars work as in t().
 * Catalogs store an object { one, few, many, other } under the same key; a missing form falls back to the catalog's
 * 'other', then to the English form.
 */
export function tn(key, count, forms, vars) {
  const cat = (catalogs.get(active) || {})[key];
  const cldr = new Intl.PluralRules(intlLocale()).select(Number(count));
  const pick = (src) => (src && typeof src === 'object' ? src[cldr] || src.other : undefined);
  const text = pick(cat) || (forms[new Intl.PluralRules('en').select(Number(count))] || forms.other);
  return fill(text, { n: fmtNumber(count), ...(vars || {}) });
}

// ---------- locale-aware formatting (always through Intl with the active locale) ----------
const asDate = (v) => (v instanceof Date ? v : new Date(v));
export function fmtNumber(n, opts) { return new Intl.NumberFormat(intlLocale(), opts).format(Number(n)); }
export function fmtDate(v) { return new Intl.DateTimeFormat(intlLocale(), { dateStyle: 'medium' }).format(asDate(v)); }
export function fmtTime(v) { return new Intl.DateTimeFormat(intlLocale(), { timeStyle: 'medium' }).format(asDate(v)); }
export function fmtDateTime(v) { return new Intl.DateTimeFormat(intlLocale(), { dateStyle: 'medium', timeStyle: 'medium' }).format(asDate(v)); }
/** "3 minutes ago" / "in 2 hours" for a timestamp (ms or Date or ISO string). */
export function fmtRelative(v, now) {
  const sec = Math.round((asDate(v).getTime() - (now == null ? Date.now() : now)) / 1000);
  const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' });
  const abs = Math.abs(sec);
  if (abs < 60) return rtf.format(sec, 'second');
  if (abs < 3600) return rtf.format(Math.round(sec / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(sec / 3600), 'hour');
  return rtf.format(Math.round(sec / 86400), 'day');
}
/** 1536 -> "1.5 KB" (digits per locale; the unit symbols are technical and stay as is). */
export function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n), i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return fmtNumber(v, { maximumFractionDigits: i ? 1 : 0 }) + ' ' + u[i];
}

// ---------- static markup (index.html) ----------
// data-i18n="key"            -> textContent        data-i18n-placeholder="key" -> placeholder
// data-i18n-title="key"      -> title              data-i18n-aria="key"        -> aria-label
// The English text already in the markup is the default (captured on first apply, so switching back to English restores it).
const ATTRS = [['data-i18n-placeholder', 'placeholder'], ['data-i18n-title', 'title'], ['data-i18n-aria', 'aria-label']];
const originals = new WeakMap();
function original(node, slot, current) {
  let m = originals.get(node);
  if (!m) { m = {}; originals.set(node, m); }
  if (!(slot in m)) m[slot] = current;
  return m[slot];
}
export function applyStatic(root) {
  const scope = root || document;
  for (const n of scope.querySelectorAll('[data-i18n]')) n.textContent = t(n.getAttribute('data-i18n'), original(n, '#text', n.textContent));
  for (const [data, attr] of ATTRS) {
    for (const n of scope.querySelectorAll('[' + data + ']')) n.setAttribute(attr, t(n.getAttribute(data), original(n, attr, n.getAttribute(attr) || '')));
  }
}
