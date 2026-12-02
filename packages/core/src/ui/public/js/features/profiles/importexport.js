// Import / export for migration: export selected profiles, a folder or everything to CSV/XLSX (same columns the importer reads, so it
// round-trips), a downloadable template, and an import preview with a per-row result before anything is created.
// Import is create-only (names that already exist are reported as errors), it never updates existing profiles.
import { el } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { load } from '../../core/data.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { downloadText, downloadBase64 } from '../../core/download.js';
import { refreshOrganizer } from '../../core/organizer.js';
import { pv } from '../../core/profile-view.js';
import { loadCss } from '../../core/css.js';
import { registerDialog, registerSidebarItem } from '../../registry.js';

loadCss('profiles');
let dlg, scopeSel, fmtSel, pwBox, expMsg, fileIn, area, defName, prevBox, prevMsg, goBtn, pending = null;
const MAX_BYTES = 700 * 1024; // the UI proxy caps request bodies at 1 MiB (base64 adds a third)

const toBase64 = (f) => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).slice(String(fr.result).indexOf(',') + 1)); fr.onerror = () => no(new Error('Could not read the file')); fr.readAsDataURL(f); });
const say = (node, t, err) => { node.textContent = t; node.className = err ? 'hint err' : 'hint'; };

function scopeOptions() {
  const out = [];
  if (state.selected.size) out.push(['selected', `Selected profiles (${state.selected.size})`]);
  if (pv.folder.startsWith('f:')) out.push(['folder', `Folder ${pv.folder.slice(2)}`]);
  out.push(['all', `All profiles (${state.profiles.length})`]);
  scopeSel.replaceChildren(...out.map(([v, t]) => el('option', { value: v, text: t })));
}
async function doExport() {
  const body = { format: fmtSel.value };
  if (scopeSel.value === 'selected') body.ids = [...state.selected].slice(0, 1000);
  else if (scopeSel.value === 'folder') body.folder = pv.folder.slice(2);
  if (pwBox.checked) body.includeProxyPassword = true;
  try {
    const r = await api('POST', '/profiles/export', body);
    if (r.xlsx) downloadBase64(r.filename, r.mime, r.xlsx); else downloadText(r.filename, r.mime, r.csv);
    say(expMsg, `Exported ${r.rows} profile(s) to ${r.filename}.${r.includesProxyPasswords ? ' The file contains proxy passwords.' : ' Proxy passwords are not included.'}`);
  } catch (e) { say(expMsg, e.message, true); }
}
async function doTemplate() {
  try {
    const r = await api('POST', '/profiles/export', { template: true, format: fmtSel.value });
    if (r.xlsx) downloadBase64(r.filename, r.mime, r.xlsx); else downloadText(r.filename, r.mime, r.csv);
    say(expMsg, `Template saved as ${r.filename}. Columns: ${r.columns.join(', ')}. Use {{COUNT.ID}} in names for numbering.`);
  } catch (e) { say(expMsg, e.message, true); }
}

async function payload() {
  const body = {};
  if (pending && pending.b64) body.xlsx = pending.b64;
  else if (area.value.trim()) body.text = area.value;
  else throw new Error('Choose a file or paste some rows first.');
  if (defName.value.trim()) body.defaultName = defName.value.trim();
  return body;
}
function showPreview(r, dry) {
  const rows = [...r.created.map((c) => ({ line: c.line, name: c.name, ok: true })), ...r.errors.map((e) => ({ line: e.line, name: '', ok: false, error: e.message }))].sort((a, b) => a.line - b.line);
  prevBox.replaceChildren(el('div', { class: 'tablewrap' }, el('table', null,
    el('thead', null, el('tr', null, ...['Row', 'Profile', 'Result'].map((h) => el('th', { scope: 'col', text: h })))),
    el('tbody', null, ...rows.slice(0, 500).map((x) => el('tr', { class: x.ok ? '' : 'rowbad' }, el('td', { text: String(x.line) }), el('td', { text: x.name }), el('td', { class: x.ok ? 'ok' : 'err', text: x.ok ? (dry ? 'will be created' : 'created') : x.error })))))));
  say(prevMsg, `${r.created.length} row(s) ${dry ? 'ready' : 'created'}, ${r.errors.length} with errors${r.duplicates.length ? ` (${r.duplicates.length} duplicate names)` : ''}${rows.length > 500 ? '; showing the first 500' : ''}.`, r.errors.length > 0);
  goBtn.disabled = !dry || r.created.length === 0;
}
async function preview() {
  try { showPreview(await api('POST', '/profiles/import', { ...(await payload()), dryRun: true }), true); } catch (e) { say(prevMsg, e.message, true); goBtn.disabled = true; }
}
async function runImport() {
  goBtn.disabled = true;
  try {
    const r = await api('POST', '/profiles/import', { ...(await payload()), dryRun: false });
    showPreview(r, false);
    toast(r.errors.length ? 'warn' : 'ok', `Imported ${r.created.length} profile(s)`, r.errors.length ? r.errors.length + ' row(s) were skipped' : '');
    await load(); await refreshOrganizer();
  } catch (e) { say(prevMsg, e.message, true); }
}
async function onFile() {
  const f = fileIn.files[0];
  pending = null; goBtn.disabled = true;
  if (!f) return;
  try {
    if (/\.xlsx$/i.test(f.name)) {
      if (f.size > MAX_BYTES) throw new Error('Workbook is larger than 700 KB: split it into several files.');
      pending = { b64: await toBase64(f), name: f.name }; area.value = '';
      say(prevMsg, `Workbook loaded: ${f.name} (first sheet). Press Preview.`);
    } else {
      if (f.size > MAX_BYTES) throw new Error('File is larger than 700 KB: split it into several files.');
      area.value = await f.text();
      say(prevMsg, `Loaded ${f.name}. Press Preview.`);
    }
  } catch (e) { say(prevMsg, e.message, true); }
}

