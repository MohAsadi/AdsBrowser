// Profile list view: cards / table, search + filters, sort, group-by, density, selection (checkbox + shift-range), bulk bar.
// Buttons, menu entries and bulk actions come from the registry; folders, filters bar, drawer, bulk dialogs... are features (features/profiles/*).
import { t, tn, getLocale, onLocaleChange, fmtNumber, fmtDate, fmtDateTime } from '../core/i18n.js';
import { $, el, svgIcon, emptyArt } from '../core/dom.js';
import { maskHost } from '../core/util.js';
import { avatar } from '../core/avatar.js';
import { state } from '../core/state.js';
import { presetOf, isRunning, OS_LABEL, load, quietRefresh } from '../core/data.js';
import { renderStatusBar } from '../core/status.js';
import { checkProxy, quick, setFlag } from '../core/profile-actions.js';
import { kebab } from '../core/menu.js';
import { on } from '../core/bus.js';
import { viewModeGet, viewModeSet } from '../core/store.js';
import { pv, SORTS, COLUMNS, matchesView, sortProfiles, groupProfiles, persistView, viewIsFiltered, clearView, ago } from '../core/profile-view.js';
import { tint, tagColor, statusColor } from '../core/organizer.js';
import { registerView, openDialog, cardActionsFor, bulkActionList, registerSidebarItem, labelOf } from '../registry.js';

let order = [];      // ids in rendered order (shift-range selection)
let lastSel = null;  // last clicked checkbox id

function osChip(p) {
  const { os, label } = presetOf(p);
  const icon = os === 'macos' ? 'apple' : os === 'linux' ? 'linux' : 'windows';
  const c = el('span', { class: 'chip', title: (OS_LABEL[os] || os || t('view.profiles.unknownOs', 'Unknown OS')) + (label ? ' - ' + label : '') });
  c.append(svgIcon(icon), el('span', { text: label || OS_LABEL[os] || t('view.profiles.defaultOs', 'Default') }));
  return c;
}
function visible() {
  const q = $('q').value.trim().toLowerCase();
  const g = $('f-group').value, tg = $('f-tag').value;
  return state.profiles.filter((p) => {
    if (!matchesView(p)) return false;
    if (g && (p.group || '') !== g) return false;
    if (tg && !(p.tags || []).includes(tg)) return false;
    if (!q) return true;
    return [p.name, p.group, p.notes, p.status, ...(p.tags || [])].some((x) => (x || '').toLowerCase().includes(q));
  });
}

function refreshFilters() {
  const fill = (sel, values, all) => {
    const cur = sel.value;
    sel.replaceChildren(el('option', { value: '', text: all }), ...[...values].sort().map((v) => el('option', { value: v, text: v })));
    sel.value = values.has(cur) ? cur : '';
  };
  fill($('f-group'), new Set(state.profiles.map((p) => p.group).filter(Boolean)), t('view.profiles.allFolders', 'All folders'));
  fill($('f-tag'), new Set(state.profiles.flatMap((p) => p.tags || [])), t('view.profiles.allTags', 'All tags'));
  const sort = $('f-sort');
  if (sort.options.length !== Object.keys(SORTS).length || sort.dataset.lang !== getLocale()) { sort.dataset.lang = getLocale(); sort.replaceChildren(...Object.entries(SORTS).map(([v, label]) => el('option', { value: v, text: t('view.profiles.sortBy', 'Sort: {label}', { label }) }))); }
  sort.value = pv.sortKey;
}

function chipTag(tag) { return tint(el('span', { class: 'tag', text: tag }), tagColor(tag)); }
function statusChip(p) {
  if (!p.status) return null;
  return tint(el('span', { class: 'chip status-chip', title: t('view.profiles.statusTitle', 'Status: {status}', { status: p.status }), text: p.status }), statusColor(p.status));
}
function starButton(p) {
  const on_ = !!p.favorite;
  const b = el('button', { type: 'button', class: 'star' + (on_ ? ' on' : ''), 'aria-pressed': String(on_), 'aria-label': on_ ? t('view.profiles.unfavAria', 'Remove {name} from favorites', { name: p.name }) : t('view.profiles.favAria', 'Add {name} to favorites', { name: p.name }), title: on_ ? t('view.profiles.favorite', 'Favorite') : t('view.profiles.markFavorite', 'Mark as favorite'), text: on_ ? '★' : '☆' });
  b.addEventListener('click', (ev) => { ev.stopPropagation(); setFlag(p, 'favorite', !on_); });
  return b;
}

