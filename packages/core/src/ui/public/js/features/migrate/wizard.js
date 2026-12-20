// Export / import wizards of "Move to another PC". Nothing secret is ever stored: passphrases live in password inputs that are wiped when the dialog closes.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { load } from '../../core/data.js';
import { refreshOrganizer } from '../../core/organizer.js';
import { t, fmtBytes, fmtNumber } from '../../core/i18n.js';
import { hasMove, shell } from './desk.js';
import { MIN_PASSPHRASE, STATE_ITEMS, defaultFileName, ensureExt, exportBody, importBody, isBusy, passphraseProblem, percent, reportCounts, strength, tempName } from './logic.js';

let dlg = null;
let info = null; // GET /migrate/info
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const btn = (text, fn, cls) => { const b = el('button', { type: 'button', class: cls || '', text }); b.addEventListener('click', fn); return b; };
const field = (label, input, hint) => el('label', { class: 'migfield' }, el('span', { text: label }), input, hint ? el('span', { class: 'hint', text: hint }) : null);
const check = (label, checked, hint) => {
  const i = el('input', { type: 'checkbox' }); i.checked = checked;
  return { input: i, node: el('label', { class: 'inline migcheck' }, i, el('span', null, el('span', { text: label }), hint ? el('span', { class: 'hint migsub', text: hint }) : null)) };
};
const rand = () => { const a = new Uint8Array(8); crypto.getRandomValues(a); return [...a].map((x) => x.toString(16).padStart(2, '0')).join(''); };
const shellFail = () => t('mig.err.shell', 'The desktop app could not complete the file step.');

const PHASES = () => ({
  idle: t('mig.phase.idle', 'Idle'), preparing: t('mig.phase.preparing', 'Preparing (deriving the key)…'), collecting: t('mig.phase.collecting', 'Reading cookies and passwords…'),
  packing: t('mig.phase.packing', 'Packing and encrypting…'), sealing: t('mig.phase.sealing', 'Finishing the file…'), reading: t('mig.phase.reading', 'Reading and verifying the file…'),
  extracting: t('mig.phase.extracting', 'Unpacking…'), applying: t('mig.phase.applying', 'Creating profiles…'), done: t('mig.phase.done', 'Done'), error: t('mig.phase.error', 'Failed'), aborted: t('mig.phase.aborted', 'Cancelled'),
});

function say(node, text, err) { node.textContent = text; node.className = err ? 'err' : 'hint'; node.setAttribute('role', err ? 'alert' : 'status'); }

async function ensureInfo() { if (!info) info = await api('GET', '/migrate/info'); return info; }

/** Polls /migrate/status until the operation is no longer busy. Returns the final status (with .last). */
async function waitDone(onTick) {
  for (;;) {
    const st = await api('GET', '/migrate/status');
    onTick(st);
    if (!isBusy(st)) return st;
    await sleep(500);
  }
}

function progressView() {
  const bar = el('progress', { max: '100', value: '0', 'aria-label': t('mig.progress', 'Progress') });
  const line = el('p', { class: 'hint', role: 'status' });
  const sub = el('p', { class: 'hint' });
  const abort = btn(t('mig.abort', 'Cancel'), async () => { abort.disabled = true; try { await api('POST', '/migrate/abort', {}); } catch { /* ignore */ } }, 'danger');
  const root = el('div', { class: 'migprogress' }, bar, line, sub, el('div', { class: 'actions' }, abort));
  const tick = (st) => {
    bar.setAttribute('value', String(percent(st)));
    line.textContent = (PHASES()[st.phase] || st.phase) + (st.profilesTotal ? ` (${fmtNumber(st.profilesDone)}/${fmtNumber(st.profilesTotal)})` : '');
    sub.textContent = st.currentProfile || '';
  };
  return { root, tick };
}

function errorText(e) {
  if (e && e.status === 403) return t('mig.err.auth', 'Wrong passphrase, or the file is damaged.');
  if (e && e.status === 429) return t('mig.err.rate', 'Too many attempts. Wait a minute and try again.');
  return (e && e.message) || t('mig.err.generic', 'The operation failed.');
}

