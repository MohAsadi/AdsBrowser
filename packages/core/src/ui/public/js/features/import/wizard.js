// "Import from..." wizard: choose the source product (with a short how-to-export), drop/choose/paste the file, PREVIEW (counts, per-row errors,
// what was mapped and what is ignored, column mapping overrides), choose folder/tags/duplicate/cookie handling, then commit and read the summary.
// Nothing is created before "Import". Secrets never appear here: the API returns proxy host:port only and cookie counts.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { load } from '../../core/data.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { refreshOrganizer } from '../../core/organizer.js';
import { loadCss } from '../../core/css.js';
import { t, fmtNumber } from '../../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../../registry.js';

loadCss('import');

const MAX_BYTES = 700 * 1024; // the UI proxy caps request bodies at 1 MiB (base64 adds a third)
const toBase64 = (f) => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).slice(String(fr.result).indexOf(',') + 1)); fr.onerror = () => no(new Error(t('imp.err.read', 'Could not read the file'))); fr.readAsDataURL(f); });
const btn = (text, fn, cls) => { const b = el('button', { type: 'button', class: cls || '', text }); b.addEventListener('click', fn); return b; };
const say = (node, text, err) => { node.textContent = text; node.className = err ? 'hint err' : 'hint'; };

const SOURCES = () => [
  { id: '', label: t('imp.src.auto', 'Detect automatically'), how: t('imp.how.auto', 'Choose a file and the importer recognises the product from its columns. You can override the choice at any time.') },
  { id: 'adspower', label: 'AdsPower', how: t('imp.how.adspower', 'In AdsPower select the profiles and use Export (Excel) in the profile list, or fill the bulk-create Excel/TXT template. The Local API profile JSON also works. Group and tag columns of the export are matched by assumption; accounts (username, password, 2FA secret) go to the encrypted accounts store of each profile.') },  // i18n-ok brand name
  { id: 'dolphin', label: 'Dolphin{anty}', how: t('imp.how.dolphin', 'Use a spreadsheet with a header row (name, proxy, cookies, user agent, ...) or the profile JSON from the Dolphin API. Dolphin does not publish its template column names, so check the column mapping in the preview. Tags, folder and status are chosen below, as in Dolphin\'s own import dialog.') },  // i18n-ok brand name
  { id: 'multilogin', label: 'Multilogin', how: t('imp.how.multilogin', 'Multilogin X profile exports are encrypted .zip files that only Multilogin can read. Import the profile JSON you get from the Multilogin API instead (or the cookie JSON of a profile with the Generic source).') },  // i18n-ok brand name
  { id: 'generic', label: t('imp.src.generic', 'Generic / our own export'), how: t('imp.how.generic', 'Our own export (CSV or Excel), any spreadsheet with a header row, or a bare cookie file (EditThisCookie JSON, Netscape cookies.txt, name=value string, Playwright storageState) which becomes one new profile carrying those cookies.') },
];
const FIELD_LABEL = () => ({
  name: t('imp.field.name', 'Name'), group: t('imp.field.group', 'Folder'), tags: t('imp.field.tags', 'Tags'), notes: t('imp.field.notes', 'Notes'), proxy: t('imp.field.proxy', 'Proxy'),
  proxyType: t('imp.field.proxyType', 'Proxy type'), proxyHost: t('imp.field.proxyHost', 'Proxy host'), proxyPort: t('imp.field.proxyPort', 'Proxy port'), proxyUser: t('imp.field.proxyUser', 'Proxy user'),
  startUrls: t('imp.field.startUrls', 'Start pages'), platform: t('imp.field.platform', 'Platform'), cookies: t('imp.field.cookies', 'Cookies'), login: t('imp.field.login', 'Account login'), password: t('imp.field.password', 'Account password'), fakey: t('imp.field.fakey', '2FA secret'), email: t('imp.field.email', 'Email'),
  os: t('imp.field.os', 'OS'), preset: t('imp.field.preset', 'Hardware preset'), status: t('imp.field.status', 'Status'), color: t('imp.field.color', 'Colour'),
  ua: t('imp.field.ua', 'User agent'), resolution: t('imp.field.resolution', 'Screen resolution'), timezone: t('imp.field.timezone', 'Timezone'), languages: t('imp.field.languages', 'Languages'),
});
const CONF = () => ({ verified: t('imp.conf.verified', 'documented'), assumed: t('imp.conf.assumed', 'assumed'), ours: t('imp.conf.ours', 'our format') });

