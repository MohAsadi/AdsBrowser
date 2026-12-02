// Proxy library: saved proxies (credentials stay encrypted on the server and are never shown), tags, geo notes, last check + latency,
// usage counts, free / in-use filter, bulk add, bulk check (guarded, with progress), assign to the selected profiles, CSV import/export,
// and inline change-IP rotation. API: /v1/proxy-library, /v1/rotations, /v1/proxies/change-ip.
import { el } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { enc, parseTags } from '../../core/util.js';
import { load } from '../../core/data.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { askChoice, askConfirm, formDialog } from '../../core/ask.js';
import { downloadText } from '../../core/download.js';
import { withRetry } from '../../core/bulk.js';
import { loadCss } from '../../core/css.js';
import { registerDialog, registerSidebarItem } from '../../registry.js';

loadCss('profiles');
let dlg, items = [], sel = new Set(), busy = false;
let tbody, summary, filterSel, search, assignBox, modeSel, nInput, chkWorking, chkFree, chkNoProxy, statusLine, profLabel, btns = [];

const text = (t, cls) => el('span', { class: cls || '', text: t });
const chk = (label, cb) => el('label', { class: 'inline' }, cb, text(label));

async function reload() {
  try { items = (await api('GET', '/proxy-library')).proxies; } catch (e) { toast('err', 'Could not load the proxy library', e.message); items = []; }
  for (const id of [...sel]) if (!items.some((x) => x.id === id)) sel.delete(id);
  render();
}
function shown() {
  const q = search.value.trim().toLowerCase(), f = filterSel.value;
  return items.filter((x) => {
    if (f === 'free' && x.inUse) return false;
    if (f === 'used' && !x.inUse) return false;
    if (f === 'failed' && !(x.lastCheck && !x.lastCheck.ok)) return false;
    if (f === 'working' && !(x.lastCheck && x.lastCheck.ok)) return false;
    if (f === 'untested' && x.lastCheck) return false;
    return !q || [x.name, x.host, x.country, x.isp, x.notes, ...(x.tags || [])].some((v) => (v || '').toLowerCase().includes(q));
  });
}
function setBusy(b, msg) { busy = b; for (const x of btns) x.disabled = b; statusLine.textContent = msg || ''; }

function checkChip(x) {
  const c = x.lastCheck;
  if (!c) return text('untested', 'chip muted');
  const chip = el('span', { class: 'chip ' + (c.ok ? 'ok' : 'bad'), title: 'Checked ' + new Date(c.at).toLocaleString() + (c.exitIp ? ', exit ' + c.exitIp : '') });
  chip.textContent = c.ok ? [c.country, c.latencyMs != null ? c.latencyMs + ' ms' : ''].filter(Boolean).join(' · ') || 'OK' : 'failed';
  return chip;
}
function render() {
  const rows = shown();
  tbody.replaceChildren(...rows.map((x) => {
    const cb = el('input', { type: 'checkbox', 'aria-label': 'Select ' + x.name });
    cb.checked = sel.has(x.id);
    cb.addEventListener('change', () => { cb.checked ? sel.add(x.id) : sel.delete(x.id); summaryText(); });
    const act = el('div', { class: 'rowactions' },
      btn('Check', () => checkIds([x.id])), btn('Edit', () => edit(x)), btn('Rotation', () => rotation(x)), btn('Delete', () => remove([x.id], x.name), 'danger'));
    return el('tr', null, el('td', null, cb), el('th', { scope: 'row', text: x.name }),
      el('td', null, text(`${x.type}://${x.host}:${x.port}`, 'mono'), x.hasAuth ? text(' login', 'chip') : null),
      el('td', null, ...(x.tags || []).map((t) => text(t, 'tag'))), el('td', { text: [x.country, x.isp].filter(Boolean).join(' · ') }),
      el('td', null, checkChip(x)),
      el('td', null, x.inUse ? text(`in use (${x.usageCount})`, 'chip warn') : text('free', 'chip ok')),
      el('td', null, x.rotation ? text(x.rotation.intervalSec ? `every ${Math.round(x.rotation.intervalSec / 60)} min` : 'manual', 'chip') : text('-', 'hint')),
      el('td', null, act));
  }));
  tbody.parentElement.parentElement.hidden = rows.length === 0;
  summaryText();
  profLabel.textContent = `${state.selected.size} profile(s) selected in the list`;
}
function summaryText() {
  const free = items.filter((x) => !x.inUse).length;
  summary.textContent = items.length ? `${items.length} saved · ${free} free · ${items.length - free} in use · ${sel.size} selected` : 'The library is empty. Add proxies one by one, paste a list, or import a CSV.';
}
function btn(label, fn, cls) { const b = el('button', { type: 'button', class: cls || '', text: label }); b.addEventListener('click', () => { if (!busy) fn(); }); return b; }