function render() {
  refreshFilters();
  const all = sortProfiles(visible());
  order = all.map((p) => p.id);
  const list = state.mode === 'list';
  const groups = groupProfiles(all);
  $('btn-view-grid').setAttribute('aria-pressed', String(!list));
  $('btn-view-list').setAttribute('aria-pressed', String(list));
  $('cards').className = 'grid' + (pv.density === 'compact' ? ' compact' : '');
  $('tbl').className = pv.density === 'compact' ? 'compact' : '';
  const cardNodes = [], rowNodes = [];
  const cols = COLUMNS.filter((c) => pv.columns.includes(c.id));
  if (!list) {
    if (groups) for (const g of groups) { cardNodes.push(el('h3', { class: 'grp', text: t('view.profiles.groupHeader', '{label} ({count})', { label: g.label, count: fmtNumber(g.rows.length) }) })); cardNodes.push(...g.rows.map(card)); }
    else cardNodes.push(...all.map(card));
  } else {
    renderHead(cols);
    if (groups) for (const g of groups) { rowNodes.push(el('tr', { class: 'grp' }, el('td', { colspan: String(cols.length + 2), text: t('view.profiles.groupHeader', '{label} ({count})', { label: g.label, count: fmtNumber(g.rows.length) }) }))); rowNodes.push(...g.rows.map((p) => listRow(p, cols))); }
    else rowNodes.push(...all.map((p) => listRow(p, cols)));
  }
  $('cards').replaceChildren(...cardNodes);
  $('rows').replaceChildren(...rowNodes);
  $('cards').hidden = list || !all.length;
  $('listwrap').hidden = !list || !all.length;
  const none = all.length === 0;
  $('empty').hidden = !none;
  if (none) emptyState();
  $('count-label').textContent = state.profiles.length ? t('view.profiles.countOf', '{shown} of {total}', { shown: fmtNumber(all.length), total: fmtNumber(state.profiles.length) }) : '';
  const nc = $('nav-count');
  nc.hidden = state.trash || !state.profiles.length; nc.textContent = fmtNumber(state.profiles.length);
  renderBulk();
  renderStatusBar();
}
function emptyState() {
  const loading = !state.loaded, failed = !!state.loadError && !state.profiles.length;
  const first = !state.profiles.length && !state.trash && !loading && !failed;
  const filtered = state.profiles.length > 0 && (viewIsFiltered() || !!$('q').value.trim());
  $('empty-title').textContent = loading ? t('view.profiles.loadingTitle', 'Loading profiles...') : failed ? t('view.profiles.failedTitle', 'Could not load profiles') : state.trash ? t('view.profiles.trashEmptyTitle', 'Trash is empty') : first ? t('view.profiles.firstTitle', 'No profiles yet') : filtered ? t('view.profiles.noMatchTitle', 'No profiles match') : t('view.profiles.nothingTitle', 'Nothing here yet');
  $('empty-text').textContent = loading ? t('view.profiles.loadingText', 'Talking to the local backend.') : failed ? state.loadError : state.trash ? t('view.profiles.trashEmptyText', 'Profiles you delete are kept here until you purge them.') : first
    ? t('view.profiles.firstText', 'Each profile is its own browser identity with a coherent hardware fingerprint, its own proxy and its own data.') : t('view.profiles.noMatchText', 'Try a different search or clear the filters.');
  $('btn-empty-create').hidden = !first;
  $('btn-empty-retry').hidden = !failed;
  $('btn-empty-clear').hidden = !filtered;
  if (first && !$('empty-art').firstChild) $('empty-art').append(emptyArt());
  $('empty-art').hidden = !first;
  $('empty').setAttribute('aria-busy', String(loading));
}
function renderHead(cols) {
  const tr = el('tr', null, el('th', { scope: 'col' }, el('span', { class: 'sr-only', text: t('view.profiles.select', 'Select') })));
  for (const c of cols) {
    const th = el('th', { scope: 'col' });
    if (c.sort) {
      const active = pv.sortKey === c.sort;
      th.setAttribute('aria-sort', active ? (pv.sortDir === 'desc' ? 'descending' : 'ascending') : 'none');
      const b = el('button', { type: 'button', class: 'thsort', text: c.label + (active ? (pv.sortDir === 'desc' ? ' ▼' : ' ▲') : '') });
      b.addEventListener('click', () => {
        if (pv.sortKey === c.sort) pv.sortDir = pv.sortDir === 'asc' ? 'desc' : 'asc';
        else { pv.sortKey = c.sort; pv.sortDir = ['lastUsedAt', 'launchCount', 'createdAt', 'running'].includes(c.sort) ? 'desc' : 'asc'; }
        persistView(); render();
      });
      th.append(b);
    } else th.textContent = c.label;
    tr.append(th);
  }
  tr.append(el('th', { scope: 'col', text: t('view.profiles.actions', 'Actions') }));
  $('tbl').tHead.replaceChildren(tr);
}
// ---------- proxy badge ----------
function proxyBadge(p) {
  const wrap = el('div', { class: 'proxyrow' });
  if (!p.proxy) { wrap.append(el('span', { class: 'chip muted', text: t('view.profiles.noProxy', 'No proxy') })); return wrap; }
  wrap.append(el('span', { class: 'chip', title: p.proxy.type + '://' + p.proxy.host + ':' + p.proxy.port, text: `${p.proxy.type}://${maskHost(p.proxy.host)}:${p.proxy.port}` }));
  const c = p.proxyCheck;
  if (c) {
    const lat = c.latencyMs != null ? t('view.profiles.latency', '{ms} ms', { ms: fmtNumber(c.latencyMs) }) : '';
    const what = c.ok
      ? [t('view.profiles.working', 'Working'), c.exitIp && t('view.profiles.exitIp', 'exit IP {ip}', { ip: c.exitIp }), c.city, c.country && '(' + c.country + ')', lat].filter(Boolean).join(', ')
      : t('view.profiles.checkFailed', 'Last check failed');
    const chip = el('span', { class: 'chip ' + (c.ok ? 'ok' : 'bad'), title: c.at ? t('view.profiles.checkedAt', '{what} - checked {when}', { what, when: fmtDateTime(c.at) }) : what });
    if (c.ok) { chip.append(svgIcon('check'), el('span', { text: [c.country, lat].filter(Boolean).join(' · ') || t('view.profiles.ok', 'OK') })); }
    else chip.textContent = t('view.profiles.failed', 'failed');
    wrap.append(chip);
  }
  if (!state.trash) {
    const busy = state.checking.has(p.id);
    const b = el('button', { type: 'button', class: 'ghost', 'aria-label': t('view.profiles.checkAria', 'Check proxy of {name}', { name: p.name }), text: busy ? t('view.profiles.checking', 'Checking...') : t('view.profiles.check', 'Check') });
    b.disabled = busy;
    b.addEventListener('click', (ev) => { ev.stopPropagation(); checkProxy(p); });
    wrap.append(b);
  }
  return wrap;
}
function selBox(p) {
  const cb = el('input', { type: 'checkbox', class: 'sel', 'aria-label': t('view.profiles.selectAria', 'Select {name}', { name: p.name }) });
  cb.checked = state.selected.has(p.id);
  cb.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const set = (id, v) => (v ? state.selected.add(id) : state.selected.delete(id));
    if (ev.shiftKey && lastSel && lastSel !== p.id && order.includes(lastSel)) {
      const a = order.indexOf(lastSel), b = order.indexOf(p.id);
      for (const id of order.slice(Math.min(a, b), Math.max(a, b) + 1)) set(id, cb.checked);
      lastSel = p.id; render(); return;
    }
    set(p.id, cb.checked); lastSel = p.id;
    renderBulk();
  });
  return cb;
}
function badges(p) {
  const out = [];
  if (p.pinned) out.push(el('span', { class: 'chip pinned', title: t('view.profiles.pinnedTitle', 'Pinned to the top'), text: t('view.profiles.pinned', 'pinned') }));
  if (p.passwordProtected) out.push(el('span', { class: 'chip warn', text: t('view.profiles.locked', 'locked') }));
  if (p.ephemeral) out.push(el('span', { class: 'chip warn', text: t('view.profiles.temporary', 'temporary') }));
  return out;
}
function dragIds(ev, p) {
  const ids = state.selected.has(p.id) ? [...state.selected] : [p.id];
  ev.dataTransfer.setData('application/x-abx-profiles', JSON.stringify(ids));
  ev.dataTransfer.setData('text/plain', tn('view.profiles.dragCount', ids.length, { one: '{n} profile', other: '{n} profiles' }));
  ev.dataTransfer.effectAllowed = 'move';
}

