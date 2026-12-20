import { el } from '../../core/dom.js';
import { t, tn } from '../../core/i18n.js';
import { api } from '../../core/api.js';
import { loadCss } from '../../core/css.js';
import { toast } from '../../core/toast.js';
import { registerSidebarItem, registerView } from '../../registry.js';
import { EXAMPLES, buildRunBody, controlPath, createPoller, fmtCountdown, isFinished, needsHumanList, proxyStatus, rowActions, secondsUntil } from './logic.js';

loadCss('taskrunner');

const STATUS = {
  queued: () => t('task.status.queued', 'queued'), waiting: () => t('task.status.waiting', 'waiting to start'), running: () => t('task.status.running', 'running'),
  paused: () => t('task.status.paused', 'paused'), needs_human: () => t('task.status.needs_human', 'needs you'), done: () => t('task.status.done', 'done'),
  failed: () => t('task.status.failed', 'failed'), skipped: () => t('task.status.skipped', 'skipped'), aborted: () => t('task.status.aborted', 'aborted'),
};
const statusText = (s) => (STATUS[s] ? STATUS[s]() : String(s));
const errText = (e) => (e && e.message) || t('task.err.generic', 'Something went wrong');

let poller = null;
const stopPolling = () => { if (poller) { poller.stop(); poller = null; } };

