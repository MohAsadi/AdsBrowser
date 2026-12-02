// Registers every bundled catalog and picks the startup language: the saved choice (core/store.js pref "lang"), else the
// browser/OS language when a catalog exists, else English. app.js imports this FIRST, so t() is correct even at module load.
import { registerCatalog, setLocale, detectLocale, availableLocales } from '../core/i18n.js';
import { prefGet } from '../core/store.js';
import { en } from './en.js';
import { es } from './es.js';
import { ru } from './ru.js';
import { pt } from './pt.js';
import { zh } from './zh.js';
import { vi } from './vi.js';

for (const [code, messages] of Object.entries({ en, es, ru, pt, zh, vi })) registerCatalog(code, messages);

/** The explicit saved choice ('' = automatic). */
export function savedLocale() { const v = prefGet('lang'); return availableLocales().includes(v) ? v : ''; }
export function startupLocale() {
  return savedLocale() || detectLocale(typeof navigator !== 'undefined' ? (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]) : []);
}
setLocale(startupLocale());
