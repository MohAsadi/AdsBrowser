// Profile list view: cards / table, search + filters, selection, bulk bar. Buttons, menu entries and bulk actions come from the registry.
import { $, el, svgIcon, emptyArt } from '../core/dom.js';
import { maskHost } from '../core/util.js';
import { avatar } from '../core/avatar.js';
import { state } from '../core/state.js';
import { presetOf, isRunning, OS_LABEL, load, quietRefresh } from '../core/data.js';
import { renderStatusBar } from '../core/status.js';
import { checkProxy, quick } from '../core/profile-actions.js';
import { kebab } from '../core/menu.js';
import { on } from '../core/bus.js';
import { viewModeGet, viewModeSet } from '../core/store.js';
import { registerView, openDialog, cardActionsFor, bulkActionList, registerSidebarItem } from '../registry.js';

function osChip(p) {
  const { os, label } = presetOf(p);
  const icon = os === 'macos' ? 'apple' : os === 'linux' ? 'linux' : 'windows';
  const c = el('span', { class: 'chip', title: (OS_LABEL[os] || os || 'Unknown OS') + (label ? ' - ' + label : '') });
  c.append(svgIcon(icon), el('span', { text: label || OS_LABEL[os] || 'Default' }));
  return c;
}
function visible() {
  const q = $('q').value.trim().toLowerCase();
  const g = $('f-group').value, t = $('f-tag').value;
  return state.profiles.filter((p) => {
    if (g && (p.group || '') !== g) return false;
    if (t && !(p.tags || []).includes(t)) return false;
    if (!q) return true;
    return [p.name, p.group, p.notes, ...(p.tags || [])].some((x) => (x || '').toLowerCase().includes(q));
  });
}
function sorted(rows) {
  const how = $('f-sort').value;
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const run = (p) => (state.states[p.id] && state.states[p.id].running ? 0 : 1);
  return [...rows].sort((a, b) => {
    if (how === 'recent') return (b.createdAt || 0) - (a.createdAt || 0) || byName(a, b);
    if (how === 'running') return run(a) - run(b) || byName(a, b);
    if (how === 'group') return (a.group || '￿').localeCompare(b.group || '￿') || byName(a, b);
    return byName(a, b);
  });
}

function refreshFilters() {
  const fill = (sel, values, all) => {
    const cur = sel.value;
    sel.replaceChildren(el('option', { value: '', text: all }), ...[...values].sort().map((v) => el('option', { value: v, text: v })));
    sel.value = values.has(cur) ? cur : '';
  };
  fill($('f-group'), new Set(state.profiles.map((p) => p.group).filter(Boolean)), 'All groups');
  fill($('f-tag'), new Set(state.profiles.flatMap((p) => p.tags || [])), 'All tags');
}

function render() {
  refreshFilters();
  const all = sorted(visible());
  const list = state.mode === 'list';
  $('btn-view-grid').setAttribute('aria-pressed', String(!list));
  $('btn-view-list').setAttribute('aria-pressed', String(list));
  $('cards').replaceChildren(...(list ? [] : all.map(card)));
  $('rows').replaceChildren(...(list ? all.map(listRow) : []));
  $('cards').hidden = list || !all.length;
  $('listwrap').hidden = !list || !all.length;
  const none = all.length === 0;
  $('empty').hidden = !none;
  if (none) {
    const first = !state.profiles.length && !state.trash;
    $('empty-title').textContent = state.trash ? 'Trash is empty' : first ? 'No profiles yet' : 'No profiles match';
    $('empty-text').textContent = state.trash ? 'Profiles you delete are kept here until you purge them.' : first
      ? 'Each profile is its own browser identity with a coherent hardware fingerprint, its own proxy and its own data.' : 'Try a different search or clear the filters.';
    $('btn-empty-create').hidden = !first;
    if (first && !$('empty-art').firstChild) $('empty-art').append(emptyArt());
    $('empty-art').hidden = !first;
  }
  $('count-label').textContent = state.profiles.length ? `${all.length} of ${state.profiles.length}` : '';
  const nc = $('nav-count');
  nc.hidden = state.trash || !state.profiles.length; nc.textContent = String(state.profiles.length);
  renderBulk();
  renderStatusBar();
}
// ---------- proxy badge ----------
function proxyBadge(p) {
  const wrap = el('div', { class: 'proxyrow' });
  if (!p.proxy) { wrap.append(el('span', { class: 'chip muted', text: 'No proxy' })); return wrap; }
  wrap.append(el('span', { class: 'chip', title: p.proxy.type + '://' + p.proxy.host + ':' + p.proxy.port, text: `${p.proxy.type}://${maskHost(p.proxy.host)}:${p.proxy.port}` }));
  const c = p.proxyCheck;
  if (c) {
    const t = c.ok
      ? `Working${c.exitIp ? ', exit IP ' + c.exitIp : ''}${c.city ? ', ' + c.city : ''}${c.country ? ' (' + c.country + ')' : ''}${c.latencyMs != null ? ', ' + c.latencyMs + ' ms' : ''}`
      : 'Last check failed';
    const chip = el('span', { class: 'chip ' + (c.ok ? 'ok' : 'bad'), title: t + (c.at ? ' - checked ' + new Date(c.at).toLocaleString() : '') });
    if (c.ok) { chip.append(svgIcon('check'), el('span', { text: [c.country, c.latencyMs != null ? c.latencyMs + ' ms' : ''].filter(Boolean).join(' · ') || 'OK' })); }
    else chip.textContent = 'failed';
    wrap.append(chip);
  }
  if (!state.trash) {
    const busy = state.checking.has(p.id);
    const b = el('button', { type: 'button', class: 'ghost', 'aria-label': 'Check proxy of ' + p.name, text: busy ? 'Checking...' : 'Check' });
    b.disabled = busy;
    b.addEventListener('click', () => checkProxy(p));
    wrap.append(b);
  }
  return wrap;
}
function selBox(p) {
  const cb = el('input', { type: 'checkbox', class: 'sel', 'aria-label': 'Select ' + p.name });
  cb.checked = state.selected.has(p.id);
  cb.addEventListener('change', () => { cb.checked ? state.selected.add(p.id) : state.selected.delete(p.id); renderBulk(); });
  return cb;
}
function badges(p) {
  const out = [];
  if (p.passwordProtected) out.push(el('span', { class: 'chip warn', text: 'locked' }));
  if (p.ephemeral) out.push(el('span', { class: 'chip warn', text: 'temporary' }));
  return out;
}

