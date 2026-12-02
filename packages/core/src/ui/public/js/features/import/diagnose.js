// "Check this profile": an in-profile consistency audit of a RUNNING profile (user agent vs platform vs client hints vs preset, timezone/DST,
// languages vs Accept-Language, screen/DPR/media queries, WebGL vs OS, cores/memory, WebRTC, automation tells, canvas/audio/rects stability).
// The check runs on a local page inside the profile's own browser and sends nothing to a third party. The external checker buttons are separate,
// user-initiated, and open the site in the profile's own browser (the API holds the URL allowlist; this module never builds a URL).
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { isRunning } from '../../core/data.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { loadCss } from '../../core/css.js';
import { t, fmtDateTime } from '../../core/i18n.js';
import { registerDialog, registerKebabItem } from '../../registry.js';

loadCss('import');

let dlg, nameEl, runBtn, ipBox, ipRow, msgEl, sumEl, listEl, histSel, checkersEl, profile = null, reports = [], token = 0;
const GROUPS = () => ({
  Identity: t('imp.chk.g.identity', 'Identity'), Locale: t('imp.chk.g.locale', 'Locale'), Display: t('imp.chk.g.display', 'Display'), Hardware: t('imp.chk.g.hardware', 'Hardware'),
  Network: t('imp.chk.g.network', 'Network'), Automation: t('imp.chk.g.automation', 'Automation'), Stability: t('imp.chk.g.stability', 'Stability'), Engine: t('imp.chk.g.engine', 'Engine'),
});
const STATUS = () => ({ pass: t('imp.chk.pass', 'Pass'), warn: t('imp.chk.warn', 'Warning'), fail: t('imp.chk.fail', 'Fail'), info: t('imp.chk.info', 'Info') });
const VERDICT = () => ({ pass: t('imp.chk.v.pass', 'No problems found'), warn: t('imp.chk.v.warn', 'Warnings only'), fail: t('imp.chk.v.fail', 'Problems found') });
const say = (text, err) => { msgEl.textContent = text; msgEl.className = err ? 'hint err' : 'hint'; };

function renderReport(r) {
  const st = STATUS(), g = GROUPS(), v = VERDICT();
  sumEl.replaceChildren(
    el('p', null, el('span', { class: 'chip impv-' + r.verdict, text: v[r.verdict] }), el('span', { class: 'hint', text: ' ' + t('imp.chk.counts', '{p} passed, {w} warnings, {f} failed, {i} info - {when}, engine {e} ({k}), {m} window', { p: r.summary.pass, w: r.summary.warn, f: r.summary.fail, i: r.summary.info, when: fmtDateTime(r.at), e: r.engine, k: r.engineKind, m: r.windowMode }) })),
    el('p', { class: 'hint', text: t('imp.chk.seen', 'The page saw: {ua} | {tz} | {lang} | {scr} @ {dpr}x | {hc} cores', { ua: r.observed.platform, tz: r.observed.timezone, lang: r.observed.language, scr: r.observed.screen, dpr: r.observed.dpr, hc: r.observed.cores }) }),
    ...r.notes.map((n) => el('p', { class: 'hint', text: n })));
  const kids = [];
  for (const gid of Object.keys(g)) {
    const checks = r.checks.filter((c) => c.group === gid);
    if (!checks.length) continue;
    kids.push(el('h4', { class: 'impgroup', text: g[gid] }));
    for (const c of checks) {
      const lines = [el('div', { class: 'chkhead' }, el('span', { class: 'chip imps-' + c.status, text: st[c.status] }), el('strong', { text: ' ' + c.title })), el('div', { class: 'chkdetail', text: c.detail })];
      if (c.expected !== undefined || c.actual !== undefined) lines.push(el('div', { class: 'hint mono', text: t('imp.chk.ea', 'expected: {e} | actual: {a}', { e: c.expected ?? '-', a: c.actual ?? '-' }) }));
      if (c.capability && c.status !== 'pass') lines.push(el('div', { class: 'hint', text: t('imp.chk.cap', 'Engine: {p} is {a} - {n}', { p: c.capability.param, a: c.capability.applied, n: c.capability.note }) }));
      kids.push(el('div', { class: 'chk imp-' + c.status }, ...lines));
    }
  }
  listEl.replaceChildren(...kids);
}

