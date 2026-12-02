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
import { t, tn, fmtNumber, getLocale } from '../../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../../registry.js';

loadCss('profiles');
let dlg, builtLang, scopeSel, fmtSel, pwBox, expMsg, fileIn, area, defName, prevBox, prevMsg, goBtn, pending = null;
const MAX_BYTES = 700 * 1024; // the UI proxy caps request bodies at 1 MiB (base64 adds a third)

const toBase64 = (f) => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).slice(String(fr.result).indexOf(',') + 1)); fr.onerror = () => no(new Error(t('prof.ie.readFailed', 'Could not read the file'))); fr.readAsDataURL(f); });
const say = (node, text, err) => { node.textContent = text; node.className = err ? 'hint err' : 'hint'; };

function scopeOptions() {
  const out = [];
  if (state.selected.size) out.push(['selected', t('prof.ie.scopeSelected', 'Selected profiles ({count})', { count: fmtNumber(state.selected.size) })]);
  if (pv.folder.startsWith('f:')) out.push(['folder', t('prof.ie.scopeFolder', 'Folder {path}', { path: pv.folder.slice(2) })]);
  out.push(['all', t('prof.ie.scopeAll', 'All profiles ({count})', { count: fmtNumber(state.profiles.length) })]);
  scopeSel.replaceChildren(...out.map(([v, label]) => el('option', { value: v, text: label })));
}
async function doExport() {
  const body = { format: fmtSel.value };
  if (scopeSel.value === 'selected') body.ids = [...state.selected].slice(0, 1000);
  else if (scopeSel.value === 'folder') body.folder = pv.folder.slice(2);
  if (pwBox.checked) body.includeProxyPassword = true;
  try {
    const r = await api('POST', '/profiles/export', body);
    if (r.xlsx) downloadBase64(r.filename, r.mime, r.xlsx); else downloadText(r.filename, r.mime, r.csv);
    say(expMsg, r.includesProxyPasswords
      ? t('prof.ie.exportedWithPw', 'Exported {count} to {file}. The file contains proxy passwords.', { count: tn('prof.ie.nProfiles', r.rows, { one: '{n} profile', other: '{n} profiles' }), file: r.filename })
      : t('prof.ie.exportedNoPw', 'Exported {count} to {file}. Proxy passwords are not included.', { count: tn('prof.ie.nProfiles', r.rows, { one: '{n} profile', other: '{n} profiles' }), file: r.filename }));
  } catch (e) { say(expMsg, e.message, true); }
}
async function doTemplate() {
  try {
    const r = await api('POST', '/profiles/export', { template: true, format: fmtSel.value });
    if (r.xlsx) downloadBase64(r.filename, r.mime, r.xlsx); else downloadText(r.filename, r.mime, r.csv);
    say(expMsg, t('prof.ie.templateSaved', 'Template saved as {file}. Columns: {columns}. Use {{COUNT.ID}} in names for numbering.', { file: r.filename, columns: r.columns.join(', ') }));
  } catch (e) { say(expMsg, e.message, true); }
}

async function payload() {
  const body = {};
  if (pending && pending.b64) body.xlsx = pending.b64;
  else if (area.value.trim()) body.text = area.value;
  else throw new Error(t('prof.ie.needInput', 'Choose a file or paste some rows first.'));
  if (defName.value.trim()) body.defaultName = defName.value.trim();
  return body;
}
function showPreview(r, dry) {
  const rows = [...r.created.map((c) => ({ line: c.line, name: c.name, ok: true })), ...r.errors.map((e) => ({ line: e.line, name: '', ok: false, error: e.message }))].sort((a, b) => a.line - b.line);
  prevBox.replaceChildren(el('div', { class: 'tablewrap' }, el('table', null,
    el('thead', null, el('tr', null, ...[t('prof.ie.colRow', 'Row'), t('prof.ie.colProfile', 'Profile'), t('prof.ie.colResult', 'Result')].map((h) => el('th', { scope: 'col', text: h })))),
    el('tbody', null, ...rows.slice(0, 500).map((x) => el('tr', { class: x.ok ? '' : 'rowbad' }, el('td', { text: String(x.line) }), el('td', { text: x.name }), el('td', { class: x.ok ? 'ok' : 'err', text: x.ok ? (dry ? t('prof.ie.willCreate', 'will be created') : t('prof.ie.created', 'created')) : x.error })))))));
  const summary = dry ? t('prof.ie.summaryReady', '{rows} ready, {errors} with errors', { rows: tn('prof.ie.nRows', r.created.length, { one: '{n} row', other: '{n} rows' }), errors: fmtNumber(r.errors.length) }) : t('prof.ie.summaryCreated', '{rows} created, {errors} with errors', { rows: tn('prof.ie.nRows', r.created.length, { one: '{n} row', other: '{n} rows' }), errors: fmtNumber(r.errors.length) });
  const dupes = r.duplicates.length ? t('prof.ie.dupNames', ' ({count} duplicate names)', { count: fmtNumber(r.duplicates.length) }) : '';
  const more = rows.length > 500 ? t('prof.ie.first500', '; showing the first 500') : '';
  say(prevMsg, summary + dupes + more + '.', r.errors.length > 0);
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
    toast(r.errors.length ? 'warn' : 'ok', t('prof.ie.imported', 'Imported {count}', { count: tn('prof.ie.nProfiles', r.created.length, { one: '{n} profile', other: '{n} profiles' }) }), r.errors.length ? t('prof.ie.skipped', '{count} skipped', { count: tn('prof.ie.nRows', r.errors.length, { one: '{n} row', other: '{n} rows' }) }) : '');
    await load(); await refreshOrganizer();
  } catch (e) { say(prevMsg, e.message, true); }
}
async function onFile() {
  const f = fileIn.files[0];
  pending = null; goBtn.disabled = true;
  if (!f) return;
  try {
    if (/\.xlsx$/i.test(f.name)) {
      if (f.size > MAX_BYTES) throw new Error(t('prof.ie.bigWorkbook', 'Workbook is larger than 700 KB: split it into several files.'));
      pending = { b64: await toBase64(f), name: f.name }; area.value = '';
      say(prevMsg, t('prof.ie.workbookLoaded', 'Workbook loaded: {name} (first sheet). Press Preview.', { name: f.name }));
    } else {
      if (f.size > MAX_BYTES) throw new Error(t('prof.ie.bigFile', 'File is larger than 700 KB: split it into several files.'));
      area.value = await f.text();
      say(prevMsg, t('prof.ie.fileLoaded', 'Loaded {name}. Press Preview.', { name: f.name }));
    }
  } catch (e) { say(prevMsg, e.message, true); }
}