function card(p) {
  const running = isRunning(p);
  const host = el('article', { class: 'pcard' + (running ? ' running' : ''), 'data-id': p.id, 'aria-label': p.name });
  const head = el('div', { class: 'pcard-head' },
    avatar(p, '', state.trash ? undefined : running),
    el('div', { class: 'pcard-title' }, el('h3', { text: p.name, title: p.name }), el('div', { class: 'sub', text: p.group || (running ? 'Running' : state.trash ? 'In trash' : 'Stopped') })));
  if (!state.trash) head.append(kebab(p, host));
  const chips = el('div', { class: 'chips' }, osChip(p), ...badges(p));
  if (p.windowMode === 'emulated') chips.append(el('span', { class: 'chip', title: 'Fixed emulated screen size', text: 'Emulated screen' }));
  if (p.status) chips.append(el('span', { class: 'chip', text: p.status }));
  host.append(selBox(p), head, chips, proxyBadge(p));
  if ((p.tags || []).length) host.append(el('div', { class: 'chips' }, ...p.tags.map((t) => el('span', { class: 'tag', text: t }))));
  if (p.notes) host.append(el('p', { class: 'notes', title: p.notes, text: p.notes }));
  const foot = el('div', { class: 'pcard-foot' });
  foot.append(...cardActionsFor(p, { trash: state.trash, small: false }));
  host.append(foot);
  return host;
}

function listRow(p) {
  const running = isRunning(p);
  const actions = el('div', { class: 'listact' });
  actions.append(...cardActionsFor(p, { trash: state.trash, small: true }));
  if (!state.trash) actions.append(kebab(p, actions));
  const cb = selBox(p); cb.classList.remove('sel');
  const tags = el('td');
  for (const t of p.tags || []) tags.append(el('span', { class: 'tag', text: t }));
  return el('tr', null,
    el('td', null, cb),
    el('th', { scope: 'row' }, el('div', { class: 'namecell' }, avatar(p, 'sm'), el('strong', { text: p.name, title: p.notes || p.name }), ...badges(p))),
    el('td', null, osChip(p)),
    el('td', null, proxyBadge(p)),
    tags,
    el('td', null, el('span', { class: 'status ' + (running ? 'running' : 'stopped'), text: state.trash ? 'trashed' : running ? 'running' : 'stopped' })),
    el('td', null, actions));
}
// ---------- bulk ----------
function renderBulk() {
  const n = state.selected.size;
  $('bulk').hidden = n === 0;
  $('bulk-count').textContent = n + ' selected';
  for (const b of $('bulk').querySelectorAll('button')) {
    const scope = b.dataset.scope;
    b.hidden = state.trash ? scope === 'normal' : scope === 'trash';
  }
  $('sel-all').checked = n > 0 && visible().every((p) => state.selected.has(p.id));
}

function init() {
  // bulk bar buttons come from the registry (registerBulkAction)
  for (const a of bulkActionList()) {
    const b = el('button', { type: 'button', 'data-bulk': a.id, 'data-scope': a.scope, text: a.label, ...(a.danger ? { class: 'danger' } : {}) });
    b.addEventListener('click', () => a.run([...state.selected]));
    $('bulk').append(b);
  }
  $('btn-quick').addEventListener('click', quick);
  $('btn-refresh').addEventListener('click', load);
  $('btn-new').addEventListener('click', () => openDialog('create'));
  $('btn-empty-create').addEventListener('click', () => openDialog('create'));
  $('f-sort').addEventListener('change', render);
  $('btn-view-grid').addEventListener('click', () => { state.mode = 'grid'; viewModeSet('grid'); render(); });
  $('btn-view-list').addEventListener('click', () => { state.mode = 'list'; viewModeSet('list'); render(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) && !document.querySelector('dialog[open]')) { ev.preventDefault(); $('q').focus(); } });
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
registerSidebarItem({
  id: 'profiles', domId: 'tab-profiles', label: 'Profiles', icon: 'users', order: 10, section: 'views', view: 'profiles',
  render: (b) => b.append(el('span', { id: 'nav-count', class: 'count', hidden: '' })),
});
