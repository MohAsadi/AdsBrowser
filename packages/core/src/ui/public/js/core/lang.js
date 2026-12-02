// Language switching: persists the choice (core/store.js), re-applies static markup and re-renders the current view.
import { prefSet } from './store.js';
import { applyStatic, getLocale, onLocaleChange, setLocale, detectLocale, availableLocales } from './i18n.js';
import { state } from './state.js';
import { $, hydrateIcons } from './dom.js';
import { buildSidebar, showView } from './router.js';
import { settingsPanelList, labelOf } from '../registry.js';

/** code: a locale id, or '' for "automatic" (follow the browser/OS language). */
export function changeLanguage(code) {
  prefSet('lang', code || '');
  const target = code || detectLocale(typeof navigator !== 'undefined' ? (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]) : []);
  if (!availableLocales().includes(target)) return false;
  if (target === getLocale()) { announce(); return true; }
  return setLocale(target);
}

const extra = new Set();
/** Hook for pieces of UI built in JS once (not in a view): called after every language change. */
export function onLanguageApplied(fn) { extra.add(fn); }
function announce() { for (const fn of extra) { try { fn(); } catch (e) { console.error(e); } } }

onLocaleChange(() => {
  applyStatic(document);
  // sidebar buttons, then the settings panels (their fieldsets are built once at startup: rebuild in the new language)
  buildSidebar(); hydrateIcons();
  for (const pn of settingsPanelList()) {
    const box = $('se-panel-' + pn.id);
    if (!box) continue;
    const legend = document.createElement('legend');
    legend.textContent = labelOf(pn);
    box.replaceChildren(legend);
    pn.build(box);
  }
  announce();
  if (state.token) showView(state.view, { keepSelection: true }); // re-mount/re-render the current view; selection, filters and other state are kept
});
