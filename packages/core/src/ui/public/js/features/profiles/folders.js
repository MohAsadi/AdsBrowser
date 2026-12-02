// Folder tree in the sidebar: All / Favorites / Recent / Unfiled + folders (one nesting level). Drop profiles on a folder to move them.
// Folder actions: start all / stop all (3 at a time), rename, colour, new subfolder, clone, export, delete. "Move to folder..." joins the "..." menu.
import { $, el } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { load } from '../../core/data.js';
import { toast } from '../../core/toast.js';
import { on, emit } from '../../core/bus.js';
import { toggleMenu } from '../../core/menu.js';
import { showView } from '../../core/router.js';
import { askText, askChoice, askConfirm } from '../../core/ask.js';
import { downloadText, downloadBase64 } from '../../core/download.js';
import { runChunked, bulkOp, bulkRun } from '../../core/bulk.js';
import { org, refreshOrganizer, tint } from '../../core/organizer.js';
import { pv, inFolder } from '../../core/profile-view.js';
import { loadCss } from '../../core/css.js';
import { registerInit, registerKebabItem } from '../../registry.js';

loadCss('profiles');
const MIME = 'application/x-abx-profiles';
let nav, list;

function select(key) {
  pv.folder = key;
  state.selected.clear();
  if (state.view !== 'profiles') showView('profiles'); else emit('render');
}
const live = (path) => state.profiles.filter((p) => !p.deletedAt && inFolder(p.group, path));

async function drop(ev, folder) {
  ev.preventDefault();
  ev.currentTarget.classList.remove('dropping');
  let ids;
  try { ids = JSON.parse(ev.dataTransfer.getData(MIME)); } catch { return; }
  if (!Array.isArray(ids) || !ids.length) return;
  try {
    const r = await bulkOp(ids.slice(0, 200), 'move', { folder });
    toast(r.failed ? 'warn' : 'ok', `Moved ${r.ok} profile(s) to ${folder || 'Unfiled'}`, r.failed ? r.failed + ' could not be moved' : '');
  } catch (e) { toast('err', 'Could not move', e.message); }
  state.selected.clear();
  await load();
}
function dropTarget(node, folder) {
  node.addEventListener('dragover', (ev) => { if ([...ev.dataTransfer.types].includes(MIME)) { ev.preventDefault(); node.classList.add('dropping'); } });
  node.addEventListener('dragleave', () => node.classList.remove('dropping'));
  node.addEventListener('drop', (ev) => drop(ev, folder));
}

async function post(path, body, okText) {
  try { await api('POST', path, body); if (okText) toast('ok', okText); } catch (e) { toast('err', 'Folder action failed', e.message); return false; }
  await load();
  await refreshOrganizer();
  return true;
}
async function newFolder(parent) {
  const name = await askText(parent ? `New subfolder in ${parent}` : 'New folder', { label: 'Name', okText: 'Create', maxLength: 60 });
  if (name === null) return;
  await post('/folders/create', { path: parent ? parent + '/' + name : name }, 'Folder created');
}
async function renameFolder(f) {
  const name = await askText('Rename folder', { label: 'Name', value: f.name, okText: 'Rename', maxLength: 60 });
  if (name === null || name === f.name) return;
  const to = f.parent ? f.parent + '/' + name : name;
  if (await post('/folders/rename', { path: f.path, to }, 'Folder renamed') && pv.folder === 'f:' + f.path) pv.folder = 'f:' + to;
}
async function colorFolder(f) {
  const c = await askText('Folder colour', { label: 'Colour', type: 'color', value: f.color || '#3b82f6', okText: 'Set' });
  if (c !== null) await post('/folders/update', { path: f.path, color: c });
}
async function cloneFolder(f) {
  const name = await askText('Clone folder', { label: 'New folder name', value: f.path + ' copy', okText: 'Clone', hint: 'Every profile in the folder is duplicated (new fingerprint seeds, proxies and settings copied).', maxLength: 120 });
  if (name === null) return;
  const r = await post('/folders/duplicate', { path: f.path, to: name }, null);
  if (r) toast('ok', 'Folder cloned', `Created "${name}"`);
}
async function deleteFolder(f) {
  if (!(await askConfirm('Delete folder', `Delete "${f.path}"? Its ${f.count} profile(s) are kept and move to Unfiled.`, 'Delete folder', true))) return;
  if (await post('/folders/delete', { path: f.path }, 'Folder deleted') && pv.folder === 'f:' + f.path) select('all');
}
async function runAll(f, action) {
  const ids = live(f.path).map((p) => p.id).filter((id) => (action === 'start') !== !!(state.states[id] && state.states[id].running));
  if (!ids.length) { toast('ok', action === 'start' ? 'Everything is already running' : 'Nothing is running in this folder'); return; }
  if (action === 'start' && ids.length > 3 && !(await askConfirm('Start all', `Start ${ids.length} profiles (3 at a time)? Each opens a browser window.`, 'Start all', false))) return;
  await runChunked({ title: (action === 'start' ? 'Starting' : 'Stopping') + ` ${f.path}`, ids, chunk: 3, call: (part) => bulkRun(part, action) });
}
async function exportFolder(f, format) {
  try {
    const r = await api('POST', '/profiles/export', { folder: f.path, format });
    if (format === 'xlsx') downloadBase64(r.filename, r.mime, r.xlsx); else downloadText(r.filename, r.mime, r.csv);
    toast('ok', `Exported ${r.rows} profile(s)`, 'Proxy passwords are not included.');
  } catch (e) { toast('err', 'Export failed', e.message); }
}

