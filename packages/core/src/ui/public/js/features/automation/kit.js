// Shared helpers of the Automation UI: catalog cache, small widgets, polling, profile picker, run options, run monitor.
// Everything is built with el()/textContent; the screenshots are drawn on a canvas (the CSP allows no img/blob sources).
import { el, btn } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { quietProfiles, isRunning } from '../../core/data.js';
import { loadCss } from '../../core/css.js';
import { downloadText } from '../../core/download.js';
import { t, tn, fmtNumber, fmtDateTime, fmtTime as fmtClock, fmtRelative } from '../../core/i18n.js';

loadCss('automation');

// ---------- catalog (step forms, templates, site presets: all served by the API) ----------
let catalogPromise = null;
export function getCatalog() {
  if (!catalogPromise) catalogPromise = api('GET', '/automation/catalog').catch((e) => { catalogPromise = null; throw e; });
  return catalogPromise;
}

// ---------- formatting ----------
export function fmtTime(ts) { return ts ? fmtDateTime(ts) : ''; }
export function fmtMs(ms) {
  if (ms == null) return '';
  if (ms < 1000) return t('auto.kit.ms', '{n} ms', { n: fmtNumber(ms) });
  const s = ms / 1000;
  return s < 60
    ? t('auto.kit.sec', '{n} s', { n: fmtNumber(s, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })
    : t('auto.kit.minSec', '{m} min {s} s', { m: fmtNumber(Math.floor(s / 60)), s: fmtNumber(Math.round(s % 60)) });
}
export function when(ts) {
  if (!ts) return '-';
  return t('auto.kit.when', '{relative} ({time})', { relative: fmtRelative(ts), time: fmtClock(ts) });
}
const STATUS_CLASS = { ok: 'ok', error: 'bad', aborted: 'warn', running: 'warn', queued: 'muted' };
/** Display word of a run status (the value sent to / received from the API stays English). */
export function statusLabel(status) {
  switch (status) {
    case 'queued': return t('auto.kit.st.queued', 'queued');
    case 'running': return t('auto.kit.st.running', 'running');
    case 'ok': return t('auto.kit.st.ok', 'ok');
    case 'error': return t('auto.kit.st.error', 'error');
    case 'aborted': return t('auto.kit.st.aborted', 'aborted');
    default: return String(status);
  }
}
/** Display word of a run kind. */
export function kindLabel(kind) {
  switch (kind) {
    case 'workflow': return t('auto.kit.kind.workflow', 'workflow');
    case 'robot': return t('auto.kit.kind.robot', 'cookie robot');
    case 'sync': return t('auto.kit.kind.sync', 'synchronizer');
    case 'start': return t('auto.kit.kind.start', 'start');
    case 'stop': return t('auto.kit.kind.stop', 'stop');
    case 'task': return t('auto.kit.kind.task', 'task runner');
    default: return String(kind);
  }
}
export function statusChip(status) { return el('span', { class: 'chip ' + (STATUS_CLASS[status] || 'muted'), text: statusLabel(status) }); }

export function field(label, input, hint) {
  const l = el('label', { class: 'af' }, el('span', { text: label }), input);
  if (hint) l.append(el('span', { class: 'hint', text: hint }));
  return l;
}
export function checkbox(label, checked) {
  const i = el('input', { type: 'checkbox' });
  i.checked = !!checked;
  return { input: i, el: el('label', { class: 'inline' }, i, el('span', { text: label })) };
}
export function section(title, ...kids) { return el('section', { class: 'card' }, el('h2', { text: title }), ...kids); }
export function table(headers, rows, empty) {
  if (!rows.length) return el('p', { class: 'hint', text: empty });
  const body = el('tbody');
  for (const r of rows) body.append(el('tr', null, ...r.map((c) => (c instanceof Node ? el('td', null, c) : el('td', { text: c == null ? '' : String(c) })))));
  return el('div', { class: 'tablewrap' }, el('table', null, el('thead', null, el('tr', null, ...headers.map((h) => el('th', { scope: 'col', text: h })))), body));
}
export function download(name, text) { downloadText(name, 'application/json', text); }
export function errText(e) { return e && e.message ? e.message : String(e); }
export async function guarded(fn) { try { return await fn(); } catch (e) { msg(errText(e), true); return undefined; } }

// ---------- polling: only while the element is on screen and the tab is visible ----------
// The timer stops for good once the host has been removed from the document (e.g. the view was rebuilt after a language switch).
export function poll(host, ms, fn) {
  let busy = false;
  let timer = 0;
  timer = setInterval(async () => {
    if (!host.isConnected) { clearInterval(timer); return; }
    if (busy || document.hidden || host.offsetParent === null) return;
    busy = true;
    try { await fn(); } catch { /* transient */ } finally { busy = false; }
  }, ms);
  return () => clearInterval(timer);
}

// ---------- screenshots on a canvas ----------
export function shotCanvas(runId, index) {
  const c = el('canvas', { class: 'shot', role: 'img', 'aria-label': t('auto.kit.shot', 'Screenshot {n}', { n: fmtNumber(index + 1) }) });
  c.width = 320; c.height = 180;
  (async () => {
    try {
      const r = await fetch('/api/runs/' + encodeURIComponent(runId) + '/screenshots/' + index, { headers: { 'x-abx-session': state.token }, cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status); // i18n-ok (swallowed, never shown)
      const bmp = await createImageBitmap(await r.blob());
      const w = Math.min(bmp.width, 640), h = Math.round(bmp.height * (w / bmp.width));
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    } catch { c.setAttribute('aria-label', t('auto.kit.shotNone', 'Screenshot unavailable')); }
  })();
  return c;
}

// ---------- profile picker ----------
let pickerSeq = 0;
/** Checkbox list of profiles with a running badge. Returns { el, ids(), refresh(), setIds(), onChange }. */
export function profilePicker({ runningOnly = false, single = false, label } = {}) {
  const groupLabel = label || t('auto.kit.profiles', 'Profiles');
  const groupName = 'pick-' + (++pickerSeq);
  const list = el('div', { class: 'picklist', role: 'group', 'aria-label': groupLabel });
  const search = el('input', { type: 'search', placeholder: t('auto.kit.filterProfiles', 'Filter profiles'), 'aria-label': t('auto.kit.filterProfiles', 'Filter profiles') });
  const chosen = new Set();
  const handlers = [];
  const emit = () => { for (const h of handlers) h([...chosen]); };
  function render() {
    const q = search.value.trim().toLowerCase();
    const rows = state.profiles.filter((p) => !p.deletedAt && (!runningOnly || isRunning(p)) && (!q || (p.name || '').toLowerCase().includes(q)));
    list.replaceChildren(...rows.map((p) => {
      const i = el('input', { type: single ? 'radio' : 'checkbox', name: groupName });
      i.checked = chosen.has(p.id);
      i.addEventListener('change', () => {
        if (single) chosen.clear();
        if (i.checked) chosen.add(p.id); else chosen.delete(p.id);
        emit();
      });
      return el('label', { class: 'pickrow' }, i, el('span', { class: 'grow', text: p.name }), el('span', { class: 'chip ' + (isRunning(p) ? 'ok' : 'muted'), text: isRunning(p) ? t('auto.kit.running', 'running') : t('auto.kit.stopped', 'stopped') }));
    }));
    if (!rows.length) list.append(el('p', { class: 'hint', text: runningOnly ? t('auto.kit.noRunning', 'No running profiles. Start some from the Profiles view.') : t('auto.kit.noProfiles', 'No profiles.') }));
  }
  search.addEventListener('input', render);
  const sel = (fn) => () => { for (const p of state.profiles) if (!p.deletedAt && fn(p)) chosen.add(p.id); render(); emit(); };
  const bar = single ? null : el('div', { class: 'row' },
    btn(t('auto.kit.selectRunning', 'Select running'), sel((p) => isRunning(p))), btn(t('auto.kit.selectAll', 'Select all'), sel(() => true)),
    btn(t('auto.kit.selectNone', 'None'), () => { chosen.clear(); render(); emit(); }));
  const wrap = el('div', { class: 'picker' }, search, ...(bar ? [bar] : []), list);
  return {
    el: wrap,
    ids: () => [...chosen],
    onChange: (h) => handlers.push(h),
    setIds: (ids) => { chosen.clear(); for (const i of ids) chosen.add(i); render(); emit(); },
    async refresh() { await quietProfiles(); for (const id of [...chosen]) if (!state.profiles.some((p) => p.id === id)) chosen.delete(id); render(); },
  };
}

// ---------- run options (auto-start, headless, parallel limit, deadline) ----------
export function runOptions({ withTimeout = true } = {}) {
  const auto = checkbox(t('auto.kit.optAuto', 'Start profiles that are not running'));
  const headless = checkbox(t('auto.kit.optHeadless', 'Start them headless (no window)'));
  const stop = checkbox(t('auto.kit.optStop', 'Stop the profiles I started when the run ends'));
  const conc = el('input', { type: 'number', min: '1', max: '10', value: '3' });
  const tmo = el('input', { type: 'number', min: '1', max: '60', value: '10' });
  const sync = () => { headless.input.disabled = !auto.input.checked; stop.input.disabled = !auto.input.checked; };
  auto.input.addEventListener('change', sync); sync();
  return {
    el: el('div', { class: 'runopts' }, auto.el, headless.el, stop.el,
      el('div', { class: 'row' }, field(t('auto.kit.optParallel', 'Parallel runs (1-10)'), conc), ...(withTimeout ? [field(t('auto.kit.optMinutes', 'Max minutes per run'), tmo)] : []))),
    values() {
      const o = { autoStart: auto.input.checked, headless: auto.input.checked && headless.input.checked, stopAfter: auto.input.checked && stop.input.checked, concurrency: Math.min(10, Math.max(1, Number(conc.value) || 3)) };
      if (withTimeout) o.timeoutMs = Math.min(60, Math.max(1, Number(tmo.value) || 10)) * 60000;
      return o;
    },
  };
}

// ---------- run monitor: live status of a batch, selected run's log + result ----------
export function runDetail(run, { live } = {}) {
  const box = el('div', { class: 'rundetail' });
  const head = el('div', { class: 'row' }, statusChip(run.status),
    el('span', { text: [run.profileName, run.workflowName, run.durationMs != null ? fmtMs(run.durationMs) : '', fmtTime(run.startedAt || run.createdAt)].filter(Boolean).join(' · ') }));
  box.append(head);
  if (run.error) {
    const base = run.errorCode === 409 ? t('auto.kit.busy', 'Busy / not available: {error}', { error: run.error }) : run.error;
    box.append(el('p', { class: 'err', text: run.failedPath ? t('auto.kit.errStep', '{error} (step {path})', { error: base, path: run.failedPath }) : base }));
  }
  if (run.outputs && Object.keys(run.outputs).length) {
    box.append(el('h3', { text: t('auto.kit.extracted', 'Extracted data') }), table([t('auto.kit.colVariable', 'Variable'), t('auto.kit.colValue', 'Value')], Object.entries(run.outputs), ''));
  }
  if (run.summary) box.append(el('p', { class: 'hint', text: Object.entries(run.summary).map(([k, v]) => k + ': ' + v).join(', ') }));
  if (run.results && run.results.length) {
    box.append(el('h3', { text: t('auto.kit.sites', 'Sites') }), table(
      [t('auto.kit.colSite', 'Site'), t('auto.kit.colResult', 'Result'), t('auto.kit.colConsent', 'Consent'), t('auto.kit.colScrolls', 'Scrolls'), t('auto.kit.colDwell', 'Dwell'), t('auto.kit.colBlocked', 'Blocked')],
      run.results.map((r) => [r.site, r.ok ? t('auto.kit.st.ok', 'ok') : r.error || t('auto.kit.failed', 'failed'), r.consentClicked || '', r.scrolls, fmtMs(r.dwellMs), r.blocked])));
  }
  if (run.logs && run.logs.length) {
    box.append(el('h3', { text: run.logsTruncated ? t('auto.kit.stepsCapped', 'Steps (log capped)') : t('auto.kit.steps', 'Steps') }),
      table([t('auto.kit.colStep', 'Step'), t('auto.kit.colType', 'Type'), t('auto.kit.colStatus', 'Status'), t('auto.kit.colTime', 'Time'), t('auto.kit.colMessage', 'Message')],
        run.logs.map((l) => [l.path || '-', l.type, statusChip(l.status), fmtMs(l.ms), l.message || ''])));
  } else if (!run.results || !run.results.length) box.append(el('p', { class: 'hint', text: live ? t('auto.kit.waitingStep', 'Waiting for the first step...') : t('auto.kit.noStepLog', 'No step log.') }));
  if (run.screenshots && run.screenshots.length) {
    box.append(el('h3', { text: t('auto.kit.screenshots', 'Screenshots') }), el('div', { class: 'shots' }, ...run.screenshots.map((s, i) => el('figure', null, shotCanvas(run.id, i), el('figcaption', { text: s.path })))));
  }
  return box;
}

/**
 * Monitors a batch. start(runs) shows the runs; it polls the batch summary + the selected run (2.5 s while visible).
 * Returns { el, show(batchId, runs), stop() }.
 */
export function runMonitor() {
  const root = el('div', { class: 'monitor', hidden: '' });
  const list = el('div');
  const detail = el('div');
  const abortBtn = btn(t('auto.kit.abortAll', 'Abort all'), async () => { if (batch) await guarded(() => api('POST', '/runs/abort', { batchId: batch })); }, 'danger');
  root.append(el('div', { class: 'row' }, el('h3', { class: 'grow', text: t('auto.kit.progress', 'Progress') }), abortBtn), list, detail);
  let batch = null, runs = [], selected = null, off = null;
  const progress = (r) => {
    const p = el('progress', { max: '100', value: r.status === 'running' ? '' : r.status === 'queued' ? '0' : '100' });
    if (r.status === 'running') p.removeAttribute('value');
    return p;
  };
  function drawList() {
    list.replaceChildren(table([t('auto.kit.colProfile', 'Profile'), t('auto.kit.colStatus', 'Status'), t('auto.kit.colProgress', 'Progress'), t('auto.kit.colTime', 'Time'), ''], runs.map((r) => [
      r.profileName || r.profileId, statusChip(r.status), progress(r), fmtMs(r.durationMs),
      btn(t('auto.kit.details', 'Details'), () => { selected = r.id; drawDetail(); }),
    ]), t('auto.kit.noRuns', 'No runs.')));
    const active = runs.some((r) => r.status === 'queued' || r.status === 'running');
    abortBtn.disabled = !active;
  }
  async function drawDetail() {
    if (!selected) { detail.replaceChildren(); return; }
    try {
      const r = await api('GET', '/runs/' + encodeURIComponent(selected));
      detail.replaceChildren(runDetail(r, { live: r.status === 'running' || r.status === 'queued' }));
    } catch { /* gone */ }
  }
  async function tick() {
    if (!batch) return;
    const d = await api('GET', '/runs?batchId=' + encodeURIComponent(batch) + '&limit=200');
    runs = d.runs.slice().reverse();
    drawList();
    await drawDetail();
    if (!runs.some((r) => r.status === 'queued' || r.status === 'running') && off) { off(); off = null; }
  }
  return {
    el: root,
    show(batchId, initial) {
      batch = batchId; runs = initial.slice(); selected = initial.length === 1 ? initial[0].id : null;
      root.hidden = false; drawList(); drawDetail();
      if (off) off();
      off = poll(root, 2500, tick);
      setTimeout(() => { tick().catch(() => undefined); }, 600);
    },
    stop() { if (off) off(); off = null; },
  };
}

/** "N run(s)" style count used by several tabs. */
export function runCount(n) { return tn('auto.kit.runCount', n, { one: '{n} run', other: '{n} runs' }); }

export { quietProfiles };
