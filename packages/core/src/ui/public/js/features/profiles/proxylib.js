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
import { t, tn, fmtNumber, fmtDateTime, getLocale } from '../../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../../registry.js';

loadCss('profiles');
let dlg, builtLang, items = [], sel = new Set(), busy = false;
let tbody, summary, filterSel, search, assignBox, modeSel, nInput, chkWorking, chkFree, chkNoProxy, statusLine, profLabel, btns = [];

const text = (label, cls) => el('span', { class: cls || '', text: label });
const chk = (label, cb) => el('label', { class: 'inline' }, cb, text(label));
const nProxies = (n) => tn('prof.proxylib.nProxies', n, { one: '{n} proxy', other: '{n} proxies' });
const nLines = (n) => tn('prof.proxylib.nLines', n, { one: '{n} line', other: '{n} lines' });

async function reload() {
  try { items = (await api('GET', '/proxy-library')).proxies; } catch (e) { toast('err', t('prof.proxylib.loadFailed', 'Could not load the proxy library'), e.message); items = []; }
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
  if (!c) return text(t('prof.proxylib.untested', 'untested'), 'chip muted');
  const when = c.exitIp ? t('prof.proxylib.checkedExit', 'Checked {when}, exit {ip}', { when: fmtDateTime(c.at), ip: c.exitIp }) : t('prof.proxylib.checked', 'Checked {when}', { when: fmtDateTime(c.at) });
  const chip = el('span', { class: 'chip ' + (c.ok ? 'ok' : 'bad'), title: when });
  chip.textContent = c.ok ? [c.country, c.latencyMs != null ? c.latencyMs + ' ms' : ''].filter(Boolean).join(' · ') || t('prof.proxylib.ok', 'OK') : t('prof.proxylib.failed', 'failed');
  return chip;
}
function render() {
  const rows = shown();
  tbody.replaceChildren(...rows.map((x) => {
    const cb = el('input', { type: 'checkbox', 'aria-label': t('prof.proxylib.select', 'Select {name}', { name: x.name }) });
    cb.checked = sel.has(x.id);
    cb.addEventListener('change', () => { cb.checked ? sel.add(x.id) : sel.delete(x.id); summaryText(); });
    const act = el('div', { class: 'rowactions' },
      btn(t('prof.proxylib.check', 'Check'), () => checkIds([x.id])), btn(t('prof.proxylib.edit', 'Edit'), () => edit(x)), btn(t('prof.proxylib.rotation', 'Rotation'), () => rotation(x)), btn(t('prof.proxylib.delete', 'Delete'), () => remove([x.id], x.name), 'danger'));
    return el('tr', null, el('td', null, cb), el('th', { scope: 'row', text: x.name }),
      el('td', null, text(`${x.type}://${x.host}:${x.port}`, 'mono'), x.hasAuth ? text(t('prof.proxylib.login', 'login'), 'chip') : null),
      el('td', null, ...(x.tags || []).map((tg) => text(tg, 'tag'))), el('td', { text: [x.country, x.isp].filter(Boolean).join(' · ') }),
      el('td', null, checkChip(x)),
      el('td', null, x.inUse ? text(t('prof.proxylib.inUse', 'in use ({count})', { count: fmtNumber(x.usageCount) }), 'chip warn') : text(t('prof.proxylib.free', 'free'), 'chip ok')),
      el('td', null, x.rotation ? text(x.rotation.intervalSec ? t('prof.proxylib.everyMin', 'every {n} min', { n: fmtNumber(Math.round(x.rotation.intervalSec / 60)) }) : t('prof.proxylib.manual', 'manual'), 'chip') : text('-', 'hint')),
      el('td', null, act));
  }));
  tbody.parentElement.parentElement.hidden = rows.length === 0;
  summaryText();
  profLabel.textContent = tn('prof.proxylib.profilesSelected', state.selected.size, { one: '{n} profile selected in the list', other: '{n} profiles selected in the list' });
}
function summaryText() {
  const free = items.filter((x) => !x.inUse).length;
  summary.textContent = items.length
    ? t('prof.proxylib.summary', '{saved} saved · {free} free · {used} in use · {selected} selected', { saved: fmtNumber(items.length), free: fmtNumber(free), used: fmtNumber(items.length - free), selected: fmtNumber(sel.size) })
    : t('prof.proxylib.empty', 'The library is empty. Add proxies one by one, paste a list, or import a CSV.');
}
function btn(label, fn, cls) { const b = el('button', { type: 'button', class: cls || '', text: label }); b.addEventListener('click', () => { if (!busy) fn(); }); return b; }