let dlg, srcSel, howBox, fileIn, area, domainIn, prevBtn, prevMsg, sumBox, mapBox, rowsBox, optBox, goBtn, resBox;
let pending = null; // { b64, name } of a chosen workbook/zip
let fileName = '';
let current = null; // last preview response
let columnMap = {};
let excluded = new Set();
let opt = {};

function resetAll() {
  pending = null; fileName = ''; current = null; columnMap = {}; excluded = new Set();
  if (fileIn) fileIn.value = '';
  if (area) area.value = '';
  for (const n of [sumBox, mapBox, rowsBox, optBox, resBox]) if (n) n.replaceChildren();
  if (prevMsg) say(prevMsg, '');
  if (goBtn) goBtn.disabled = true;
}

async function onFile() {
  const f = fileIn.files[0];
  pending = null; fileName = ''; current = null; goBtn.disabled = true;
  if (!f) return;
  try {
    if (f.size > MAX_BYTES) throw new Error(t('imp.err.big', 'The file is larger than 700 KB: split it into several files.'));
    fileName = f.name;
    if (/\.(xlsx|zip)$/i.test(f.name)) { pending = { b64: await toBase64(f), name: f.name }; area.value = ''; }
    else area.value = await f.text();
    say(prevMsg, t('imp.loaded', 'Loaded {name}. Press Preview.', { name: f.name }));
  } catch (e) { say(prevMsg, e.message, true); }
}

function body() {
  const b = {};
  if (pending) { b.base64 = pending.b64; b.filename = pending.name; }
  else if (area.value.trim()) { b.text = area.value; b.filename = fileName || 'pasted.txt'; }
  else throw new Error(t('imp.err.nothing', 'Choose a file or paste some content first.'));
  if (srcSel.value) b.format = srcSel.value;
  if (domainIn.value.trim()) b.defaultDomain = domainIn.value.trim();
  const cm = Object.fromEntries(Object.entries(columnMap).filter(([, v]) => v));
  if (Object.keys(cm).length) b.columnMap = cm;
  return b;
}

function statusCell(r) {
  if (r.status === 'error') return el('td', { class: 'err', text: r.error });
  if (r.status === 'duplicate') return el('td', { class: 'warnc', text: r.duplicateOf === 'file' ? t('imp.row.dupFile', 'Duplicate name inside the file') : t('imp.row.dupStore', 'A profile with this name exists') });
  return el('td', { class: 'ok', text: r.warnings.length ? t('imp.row.okWarn', 'Will be created ({n} note(s))', { n: r.warnings.length }) : t('imp.row.ok', 'Will be created') });
}