function mount(container) {
  container.classList.add('taskrunner');
  const st = { profiles: [], sel: new Set(), filter: '', run: null, tickTimer: 0 };

  // ---------- prompt ----------
  const prompt = el('textarea', { id: 'task-prompt', rows: '4', maxlength: '4000', 'aria-label': t('task.prompt.label', 'What should each profile do?'), placeholder: t('task.prompt.placeholder', 'e.g. search "best running shoes" on google, then open example.com, scroll and read, click one internal link') });
  const examples = el('div', { class: 'taskexamples' }, el('span', { class: 'hint', text: t('task.examples', 'Examples:') }),
    ...EXAMPLES.map((x, i) => el('button', { type: 'button', class: 'ghost', id: 'task-ex-' + i, text: x, onclick: () => { prompt.value = x; prompt.focus(); } })));
  const planHost = el('div', { id: 'task-plan', 'aria-live': 'polite' });
  const previewBtn = el('button', { type: 'button', id: 'task-preview', text: t('task.preview', 'Preview plan') });

  async function preview() {
    planHost.replaceChildren();
    const text = prompt.value.trim();
    if (!text) { planHost.append(el('p', { class: 'taskerr', text: t('task.prompt.empty', 'Type what the profiles should do first.') })); return null; }
    try {
      const r = await api('POST', '/tasks/plan', { prompt: text });
      if (!r.ok) {
        planHost.append(el('p', { class: 'taskerr', text: t('task.plan.errors', 'This instruction was not understood:') }),
          el('ul', { class: 'taskerr' }, ...r.errors.map((e) => el('li', null, e.phrase ? el('strong', { text: '“' + e.phrase + '” ' }) : null, el('span', { text: e.message })))));
        return null;
      }
      planHost.append(el('h4', { text: t('task.plan.title', 'Plan (each profile does this on its own)') }),
        el('ol', { class: 'taskplan' }, ...r.plan.map((l) => el('li', { class: 'depth' + Math.min(3, l.depth), text: l.text }))),
        el('p', { class: 'hint', text: t('task.plan.estimate', 'Roughly {min}-{max} seconds per profile, plus the start delay.', { min: r.estimate.minSec, max: r.estimate.maxSec }) }));
      if (r.warnings.length) planHost.append(el('ul', { class: 'taskwarn' }, ...r.warnings.map((w) => el('li', { text: w }))));
      return r;
    } catch (e) { planHost.append(el('p', { class: 'taskerr', text: errText(e) })); return null; }
  }
  previewBtn.addEventListener('click', () => { void preview(); });

  // ---------- profiles ----------
  const filterIn = el('input', { type: 'search', id: 'task-filter', 'aria-label': t('task.profiles.filter', 'Filter profiles'), placeholder: t('task.profiles.filter', 'Filter profiles') });
  const profHost = el('div', { class: 'taskprofiles', id: 'task-profiles' });
  const alertHost = el('div', { id: 'task-noproxy', role: 'status' });
  const allowNoProxy = el('input', { type: 'checkbox', id: 'task-allow-noproxy' });

  function proxyCell(p) {
    const s = proxyStatus(p);
    if (s.kind === 'none') return el('span', { class: 'chip bad', text: t('task.proxy.none', 'no proxy: will be skipped') });
    if (s.kind === 'ok') return el('span', { class: 'chip ok', text: t('task.proxy.ok', 'proxy OK, exit {ip}', { ip: s.exitIp + (s.country ? ' (' + s.country + ')' : '') }) });
    if (s.kind === 'failed') return el('span', { class: 'chip warn', text: t('task.proxy.failed', 'last proxy check failed') });
    return el('span', { class: 'chip', text: t('task.proxy.unchecked', 'proxy set, not checked') });
  }
  function renderProfiles() {
    const f = st.filter.toLowerCase();
    const list = st.profiles.filter((p) => !f || (p.name || '').toLowerCase().includes(f));
    profHost.replaceChildren(el('table', { class: 'tasktable' },
      el('thead', null, el('tr', null, el('th', { text: '' }), el('th', { text: t('task.col.profile', 'Profile') }), el('th', { text: t('task.col.proxy', 'Proxy / exit IP') }))),
      el('tbody', null, ...list.map((p) => {
        const cb = el('input', { type: 'checkbox', 'aria-label': p.name, 'data-id': p.id });
        cb.checked = st.sel.has(p.id);
        cb.addEventListener('change', () => { if (cb.checked) st.sel.add(p.id); else st.sel.delete(p.id); renderAlert(); });
        return el('tr', { class: p.proxy ? '' : 'rowbad' }, el('td', null, cb), el('td', { text: p.name }), el('td', null, proxyCell(p)));
      }))));
    if (!list.length) profHost.append(el('p', { class: 'hint', text: t('task.profiles.none', 'No profiles to show.') }));
    renderAlert();
  }
  function renderAlert() {
    const noProxy = st.profiles.filter((p) => st.sel.has(p.id) && !p.proxy);
    alertHost.replaceChildren();
    if (noProxy.length) {
      alertHost.append(el('p', { class: 'taskalert', text: allowNoProxy.checked
        ? tn('task.alert.noproxyRun', noProxy.length, { one: '{n} selected profile has no proxy and WILL run on your own connection.', other: '{n} selected profiles have no proxy and WILL run on your own connection.' }, { n: noProxy.length })
        : tn('task.alert.noproxySkip', noProxy.length, { one: '{n} selected profile has no proxy and will be skipped.', other: '{n} selected profiles have no proxy and will be skipped.' }, { n: noProxy.length }) }));
    }
  }
  filterIn.addEventListener('input', () => { st.filter = filterIn.value; renderProfiles(); });
  allowNoProxy.addEventListener('change', renderAlert);
  const selAll = el('button', { type: 'button', class: 'ghost', id: 'task-sel-all', text: t('task.profiles.all', 'Select all'), onclick: () => { const f = st.filter.toLowerCase(); for (const p of st.profiles) if (!f || (p.name || '').toLowerCase().includes(f)) st.sel.add(p.id); renderProfiles(); } });
  const selNone = el('button', { type: 'button', class: 'ghost', id: 'task-sel-none', text: t('task.profiles.none.btn', 'Select none'), onclick: () => { st.sel.clear(); renderProfiles(); } });
  async function loadProfiles() {
    try { st.profiles = (await api('GET', '/profiles')).profiles.filter((p) => !p.deletedAt); } catch (e) { profHost.replaceChildren(el('p', { class: 'taskerr', text: errText(e) })); return; }
    const ids = new Set(st.profiles.map((p) => p.id));
    for (const id of [...st.sel]) if (!ids.has(id)) st.sel.delete(id);
    renderProfiles();
  }

  // ---------- options ----------
  const num = (id, label, value, min, max, step) => { const i = el('input', { type: 'number', id, min: String(min), max: String(max), step: String(step || 1), value: String(value) }); return { i, row: el('label', { class: 'taskopt' }, el('span', { text: label }), i) }; };
  const oConc = num('task-conc', t('task.opt.concurrent', 'Profiles at the same time'), 3, 1, 10);
  const oMin = num('task-start-min', t('task.opt.startMin', 'Start spread: earliest (seconds)'), 20, 0, 3600);
  const oMax = num('task-start-max', t('task.opt.startMax', 'Start spread: latest (seconds)'), 180, 0, 3600);
  const oTypo = num('task-typo', t('task.opt.typo', 'Typo rate (percent of letters)'), 1.2, 0, 20, 0.1);
  const pace = el('select', { id: 'task-pace' }, ...[['slow', t('task.pace.slow', 'slow')], ['normal', t('task.pace.normal', 'normal')], ['fast', t('task.pace.fast', 'fast')]].map(([v, l]) => el('option', { value: v, text: l })));
  pace.value = 'normal';
  const keepOpen = el('input', { type: 'checkbox', id: 'task-keep-open' });
  const options = el('div', { class: 'taskopts' }, oConc.row, oMin.row, oMax.row, el('label', { class: 'taskopt' }, el('span', { text: t('task.opt.pace', 'Action pace') }), pace), oTypo.row,
    el('label', { class: 'row nowrap' }, allowNoProxy, el('span', { text: t('task.opt.allowNoProxy', 'Also run profiles without a proxy (they would use your own connection)') })),
    el('label', { class: 'row nowrap' }, keepOpen, el('span', { text: t('task.opt.keepOpen', 'Keep the browsers open when finished') })));

  // ---------- run + live table ----------
  const runBtn = el('button', { type: 'button', id: 'task-run', text: t('task.run', 'Run on selected profiles') });
  const bannerHost = el('div', { id: 'task-banner', role: 'alert' });
  const liveHost = el('div', { id: 'task-live' });
  const ctlHost = el('div', { class: 'row nowrap', id: 'task-ctl' });

  async function control(action, profileId) {
    if (!st.run) return;
    try { const v = await api('POST', controlPath(st.run.id, action, profileId), {}); showRun(v); }
    catch (e) { toast('err', errText(e)); }
  }
  const cbtn = (label, id, action, pid, cls) => el('button', { type: 'button', class: cls || 'ghost', id, text: label, onclick: () => { void control(action, pid); } });
  const ACT = { pause: () => t('task.act.pause', 'Pause'), resume: () => t('task.act.resume', 'Resume'), abort: () => t('task.act.abort', 'Abort') };

  function whenCell(p, now) {
    if (p.status === 'waiting') { const s = secondsUntil(p.startAt, now); return s === null ? '' : t('task.eta.startIn', 'starts in {t}', { t: fmtCountdown(s) }); }
    if (p.status === 'running' && p.nextActionAt) { const s = secondsUntil(p.nextActionAt, now); return s === null ? '' : t('task.eta.next', 'next action in {t}', { t: fmtCountdown(s) }); }
    return '';
  }
  function showRun(v) {
    st.run = v;
    const now = Date.now();
    const need = needsHumanList(v);
    bannerHost.replaceChildren();
    if (need.length) bannerHost.append(el('div', { class: 'taskbanner' }, el('strong', { text: tn('task.banner', need.length, { one: '{n} profile needs you: solve the check in the browser window yourself, then press Resume.', other: '{n} profiles need you: solve the check in the browser window yourself, then press Resume.' }, { n: need.length }) })));
    ctlHost.replaceChildren();
    if (!isFinished(v)) ctlHost.append(v.status === 'paused' ? cbtn(ACT.resume(), 'task-run-resume', 'resume') : cbtn(ACT.pause(), 'task-run-pause', 'pause'), cbtn(ACT.abort(), 'task-run-abort', 'abort', undefined, 'danger'));
    const summary = Object.entries(v.counts || {}).filter(([, n]) => n > 0).map(([k, n]) => n + ' ' + statusText(k)).join(', ');
    liveHost.replaceChildren(
      el('p', { class: 'hint', id: 'task-summary', text: (isFinished(v) ? t('task.run.finished', 'Finished: ') : t('task.run.active', 'Run in progress: ')) + summary }),
      ...(v.warnings || []).map((w) => el('p', { class: 'taskwarn', text: w })),
      el('table', { class: 'tasktable' },
        el('thead', null, el('tr', null, ...[t('task.col.profile', 'Profile'), t('task.col.status', 'Status'), t('task.col.step', 'Step'), t('task.col.when', 'Timing'), t('task.col.actions', 'Actions')].map((x) => el('th', { text: x })))),
        el('tbody', null, ...v.profiles.map((p) => {
          const stepTxt = p.currentStep ? (p.stepTotal ? '(' + p.stepIndex + '/' + p.stepTotal + ') ' : '') + p.currentStep : '';
          const detail = p.needsHuman ? t('task.needs', '{reason} ({url})', { reason: p.needsHuman.reason, url: p.needsHuman.url }) : p.reason ? p.reason.message : '';
          return el('tr', { class: 'taskrow s-' + p.status, 'data-id': p.profileId },
            el('td', { text: p.name }),
            el('td', null, el('span', { class: 'chip st-' + p.status, text: statusText(p.status) })),
            el('td', null, el('div', { text: stepTxt }), detail ? el('div', { class: p.status === 'needs_human' ? 'taskalert' : 'hint', text: detail }) : null),
            el('td', { text: whenCell(p, now), 'data-eta': p.nextActionAt || p.startAt || '' }),
            el('td', null, el('div', { class: 'row nowrap' }, ...rowActions(p).map((a) => cbtn(ACT[a](), 'task-' + a + '-' + p.profileId, a, p.profileId, a === 'abort' ? 'danger' : 'ghost')))));
        }))));
    if (isFinished(v)) stopPolling();
  }

  async function run() {
    const ids = [...st.sel];
    if (!prompt.value.trim()) { toast('err', t('task.prompt.empty', 'Type what the profiles should do first.')); return; }
    if (!ids.length) { toast('err', t('task.profiles.pick', 'Select at least one profile.')); return; }
    const pr = await preview();
    if (!pr) return;
    runBtn.disabled = true;
    try {
      const body = buildRunBody({ prompt: prompt.value, profileIds: ids, maxConcurrent: oConc.i.value, startMin: oMin.i.value, startMax: oMax.i.value, pace: pace.value, typoPercent: oTypo.i.value, allowNoProxy: allowNoProxy.checked, keepOpen: keepOpen.checked });
      const v = await api('POST', '/tasks/run', body);
      showRun(v);
      stopPolling();
      poller = createPoller({ api, runId: v.id, onView: showRun });
      void poller.start();
    } catch (e) { toast('err', errText(e)); }
    finally { runBtn.disabled = false; }
  }
  runBtn.addEventListener('click', () => { void run(); });

  // countdown labels refresh every second without extra requests
  st.tickTimer = setInterval(() => {
    if (!container.isConnected) { clearInterval(st.tickTimer); stopPolling(); return; }
    if (st.run && !isFinished(st.run)) for (const td of liveHost.querySelectorAll('td[data-eta]')) { /* re-render only the labels */ const tr = td.parentElement; const p = st.run.profiles.find((x) => x.profileId === tr.getAttribute('data-id')); if (p) td.textContent = whenCell(p, Date.now()); }
  }, 1000);

  container.append(
    el('h2', { text: t('task.title', 'Task Runner') }),
    el('p', { class: 'taskrule', id: 'task-rule', text: t('task.rule', 'CAPTCHAs, “verify you are human” checks and consent walls are NEVER solved or clicked automatically: the profile pauses and waits for you. Human-like input reduces obvious bot signals but cannot guarantee that a site will not detect automation, and search engines’ terms restrict automated queries. Every profile runs through its own proxy, staggered, never in sync.') }),
    el('h3', { text: t('task.step1', '1. What to do') }), prompt, examples, el('div', { class: 'row nowrap' }, previewBtn), planHost,
    el('h3', { text: t('task.step2', '2. Profiles') }), el('div', { class: 'row nowrap' }, filterIn, selAll, selNone), profHost, alertHost,
    el('h3', { text: t('task.step3', '3. Options') }), options,
    el('div', { class: 'row nowrap' }, runBtn), bannerHost, ctlHost, liveHost);
  container.reload = loadProfiles;
}

registerView({
  id: 'taskrunner', elId: 'view-taskrunner', newButton: false, mount,
  show() { const c = document.getElementById('view-taskrunner'); if (c && c.reload) void c.reload(); },
});
registerSidebarItem({ id: 'taskrunner', label: () => t('task.nav', 'Task Runner'), icon: 'play', order: 75, section: 'views', view: 'taskrunner' });