// ---------- actions ----------
async function addOne() {
  const proxy = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'scheme://user:pass@host:port or host:port:user:pass', 'aria-label': 'Proxy' });
  const name = el('input', { type: 'text', maxlength: '100', 'aria-label': 'Name' });
  const tags = el('input', { type: 'text', 'aria-label': 'Tags' });
  const geo = el('input', { type: 'text', maxlength: '60', 'aria-label': 'Country' });
  const isp = el('input', { type: 'text', maxlength: '100', 'aria-label': 'ISP' });
  const r = await formDialog('Add proxy', {
    nodes: [el('label', null, 'Proxy (stored encrypted, never shown again)', proxy), el('label', null, 'Name (optional)', name), el('label', null, 'Tags (comma separated)', tags), el('div', { class: 'row' }, el('label', null, 'Country', geo), el('label', { class: 'grow' }, 'ISP / provider', isp))],
    focus: proxy, read: () => (proxy.value.trim() ? { proxy: proxy.value.trim(), name: name.value.trim() || undefined, tags: parseTags(tags.value), country: geo.value.trim() || undefined, isp: isp.value.trim() || undefined } : { error: 'Enter a proxy.' }),
  }, { okText: 'Add' });
  if (!r) return;
  try { await api('POST', '/proxy-library', r); toast('ok', 'Proxy added'); } catch (e) { toast('err', 'Could not add', e.message); }
  await reload();
}
async function bulkAdd() {
  const area = el('textarea', { rows: '8', class: 'mono', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Proxy list' });
  const tags = el('input', { type: 'text', 'aria-label': 'Tags for all' });
  const r = await formDialog('Add several proxies', {
    nodes: [el('label', null, 'One proxy per line (scheme://user:pass@host:port, host:port, host:port:user:pass)', area), el('label', null, 'Tags for all (optional)', tags)],
    focus: area, read: () => (area.value.trim() ? { text: area.value, tags: parseTags(tags.value) } : { error: 'Paste at least one line.' }),
  }, { okText: 'Add all', wide: true });
  if (!r) return;
  try {
    const d = await api('POST', '/proxy-library/bulk', r);
    toast(d.errorCount ? 'warn' : 'ok', `${d.added} added, ${d.skipped} already in the library`, d.errorCount ? `${d.errorCount} line(s) could not be read (first: line ${d.errors[0].line}, ${d.errors[0].error})` : '');
  } catch (e) { toast('err', 'Could not add', e.message); }
  await reload();
}
async function edit(x) {
  const name = el('input', { type: 'text', maxlength: '100', value: x.name, 'aria-label': 'Name' });
  const tags = el('input', { type: 'text', value: (x.tags || []).join(', '), 'aria-label': 'Tags' });
  const geo = el('input', { type: 'text', maxlength: '60', value: x.country || '', 'aria-label': 'Country' });
  const isp = el('input', { type: 'text', maxlength: '100', value: x.isp || '', 'aria-label': 'ISP' });
  const notes = el('textarea', { rows: '2', maxlength: '1000', 'aria-label': 'Notes' }); notes.value = x.notes || '';
  const px = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'leave empty to keep the stored proxy and login', 'aria-label': 'Replace proxy' });
  const r = await formDialog(`Edit ${x.name}`, {
    nodes: [el('label', null, 'Name', name), el('label', null, 'Tags', tags), el('div', { class: 'row' }, el('label', null, 'Country', geo), el('label', { class: 'grow' }, 'ISP / provider', isp)), el('label', null, 'Notes', notes), el('label', null, 'Replace proxy / login', px)],
    focus: name, read: () => ({ name: name.value.trim(), tags: parseTags(tags.value), country: geo.value.trim(), isp: isp.value.trim(), notes: notes.value.trim(), ...(px.value.trim() ? { proxy: px.value.trim() } : {}) }),
  }, { okText: 'Save' });
  if (!r) return;
  try { await api('PATCH', `/proxy-library/${enc(x.id)}`, r); } catch (e) { toast('err', 'Could not save', e.message); }
  await reload();
}
async function remove(ids, label) {
  if (!ids.length) return;
  if (!(await askConfirm('Delete from library', `Delete ${ids.length === 1 ? '"' + label + '"' : ids.length + ' proxies'} from the library? Profiles that already use them keep their proxy.`, 'Delete', true))) return;
  try { await api('POST', '/proxy-library/delete', { ids }); sel.clear(); } catch (e) { toast('err', 'Could not delete', e.message); }
  await reload();
}
async function checkIds(ids) {
  if (!ids.length) { toast('warn', 'Nothing to check'); return; }
  setBusy(true, `Checking 0 of ${ids.length}...`);
  let ok = 0, done = 0;
  for (let i = 0; i < ids.length; i += 25) {
    const part = ids.slice(i, i + 25);
    try {
      const d = await withRetry(() => api('POST', '/proxy-library/check', { ids: part, concurrency: 5 }));
      ok += d.results.filter((r) => r.ok).length;
    } catch (e) { toast('err', 'Check failed', e.message); break; }
    done += part.length;
    setBusy(true, `Checking ${done} of ${ids.length}...`);
    await reload();
  }
  setBusy(false, `${ok} of ${done} working.`);
  await reload();
}
async function assign() {
  const ids = [...state.selected];
  if (!ids.length) { toast('warn', 'Select profiles first', 'Close this window, tick the profiles in the list, then open the library again.'); return; }
  const pool = sel.size ? [...sel] : shown().map((x) => x.id);
  if (!pool.length) { toast('warn', 'No proxies to assign'); return; }
  const mode = modeSel.value;
  const body = { profileIds: ids, proxyIds: pool, mode, onlyWorking: chkWorking.checked, onlyFree: chkFree.checked, onlyWithoutProxy: chkNoProxy.checked };
  if (mode === 'everyN') body.n = Math.max(1, Number(nInput.value) || 1);
  setBusy(true, 'Assigning...');
  try {
    const d = await api('POST', '/proxy-library/assign', body);
    const parts = [`${d.assigned.length} assigned`];
    if (d.unassigned.length) parts.push(`${d.unassigned.length} without a proxy (pool of ${d.poolSize} ran out or was filtered)`);
    if (d.skipped.length) parts.push(`${d.skipped.length} skipped (already had a proxy)`);
    if (d.failed.length) parts.push(`${d.failed.length} failed`);
    toast(d.unassigned.length || d.failed.length ? 'warn' : 'ok', 'Proxies assigned', parts.join('; ') + '. Running profiles use the new proxy on their next start.');
    await load();
  } catch (e) { toast('err', 'Could not assign', e.message); }
  setBusy(false, '');
  await reload();
}
async function exportCsv() {
  const pw = el('input', { type: 'checkbox' });
  const r = await formDialog('Export proxy library', {
    nodes: [el('p', { text: sel.size ? `Exports the ${sel.size} selected proxies.` : `Exports all ${items.length} proxies.` }), chk('Include usernames and passwords', pw), el('p', { class: 'hint warn-warning', text: 'A file with passwords is plain text: keep it private and delete it when done. Off by default.' })],
    read: () => ({ includePasswords: pw.checked }),
  }, { okText: 'Export', danger: false });
  if (!r) return;
  try {
    const d = await api('POST', '/proxy-library/export', { includePasswords: r.includePasswords, ...(sel.size ? { ids: [...sel] } : {}) });
    downloadText(d.filename, d.mime, d.csv);
    toast('ok', 'Library exported', d.includePasswords ? 'The file contains proxy passwords.' : 'No passwords are in the file.');
  } catch (e) { toast('err', 'Export failed', e.message); }
}
async function importCsv(file) {
  if (!file) return;
  if (file.size > 900000) { toast('err', 'File too large', 'Keep the file under 900 KB.'); return; }
  try {
    const d = await api('POST', '/proxy-library/import', { text: await file.text() });
    toast(d.errorCount ? 'warn' : 'ok', `${d.added} imported, ${d.skipped} already there`, d.errorCount ? `${d.errorCount} row(s) skipped` : '');
  } catch (e) { toast('err', 'Import failed', e.message); }
  await reload();
}
async function rotation(x) {
  if (x.rotation) {
    const a = await askChoice(`Rotation for ${x.name}`, [{ value: 'now', label: 'Change IP now' }, { value: 'remove', label: 'Remove the change-IP URL' }], { label: 'Action', okText: 'Run' });
    if (a === 'now') { try { await api('POST', '/proxies/change-ip', { rotationId: x.rotation.id }); toast('ok', 'IP change requested'); } catch (e) { toast('err', 'Change IP failed', e.message); } }
    if (a === 'remove') { try { await api('DELETE', `/rotations/${enc(x.rotation.id)}`); } catch (e) { toast('err', 'Could not remove', e.message); } await reload(); }
    return;
  }
  const url = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Change-IP URL' });
  const mins = el('input', { type: 'number', min: '1', max: '1440', placeholder: 'only on demand', 'aria-label': 'Minutes between rotations' });
  const r = await formDialog(`Change-IP URL for ${x.name}`, {
    nodes: [el('label', null, 'Change-IP URL from your provider (stored encrypted, shown only as host)', url), el('label', null, 'Rotate automatically every N minutes (optional, 1-1440)', mins), el('p', { class: 'hint', text: 'Private/loopback targets are refused. Rotation applies to every profile using this proxy host and port.' })],
    focus: url, read: () => (url.value.trim() ? { changeIpUrl: url.value.trim(), ...(mins.value ? { intervalSec: Math.round(Number(mins.value) * 60) } : {}) } : { error: 'Enter the URL.' }),
  }, { okText: 'Save' });
  if (!r) return;
  try { await api('POST', '/rotations', { proxy: { host: x.host, port: x.port }, ...r }); toast('ok', 'Rotation saved'); } catch (e) { toast('err', 'Could not save rotation', e.message); }
  await reload();
}