function renderRows(p) {
  const head = ['', t('imp.col.row', 'Row'), t('imp.col.name', 'Profile'), t('imp.col.proxy', 'Proxy'), t('imp.col.cookies', 'Cookies'), t('imp.col.hw', 'Hardware'), t('imp.col.result', 'Result')];
  const bodyRows = p.rows.map((r) => {
    const inc = el('input', { type: 'checkbox', 'aria-label': t('imp.row.include', 'Import row {n}', { n: r.line }) });
    inc.checked = r.status !== 'error' && !excluded.has(r.line); inc.disabled = r.status === 'error';
    inc.addEventListener('change', () => { if (inc.checked) excluded.delete(r.line); else excluded.add(r.line); });
    const details = [];
    if (r.warnings.length) details.push(el('div', null, el('strong', { text: t('imp.row.warnings', 'Notes') + ': ' }), el('span', { text: r.warnings.join(' | ') })));
    if (r.mapped.length) details.push(el('div', null, el('strong', { text: t('imp.row.mapped', 'Mapped') + ': ' }), el('span', { text: r.mapped.join(', ') })));
    if (r.ignored.length) details.push(el('div', null, el('strong', { text: t('imp.row.ignored', 'Ignored') + ': ' }), el('span', { text: r.ignored.map((i) => `${i.field} (${i.reason})`).join('; ') })));
    if (r.fingerprint.summary.length) details.push(el('div', null, el('strong', { text: t('imp.row.fp', 'Fingerprint') + ': ' }), el('span', { text: r.fingerprint.summary.join(', ') })));
    if (r.account) details.push(el('div', { class: 'hint', text: t('imp.row.account', 'Account: {p} / {u}{pw}{tp}', { p: r.account.platform, u: r.account.username, pw: r.account.hasPassword ? ' + ' + t('imp.row.hasPw', 'password') : '', tp: r.account.hasTotp ? ' + ' + t('imp.row.hasTotp', '2FA secret') : '' }) }));
    if (r.accountsDropped) details.push(el('div', { class: 'hint', text: t('imp.row.accountsDropped', '{n} secret(s) with no place in the account store were dropped.', { n: r.accountsDropped }) }));
    const proxy = r.proxy ? `${r.proxy.type}://${r.proxy.host}:${r.proxy.port}${r.proxy.auth ? ' ' + t('imp.row.auth', '(login)') : ''}` : '';
    const hw = `${r.fingerprint.os}${r.fingerprint.preset ? ' - ' + r.fingerprint.preset : ''}${r.fingerprint.custom.length ? ' +' + r.fingerprint.custom.length : ''}`;
    const main = el('tr', { class: r.status === 'error' ? 'rowbad' : r.status === 'duplicate' ? 'rowdup' : '' },
      el('td', null, inc), el('td', { text: String(r.line) }), el('td', { text: r.name }), el('td', { class: 'mono', text: proxy }), el('td', { text: r.cookies ? fmtNumber(r.cookies) : '' }), el('td', { text: hw }), statusCell(r));
    if (!details.length) return [main];
    const more = el('tr', { class: 'impmore' }, el('td'), el('td', { colspan: '6' }, el('details', null, el('summary', { text: t('imp.row.details', 'Details for row {n}', { n: r.line }) }), ...details)));
    return [main, more];
  }).flat();
  rowsBox.replaceChildren(el('div', { class: 'tablewrap' }, el('table', { class: 'imptable' }, el('thead', null, el('tr', null, ...head.map((h) => el('th', { scope: 'col', text: h })))), el('tbody', null, ...bodyRows))));
}

function renderMapping(p) {
  if (!p.columns.length) { mapBox.replaceChildren(); return; }
  const labels = FIELD_LABEL(), conf = CONF();
  const fields = p.fields;
  const rows = p.columns.map((c) => {
    const sel = el('select', { 'aria-label': t('imp.map.for', 'Field for column {h}', { h: c.header }) });
    sel.append(el('option', { value: '', text: t('imp.map.ignore', '(not used)') }));
    for (const f of fields) sel.append(el('option', { value: f, text: labels[f] || f }));
    sel.value = c.mappedTo && !c.unused && fields.includes(c.mappedTo) ? c.mappedTo : '';
    sel.addEventListener('change', () => { for (const k of Object.keys(columnMap)) if (columnMap[k] === c.header) delete columnMap[k]; if (sel.value) columnMap[sel.value] = c.header; mapBtn.disabled = false; });
    const state = c.unused ? t('imp.map.unused', 'recognised, not imported: {why}', { why: c.unused }) : c.mappedTo ? (conf[c.confidence] || '') : t('imp.map.unmapped', 'not recognised');
    return el('tr', null, el('td', { class: 'mono', text: c.header }), el('td', null, sel), el('td', { class: c.confidence === 'assumed' ? 'warnc' : 'hint', text: state }));
  });
  const mapBtn = btn(t('imp.map.apply', 'Apply mapping and preview again'), () => preview(), '');
  mapBtn.disabled = true;
  const mapDetails = el('details', { class: 'impmap' },
    el('summary', { text: t('imp.map.title', 'Column mapping ({n} columns)', { n: p.columns.length }) }),
    el('p', { class: 'hint', text: t('imp.map.help', 'Columns marked "assumed" follow names the vendor does not publish: check them. Pick another field to remap a column.') }),
    el('div', { class: 'tablewrap' }, el('table', { class: 'imptable' }, el('thead', null, el('tr', null, ...[t('imp.map.col', 'Column in the file'), t('imp.map.field', 'Imported as'), t('imp.map.conf', 'Name match')].map((h) => el('th', { scope: 'col', text: h })))), el('tbody', null, ...rows))),
    el('div', { class: 'actions' }, mapBtn));
  if (p.columns.some((c) => c.confidence === 'assumed')) mapDetails.setAttribute('open', '');
  mapBox.replaceChildren(mapDetails);
}