// ------------------------------------------------------------------ export
function exportWizard(body) {
  const st = { all: true, ids: new Set(), profiles: [], dest: null, opts: null, name: '' };
  const step1 = async () => {
    await ensureInfo();
    st.profiles = (await api('GET', '/profiles')).profiles;
    const all = el('input', { type: 'radio', name: 'migsel', checked: '' });
    const some = el('input', { type: 'radio', name: 'migsel' });
    const list = el('div', { class: 'miglist', role: 'group', 'aria-label': t('mig.exp.pick', 'Profiles to export') });
    const boxes = st.profiles.map((p) => { const c = el('input', { type: 'checkbox' }); c.addEventListener('change', () => { if (c.checked) st.ids.add(p.id); else st.ids.delete(p.id); }); list.append(el('label', { class: 'inline' }, c, el('span', { text: p.name }))); return c; });
    list.hidden = true;
    for (const c of boxes) c.disabled = true;
    const toggle = () => { st.all = all.checked; list.hidden = all.checked; for (const c of boxes) c.disabled = all.checked; };
    all.addEventListener('change', toggle); some.addEventListener('change', toggle);
    const sec = check(t('mig.exp.secrets', 'Include cookies and saved passwords'), true, t('mig.exp.secretsHint', 'Keeps you logged in on the new PC. They are read out of the browser and stored in the file in ENCRYPTED form: anyone who knows the passphrase can read them. Keep the file and the passphrase apart.'));
    const stt = check(t('mig.exp.state', 'Include settings, accounts and extensions'), true, t('mig.exp.stateHint', 'Templates, workflows, schedules, proxy library, statuses, platform accounts (logins, 2FA secrets) and installed extensions.'));
    const trash = check(t('mig.exp.trash', 'Include profiles in the trash'), false);
    const msg = el('p', { class: 'hint' });
    const pathIn = el('input', { type: 'text', maxlength: '300', value: defaultFileName(), 'aria-label': t('mig.exp.file', 'File name') });
    const destBox = el('div', { class: 'migdest' });
    if (hasMove()) {
      const name = el('span', { class: 'hint', text: t('mig.exp.noDest', 'No location chosen yet') });
      destBox.append(btn(t('mig.exp.choose', 'Choose where to save…'), async () => {
        try { const r = await shell('moveChooseSave'); if (r.chosen) { st.dest = r; name.textContent = r.name || ''; } } catch { say(msg, shellFail(), true); }
      }), name);
    } else destBox.append(field(t('mig.exp.fileIn', 'File name (saved inside the export folder: {dir})', { dir: info.exportDir }), pathIn));
    const next = btn(t('mig.next', 'Next'), () => {
      if (!st.all && !st.ids.size) return say(msg, t('mig.exp.none', 'Pick at least one profile.'), true);
      if (hasMove() && !st.dest) return say(msg, t('mig.exp.needDest', 'Choose where to save the file first.'), true);
      st.opts = { includeSecrets: sec.input.checked, includeState: stt.input.checked, includeTrash: trash.input.checked };
      st.name = ensureExt(pathIn.value.trim() || defaultFileName());
      step2();
    }, 'primary');
    body.replaceChildren(
      el('h3', { text: t('mig.exp.title', 'Export to a move file') }),
      el('div', { class: 'migsel' }, el('label', { class: 'inline' }, all, el('span', { text: t('mig.exp.all', 'All profiles ({n})', { n: st.profiles.length }) })), el('label', { class: 'inline' }, some, el('span', { text: t('mig.exp.some', 'Only the profiles I pick') })), list),
      sec.node, stt.node, trash.node,
      el('p', { class: 'hint', text: t('mig.exp.stopped', 'Profiles must be stopped while exporting.') }),
      destBox, msg, el('div', { class: 'actions' }, next));
  };
  const step2 = () => {
    const p1 = el('input', { type: 'password', autocomplete: 'new-password', 'aria-label': t('mig.pass', 'Passphrase') });
    const p2 = el('input', { type: 'password', autocomplete: 'new-password', 'aria-label': t('mig.pass2', 'Repeat the passphrase') });
    const meter = el('meter', { min: '0', max: '4', value: '0', 'aria-label': t('mig.strength', 'Passphrase strength') });
    const label = el('span', { class: 'hint' });
    const msg = el('p', { class: 'hint' });
    const names = () => [t('mig.str.weak', 'Weak'), t('mig.str.fair', 'Fair'), t('mig.str.good', 'Good'), t('mig.str.strong', 'Strong'), t('mig.str.excellent', 'Excellent')];
    p1.addEventListener('input', () => { const s = strength(p1.value); meter.setAttribute('value', String(s)); label.textContent = p1.value ? names()[s] : ''; });
    const ack = st.opts.includeSecrets ? check(t('mig.exp.ack', 'I understand that this file contains my cookies and saved passwords (encrypted) and I will keep it safe.'), false) : null;
    const go = btn(t('mig.exp.start', 'Export'), () => run(p1, p2, ack, msg, go), 'primary');
    body.replaceChildren(
      el('h3', { text: t('mig.exp.passTitle', 'Protect the file') }),
      el('p', { class: 'hint', text: t('mig.exp.passHelp', 'Choose a passphrase of at least {n} characters. It is NOT stored anywhere: without it the file cannot be opened, and nobody can recover it for you.', { n: MIN_PASSPHRASE }) }),
      field(t('mig.pass', 'Passphrase'), p1), el('div', { class: 'migmeter' }, meter, label), field(t('mig.pass2', 'Repeat the passphrase'), p2),
      ack ? ack.node : null, msg,
      el('div', { class: 'actions' }, btn(t('mig.back', 'Back'), step1), go));
  };
  async function run(p1, p2, ack, msg, go) {
    const prob = passphraseProblem(p1.value, p2.value);
    if (prob === 'short') return say(msg, t('mig.exp.short', 'The passphrase must be at least {n} characters and not one repeated character.', { n: MIN_PASSPHRASE }), true);
    if (prob === 'mismatch') return say(msg, t('mig.exp.mismatch', 'The two passphrases do not match.'), true);
    if (ack && !ack.input.checked) return say(msg, t('mig.exp.needAck', 'Please confirm that you understand the file contains your secrets.'), true);
    go.disabled = true;
    const exportName = hasMove() ? tempName(rand()) : st.name;
    const req = exportBody({ ...st.opts, all: st.all, ids: st.ids, path: exportName, password: p1.value });
    const pv = progressView();
    try {
      await api('POST', '/migrate/export', req);
    } catch (e) {
      go.disabled = false;
      if (e.status === 409 && e.data && Array.isArray(e.data.busy)) return say(msg, t('mig.exp.busy', 'Stop these running profiles first: {list}', { list: e.data.busy.map((b) => b.name).join(', ') }), true);
      if (e.status === 409) return say(msg, t('mig.exp.exists', 'A file with that name already exists in the export folder, or another move is running. Pick another name.'), true);
      return say(msg, errorText(e), true);
    }
    p1.value = ''; p2.value = '';
    body.replaceChildren(el('h3', { text: t('mig.exp.running', 'Exporting…') }), pv.root);
    const fin = await waitDone(pv.tick);
    const last = fin.last;
    if (!last || !last.ok) {
      body.replaceChildren(el('h3', { text: t('mig.exp.failed', 'Export failed') }), el('p', { class: 'err', role: 'alert', text: (last && last.error) || errorText(null) }), el('div', { class: 'actions' }, btn(t('mig.back', 'Back'), step1)));
      return;
    }
    const r = last.result;
    let savedName = exportName;
    let shellErr = '';
    if (hasMove()) {
      try { const f = await shell('moveFinishExport', { token: st.dest.token, exportName }); savedName = f.name || st.dest.name || ''; }
      catch { shellErr = shellFail(); }
    }
    const kids = [el('h3', { text: t('mig.exp.done', 'Move file created') })];
    kids.push(el('p', { text: t('mig.exp.doneText', '{n} profile(s), {size}. Saved as {name}.', { n: fmtNumber(r.profiles), size: fmtBytes(r.bytes), name: savedName }) }));
    if (r.secrets) kids.push(el('p', { text: t('mig.exp.secretsDone', 'Cookies: {c}, saved passwords: {p}.', { c: fmtNumber(r.secrets.cookies), p: fmtNumber(r.secrets.passwords) }) }));
    else kids.push(el('p', { class: 'hint', text: t('mig.exp.noSecrets', 'No cookies or passwords were included: you will have to log in again on the new PC.') }));
    if (r.secrets && (r.secrets.skippedPasswords || r.secrets.skippedCookies)) kids.push(el('p', { class: 'warnc', text: t('mig.exp.skipped', '{p} password(s) and {c} cookie(s) could not be exported (for example: app-bound encryption of newer Chrome versions).', { p: fmtNumber(r.secrets.skippedPasswords), c: fmtNumber(r.secrets.skippedCookies) }) }));
    if (shellErr) kids.push(el('p', { class: 'err', role: 'alert', text: shellErr }));
    if (r.warnings && r.warnings.length) kids.push(el('details', { class: 'migwarn' }, el('summary', { text: t('mig.warnings', 'Notes and warnings ({n})', { n: r.warnings.length }) }), el('ul', null, ...r.warnings.map((w) => el('li', { text: w })))));
    kids.push(el('p', { class: 'hint', text: t('mig.exp.next', 'On the other PC: install AdsBrowser and the same browser engine, then use "Restore from a move file" on the first screen (new install) or Settings > Move to another PC > Import (existing install).') }));
    body.replaceChildren(...kids, el('div', { class: 'actions' }, btn(t('mig.close', 'Close'), () => dlg.close(), 'primary')));
    toast('ok', t('mig.exp.toast', 'Move file created'), savedName);
  }
  return step1().catch((e) => body.replaceChildren(el('p', { class: 'err', role: 'alert', text: errorText(e) })));
}