// ---------- actions ----------
async function addOne() {
  const proxy = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'scheme://user:pass@host:port or host:port:user:pass', 'aria-label': t('prof.proxylib.proxy', 'Proxy') }); // i18n-ok
  const name = el('input', { type: 'text', maxlength: '100', 'aria-label': t('prof.proxylib.name', 'Name') });
  const tags = el('input', { type: 'text', 'aria-label': t('prof.proxylib.tags', 'Tags') });
  const geo = el('input', { type: 'text', maxlength: '60', 'aria-label': t('prof.proxylib.country', 'Country') });
  const isp = el('input', { type: 'text', maxlength: '100', 'aria-label': t('prof.proxylib.ispShort', 'ISP') });
  const r = await formDialog(t('prof.proxylib.addTitle', 'Add proxy'), {
    nodes: [el('label', null, t('prof.proxylib.proxyStored', 'Proxy (stored encrypted, never shown again)'), proxy), el('label', null, t('prof.proxylib.nameOptional', 'Name (optional)'), name), el('label', null, t('prof.proxylib.tagsComma', 'Tags (comma separated)'), tags), el('div', { class: 'row' }, el('label', null, t('prof.proxylib.country', 'Country'), geo), el('label', { class: 'grow' }, t('prof.proxylib.isp', 'ISP / provider'), isp))],
    focus: proxy, read: () => (proxy.value.trim() ? { proxy: proxy.value.trim(), name: name.value.trim() || undefined, tags: parseTags(tags.value), country: geo.value.trim() || undefined, isp: isp.value.trim() || undefined } : { error: t('prof.proxylib.enterProxy', 'Enter a proxy.') }),
  }, { okText: t('prof.proxylib.add', 'Add') });
  if (!r) return;
  try { await api('POST', '/proxy-library', r); toast('ok', t('prof.proxylib.added', 'Proxy added')); } catch (e) { toast('err', t('prof.proxylib.addFailed', 'Could not add'), e.message); }
  await reload();
}
async function bulkAdd() {
  const area = el('textarea', { rows: '8', class: 'mono', spellcheck: 'false', autocomplete: 'off', 'aria-label': t('prof.proxylib.list', 'Proxy list') });
  const tags = el('input', { type: 'text', 'aria-label': t('prof.proxylib.tagsAll', 'Tags for all') });
  const r = await formDialog(t('prof.proxylib.addSeveral', 'Add several proxies'), {
    nodes: [el('label', null, t('prof.proxylib.onePerLine', 'One proxy per line (scheme://user:pass@host:port, host:port, host:port:user:pass)'), area), el('label', null, t('prof.proxylib.tagsAllOptional', 'Tags for all (optional)'), tags)],
    focus: area, read: () => (area.value.trim() ? { text: area.value, tags: parseTags(tags.value) } : { error: t('prof.proxylib.pasteOne', 'Paste at least one line.') }),
  }, { okText: t('prof.proxylib.addAll', 'Add all'), wide: true });
  if (!r) return;
  try {
    const d = await api('POST', '/proxy-library/bulk', r);
    toast(d.errorCount ? 'warn' : 'ok', t('prof.proxylib.bulkResult', '{added} added, {skipped} already in the library', { added: fmtNumber(d.added), skipped: fmtNumber(d.skipped) }), d.errorCount ? t('prof.proxylib.bulkErrors', '{count} could not be read (first: line {line}, {error})', { count: nLines(d.errorCount), line: d.errors[0].line, error: d.errors[0].error }) : '');
  } catch (e) { toast('err', t('prof.proxylib.addFailed', 'Could not add'), e.message); }
  await reload();
}
async function edit(x) {
  const name = el('input', { type: 'text', maxlength: '100', value: x.name, 'aria-label': t('prof.proxylib.name', 'Name') });
  const tags = el('input', { type: 'text', value: (x.tags || []).join(', '), 'aria-label': t('prof.proxylib.tags', 'Tags') });
  const geo = el('input', { type: 'text', maxlength: '60', value: x.country || '', 'aria-label': t('prof.proxylib.country', 'Country') });
  const isp = el('input', { type: 'text', maxlength: '100', value: x.isp || '', 'aria-label': t('prof.proxylib.ispShort', 'ISP') });
  const notes = el('textarea', { rows: '2', maxlength: '1000', 'aria-label': t('prof.proxylib.notes', 'Notes') }); notes.value = x.notes || '';
  const px = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: t('prof.proxylib.keepStored', 'leave empty to keep the stored proxy and login'), 'aria-label': t('prof.proxylib.replaceProxy', 'Replace proxy') });
  const r = await formDialog(t('prof.proxylib.editTitle', 'Edit {name}', { name: x.name }), {
    nodes: [el('label', null, t('prof.proxylib.name', 'Name'), name), el('label', null, t('prof.proxylib.tags', 'Tags'), tags), el('div', { class: 'row' }, el('label', null, t('prof.proxylib.country', 'Country'), geo), el('label', { class: 'grow' }, t('prof.proxylib.isp', 'ISP / provider'), isp)), el('label', null, t('prof.proxylib.notes', 'Notes'), notes), el('label', null, t('prof.proxylib.replaceLogin', 'Replace proxy / login'), px)],
    focus: name, read: () => ({ name: name.value.trim(), tags: parseTags(tags.value), country: geo.value.trim(), isp: isp.value.trim(), notes: notes.value.trim(), ...(px.value.trim() ? { proxy: px.value.trim() } : {}) }),
  }, { okText: t('prof.proxylib.save', 'Save') });
  if (!r) return;
  try { await api('PATCH', `/proxy-library/${enc(x.id)}`, r); } catch (e) { toast('err', t('prof.proxylib.saveFailed', 'Could not save'), e.message); }
  await reload();
}
async function remove(ids, label) {
  if (!ids.length) return;
  const what = ids.length === 1 ? t('prof.proxylib.quoted', '"{name}"', { name: label }) : nProxies(ids.length);
  if (!(await askConfirm(t('prof.proxylib.deleteTitle', 'Delete from library'), t('prof.proxylib.deleteConfirm', 'Delete {what} from the library? Profiles that already use them keep their proxy.', { what }), t('prof.proxylib.delete', 'Delete'), true))) return;
  try { await api('POST', '/proxy-library/delete', { ids }); sel.clear(); } catch (e) { toast('err', t('prof.proxylib.deleteFailed', 'Could not delete'), e.message); }
  await reload();
}
async function checkIds(ids) {
  if (!ids.length) { toast('warn', t('prof.proxylib.nothingToCheck', 'Nothing to check')); return; }
  setBusy(true, t('prof.proxylib.checking', 'Checking {done} of {total}...', { done: fmtNumber(0), total: fmtNumber(ids.length) }));
  let ok = 0, done = 0;
  for (let i = 0; i < ids.length; i += 25) {
    const part = ids.slice(i, i + 25);
    try {
      const d = await withRetry(() => api('POST', '/proxy-library/check', { ids: part, concurrency: 5 }));
      ok += d.results.filter((r) => r.ok).length;
    } catch (e) { toast('err', t('prof.proxylib.checkFailed', 'Check failed'), e.message); break; }
    done += part.length;
    setBusy(true, t('prof.proxylib.checking', 'Checking {done} of {total}...', { done: fmtNumber(done), total: fmtNumber(ids.length) }));
    await reload();
  }
  setBusy(false, t('prof.proxylib.workingOf', '{ok} of {done} working.', { ok: fmtNumber(ok), done: fmtNumber(done) }));
  await reload();
}
async function assign() {
  const ids = [...state.selected];
  if (!ids.length) { toast('warn', t('prof.proxylib.selectFirst', 'Select profiles first'), t('prof.proxylib.selectFirstHint', 'Close this window, tick the profiles in the list, then open the library again.')); return; }
  const pool = sel.size ? [...sel] : shown().map((x) => x.id);
  if (!pool.length) { toast('warn', t('prof.proxylib.noneToAssign', 'No proxies to assign')); return; }
  const mode = modeSel.value;
  const body = { profileIds: ids, proxyIds: pool, mode, onlyWorking: chkWorking.checked, onlyFree: chkFree.checked, onlyWithoutProxy: chkNoProxy.checked };
  if (mode === 'everyN') body.n = Math.max(1, Number(nInput.value) || 1);
  setBusy(true, t('prof.proxylib.assigning', 'Assigning...'));
  try {
    const d = await api('POST', '/proxy-library/assign', body);
    const parts = [t('prof.proxylib.assigned', '{count} assigned', { count: fmtNumber(d.assigned.length) })];
    if (d.unassigned.length) parts.push(t('prof.proxylib.unassigned', '{count} without a proxy (pool of {pool} ran out or was filtered)', { count: fmtNumber(d.unassigned.length), pool: fmtNumber(d.poolSize) }));
    if (d.skipped.length) parts.push(t('prof.proxylib.skipped', '{count} skipped (already had a proxy)', { count: fmtNumber(d.skipped.length) }));
    if (d.failed.length) parts.push(t('prof.proxylib.assignFailedN', '{count} failed', { count: fmtNumber(d.failed.length) }));
    toast(d.unassigned.length || d.failed.length ? 'warn' : 'ok', t('prof.proxylib.assignedTitle', 'Proxies assigned'), t('prof.proxylib.assignedDetail', '{parts}. Running profiles use the new proxy on their next start.', { parts: parts.join('; ') }));
    await load();
  } catch (e) { toast('err', t('prof.proxylib.assignFailed', 'Could not assign'), e.message); }
  setBusy(false, '');
  await reload();
}
async function exportCsv() {
  const pw = el('input', { type: 'checkbox' });
  const r = await formDialog(t('prof.proxylib.exportTitle', 'Export proxy library'), {
    nodes: [el('p', { text: sel.size ? t('prof.proxylib.exportsSelected', 'Exports the {count} selected.', { count: nProxies(sel.size) }) : t('prof.proxylib.exportsAll', 'Exports all {count}.', { count: nProxies(items.length) }) }), chk(t('prof.proxylib.includeCreds', 'Include usernames and passwords'), pw), el('p', { class: 'hint warn-warning', text: t('prof.proxylib.credsWarning', 'A file with passwords is plain text: keep it private and delete it when done. Off by default.') })],
    read: () => ({ includePasswords: pw.checked }),
  }, { okText: t('prof.proxylib.export', 'Export'), danger: false });
  if (!r) return;
  try {
    const d = await api('POST', '/proxy-library/export', { includePasswords: r.includePasswords, ...(sel.size ? { ids: [...sel] } : {}) });
    downloadText(d.filename, d.mime, d.csv);
    toast('ok', t('prof.proxylib.exported', 'Library exported'), d.includePasswords ? t('prof.proxylib.withPw', 'The file contains proxy passwords.') : t('prof.proxylib.noPw', 'No passwords are in the file.'));
  } catch (e) { toast('err', t('prof.proxylib.exportFailed', 'Export failed'), e.message); }
}
async function importCsv(file) {
  if (!file) return;
  if (file.size > 900000) { toast('err', t('prof.proxylib.tooLarge', 'File too large'), t('prof.proxylib.tooLargeHint', 'Keep the file under 900 KB.')); return; }
  try {
    const d = await api('POST', '/proxy-library/import', { text: await file.text() });
    toast(d.errorCount ? 'warn' : 'ok', t('prof.proxylib.importResult', '{added} imported, {skipped} already there', { added: fmtNumber(d.added), skipped: fmtNumber(d.skipped) }), d.errorCount ? t('prof.proxylib.rowsSkipped', '{count} skipped', { count: tn('prof.proxylib.nRows', d.errorCount, { one: '{n} row', other: '{n} rows' }) }) : '');
  } catch (e) { toast('err', t('prof.proxylib.importFailed', 'Import failed'), e.message); }
  await reload();
}
async function rotation(x) {
  if (x.rotation) {
    const a = await askChoice(t('prof.proxylib.rotationFor', 'Rotation for {name}', { name: x.name }), [{ value: 'now', label: t('prof.proxylib.changeNow', 'Change IP now') }, { value: 'remove', label: t('prof.proxylib.removeUrl', 'Remove the change-IP URL') }], { label: t('prof.proxylib.action', 'Action'), okText: t('prof.proxylib.run', 'Run') });
    if (a === 'now') { try { await api('POST', '/proxies/change-ip', { rotationId: x.rotation.id }); toast('ok', t('prof.proxylib.ipRequested', 'IP change requested')); } catch (e) { toast('err', t('prof.proxylib.changeFailed', 'Change IP failed'), e.message); } }
    if (a === 'remove') { try { await api('DELETE', `/rotations/${enc(x.rotation.id)}`); } catch (e) { toast('err', t('prof.proxylib.removeFailed', 'Could not remove'), e.message); } await reload(); }
    return;
  }
  const url = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-label': t('prof.proxylib.changeIpUrl', 'Change-IP URL') });
  const mins = el('input', { type: 'number', min: '1', max: '1440', placeholder: t('prof.proxylib.onDemand', 'only on demand'), 'aria-label': t('prof.proxylib.minutes', 'Minutes between rotations') });
  const r = await formDialog(t('prof.proxylib.changeIpFor', 'Change-IP URL for {name}', { name: x.name }), {
    nodes: [el('label', null, t('prof.proxylib.urlFromProvider', 'Change-IP URL from your provider (stored encrypted, shown only as host)'), url), el('label', null, t('prof.proxylib.everyN', 'Rotate automatically every N minutes (optional, 1-1440)'), mins), el('p', { class: 'hint', text: t('prof.proxylib.rotationHint', 'Private/loopback targets are refused. Rotation applies to every profile using this proxy host and port.') })],
    focus: url, read: () => (url.value.trim() ? { changeIpUrl: url.value.trim(), ...(mins.value ? { intervalSec: Math.round(Number(mins.value) * 60) } : {}) } : { error: t('prof.proxylib.enterUrl', 'Enter the URL.') }),
  }, { okText: t('prof.proxylib.save', 'Save') });
  if (!r) return;
  try { await api('POST', '/rotations', { proxy: { host: x.host, port: x.port }, ...r }); toast('ok', t('prof.proxylib.rotationSaved', 'Rotation saved')); } catch (e) { toast('err', t('prof.proxylib.rotationFailed', 'Could not save rotation'), e.message); }
  await reload();
}

