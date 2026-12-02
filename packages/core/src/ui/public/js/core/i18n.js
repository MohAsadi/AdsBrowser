// Tiny i18n layer. Every user-visible string goes through t(key, englishDefault, vars).
//  - key: stable dotted id, e.g. 'profiles.launch'
//  - englishDefault: the English text (also the fallback when a catalog lacks the key)
//  - vars: optional { name: value } substituted for {name} placeholders (text only; callers set the result via textContent)
// Catalogs are plain objects registered with registerCatalog(locale, {key: text}); the active locale comes from setLocale().
// Missing keys fall back to the English default, never to the key, so an incomplete catalog degrades gracefully.
const catalogs = new Map();
let active = 'en';
const listeners = new Set();

export function registerCatalog(locale, messages) {
  catalogs.set(locale, { ...(catalogs.get(locale) || {}), ...messages });
}
export function availableLocales() { return ['en', ...[...catalogs.keys()].filter((l) => l !== 'en')]; }
export function getLocale() { return active; }
export function setLocale(locale) {
  if (locale !== 'en' && !catalogs.has(locale)) return false;
  active = locale;
  for (const fn of listeners) fn(locale);
  return true;
}
export function onLocaleChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function fill(text, vars) {
  if (!vars) return text;
  return text.replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
}

export function t(key, englishDefault, vars) {
  const msg = active === 'en' ? undefined : (catalogs.get(active) || {})[key];
  return fill(typeof msg === 'string' ? msg : englishDefault, vars);
}
