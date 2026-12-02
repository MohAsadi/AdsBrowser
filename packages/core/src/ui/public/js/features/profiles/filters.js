// Extended filter bar above the profile list: status, OS, proxy state, favorites, group-by, density, column chooser, saved views.
import { $, el } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { toast } from '../../core/toast.js';
import { on, emit } from '../../core/bus.js';
import { askText, askChoice } from '../../core/ask.js';
import { org, refreshOrganizer } from '../../core/organizer.js';
import { pv, COLUMNS, GROUPS, persistView, viewIsFiltered, clearView, snapshotView, applySnapshot } from '../../core/profile-view.js';
import { loadCss } from '../../core/css.js';
import { t, onLocaleChange } from '../../core/i18n.js';
import { registerInit } from '../../registry.js';

loadCss('profiles');
let bar, statusSel, osSel, proxySel, favBtn, groupSel, densityBtn, colsBox, viewsSel, clearBtn;

const opt = (v, text) => el('option', { value: v, text });
const lab = (x) => (typeof x === 'function' ? x() : x); // core labels may be strings or () => string
function field(node) { return el('label', { class: 'fl' }, el('span', { class: 'sr-only' }), node); }
const changed = () => { persistView(); emit('render'); };

let saveBtn, delBtn, colsSummary, fields = {};
function build() {
  statusSel = el('select');
  osSel = el('select');
  proxySel = el('select');
  favBtn = el('button', { type: 'button', class: 'segbtn pill', 'aria-pressed': 'false' });
  groupSel = el('select');
  densityBtn = el('button', { type: 'button', class: 'segbtn pill', 'aria-pressed': 'false' });
  colsBox = el('div', { class: 'colmenu', role: 'group' });
  colsSummary = el('summary');
  const colsToggle = el('details', { class: 'colpicker' }, colsSummary, colsBox);
  viewsSel = el('select');
  saveBtn = el('button', { type: 'button', class: 'ghost' });
  delBtn = el('button', { type: 'button', class: 'ghost' });
  clearBtn = el('button', { type: 'button', class: 'ghost' });

  statusSel.addEventListener('change', () => { pv.status = statusSel.value; changed(); });
  osSel.addEventListener('change', () => { pv.os = osSel.value; changed(); });
  proxySel.addEventListener('change', () => { pv.proxy = proxySel.value; changed(); });
  favBtn.addEventListener('click', () => { pv.favOnly = !pv.favOnly; changed(); });
  groupSel.addEventListener('change', () => { pv.groupBy = groupSel.value; changed(); });
  densityBtn.addEventListener('click', () => { pv.density = pv.density === 'compact' ? 'comfortable' : 'compact'; changed(); });
  for (const c of COLUMNS.filter((x) => !x.always)) {
    const cb = el('input', { type: 'checkbox', 'data-col': c.id });
    cb.addEventListener('change', () => { pv.columns = COLUMNS.filter((x) => x.always || (x.id === c.id ? cb.checked : pv.columns.includes(x.id))).map((x) => x.id); changed(); });
    colsBox.append(el('label', { class: 'inline' }, cb, el('span', { 'data-col-label': c.id, text: lab(c.label) })));
  }
  viewsSel.addEventListener('change', () => {
    const v = org.views.find((x) => x.id === viewsSel.value);
    viewsSel.value = '';
    if (!v) return;
    applySnapshot(v.config);
    $('q').value = typeof v.config.q === 'string' ? v.config.q : '';
    changed();
  });
  saveBtn.addEventListener('click', async () => {
    const name = await askText(t('prof.filters.saveTitle', 'Save view'), { label: t('prof.filters.name', 'Name'), okText: t('prof.filters.save', 'Save'), hint: t('prof.filters.saveHint', 'Remembers folder, filters, sorting, grouping, density and columns.'), maxLength: 60 });
    if (name === null) return;
    try { const r = await api('POST', '/views', { name, config: snapshotView($('q').value.trim()) }); org.views = r.views; toast('ok', t('prof.filters.saved', 'View saved'), name); sync(); } catch (e) { toast('err', t('prof.filters.saveFailed', 'Could not save view'), e.message); }
  });
  delBtn.addEventListener('click', async () => {
    if (!org.views.length) { toast('warn', t('prof.filters.noViews', 'No saved views')); return; }
    const id = await askChoice(t('prof.filters.deleteTitle', 'Delete saved view'), org.views.map((v) => ({ value: v.id, label: v.name })), { label: t('prof.filters.view', 'View'), okText: t('prof.filters.delete', 'Delete') });
    if (id === null) return;
    try { const r = await api('DELETE', '/views/' + encodeURIComponent(id)); org.views = r.views; sync(); } catch (e) { toast('err', t('prof.filters.deleteFailed', 'Could not delete view'), e.message); }
  });
  clearBtn.addEventListener('click', () => { clearView(); $('q').value = ''; $('f-group').value = ''; $('f-tag').value = ''; changed(); });

  fields = { status: field(statusSel), os: field(osSel), proxy: field(proxySel), group: field(groupSel), views: field(viewsSel) };
  bar = el('div', { class: 'pm-filters', id: 'pm-filters', role: 'group' },
    fields.status, fields.os, fields.proxy, favBtn, fields.group, densityBtn, colsToggle, fields.views, saveBtn, delBtn, clearBtn);
  $('app').prepend(bar);
  on('render', sync);
  on('organizer', sync);
  onLocaleChange(sync);
  $('q').addEventListener('input', sync);
  refreshOrganizer();
  sync();
}
// (re)applies every label: runs on each render and on a language switch
function labels() {
  const set = (n, k, v) => n.setAttribute(k, v);
  set(statusSel, 'aria-label', t('prof.filters.statusFilter', 'Status filter'));
  set(osSel, 'aria-label', t('prof.filters.osFilter', 'Operating system filter'));
  set(proxySel, 'aria-label', t('prof.filters.proxyFilter', 'Proxy filter'));
  set(groupSel, 'aria-label', t('prof.filters.groupBy', 'Group by'));
  set(colsBox, 'aria-label', t('prof.filters.visibleColumns', 'Visible columns'));
  set(viewsSel, 'aria-label', t('prof.filters.savedViews', 'Saved views'));
  set(bar, 'aria-label', t('prof.filters.barLabel', 'Profile filters and view options'));
  const cap = (n, text) => { n.querySelector('.sr-only').textContent = text; };
  cap(fields.status, t('prof.filters.status', 'Status')); cap(fields.os, t('prof.filters.os', 'OS')); cap(fields.proxy, t('prof.filters.proxy', 'Proxy'));
  cap(fields.group, t('prof.filters.groupBy', 'Group by')); cap(fields.views, t('prof.filters.savedViews', 'Saved views'));
  favBtn.textContent = t('prof.filters.favorites', '★ Favorites');
  densityBtn.textContent = t('prof.filters.compact', 'Compact'); set(densityBtn, 'title', t('prof.filters.compactTitle', 'Compact cards and rows'));
  colsSummary.textContent = t('prof.filters.columns', 'Columns');
  saveBtn.textContent = t('prof.filters.saveView', 'Save view'); delBtn.textContent = t('prof.filters.deleteView', 'Delete view'); clearBtn.textContent = t('prof.filters.clear', 'Clear filters');
  for (const c of COLUMNS) { const n = colsBox.querySelector('[data-col-label="' + c.id + '"]'); if (n) n.textContent = lab(c.label); }
  osSel.replaceChildren(opt('', t('prof.filters.anyOs', 'Any OS')), opt('windows', 'Windows'), opt('macos', 'macOS'), opt('linux', 'Linux'));
  proxySel.replaceChildren(opt('', t('prof.filters.anyProxy', 'Any proxy')), opt('none', t('prof.filters.noProxy', 'No proxy')), opt('has', t('prof.filters.hasProxy', 'Has proxy')), opt('ok', t('prof.filters.proxyOk', 'Proxy working')), opt('failed', t('prof.filters.proxyFailed', 'Proxy failed')), opt('unchecked', t('prof.filters.proxyUnchecked', 'Proxy unchecked')));
  groupSel.replaceChildren(...Object.entries(GROUPS).map(([v, g]) => opt(v, v === 'none' ? t('prof.filters.groupNone', 'Group: none') : t('prof.filters.groupByWhat', 'Group by {what}', { what: String(lab(g)).toLowerCase() }))));
}
function sync() {
  if (!bar) return;
  bar.hidden = state.trash;
  labels();
  const cur = pv.status;
  statusSel.replaceChildren(opt('', t('prof.filters.anyStatus', 'Any status')), opt('__none', t('prof.filters.noStatus', 'No status')), ...org.statuses.map((s) => opt(s, s)));
  statusSel.value = cur;
  osSel.value = pv.os; proxySel.value = pv.proxy; groupSel.value = pv.groupBy;
  favBtn.setAttribute('aria-pressed', String(pv.favOnly));
  densityBtn.setAttribute('aria-pressed', String(pv.density === 'compact'));
  for (const cb of colsBox.querySelectorAll('input')) cb.checked = pv.columns.includes(cb.dataset.col);
  viewsSel.replaceChildren(opt('', org.views.length ? t('prof.filters.savedViewsOpt', 'Saved views...') : t('prof.filters.noSavedViews', 'No saved views')), ...org.views.map((v) => opt(v.id, v.name)));
  viewsSel.value = '';
  clearBtn.hidden = !viewIsFiltered() && !$('q').value.trim();
}
registerInit(build);