function build(body) {
  search = el('input', { type: 'search', placeholder: t('prof.proxylib.search', 'Search proxies'), 'aria-label': t('prof.proxylib.search', 'Search proxies') });
  filterSel = el('select', { 'aria-label': t('prof.proxylib.filter', 'Filter') }, ...[['all', t('prof.proxylib.fAll', 'All proxies')], ['free', t('prof.proxylib.fFree', 'Free (not used)')], ['used', t('prof.proxylib.fUsed', 'In use')], ['working', t('prof.proxylib.fWorking', 'Working')], ['failed', t('prof.proxylib.fFailed', 'Failed')], ['untested', t('prof.proxylib.fUntested', 'Untested')]].map(([v, label]) => el('option', { value: v, text: label })));
  search.addEventListener('input', render); filterSel.addEventListener('change', render);
  const all = el('input', { type: 'checkbox', 'aria-label': t('prof.proxylib.selectAll', 'Select all shown') });
  all.addEventListener('change', () => { for (const x of shown()) all.checked ? sel.add(x.id) : sel.delete(x.id); render(); });
  const file = el('input', { type: 'file', accept: '.csv,.txt,text/csv,text/plain', class: 'sr-only', 'aria-label': t('prof.proxylib.importFile', 'Import file') });
  file.addEventListener('change', async () => { const f = file.files[0]; file.value = ''; await importCsv(f); });
  const bAdd = btn(t('prof.proxylib.addProxy', 'Add proxy'), addOne, 'primary'), bBulk = btn(t('prof.proxylib.pasteList', 'Paste list...'), bulkAdd), bCheck = btn(t('prof.proxylib.check', 'Check'), () => checkIds(sel.size ? [...sel] : shown().map((x) => x.id))), bDel = btn(t('prof.proxylib.deleteSelected', 'Delete selected'), () => remove([...sel], ''), 'danger');
  const bExp = btn(t('prof.proxylib.exportCsv', 'Export CSV...'), exportCsv), bImp = btn(t('prof.proxylib.importCsv', 'Import CSV...'), () => file.click());
  btns = [bAdd, bBulk, bCheck, bDel, bExp, bImp];
  summary = el('p', { class: 'hint', role: 'status' });
  statusLine = el('p', { class: 'hint', role: 'status', 'aria-live': 'polite' });
  tbody = el('tbody');
  modeSel = el('select', { 'aria-label': t('prof.proxylib.modeLabel', 'Assignment mode') }, ...[['oneToOne', t('prof.proxylib.mOne', 'One proxy per profile')], ['roundRobin', t('prof.proxylib.mRound', 'Round-robin (reuse in turn)')], ['random', t('prof.proxylib.mRandom', 'Random')], ['everyN', t('prof.proxylib.mEveryN', 'Every N profiles share one')]].map(([v, label]) => el('option', { value: v, text: label })));
  nInput = el('input', { type: 'number', min: '1', max: '10000', value: '3', 'aria-label': t('prof.proxylib.perProxy', 'Profiles per proxy') });
  chkWorking = el('input', { type: 'checkbox' }); chkFree = el('input', { type: 'checkbox' }); chkNoProxy = el('input', { type: 'checkbox' });
  profLabel = el('strong', { text: '' });
  const bAssign = btn(t('prof.proxylib.assign', 'Assign to selected profiles'), assign, 'primary');
  btns.push(bAssign);
  assignBox = el('fieldset', { class: 'assignbox' }, el('legend', { text: t('prof.proxylib.assignLegend', 'Assign to profiles') }), profLabel,
    el('div', { class: 'row' }, el('label', { class: 'grow' }, t('prof.proxylib.mode', 'Mode'), modeSel), el('label', null, t('prof.proxylib.nMode', 'N (every-N mode)'), nInput)),
    el('div', { class: 'row' }, chk(t('prof.proxylib.onlyWorking', 'Only working proxies'), chkWorking), chk(t('prof.proxylib.onlyFree', 'Only free proxies'), chkFree), chk(t('prof.proxylib.onlyNoProxy', 'Only profiles without a proxy'), chkNoProxy)),
    el('p', { class: 'hint', text: t('prof.proxylib.assignHint', 'Uses the ticked proxies, or every proxy shown by the filter when none is ticked. The real login is copied on the server.') }), bAssign);
  const heads = [t('prof.proxylib.colName', 'Name'), t('prof.proxylib.colProxy', 'Proxy'), t('prof.proxylib.colTags', 'Tags'), t('prof.proxylib.colGeo', 'Country / ISP'), t('prof.proxylib.colCheck', 'Last check'), t('prof.proxylib.colUsage', 'Usage'), t('prof.proxylib.colRotation', 'Rotation'), t('prof.proxylib.colActions', 'Actions')];
  const table = el('div', { class: 'tablewrap' }, el('table', null,
    el('thead', null, el('tr', null, el('th', { scope: 'col' }, all), ...heads.map((h) => el('th', { scope: 'col', text: h })))), tbody));
  body.append(el('div', { class: 'toolbar' }, search, filterSel, bAdd, bBulk, bCheck, bExp, bImp, bDel, file), summary, statusLine, table, assignBox);
}

async function open(arg) {
  if (!dlg) { dlg = createDialog({ id: 'dlg-proxylib', title: t('prof.proxylib.title', 'Proxy library'), wide: true, build }); builtLang = getLocale(); }
  if (builtLang !== getLocale()) { // the dialog is built once: rebuild it when the language changed since
    dlg.body.replaceChildren(); btns = []; build(dlg.body); builtLang = getLocale();
    dlg.dialog.querySelector('h2').textContent = t('prof.proxylib.title', 'Proxy library');
  }
  sel.clear();
  statusLine.textContent = '';
  await reload();
  dlg.dialog.showModal();
  if (arg && arg.assign) assignBox.scrollIntoView({ block: 'nearest' });
}
registerDialog({ id: 'proxylib', open });
registerSidebarItem({ id: 'proxylib', domId: 'btn-proxylib', label: () => t('prof.proxylib.nav', 'Proxy library'), icon: 'globe', order: 31, section: 'views', dialog: 'proxylib' });