function card(p) {
  const running = isRunning(p);
  const host = el('article', { class: 'pcard' + (running ? ' running' : '') + (state.selected.has(p.id) ? ' selected' : ''), 'data-id': p.id, 'aria-label': p.name, tabindex: '0' });
  if (!state.trash) { host.setAttribute('draggable', 'true'); host.addEventListener('dragstart', (ev) => dragIds(ev, p)); }
  const head = el('div', { class: 'pcard-head' },
    avatar(p, '', state.trash ? undefined : running),
    el('div', { class: 'pcard-title' }, el('h3', { text: p.name, title: p.name }), el('div', { class: 'sub', text: p.group || (running ? t('view.profiles.running', 'Running') : state.trash ? t('view.profiles.inTrash', 'In trash') : t('view.profiles.stopped', 'Stopped')) })));
  if (!state.trash) { head.append(starButton(p), kebab(p, host)); }
  const chips = el('div', { class: 'chips' }, osChip(p), ...badges(p));
  if (p.windowMode === 'emulated') chips.append(el('span', { class: 'chip', title: t('view.profiles.emuTitle', 'Fixed emulated screen size'), text: t('view.profiles.emuScreen', 'Emulated screen') }));
  const sc = statusChip(p); if (sc) chips.append(sc);
  host.append(selBox(p), head, chips, proxyBadge(p));
  if ((p.tags || []).length) host.append(el('div', { class: 'chips tags' }, ...p.tags.map(chipTag)));
  if (p.notes) host.append(el('p', { class: 'notes', title: p.notes, text: p.notes }));
  if (!state.trash) host.append(el('p', { class: 'lastused hint', text: p.lastUsedAt ? (p.launchCount ? tn('view.profiles.lastUsedLaunches', p.launchCount, { one: 'Last used {ago} · {n} launch', other: 'Last used {ago} · {n} launches' }, { ago: ago(p.lastUsedAt) }) : t('view.profiles.lastUsed', 'Last used {ago}', { ago: ago(p.lastUsedAt) })) : t('view.profiles.neverLaunched', 'Never launched') }));
  const foot = el('div', { class: 'pcard-foot' });
  foot.append(...cardActionsFor(p, { trash: state.trash, small: false }));
  host.append(foot);
  return host;
}