function build(body) {
  scopeSel = el('select', { 'aria-label': t('prof.ie.whatToExport', 'What to export') });
  fmtSel = el('select', { 'aria-label': t('prof.ie.format', 'Format') }, el('option', { value: 'csv', text: 'CSV' }), el('option', { value: 'xlsx', text: 'Excel (.xlsx)' })); // i18n-ok
  pwBox = el('input', { type: 'checkbox' });
  expMsg = el('p', { class: 'hint', role: 'status' });
  const bExp = el('button', { type: 'button', class: 'primary', text: t('prof.ie.export', 'Export') }), bTpl = el('button', { type: 'button', text: t('prof.ie.template', 'Download template') });
  bExp.addEventListener('click', doExport); bTpl.addEventListener('click', doTemplate);
  fileIn = el('input', { type: 'file', accept: '.csv,.tsv,.txt,.xlsx', 'aria-label': t('prof.ie.fileToImport', 'File to import') });
  fileIn.addEventListener('change', onFile);
  area = el('textarea', { rows: '5', class: 'mono', spellcheck: 'false', 'aria-label': t('prof.ie.pasted', 'Pasted rows'), placeholder: 'name,folder,tags,notes,os,preset,proxy,startUrls,login,email,status,color' }); // i18n-ok
  area.addEventListener('input', () => { pending = null; });
  defName = el('input', { type: 'text', maxlength: '100', placeholder: t('prof.ie.defaultPlaceholder', 'Profile {{COUNT.ID}}'), 'aria-label': t('prof.ie.defaultNameFor', 'Name for rows without one') });
  prevBox = el('div'); prevMsg = el('p', { class: 'hint', role: 'status' });
  const bPrev = el('button', { type: 'button', text: t('prof.ie.preview', 'Preview') }); goBtn = el('button', { type: 'button', class: 'primary', text: t('prof.ie.import', 'Import'), disabled: '' });
  bPrev.addEventListener('click', preview); goBtn.addEventListener('click', runImport);
  body.append(
    el('fieldset', { class: 'iebox' }, el('legend', { text: t('prof.ie.exportLegend', 'Export') }),
      el('div', { class: 'row' }, el('label', { class: 'grow' }, t('prof.ie.what', 'What'), scopeSel), el('label', null, t('prof.ie.formatLabel', 'Format'), fmtSel)),
      el('label', { class: 'inline' }, pwBox, el('span', { text: t('prof.ie.includePw', 'Include proxy passwords (plain text in the file)') })),
      el('div', { class: 'actions' }, bTpl, bExp), expMsg),
    el('fieldset', { class: 'iebox' }, el('legend', { text: t('prof.ie.importLegend', 'Import') }),
      el('p', { class: 'hint', text: t('prof.ie.importHint', 'Creates new profiles only; names that already exist are reported and skipped. Columns: name, folder, tags, notes, os, preset, proxy, startUrls, login, email, status, color.') }),
      el('div', { class: 'row' }, el('label', { class: 'grow' }, t('prof.ie.file', 'File (CSV, TSV, TXT or XLSX)'), fileIn), el('label', null, t('prof.ie.defaultName', 'Default name'), defName)),
      el('label', null, t('prof.ie.orPaste', 'Or paste rows'), area),
      el('div', { class: 'actions' }, bPrev, goBtn), prevMsg, prevBox));
}
async function open(arg) {
  if (!dlg) dlg = createDialog({ id: 'dlg-profimport', title: t('prof.ie.title', 'Import / export profiles'), wide: true, build });
  if (builtLang !== getLocale()) { // the dialog is built once: rebuild it when the language changed since
    dlg.body.replaceChildren(); build(dlg.body);
    dlg.dialog.querySelector('h2').textContent = t('prof.ie.title', 'Import / export profiles');
  }
  builtLang = getLocale();
  await refreshOrganizer();
  scopeOptions();
  say(expMsg, ''); say(prevMsg, ''); prevBox.replaceChildren(); goBtn.disabled = true; pending = null; fileIn.value = '';
  dlg.dialog.showModal();
  if (!(arg && arg.export)) fileIn.focus();
}
registerDialog({ id: 'profimport', open });
registerSidebarItem({ id: 'profimport', domId: 'btn-profimport', label: () => t('prof.ie.nav', 'Import / export'), icon: 'archive', order: 11, section: 'tools', dialog: 'profimport' });
