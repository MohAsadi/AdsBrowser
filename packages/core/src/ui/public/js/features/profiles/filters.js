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
import { registerInit } from '../../registry.js';

loadCss('profiles');
let bar, statusSel, osSel, proxySel, favBtn, groupSel, densityBtn, colsBox, viewsSel, clearBtn;

const opt = (v, t) => el('option', { value: v, text: t });
function field(label, node) { return el('label', { class: 'fl' }, el('span', { class: 'sr-only', text: label }), node); }
const changed = () => { persistView(); emit('render'); };

function build() {
  statusSel = el('select', { 'aria-label': 'Status filter' });
  osSel = el('select', { 'aria-label': 'Operating system filter' }, opt('', 'Any OS'), opt('windows', 'Windows'), opt('macos', 'macOS'), opt('linux', 'Linux'));
  proxySel = el('select', { 'aria-label': 'Proxy filter' }, opt('', 'Any proxy'), opt('none', 'No proxy'), opt('has', 'Has proxy'), opt('ok', 'Proxy working'), opt('failed', 'Proxy failed'), opt('unchecked', 'Proxy unchecked'));
  favBtn = el('button', { type: 'button', class: 'segbtn pill', 'aria-pressed': 'false', text: '★ Favorites' });
  groupSel = el('select', { 'aria-label': 'Group by' }, ...Object.entries(GROUPS).map(([v, t]) => opt(v, v === 'none' ? 'Group: none' : 'Group by ' + t.toLowerCase())));
  densityBtn = el('button', { type: 'button', class: 'segbtn pill', 'aria-pressed': 'false', title: 'Compact cards and rows', text: 'Compact' });
  colsBox = el('div', { class: 'colmenu', role: 'group', 'aria-label': 'Visible columns' });
  const colsToggle = el('details', { class: 'colpicker' }, el('summary', { text: 'Columns' }), colsBox);
  viewsSel = el('select', { 'aria-label': 'Saved views' });
  const saveBtn = el('button', { type: 'button', class: 'ghost', text: 'Save view' });
  const delBtn = el('button', { type: 'button', class: 'ghost', text: 'Delete view' });
  clearBtn = el('button', { type: 'button', class: 'ghost', text: 'Clear filters' });

  statusSel.addEventListener('change', () => { pv.status = statusSel.value; changed(); });
  osSel.addEventListener('change', () => { pv.os = osSel.value; changed(); });
  proxySel.addEventListener('change', () => { pv.proxy = proxySel.value; changed(); });
  favBtn.addEventListener('click', () => { pv.favOnly = !pv.favOnly; changed(); });
  groupSel.addEventListener('change', () => { pv.groupBy = groupSel.value; changed(); });
  densityBtn.addEventListener('click', () => { pv.density = pv.density === 'compact' ? 'comfortable' : 'compact'; changed(); });
  for (const c of COLUMNS.filter((x) => !x.always)) {
    const cb = el('input', { type: 'checkbox', 'data-col': c.id });
    cb.addEventListener('change', () => { pv.columns = COLUMNS.filter((x) => x.always || (x.id === c.id ? cb.checked : pv.columns.includes(x.id))).map((x) => x.id); changed(); });
    colsBox.append(el('label', { class: 'inline' }, cb, el('span', { text: c.label })));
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
    const name = await askText('Save view', { label: 'Name', okText: 'Save', hint: 'Remembers folder, filters, sorting, grouping, density and columns.', maxLength: 60 });
    if (name === null) return;
    try { const r = await api('POST', '/views', { name, config: snapshotView($('q').value.trim()) }); org.views = r.views; toast('ok', 'View saved', name); sync(); } catch (e) { toast('err', 'Could not save view', e.message); }
  });
  delBtn.addEventListener('click', async () => {
    if (!org.views.length) { toast('warn', 'No saved views'); return; }
    const id = await askChoice('Delete saved view', org.views.map((v) => ({ value: v.id, label: v.name })), { label: 'View', okText: 'Delete' });
    if (id === null) return;
    try { const r = await api('DELETE', '/views/' + encodeURIComponent(id)); org.views = r.views; sync(); } catch (e) { toast('err', 'Could not delete view', e.message); }
  });
  clearBtn.addEventListener('click', () => { clearView(); $('q').value = ''; $('f-group').value = ''; $('f-tag').value = ''; changed(); });

  bar = el('div', { class: 'pm-filters', id: 'pm-filters', role: 'group', 'aria-label': 'Profile filters and view options' },
    field('Status', statusSel), field('OS', osSel), field('Proxy', proxySel), favBtn, field('Group by', groupSel), densityBtn, colsToggle, field('Saved views', viewsSel), saveBtn, delBtn, clearBtn);
  $('app').prepend(bar);
  on('render', sync);
  on('organizer', sync);
  $('q').addEventListener('input', sync);
  refreshOrganizer();
  sync();
}
function sync() {
  if (!bar) return;
  bar.hidden = state.trash;
  const cur = pv.status;
  statusSel.replaceChildren(opt('', 'Any status'), opt('__none', 'No status'), ...org.statuses.map((s) => opt(s, s)));
  statusSel.value = cur;
  osSel.value = pv.os; proxySel.value = pv.proxy; groupSel.value = pv.groupBy;
  favBtn.setAttribute('aria-pressed', String(pv.favOnly));
  densityBtn.setAttribute('aria-pressed', String(pv.density === 'compact'));
  for (const cb of colsBox.querySelectorAll('input')) cb.checked = pv.columns.includes(cb.dataset.col);
  viewsSel.replaceChildren(opt('', org.views.length ? 'Saved views...' : 'No saved views'), ...org.views.map((v) => opt(v.id, v.name)));
  viewsSel.value = '';
  clearBtn.hidden = !viewIsFiltered() && !$('q').value.trim();
}
registerInit(build);