async function loadHistory(selectId) {
  const my = ++token;
  try {
    const d = await api('GET', `/profiles/${enc(profile.id)}/diagnose/reports`);
    if (my !== token) return;
    reports = d.reports || [];
    histSel.replaceChildren(...reports.map((r) => el('option', { value: r.id, text: `${fmtDateTime(r.at)} - ${VERDICT()[r.verdict]}` })));
    histSel.disabled = reports.length === 0;
    if (reports.length) { histSel.value = selectId && reports.some((r) => r.id === selectId) ? selectId : reports[0].id; renderReport(reports.find((r) => r.id === histSel.value)); }
    else { sumEl.replaceChildren(); listEl.replaceChildren(el('p', { class: 'hint', text: t('imp.chk.none', 'No check has been run for this profile yet.') })); }
  } catch (e) { say(e.message, true); }
}

async function run() {
  runBtn.disabled = true;
  say(t('imp.chk.running', 'Checking inside the profile browser...'));
  try {
    const r = await api('POST', `/profiles/${enc(profile.id)}/diagnose`, ipBox.checked ? { ipCheck: true } : {});
    say('');
    await loadHistory(r.id);
    if (r.verdict === 'fail') toast('warn', t('imp.chk.toastFail', 'Check found problems'), profile.name);
  } catch (e) {
    say(e.status === 409 ? t('imp.chk.notRunning', 'Start the profile first, then run the check.') : e.message, true);
  } finally { runBtn.disabled = !isRunning(profile); }
}

async function openChecker(id, label) {
  try {
    const r = await api('POST', `/profiles/${enc(profile.id)}/diagnose/open-checker`, { checker: id, acknowledgePrivacy: true });
    toast('ok', t('imp.chk.opened', 'Opened {name} in the profile browser', { name: label }), r.host);
  } catch (e) { say(e.status === 409 ? t('imp.chk.notRunning', 'Start the profile first, then run the check.') : e.message, true); }
}

async function loadCheckers() {
  try {
    const d = await api('GET', '/diagnose/checkers');
    checkersEl.replaceChildren(...d.checkers.map((c) => { const b = el('button', { type: 'button', text: c.label, title: c.host }); b.addEventListener('click', () => openChecker(c.id, c.label)); return b; }));
  } catch { checkersEl.replaceChildren(); }
}

function build(body) {
  nameEl = el('h3', { class: 'impprofile' });
  runBtn = el('button', { type: 'button', class: 'primary', text: t('imp.chk.run', 'Run check') });
  runBtn.addEventListener('click', run);
  ipBox = el('input', { type: 'checkbox' });
  ipRow = el('label', { class: 'inline' }, ipBox, el('span', { text: t('imp.chk.ip', 'Also look up the exit IP through the profile\'s proxy (one request to the geo services the launch uses)') }));
  msgEl = el('p', { class: 'hint', role: 'status' });
  sumEl = el('div'); listEl = el('div', { class: 'chklist' });
  histSel = el('select', { 'aria-label': t('imp.chk.history', 'Earlier reports') });
  histSel.addEventListener('change', () => { const r = reports.find((x) => x.id === histSel.value); if (r) renderReport(r); });
  checkersEl = el('div', { class: 'actions impcheckers' });
  body.append(nameEl,
    el('p', { class: 'hint', text: t('imp.chk.about', 'Runs on a local page inside this profile\'s own browser. Nothing is sent to a third party. Mismatches on settings this engine cannot apply are warnings, not failures.') }),
    el('div', { class: 'row' }, runBtn, el('label', { class: 'grow' }, t('imp.chk.historyL', 'Earlier reports (last 20)'), histSel)), ipRow, msgEl, sumEl, listEl,
    el('fieldset', { class: 'iebox' }, el('legend', { text: t('imp.chk.ext', 'External checkers (optional)') }),
      el('p', { class: 'hint', text: t('imp.chk.privacy', 'Opens the site in this profile\'s own browser: the site sees the profile\'s exit IP and fingerprint. Only click if you accept that.') }), checkersEl));
}

async function open(p) {
  if (!dlg) dlg = createDialog({ id: 'dlg-checkprofile', title: t('imp.chk.title', 'Check this profile'), wide: true, build });
  profile = p; reports = [];
  nameEl.textContent = p.name;
  ipRow.hidden = !p.proxy; ipBox.checked = false;
  runBtn.disabled = !isRunning(p);
  say(isRunning(p) ? '' : t('imp.chk.notRunning', 'Start the profile first, then run the check.'), !isRunning(p));
  sumEl.replaceChildren(); listEl.replaceChildren();
  dlg.dialog.showModal();
  await Promise.all([loadHistory(), loadCheckers()]);
}

registerDialog({ id: 'checkprofile', open });
registerKebabItem({ id: 'check-profile', order: 26, build: (p) => (p.deletedAt ? null : { label: t('imp.chk.menu', 'Check...'), fn: () => open(p), title: isRunning(p) ? t('imp.chk.menuTip', 'Audit this profile for inconsistencies') : t('imp.chk.menuTipStopped', 'Reports of earlier checks; start the profile to run a new one') }) });
