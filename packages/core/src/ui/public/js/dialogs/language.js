// Language picker: a compact <select> in the sidebar footer plus a Settings panel (with an "Automatic" choice).
import { el, $ } from '../core/dom.js';
import { t, LOCALE_META, availableLocales, getLocale } from '../core/i18n.js';
import { changeLanguage, onLanguageApplied } from '../core/lang.js';
import { savedLocale } from '../locales/index.js';
import { registerInit, registerSettingsPanel } from '../registry.js';

const pickers = new Set(); // { select, auto }

function fill(p) {
  const saved = savedLocale();
  const opts = [];
  if (p.auto) opts.push(el('option', { value: '', text: t('lang.auto', 'Automatic (browser language)') }));
  for (const code of availableLocales()) opts.push(el('option', { value: code, text: LOCALE_META[code].name, lang: LOCALE_META[code].intl }));
  p.select.replaceChildren(...opts);
  p.select.value = p.auto ? saved : getLocale();
  p.select.setAttribute('aria-label', t('lang.label', 'Language'));
}
function makePicker(auto, id) {
  const select = el('select', { id, class: 'langpick' });
  const p = { select, auto };
  select.addEventListener('change', () => changeLanguage(select.value));
  pickers.add(p);
  fill(p);
  return select;
}
onLanguageApplied(() => { for (const p of pickers) { if (!p.select.isConnected) pickers.delete(p); else fill(p); } });

registerInit(() => {
  const foot = document.querySelector('.sidefoot');
  if (foot && !foot.querySelector('.langpick')) foot.prepend(makePicker(false, 'lang-footer'));
});
registerSettingsPanel({
  id: 'language', order: 5, label: () => t('lang.panel', 'Language'),
  build(box) {
    const sel = makePicker(true, 'lang-panel');
    box.append(el('label', null, el('span', { text: t('lang.label', 'Language') + ' ' }), sel), el('p', { class: 'hint', text: t('lang.hint', 'Changes apply immediately. Dates and numbers follow the chosen language.') }));
  },
});