function build(body) {
  scopeSel = el('select', { 'aria-label': 'What to export' });
  fmtSel = el('select', { 'aria-label': 'Format' }, el('option', { value: 'csv', text: 'CSV' }), el('option', { value: 'xlsx', text: 'Excel (.xlsx)' }));
  pwBox = el('input', { type: 'checkbox' });
  expMsg = el('p', { class: 'hint', role: 'status' });
  const bExp = el('button', { type: 'button', class: 'primary', text: 'Export' }), bTpl = el('button', { type: 'button', text: 'Download template' });
  bExp.addEventListener('click', doExport); bTpl.addEventListener('click', doTemplate);
  fileIn = el('input', { type: 'file', accept: '.csv,.tsv,.txt,.xlsx', 'aria-label': 'File to import' });
  fileIn.addEventListener('change', onFile);
  area = el('textarea', { rows: '5', class: 'mono', spellcheck: 'false', 'aria-label': 'Pasted rows', placeholder: 'name,folder,tags,notes,os,preset,proxy,startUrls,login,email,status,color' });
  area.addEventListener('input', () => { pending = null; });
  defName = el('input', { type: 'text', maxlength: '100', placeholder: 'Profile {{COUNT.ID}}', 'aria-label': 'Name for rows without one' });
  prevBox = el('div'); prevMsg = el('p', { class: 'hint', role: 'status' });
  const bPrev = el('button', { type: 'button', text: 'Preview' }); goBtn = el('button', { type: 'button', class: 'primary', text: 'Import', disabled: '' });
  bPrev.addEventListener('click', preview); goBtn.addEventListener('click', runImport);
  body.append(
    el('fieldset', { class: 'iebox' }, el('legend', { text: 'Export' }),
      el('div', { class: 'row' }, el('label', { class: 'grow' }, 'What', scopeSel), el('label', null, 'Format', fmtSel)),
      el('label', { class: 'inline' }, pwBox, el('span', { text: 'Include proxy passwords (plain text in the file)' })),
      el('div', { class: 'actions' }, bTpl, bExp), expMsg),
    el('fieldset', { class: 'iebox' }, el('legend', { text: 'Import' }),
      el('p', { class: 'hint', text: 'Creates new profiles only; names that already exist are reported and skipped. Columns: name, folder, tags, notes, os, preset, proxy, startUrls, login, email, status, color.' }),
      el('div', { class: 'row' }, el('label', { class: 'grow' }, 'File (CSV, TSV, TXT or XLSX)', fileIn), el('label', null, 'Default name', defName)),
      el('label', null, 'Or paste rows', area),
      el('div', { class: 'actions' }, bPrev, goBtn), prevMsg, prevBox));
}
async function open(arg) {
  if (!dlg) dlg = createDialog({ id: 'dlg-profimport', title: 'Import / export profiles', wide: true, build });
  await refreshOrganizer();
  scopeOptions();
  say(expMsg, ''); say(prevMsg, ''); prevBox.replaceChildren(); goBtn.disabled = true; pending = null; fileIn.value = '';
  dlg.dialog.showModal();
  if (!(arg && arg.export)) fileIn.focus();
}
registerDialog({ id: 'profimport', open });
registerSidebarItem({ id: 'profimport', domId: 'btn-profimport', label: 'Import / export', icon: 'archive', order: 11, section: 'tools', dialog: 'profimport' });