// ------------------------------------------------------------------ import
function importWizard(body) {
  const st = { staged: null, manifest: null, path: '', pass: '' };
  const cleanup = async () => { if (st.staged && hasMove()) { try { await shell('moveCleanup', { exportName: st.staged }); } catch { /* best effort */ } } st.staged = null; };
  const step1 = async () => {
    await ensureInfo();
    const msg = el('p', { class: 'hint' });
    const pathIn = el('input', { type: 'text', maxlength: '300', 'aria-label': t('mig.imp.file', 'Move file') });
    const pass = el('input', { type: 'password', autocomplete: 'off', 'aria-label': t('mig.pass', 'Passphrase') });
    const chosen = el('span', { class: 'hint', text: t('mig.imp.noFile', 'No file chosen yet') });
    let fileBox;
    if (hasMove()) {
      fileBox = el('div', { class: 'migdest' }, btn(t('mig.imp.choose', 'Choose the move file…'), async () => {
        try { const r = await shell('moveChooseOpen'); if (!r.chosen) return; await cleanup(); const s = await shell('moveStageImport', { token: r.token }); st.staged = s.exportName; pathIn.value = s.exportName; chosen.textContent = r.name || ''; } catch { say(msg, shellFail(), true); }
      }), chosen);
    } else fileBox = field(t('mig.imp.fileIn', 'File name inside the export folder ({dir})', { dir: info.exportDir }), pathIn);
    const checkBtn = btn(t('mig.imp.check', 'Check the file'), async () => {
      if (!pathIn.value.trim()) return say(msg, t('mig.imp.needFile', 'Choose the move file first.'), true);
      if (!pass.value) return say(msg, t('mig.imp.needPass', 'Enter the passphrase.'), true);
      checkBtn.disabled = true; say(msg, t('mig.imp.checking', 'Checking…'));
      try { st.manifest = await api('POST', '/migrate/inspect', { path: pathIn.value.trim(), password: pass.value }); st.path = pathIn.value.trim(); st.pass = pass.value; pass.value = ''; step2(); }
      catch (e) { checkBtn.disabled = false; say(msg, errorText(e), true); }
    }, 'primary');
    body.replaceChildren(el('h3', { text: t('mig.imp.title', 'Import from a move file') }),
      el('p', { class: 'hint', text: t('mig.imp.help', 'Adds the profiles of the file to this app as NEW profiles (nothing existing is changed). To replace a whole installation on a new PC, use "Restore from a move file" on the first screen instead.') }),
      fileBox, field(t('mig.pass', 'Passphrase'), pass), msg, el('div', { class: 'actions' }, checkBtn));
  };
  const step2 = () => {
    const m = st.manifest;
    const sel = { all: true, ids: new Set() };
    const list = el('div', { class: 'miglist', role: 'group', 'aria-label': t('mig.imp.pick', 'Profiles to import') });
    list.hidden = true;
    const boxes = m.profiles.map((p) => {
      const c = el('input', { type: 'checkbox' }); c.disabled = true; c.addEventListener('change', () => { if (c.checked) sel.ids.add(p.id); else sel.ids.delete(p.id); });
      const sec = p.secrets ? ' · ' + t('mig.imp.secretsOf', '{c} cookies, {p} passwords', { c: fmtNumber(p.secrets.cookies), p: fmtNumber(p.secrets.passwords) }) : '';
      list.append(el('label', { class: 'inline' }, c, el('span', { text: `${p.name} (${fmtBytes(p.bytes)}${sec})${p.trashed ? ' · ' + t('mig.imp.trashed', 'was in the trash') : ''}` })));
      return c;
    });
    const all = el('input', { type: 'radio', name: 'migimp', checked: '' }); const some = el('input', { type: 'radio', name: 'migimp' });
    const toggle = () => { sel.all = all.checked; list.hidden = all.checked; for (const c of boxes) c.disabled = all.checked; };
    all.addEventListener('change', toggle); some.addEventListener('change', toggle);
    const labels = { templates: t('mig.st.templates', 'Templates'), workflows: t('mig.st.workflows', 'Workflows'), schedules: t('mig.st.schedules', 'Schedules (arrive paused)'), proxyLibrary: t('mig.st.proxyLibrary', 'Proxy library'), statuses: t('mig.st.statuses', 'Status labels'), accounts: t('mig.st.accounts', 'Platform accounts (logins, 2FA secrets)'), extensions: t('mig.st.extensions', 'Extensions (verified by hash)') };
    const counts = { templates: m.counts.templates, workflows: m.counts.workflows, schedules: m.counts.schedules, proxyLibrary: m.counts.proxyLibrary, accounts: m.counts.accounts, extensions: m.counts.extensions };
    const stBoxes = {};
    const stNodes = STATE_ITEMS.map((k) => { const c = check(labels[k] + (counts[k] !== undefined ? ` (${fmtNumber(counts[k])})` : ''), true); stBoxes[k] = c.input; return c.node; });
    const sc = m.secrets;
    const sec = check(t('mig.imp.applySecrets', 'Apply the cookies and saved passwords'), sc.included, sc.included ? t('mig.imp.secretsHint', 'They are written into each new profile BEFORE it ever runs.') : t('mig.imp.noSecretsIn', 'This file has none.'));
    sec.input.disabled = !sc.included;
    const sum = [
      el('p', null, el('strong', { text: t('mig.imp.created', 'Created {d} with AdsBrowser {v}', { d: m.createdAt.slice(0, 10), v: m.appVersion }) })),
      el('p', { text: t('mig.imp.counts', '{n} profile(s), {size} of data.', { n: fmtNumber(m.profiles.length), size: fmtBytes(m.totalBytes) }) }),
      sc.included ? el('p', { text: t('mig.imp.secTypes', 'Contains: {list}.', { list: [sc.cookies ? t('mig.imp.cookies', 'cookies') : '', sc.passwords ? t('mig.imp.passwords', 'saved passwords') : ''].filter(Boolean).join(', ') || t('mig.imp.nothing', 'no secrets') }) }) : el('p', { class: 'hint', text: t('mig.imp.noSecrets', 'No cookies or saved passwords are included.') }),
      m.engines.length ? el('p', { class: 'hint', text: t('mig.imp.engines', 'Engines used on the old PC: {list}. Install a matching engine here (Engines).', { list: m.engines.map((e) => e.id + (e.version ? ' ' + e.version : '')).join(', ') }) }) : null,
    ];
    const warns = [...(m.warnings || []), ...(sc.warnings || [])];
    if (warns.length) sum.push(el('details', { class: 'migwarn' }, el('summary', { text: t('mig.warnings', 'Notes and warnings ({n})', { n: warns.length }) }), el('ul', null, ...warns.map((w) => el('li', { text: w })))));
    const msg = el('p', { class: 'hint' });
    const go = btn(t('mig.imp.start', 'Import'), async () => {
      if (!sel.all && !sel.ids.size) return say(msg, t('mig.exp.none', 'Pick at least one profile.'), true);
      go.disabled = true;
      const state = {}; for (const k of STATE_ITEMS) state[k] = stBoxes[k].checked;
      const req = importBody({ path: st.path, password: st.pass, all: sel.all, ids: sel.ids, state, applySecrets: sec.input.checked });
      const pv = progressView();
      try { await api('POST', '/migrate/import', req); } catch (e) { go.disabled = false; return say(msg, errorText(e), true); }
      st.pass = '';
      body.replaceChildren(el('h3', { text: t('mig.imp.running', 'Importing…') }), pv.root);
      const fin = await waitDone(pv.tick);
      await cleanup();
      report(fin.last);
    }, 'primary');
    body.replaceChildren(el('h3', { text: t('mig.imp.summary', 'What is in the file') }), ...sum,
      el('div', { class: 'migsel' }, el('label', { class: 'inline' }, all, el('span', { text: t('mig.imp.all', 'Import all profiles') })), el('label', { class: 'inline' }, some, el('span', { text: t('mig.imp.some', 'Only the profiles I pick') })), list),
      el('h4', { text: t('mig.imp.also', 'Also import') }), ...stNodes, sec.node, msg,
      el('div', { class: 'actions' }, btn(t('mig.back', 'Back'), () => { st.pass = ''; step1(); }), go));
  };
  const report = (last) => {
    if (!last || !last.ok) {
      body.replaceChildren(el('h3', { text: t('mig.imp.failed', 'Import failed') }), el('p', { class: 'err', role: 'alert', text: (last && last.error) || errorText(null) }), el('div', { class: 'actions' }, btn(t('mig.close', 'Close'), () => dlg.close())));
      return;
    }
    const r = last.result; const c = reportCounts(r.profiles);
    const rows = r.profiles.map((p) => el('tr', { class: p.status === 'ok' ? '' : 'rowbad' },
      el('td', { text: p.newName || p.name }), el('td', { class: p.status === 'ok' ? 'ok' : 'err', text: p.status === 'ok' ? t('mig.rep.ok', 'Imported') : t('mig.rep.failed', 'Failed') }),
      el('td', { text: p.secrets ? t('mig.imp.secretsOf', '{c} cookies, {p} passwords', { c: fmtNumber(p.secrets.cookies), p: fmtNumber(p.secrets.passwords) }) : '' }),
      el('td', { text: p.accounts ? fmtNumber(p.accounts) : '' }),
      el('td', null, p.error ? el('span', { class: 'err', text: p.error }) : null, ...(p.warnings || []).map((w) => el('div', { class: 'hint', text: w })))));
    const summary = t('mig.imp.doneText', '{ok} imported, {bad} failed, {w} note(s).', { ok: fmtNumber(c.ok), bad: fmtNumber(c.failed), w: fmtNumber(c.warnings) });
    const kids = [el('h3', { text: t('mig.imp.done', 'Import finished') }), el('p', { text: summary }),
      el('div', { class: 'tablewrap' }, el('table', { class: 'migtable' }, el('thead', null, el('tr', null, ...[t('mig.rep.profile', 'Profile'), t('mig.rep.status', 'Result'), t('mig.rep.secrets', 'Secrets applied'), t('mig.rep.accounts', 'Accounts'), t('mig.rep.notes', 'Notes')].map((h) => el('th', { scope: 'col', text: h })))), el('tbody', null, ...rows)))];
    if (r.warnings && r.warnings.length) kids.push(el('ul', null, ...r.warnings.map((w) => el('li', { class: 'hint', text: w }))));
    body.replaceChildren(...kids, el('div', { class: 'actions' }, btn(t('mig.close', 'Close'), () => dlg.close(), 'primary')));
    load().then(() => refreshOrganizer()).catch(() => undefined);
    toast(c.failed ? 'err' : 'ok', t('mig.imp.toast', 'Import finished'), summary);
  };
  return Object.assign(step1().catch((e) => body.replaceChildren(el('p', { class: 'err', role: 'alert', text: errorText(e) }))), { cleanup });
}

let activeCleanup = null;
export function openWizard(kind) {
  if (!dlg) dlg = createDialog({ id: 'dlg-move', title: t('mig.dialog', 'Move to another PC'), wide: true, build() {}, onClose: () => { if (activeCleanup) { activeCleanup(); activeCleanup = null; } } });
  dlg.body.replaceChildren();
  activeCleanup = null;
  dlg.dialog.showModal();
  if (kind === 'export') exportWizard(dlg.body);
  else { const p = importWizard(dlg.body); activeCleanup = p.cleanup; }
}