function renderSummary(p) {
  const c = p.counts;
  const chip = (text, cls) => el('span', { class: 'chip ' + (cls || ''), text });
  const kids = [
    el('p', null, el('strong', { text: t('imp.sum.format', 'Source: {f}', { f: p.format }) }), el('span', { class: 'hint', text: ' ' + t('imp.sum.detected', '(detected {f}, {c} confidence: {r})', { f: p.detected.format, c: p.detected.confidence, r: p.detected.reason }) })),
    el('div', { class: 'chips impchips' },
      chip(t('imp.sum.rows', '{n} rows', { n: fmtNumber(c.rows) })), chip(t('imp.sum.ok', '{n} importable', { n: fmtNumber(c.importable) }), 'ok'),
      c.errors ? chip(t('imp.sum.errors', '{n} with errors', { n: fmtNumber(c.errors) }), 'bad') : null, c.duplicates ? chip(t('imp.sum.dups', '{n} duplicate names', { n: fmtNumber(c.duplicates) }), 'warn') : null,
      c.withProxy ? chip(t('imp.sum.proxy', '{n} with proxy', { n: fmtNumber(c.withProxy) })) : null, c.withCookies ? chip(t('imp.sum.cookies', '{n} with cookies ({m} total)', { n: fmtNumber(c.withCookies), m: fmtNumber(c.cookies) })) : null),
    ...p.notes.map((n) => el('p', { class: 'hint', text: n })),
  ];
  if (c.withAccounts) kids.push(el('p', { class: 'hint', text: t('imp.sum.accountsOk', '{n} row(s) carry a platform account (login, password, 2FA secret): stored encrypted per profile when you import.', { n: fmtNumber(c.withAccounts) }) }));
  if (p.dropped.accounts) kids.push(el('p', { class: 'hint warnc', text: t('imp.sum.accounts', '{n} secret(s) dropped: {why}.', { n: fmtNumber(p.dropped.accounts), why: p.dropped.accountsReason }) }));
  if (p.ignoredSummary.length) kids.push(el('p', { class: 'hint', text: t('imp.sum.ignored', 'Ignored fields: {list}', { list: p.ignoredSummary.slice(0, 12).map((i) => `${i.field} (${i.rows})`).join(', ') }) }));
  if (p.truncated) kids.push(el('p', { class: 'hint', text: t('imp.sum.truncated', 'Showing the first 500 rows; all rows are imported unless excluded.') }));
  sumBox.replaceChildren(...kids.filter(Boolean));
}