function folderRow(f) {
  const key = 'f:' + f.path;
  const row = el('div', { class: 'frow' + (f.parent ? ' sub' : '') });
  const b = el('button', { type: 'button', class: 'fbtn', 'aria-pressed': String(pv.folder === key), title: f.path }, tint(el('span', { class: 'fdot', 'aria-hidden': 'true' }), f.color), el('span', { class: 'lbl', text: (f.emoji ? f.emoji + ' ' : '') + f.name }), el('span', { class: 'count', text: String(f.count) }));
  b.addEventListener('click', () => select(key));
  const more = el('button', { type: 'button', class: 'fmore kebab', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'Folder actions for ' + f.path, text: '...' });
  more.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const items = [
      { label: 'Start all', fn: () => runAll(f, 'start'), disabled: !f.count }, { label: 'Stop all', fn: () => runAll(f, 'stop'), disabled: !f.count },
      { label: 'Rename...', fn: () => renameFolder(f), separatorBefore: true }, { label: 'Colour...', fn: () => colorFolder(f) },
      ...(f.parent ? [] : [{ label: 'New subfolder...', fn: () => newFolder(f.path) }]),
      { label: 'Clone folder...', fn: () => cloneFolder(f), disabled: !f.count },
      { label: 'Export CSV', fn: () => exportFolder(f, 'csv'), separatorBefore: true, disabled: !f.count }, { label: 'Export XLSX', fn: () => exportFolder(f, 'xlsx'), disabled: !f.count },
      { label: 'Delete folder...', fn: () => deleteFolder(f), danger: true, separatorBefore: true },
    ].flatMap((it) => (it.separatorBefore ? ['-', it] : [it]));
    toggleMenu(more, row, items);
  });
  row.append(b, more);
  dropTarget(row, f.path);
  return row;
}
function smart(key, label, count) {
  const b = el('button', { type: 'button', class: 'fbtn smart', 'aria-pressed': String(pv.folder === key) }, el('span', { class: 'lbl', text: label }), el('span', { class: 'count', text: String(count) }));
  b.addEventListener('click', () => select(key));
  const row = el('div', { class: 'frow' }, b);
  if (key === 'unfiled') dropTarget(row, null);
  return row;
}
function renderTree() {
  if (!list) return;
  const live_ = state.profiles.filter((p) => !p.deletedAt);
  const items = [
    smart('all', 'All profiles', live_.length), smart('fav', 'Favorites', live_.filter((p) => p.favorite).length),
    smart('recent', 'Recent', live_.filter((p) => p.lastUsedAt).length), smart('unfiled', 'Unfiled', live_.filter((p) => !p.group).length),
  ];
  const fs = org.folders.length ? org.folders : [];
  for (const f of fs.filter((x) => !x.parent)) { items.push(folderRow(f)); for (const c of fs.filter((x) => x.parent === f.path)) items.push(folderRow(c)); }
  for (const f of fs.filter((x) => x.parent && !fs.some((y) => y.path === x.parent))) items.push(folderRow(f)); // defensive: orphan child
  list.replaceChildren(...items);
}

function build() {
  nav = el('nav', { class: 'nav folders', id: 'nav-folders', 'aria-label': 'Folders' });
  const add = el('button', { type: 'button', class: 'fadd', 'aria-label': 'New folder', title: 'New folder', text: '+' });
  add.addEventListener('click', () => newFolder(''));
  list = el('div', { class: 'ftree' });
  nav.append(el('div', { class: 'fhead' }, el('p', { class: 'navhead', text: 'Folders' }), add), list);
  $('nav-views').after(nav);
  on('organizer', renderTree);
  on('render', renderTree);
  refreshOrganizer();
  renderTree();
}
registerInit(build);

// "Move to folder..." in the profile "..." menu
registerKebabItem({
  id: 'move-folder', order: 26,
  build: (p) => ({
    label: 'Move to folder...', fn: async () => {
      await refreshOrganizer();
      const opts = [{ value: '', label: 'Unfiled' }, ...org.folders.map((f) => ({ value: f.path, label: f.path })), { value: '__new', label: 'New folder...' }];
      let v = await askChoice('Move to folder', opts, { value: p.group || '', label: 'Folder', okText: 'Move' });
      if (v === null) return;
      if (v === '__new') { v = await askText('New folder', { label: 'Name (use Parent/Child for a subfolder)', okText: 'Create', maxLength: 120 }); if (v === null) return; }
      try { await bulkOp([p.id], 'move', { folder: v || null }); toast('ok', 'Moved', v || 'Unfiled'); } catch (e) { toast('err', 'Could not move', e.message); }
      await load();
    },
  }),
});