const CELL = {
  folder: (p) => el('td', { text: p.group || '' }),
  tags: (p) => { const td = el('td'); for (const tag of p.tags || []) td.append(chipTag(tag)); return td; },
  os: (p) => el('td', null, osChip(p)),
  proxy: (p) => el('td', null, proxyBadge(p)),
  status: (p) => el('td', null, statusChip(p)),
  lastUsed: (p) => el('td', { class: 'nowrap', title: p.lastUsedAt ? fmtDateTime(p.lastUsedAt) : '', text: p.lastUsedAt ? ago(p.lastUsedAt) : t('view.profiles.never', 'never') }),
  launches: (p) => el('td', { text: fmtNumber(p.launchCount || 0) }),
  created: (p) => el('td', { class: 'nowrap', text: p.createdAt ? fmtDate(p.createdAt) : '' }),
  state: (p) => el('td', null, el('span', { class: 'status ' + (isRunning(p) ? 'running' : 'stopped'), text: state.trash ? t('view.profiles.trashed', 'trashed') : isRunning(p) ? t('view.profiles.stateRunning', 'running') : t('view.profiles.stateStopped', 'stopped') })),
};
function listRow(p, cols) {
  const running = isRunning(p);
  const actions = el('div', { class: 'listact' });
  actions.append(...cardActionsFor(p, { trash: state.trash, small: true }));
  if (!state.trash) actions.append(kebab(p, actions));
  const cb = selBox(p); cb.classList.remove('sel');
  const tr = el('tr', { 'data-id': p.id, class: (running ? 'running' : '') + (state.selected.has(p.id) ? ' selected' : ''), tabindex: '0' });
  if (!state.trash) { tr.setAttribute('draggable', 'true'); tr.addEventListener('dragstart', (ev) => dragIds(ev, p)); }
  tr.append(el('td', null, cb));
  for (const c of cols) {
    if (c.id === 'name') tr.append(el('th', { scope: 'row' }, el('div', { class: 'namecell' }, avatar(p, 'sm'), el('strong', { text: p.name, title: p.notes || p.name }), ...(state.trash ? [] : [starButton(p)]), ...badges(p))));
    else tr.append(CELL[c.id](p));
  }
  tr.append(el('td', null, actions));
  return tr;
}
// ---------- bulk ----------
function renderBulk() {
  const n = state.selected.size;
  $('bulk').hidden = n === 0;
  $('bulk-count').textContent = t('view.profiles.selected', '{count} selected', { count: fmtNumber(n) });
  for (const b of $('bulk').querySelectorAll('button[data-scope]')) {
    const scope = b.dataset.scope;
    b.hidden = state.trash ? scope === 'normal' : scope === 'trash';
  }
  const vis = visible();
  $('sel-all').checked = n > 0 && vis.length > 0 && vis.every((p) => state.selected.has(p.id));
  for (const n2 of document.querySelectorAll('[data-id]')) n2.classList.toggle('selected', state.selected.has(n2.dataset.id));
}