function build(body) {
  search = el('input', { type: 'search', placeholder: 'Search proxies', 'aria-label': 'Search proxies' });
  filterSel = el('select', { 'aria-label': 'Filter' }, ...[['all', 'All proxies'], ['free', 'Free (not used)'], ['used', 'In use'], ['working', 'Working'], ['failed', 'Failed'], ['untested', 'Untested']].map(([v, t]) => el('option', { value: v, text: t })));
  search.addEventListener('input', render); filterSel.addEventListener('change', render);
  const all = el('input', { type: 'checkbox', 'aria-label': 'Select all shown' });
  all.addEventListener('change', () => { for (const x of shown()) all.checked ? sel.add(x.id) : sel.delete(x.id); render(); });
  const file = el('input', { type: 'file', accept: '.csv,.txt,text/csv,text/plain', class: 'sr-only', 'aria-label': 'Import file' });
  file.addEventListener('change', async () => { const f = file.files[0]; file.value = ''; await importCsv(f); });
  const bAdd = btn('Add proxy', addOne, 'primary'), bBulk = btn('Paste list...', bulkAdd), bCheck = btn('Check', () => checkIds(sel.size ? [...sel] : shown().map((x) => x.id))), bDel = btn('Delete selected', () => remove([...sel], ''), 'danger');
  const bExp = btn('Export CSV...', exportCsv), bImp = btn('Import CSV...', () => file.click());
  btns = [bAdd, bBulk, bCheck, bDel, bExp, bImp];
  summary = el('p', { class: 'hint', role: 'status' });
  statusLine = el('p', { class: 'hint', role: 'status', 'aria-live': 'polite' });
  tbody = el('tbody');
  modeSel = el('select', { 'aria-label': 'Assignment mode' }, ...[['oneToOne', 'One proxy per profile'], ['roundRobin', 'Round-robin (reuse in turn)'], ['random', 'Random'], ['everyN', 'Every N profiles share one']].map(([v, t]) => el('option', { value: v, text: t })));
  nInput = el('input', { type: 'number', min: '1', max: '10000', value: '3', 'aria-label': 'Profiles per proxy' });
  chkWorking = el('input', { type: 'checkbox' }); chkFree = el('input', { type: 'checkbox' }); chkNoProxy = el('input', { type: 'checkbox' });
  profLabel = el('strong', { text: '' });
  const bAssign = btn('Assign to selected profiles', assign, 'primary');
  btns.push(bAssign);
  assignBox = el('fieldset', { class: 'assignbox' }, el('legend', { text: 'Assign to profiles' }), profLabel,
    el('div', { class: 'row' }, el('label', { class: 'grow' }, 'Mode', modeSel), el('label', null, 'N (every-N mode)', nInput)),
    el('div', { class: 'row' }, chk('Only working proxies', chkWorking), chk('Only free proxies', chkFree), chk('Only profiles without a proxy', chkNoProxy)),
    el('p', { class: 'hint', text: 'Uses the ticked proxies, or every proxy shown by the filter when none is ticked. The real login is copied on the server.' }), bAssign);
  const table = el('div', { class: 'tablewrap' }, el('table', null,
    el('thead', null, el('tr', null, el('th', { scope: 'col' }, all), ...['Name', 'Proxy', 'Tags', 'Country / ISP', 'Last check', 'Usage', 'Rotation', 'Actions'].map((h) => el('th', { scope: 'col', text: h })))), tbody));
  body.append(el('div', { class: 'toolbar' }, search, filterSel, bAdd, bBulk, bCheck, bExp, bImp, bDel, file), summary, statusLine, table, assignBox);
}

async function open(arg) {
  if (!dlg) { dlg = createDialog({ id: 'dlg-proxylib', title: 'Proxy library', wide: true, build }); }
  sel.clear();
  statusLine.textContent = '';
  await reload();
  dlg.dialog.showModal();
  if (arg && arg.assign) assignBox.scrollIntoView({ block: 'nearest' });
}
registerDialog({ id: 'proxylib', open });
registerSidebarItem({ id: 'proxylib', domId: 'btn-proxylib', label: 'Proxy library', icon: 'globe', order: 31, section: 'views', dialog: 'proxylib' });
