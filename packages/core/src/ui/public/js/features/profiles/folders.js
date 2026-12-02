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
import { t, tn, fmtNumber, onLocaleChange } from '../../core/i18n.js';
import { registerInit, registerKebabItem } from '../../registry.js';

loadCss('profiles');
const MIME = 'application/x-abx-profiles';
let nav, list, fhead, fadd;
const nProfiles = (n) => tn('prof.folders.nProfiles', n, { one: '{n} profile', other: '{n} profiles' });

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
    toast(r.failed ? 'warn' : 'ok', t('prof.folders.movedTo', 'Moved {count} to {folder}', { count: nProfiles(r.ok), folder: folder || t('prof.folders.unfiled', 'Unfiled') }), r.failed ? t('prof.folders.notMoved', '{count} could not be moved', { count: fmtNumber(r.failed) }) : '');
  } catch (e) { toast('err', t('prof.folders.moveFailed', 'Could not move'), e.message); }
  state.selected.clear();
  await load();
}
function dropTarget(node, folder) {
  node.addEventListener('dragover', (ev) => { if ([...ev.dataTransfer.types].includes(MIME)) { ev.preventDefault(); node.classList.add('dropping'); } });
  node.addEventListener('dragleave', () => node.classList.remove('dropping'));
  node.addEventListener('drop', (ev) => drop(ev, folder));
}

async function post(path, body, okText) {
  try { await api('POST', path, body); if (okText) toast('ok', okText); } catch (e) { toast('err', t('prof.folders.actionFailed', 'Folder action failed'), e.message); return false; }
  await load();
  await refreshOrganizer();
  return true;
}
async function newFolder(parent) {
  const name = await askText(parent ? t('prof.folders.newSubIn', 'New subfolder in {parent}', { parent }) : t('prof.folders.new', 'New folder'), { label: t('prof.folders.name', 'Name'), okText: t('prof.folders.create', 'Create'), maxLength: 60 });
  if (name === null) return;
  await post('/folders/create', { path: parent ? parent + '/' + name : name }, t('prof.folders.created', 'Folder created'));
}
async function renameFolder(f) {
  const name = await askText(t('prof.folders.renameTitle', 'Rename folder'), { label: t('prof.folders.name', 'Name'), value: f.name, okText: t('prof.folders.rename', 'Rename'), maxLength: 60 });
  if (name === null || name === f.name) return;
  const to = f.parent ? f.parent + '/' + name : name;
  if (await post('/folders/rename', { path: f.path, to }, t('prof.folders.renamed', 'Folder renamed')) && pv.folder === 'f:' + f.path) pv.folder = 'f:' + to;
}
async function colorFolder(f) {
  const c = await askText(t('prof.folders.colorTitle', 'Folder colour'), { label: t('prof.folders.color', 'Colour'), type: 'color', value: f.color || '#3b82f6', okText: t('prof.folders.set', 'Set') });
  if (c !== null) await post('/folders/update', { path: f.path, color: c });
}
async function cloneFolder(f) {
  const name = await askText(t('prof.folders.cloneTitle', 'Clone folder'), { label: t('prof.folders.cloneName', 'New folder name'), value: t('prof.folders.cloneDefault', '{path} copy', { path: f.path }), okText: t('prof.folders.clone', 'Clone'), hint: t('prof.folders.cloneHint', 'Every profile in the folder is duplicated (new fingerprint seeds, proxies and settings copied).'), maxLength: 120 });
  if (name === null) return;
  const r = await post('/folders/duplicate', { path: f.path, to: name }, null);
  if (r) toast('ok', t('prof.folders.cloned', 'Folder cloned'), t('prof.folders.clonedAs', 'Created "{name}"', { name }));
}
async function deleteFolder(f) {
  if (!(await askConfirm(t('prof.folders.deleteTitle', 'Delete folder'), t('prof.folders.deleteConfirm', 'Delete "{path}"? Its {count} are kept and move to Unfiled.', { path: f.path, count: nProfiles(f.count) }), t('prof.folders.deleteTitle', 'Delete folder'), true))) return;
  if (await post('/folders/delete', { path: f.path }, t('prof.folders.deleted', 'Folder deleted')) && pv.folder === 'f:' + f.path) select('all');
}
async function runAll(f, action) {
  const ids = live(f.path).map((p) => p.id).filter((id) => (action === 'start') !== !!(state.states[id] && state.states[id].running));
  if (!ids.length) { toast('ok', action === 'start' ? t('prof.folders.allRunning', 'Everything is already running') : t('prof.folders.noneRunning', 'Nothing is running in this folder')); return; }
  if (action === 'start' && ids.length > 3 && !(await askConfirm(t('prof.folders.startAll', 'Start all'), t('prof.folders.startConfirm', 'Start {count} (3 at a time)? Each opens a browser window.', { count: nProfiles(ids.length) }), t('prof.folders.startAll', 'Start all'), false))) return;
  await runChunked({ title: action === 'start' ? t('prof.folders.starting', 'Starting {path}', { path: f.path }) : t('prof.folders.stopping', 'Stopping {path}', { path: f.path }), ids, chunk: 3, call: (part) => bulkRun(part, action) });
}
async function exportFolder(f, format) {
  try {
    const r = await api('POST', '/profiles/export', { folder: f.path, format });
    if (format === 'xlsx') downloadBase64(r.filename, r.mime, r.xlsx); else downloadText(r.filename, r.mime, r.csv);
    toast('ok', t('prof.folders.exported', 'Exported {count}', { count: nProfiles(r.rows) }), t('prof.folders.noPasswords', 'Proxy passwords are not included.'));
  } catch (e) { toast('err', t('prof.folders.exportFailed', 'Export failed'), e.message); }
}