// Buttons that are built in JS (not index.html): created at startup and rebuilt when the language changes.
function buildDynamicButtons() {
  for (const b of $('bulk').querySelectorAll('button[data-bulk], #bulk-clear')) b.remove();
  for (const n of [$('btn-empty-retry'), $('btn-empty-clear')]) if (n) n.remove();
  // bulk bar buttons come from the registry (registerBulkAction)
  for (const a of bulkActionList()) {
    const b = el('button', { type: 'button', 'data-bulk': a.id, 'data-scope': a.scope, text: labelOf(a), ...(a.danger ? { class: 'danger' } : {}) });
    b.addEventListener('click', () => a.run([...state.selected]));
    $('bulk').append(b);
  }
  $('bulk').append(el('button', { type: 'button', class: 'ghost', id: 'bulk-clear', text: t('view.profiles.clearSelection', 'Clear selection') }));
  $('bulk-clear').addEventListener('click', () => { state.selected.clear(); render(); });
  $('empty').append(el('button', { type: 'button', id: 'btn-empty-retry', class: 'primary big', text: t('view.profiles.retry', 'Retry'), hidden: '' }), el('button', { type: 'button', id: 'btn-empty-clear', class: 'big', text: t('view.profiles.clearFilters', 'Clear filters'), hidden: '' }));
  $('btn-empty-retry').addEventListener('click', load);
  $('btn-empty-clear').addEventListener('click', () => { clearView(); $('q').value = ''; $('f-group').value = ''; $('f-tag').value = ''; render(); });
}

function init() {
  buildDynamicButtons();
  onLocaleChange(buildDynamicButtons);
  $('tbl').tHead.replaceChildren();
  $('btn-quick').addEventListener('click', quick);
  $('btn-refresh').addEventListener('click', load);
  $('btn-new').addEventListener('click', () => openDialog('create'));
  $('btn-empty-create').addEventListener('click', () => openDialog('create'));
  $('f-sort').addEventListener('change', () => {
    pv.sortKey = $('f-sort').value in SORTS ? $('f-sort').value : 'name';
    pv.sortDir = ['lastUsedAt', 'launchCount', 'createdAt', 'running'].includes(pv.sortKey) ? 'desc' : 'asc';
    persistView(); render();
  });
  $('btn-view-grid').addEventListener('click', () => { state.mode = 'grid'; viewModeSet('grid'); render(); });
  $('btn-view-list').addEventListener('click', () => { state.mode = 'list'; viewModeSet('list'); render(); });
  state.mode = viewModeGet();
  setInterval(quietRefresh, 5000);
  $('q').addEventListener('input', render);
  $('f-group').addEventListener('change', render);
  $('f-tag').addEventListener('change', render);
  $('sel-all').addEventListener('change', (e) => {
    for (const p of visible()) e.target.checked ? state.selected.add(p.id) : state.selected.delete(p.id);
    render();
  });
}

registerView({ id: 'profiles', elId: 'app', topbar: true, show: load, init });
on('render', render);
on('organizer', render); // tag/status colours arrive after the list
registerSidebarItem({
  id: 'profiles', domId: 'tab-profiles', label: () => t('nav.profiles', 'Profiles'), icon: 'users', order: 10, section: 'views', view: 'profiles',
  render: (b) => b.append(el('span', { id: 'nav-count', class: 'count', hidden: '' })),
});