function renderOptions(p) {
  const folder = el('input', { type: 'text', maxlength: '200', 'aria-label': t('imp.opt.folder', 'Folder for imported profiles') });
  const mode = el('select', { 'aria-label': t('imp.opt.folderMode', 'Folder rule') }, el('option', { value: 'fill', text: t('imp.opt.fill', 'Only for rows without a folder') }), el('option', { value: 'override', text: t('imp.opt.override', 'For every row') }));
  const tags = el('input', { type: 'text', maxlength: '300', placeholder: t('imp.opt.tagsPh', 'tag1, tag2'), 'aria-label': t('imp.opt.tags', 'Extra tags') });
  const dup = el('select', { 'aria-label': t('imp.opt.dup', 'Duplicate names') }, el('option', { value: 'skip', text: t('imp.opt.skip', 'Skip them') }), el('option', { value: 'rename', text: t('imp.opt.rename', 'Import with " (imported)" added') }));
  const ck = el('select', { 'aria-label': t('imp.opt.cookies', 'Cookies') }, el('option', { value: 'pending', text: t('imp.opt.ckLater', 'Import cookies: apply once after the first start') }), el('option', { value: 'skip', text: t('imp.opt.ckSkip', 'Do not import cookies') }));
  const ac = el('select', { 'aria-label': t('imp.opt.accounts', 'Platform accounts') }, el('option', { value: 'import', text: t('imp.opt.acImport', 'Import accounts into the encrypted account store') }), el('option', { value: 'skip', text: t('imp.opt.acSkip', 'Do not import accounts') }));
  opt = { folder, mode, tags, dup, ck, ac };
  optBox.replaceChildren(el('fieldset', { class: 'iebox' }, el('legend', { text: t('imp.opt.title', 'Import options') }),
    el('div', { class: 'row' }, el('label', { class: 'grow' }, t('imp.opt.folderL', 'Folder'), folder), el('label', null, t('imp.opt.folderModeL', 'Apply folder'), mode)),
    el('div', { class: 'row' }, el('label', { class: 'grow' }, t('imp.opt.tagsL', 'Extra tags (comma separated)'), tags), el('label', null, t('imp.opt.dupL', 'Duplicate names'), dup)),
    el('div', { class: 'row' }, el('label', { class: 'grow' }, t('imp.opt.cookiesL', 'Cookies'), ck), el('label', { class: 'grow' }, t('imp.opt.accountsL', 'Platform accounts'), ac)),
    el('p', { class: 'hint', text: t('imp.opt.ckNote', 'Imported cookies are stored encrypted, set once shortly after the profile is first started (a few seconds; reload the tab), then deleted. Proxies are imported with their credentials.') })));
}

async function preview() {
  prevBtn.disabled = true; goBtn.disabled = true; resBox.replaceChildren();
  try {
    const r = await api('POST', '/import/preview', body());
    current = r; excluded = new Set();
    renderSummary(r); renderMapping(r); renderRows(r); renderOptions(r);
    say(prevMsg, r.counts.importable ? t('imp.prev.ready', '{n} of {m} row(s) can be imported. Nothing has been created yet.', { n: r.counts.importable, m: r.counts.rows }) : t('imp.prev.none', 'No row can be imported as it is. Check the errors below.'), !r.counts.importable);
    goBtn.disabled = r.counts.importable === 0;
  } catch (e) {
    current = null;
    for (const n of [sumBox, mapBox, rowsBox, optBox]) n.replaceChildren();
    say(prevMsg, e.message, true);
  } finally { prevBtn.disabled = false; }
}

async function commit() {
  if (!current) return;
  goBtn.disabled = true;
  try {
    const options = { folderMode: opt.mode.value, onDuplicate: opt.dup.value, cookies: opt.ck.value, accounts: opt.ac.value };
    if (opt.folder.value.trim()) options.folder = opt.folder.value.trim();
    const tags = opt.tags.value.split(',').map((x) => x.trim()).filter(Boolean);
    if (tags.length) options.tags = tags;
    if (excluded.size) options.excludeLines = [...excluded];
    const r = await api('POST', '/import/commit', { previewId: current.previewId, options });
    current = null;
    const kids = [
      el('p', { class: r.created.length ? 'ok' : 'err', role: 'status', text: t('imp.res.created', '{n} profile(s) created.', { n: fmtNumber(r.created.length) }) }),
      r.skipped.length ? el('p', { class: 'hint', text: t('imp.res.skipped', '{n} skipped ({why}).', { n: r.skipped.length, why: [...new Set(r.skipped.map((s) => s.reason))].join('; ') }) }) : null,
      r.errors.length ? el('p', { class: 'hint err', text: t('imp.res.errors', '{n} row(s) failed: {list}', { n: r.errors.length, list: r.errors.slice(0, 5).map((e) => `#${e.line} ${e.message}`).join(' | ') }) }) : null,
      r.cookies.profiles ? el('p', { class: 'hint', text: t('imp.res.cookies', 'Cookies for {n} profile(s) ({m} cookies) are waiting: they are applied once after each profile is first started, then deleted.', { n: r.cookies.profiles, m: fmtNumber(r.cookies.cookies) }) }) : null,
      r.accounts.created ? el('p', { class: 'hint', text: t('imp.res.accountsOk', '{n} platform account(s) stored in the encrypted account store (open the profile\'s accounts to use them).', { n: r.accounts.created }) }) : null,
      r.accounts.failed ? el('p', { class: 'hint err', text: t('imp.res.accountsFail', '{n} account(s) could not be stored (invalid 2FA secret or limit reached).', { n: r.accounts.failed }) }) : null,
      r.dropped.accounts ? el('p', { class: 'hint', text: t('imp.res.accounts', '{n} secret(s) with no place in the account store were dropped.', { n: r.dropped.accounts }) }) : null,
    ];
    resBox.replaceChildren(...kids.filter(Boolean));
    for (const n of [sumBox, mapBox, rowsBox, optBox]) n.replaceChildren();
    say(prevMsg, '');
    toast(r.errors.length ? 'warn' : 'ok', t('imp.res.toast', 'Imported {n} profile(s)', { n: r.created.length }), r.errors.length ? t('imp.res.toastErr', '{n} row(s) were skipped', { n: r.errors.length }) : '');
    await load(); await refreshOrganizer();
  } catch (e) { say(prevMsg, e.message, true); goBtn.disabled = false; }
}