function folderRow(f) {
  const key = 'f:' + f.path;
  const row = el('div', { class: 'frow' + (f.parent ? ' sub' : '') });
  const b = el('button', { type: 'button', class: 'fbtn', 'aria-pressed': String(pv.folder === key), title: f.path }, tint(el('span', { class: 'fdot', 'aria-hidden': 'true' }), f.color), el('span', { class: 'lbl', text: (f.emoji ? f.emoji + ' ' : '') + f.name }), el('span', { class: 'count', text: String(f.count) }));
  b.addEventListener('click', () => select(key));
  const more = el('button', { type: 'button', class: 'fmore kebab', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': t('prof.folders.actionsFor', 'Folder actions for {path}', { path: f.path }), text: '...' });
  more.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const items = [
      { label: t('prof.folders.startAll', 'Start all'), fn: () => runAll(f, 'start'), disabled: !f.count }, { label: t('prof.folders.stopAll', 'Stop all'), fn: () => runAll(f, 'stop'), disabled: !f.count },
      { label: t('prof.folders.renameItem', 'Rename...'), fn: () => renameFolder(f), separatorBefore: true }, { label: t('prof.folders.colorItem', 'Colour...'), fn: () => colorFolder(f) },
      ...(f.parent ? [] : [{ label: t('prof.folders.newSub', 'New subfolder...'), fn: () => newFolder(f.path) }]),
      { label: t('prof.folders.cloneItem', 'Clone folder...'), fn: () => cloneFolder(f), disabled: !f.count },
      { label: t('prof.folders.exportCsv', 'Export CSV'), fn: () => exportFolder(f, 'csv'), separatorBefore: true, disabled: !f.count }, { label: t('prof.folders.exportXlsx', 'Export XLSX'), fn: () => exportFolder(f, 'xlsx'), disabled: !f.count },
      { label: t('prof.folders.deleteItem', 'Delete folder...'), fn: () => deleteFolder(f), danger: true, separatorBefore: true },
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
  nav.setAttribute('aria-label', t('prof.folders.navLabel', 'Folders'));
  fhead.textContent = t('prof.folders.heading', 'Folders');
  fadd.setAttribute('aria-label', t('prof.folders.new', 'New folder'));
  fadd.setAttribute('title', t('prof.folders.new', 'New folder'));
  const live_ = state.profiles.filter((p) => !p.deletedAt);
  const items = [
    smart('all', t('prof.folders.all', 'All profiles'), live_.length), smart('fav', t('prof.folders.fav', 'Favorites'), live_.filter((p) => p.favorite).length),
    smart('recent', t('prof.folders.recent', 'Recent'), live_.filter((p) => p.lastUsedAt).length), smart('unfiled', t('prof.folders.unfiled', 'Unfiled'), live_.filter((p) => !p.group).length),
  ];
  const fs = org.folders.length ? org.folders : [];
  for (const f of fs.filter((x) => !x.parent)) { items.push(folderRow(f)); for (const c of fs.filter((x) => x.parent === f.path)) items.push(folderRow(c)); }
  for (const f of fs.filter((x) => x.parent && !fs.some((y) => y.path === x.parent))) items.push(folderRow(f)); // defensive: orphan child
  list.replaceChildren(...items);
}

function build() {
  nav = el('nav', { class: 'nav folders', id: 'nav-folders' });
  fadd = el('button', { type: 'button', class: 'fadd', text: '+' });
  fadd.addEventListener('click', () => newFolder(''));
  list = el('div', { class: 'ftree' });
  fhead = el('p', { class: 'navhead' });
  nav.append(el('div', { class: 'fhead' }, fhead, fadd), list);
  $('nav-views').after(nav);
  on('organizer', renderTree);
  on('render', renderTree);
  onLocaleChange(renderTree);
  refreshOrganizer();
  renderTree();
}
registerInit(build);

// "Move to folder..." in the profile "..." menu
registerKebabItem({
  id: 'move-folder', order: 26,
  build: (p) => ({
    label: t('prof.folders.moveItem', 'Move to folder...'), fn: async () => {
      await refreshOrganizer();
      const opts = [{ value: '', label: t('prof.folders.unfiled', 'Unfiled') }, ...org.folders.map((f) => ({ value: f.path, label: f.path })), { value: '__new', label: t('prof.folders.newOpt', 'New folder...') }];
      let v = await askChoice(t('prof.folders.moveTitle', 'Move to folder'), opts, { value: p.group || '', label: t('prof.folders.folder', 'Folder'), okText: t('prof.folders.move', 'Move') });
      if (v === null) return;
      if (v === '__new') { v = await askText(t('prof.folders.new', 'New folder'), { label: t('prof.folders.nameSub', 'Name (use Parent/Child for a subfolder)'), okText: t('prof.folders.create', 'Create'), maxLength: 120 }); if (v === null) return; }
      try { await bulkOp([p.id], 'move', { folder: v || null }); toast('ok', t('prof.folders.moved', 'Moved'), v || t('prof.folders.unfiled', 'Unfiled')); } catch (e) { toast('err', t('prof.folders.moveFailed', 'Could not move'), e.message); }
      await load();
    },
  }),
});