function build(bodyEl) {
  srcSel = el('select', { 'aria-label': t('imp.src.label', 'Where do the profiles come from?') });
  howBox = el('p', { class: 'hint imphow' });
  const show = () => { const s = SOURCES().find((x) => x.id === srcSel.value) || SOURCES()[0]; howBox.textContent = s.how; };
  for (const s of SOURCES()) srcSel.append(el('option', { value: s.id, text: s.label }));
  srcSel.addEventListener('change', () => { show(); columnMap = {}; });
  show();
  fileIn = el('input', { type: 'file', accept: '.csv,.tsv,.txt,.xlsx,.json,.zip', 'aria-label': t('imp.file.label', 'File to import') });
  fileIn.addEventListener('change', onFile);
  area = el('textarea', { rows: '5', class: 'mono', spellcheck: 'false', 'aria-label': t('imp.paste.label', 'Pasted content'), placeholder: t('imp.paste.ph', 'Paste CSV, TSV, JSON or cookie text here (or choose a file above)') });
  area.addEventListener('input', () => { pending = null; });
  domainIn = el('input', { type: 'text', maxlength: '255', placeholder: 'example.com', 'aria-label': t('imp.domain.label', 'Default cookie domain') });
  prevMsg = el('p', { class: 'hint', role: 'status' });
  prevBtn = btn(t('imp.btn.preview', 'Preview'), () => { columnMap = {}; preview(); }, '');
  goBtn = btn(t('imp.btn.import', 'Import'), commit, 'primary'); goBtn.disabled = true;
  sumBox = el('div'); mapBox = el('div'); rowsBox = el('div'); optBox = el('div'); resBox = el('div');
  bodyEl.append(
    el('fieldset', { class: 'iebox' }, el('legend', { text: t('imp.step1', '1. Source') }), el('label', null, t('imp.src.labelL', 'Product'), srcSel), howBox),
    el('fieldset', { class: 'iebox' }, el('legend', { text: t('imp.step2', '2. File') }),
      el('label', null, t('imp.file.labelL', 'File (CSV, TSV, TXT, XLSX or JSON)'), fileIn), el('label', null, t('imp.paste.labelL', 'Or paste'), area),
      el('label', null, t('imp.domain.labelL', 'Default domain for "name=value" cookie strings (optional)'), domainIn),
      el('div', { class: 'actions' }, prevBtn), prevMsg),
    el('div', { class: 'impprev' }, sumBox, mapBox, rowsBox, optBox, el('div', { class: 'actions' }, goBtn), resBox));
}

async function open() {
  if (!dlg) dlg = createDialog({ id: 'dlg-importwizard', title: t('imp.title', 'Import profiles from another product'), wide: true, build });
  resetAll();
  dlg.dialog.showModal();
  srcSel.focus();
}

registerDialog({ id: 'importwizard', open });
registerSidebarItem({ id: 'importwizard', domId: 'btn-importwizard', label: () => t('imp.nav', 'Import from...'), icon: 'upload', order: 12, section: 'tools', dialog: 'importwizard' });
