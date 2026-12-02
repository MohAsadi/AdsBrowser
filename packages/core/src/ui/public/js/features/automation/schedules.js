// Automation > Schedules: list (next run, last result), create (once / interval / daily), pause/resume, run now, delete.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { state } from '../../core/state.js';
import { enc, lines } from '../../core/util.js';
import { field, checkbox, section, table, poll, guarded, errText, quietProfiles, statusChip, when, fmtMs } from './kit.js';

const UNITS = { minutes: 60000, hours: 3600000, days: 86400000 };

function describe(s) {
  const x = s.schedule;
  if (x.kind === 'once') return 'once at ' + new Date(x.at).toLocaleString();
  if (x.kind === 'daily') return 'daily at ' + x.at;
  const m = x.everyMs / 60000;
  return 'every ' + (m >= 1440 && m % 1440 === 0 ? m / 1440 + ' day(s)' : m >= 60 && m % 60 === 0 ? m / 60 + ' hour(s)' : m + ' min');
}

export const schedulesTab = {
  id: 'schedules', label: 'Schedules',
  build(host) {
    const listHost = el('div');
    const err = el('p', { class: 'err', role: 'alert' });
    let workflows = [];
    let sig = '';

    // ---- create form ----
    const name = el('input', { type: 'text', maxlength: '100', placeholder: 'Name (optional)' });
    const type = el('select', { 'aria-label': 'Task' }, ...[['workflow', 'Run a saved workflow'], ['robot', 'Run the cookie robot'], ['start', 'Start the profile'], ['stop', 'Stop the profile']].map(([v, t]) => el('option', { value: v, text: t })));
    const prof = el('select', { 'aria-label': 'Profile' });
    const wf = el('select', { 'aria-label': 'Workflow' });
    const sites = el('textarea', { rows: '4', class: 'mono', placeholder: 'Sites, one per line', 'aria-label': 'Robot sites', spellcheck: 'false' });
    const kind = el('select', { 'aria-label': 'When' }, ...[['interval', 'Repeat every...'], ['daily', 'Every day at...'], ['once', 'Once at...']].map(([v, t]) => el('option', { value: v, text: t })));
    const num = el('input', { type: 'number', min: '1', value: '60', 'aria-label': 'Interval length' });
    const unit = el('select', { 'aria-label': 'Unit' }, ...Object.keys(UNITS).map((u) => el('option', { value: u, text: u })));
    unit.value = 'minutes';
    const time = el('input', { type: 'time', value: '09:00', 'aria-label': 'Time of day' });
    const at = el('input', { type: 'datetime-local', 'aria-label': 'Date and time' });
    const auto = checkbox('Start the profile if it is not running');
    const headless = checkbox('Start it headless');
    const stopAfter = checkbox('Stop it again afterwards');
    const rows = {
      interval: el('div', { class: 'row' }, field('Every', num), field('Unit', unit)),
      daily: el('div', { class: 'row' }, field('Time', time)),
      once: el('div', { class: 'row' }, field('Date and time', at)),
    };
    const flags = el('div', null, auto.el, headless.el, stopAfter.el);
    const wfRow = el('div', null, field('Workflow', wf));
    const robotRow = el('div', null, field('Sites', sites));
    function sync() {
      for (const [k, r] of Object.entries(rows)) r.hidden = k !== kind.value;
      wfRow.hidden = type.value !== 'workflow'; robotRow.hidden = type.value !== 'robot';
      flags.hidden = type.value === 'stop';
      auto.el.hidden = type.value === 'start'; stopAfter.el.hidden = type.value === 'start';
    }
    kind.addEventListener('change', sync); type.addEventListener('change', sync);

    const create = btn('Create schedule', async () => {
      err.textContent = '';
      try {
        let schedule;
        if (kind.value === 'interval') schedule = { kind: 'interval', everyMs: Math.round(Number(num.value) * UNITS[unit.value]) };
        else if (kind.value === 'daily') schedule = { kind: 'daily', at: time.value };
        else { const t = new Date(at.value).getTime(); if (!Number.isFinite(t)) throw new Error('Pick a date and time'); schedule = { kind: 'once', at: t }; }
        if (!prof.value) throw new Error('Pick a profile');
        const task = { type: type.value, profileId: prof.value };
        if (type.value === 'workflow') {
          if (!wf.value) throw new Error('Save a workflow first, then pick it here');
          task.workflowId = wf.value;
        }
        if (type.value === 'robot') { const l = lines(sites.value); if (!l.length) throw new Error('Add at least one site'); task.sites = l; }
        if (type.value === 'workflow' || type.value === 'robot') { task.autoStart = auto.input.checked; task.headless = auto.input.checked && headless.input.checked; task.stopAfter = auto.input.checked && stopAfter.input.checked; }
        if (type.value === 'start') task.headless = headless.input.checked;
        await api('POST', '/schedules', { ...(name.value.trim() ? { name: name.value.trim() } : {}), schedule, task });
        msg('Schedule created'); name.value = '';
        await load();
      } catch (e) { err.textContent = errText(e); }
    }, 'primary');

    const form = section('New schedule',
      el('div', { class: 'row' }, field('Name', name), field('Task', type), field('Profile', prof)),
      wfRow, robotRow, el('div', { class: 'row' }, field('When', kind)), ...Object.values(rows), flags, err, el('div', { class: 'row' }, create),
      el('p', { class: 'hint', text: 'Schedules run while the app is open. A one-time schedule whose time passes while the app is closed is dropped, never run late.' }));

    host.append(section('Schedules', listHost), form);
    sync();

    async function load() {
      const d = await api('GET', '/schedules');
      const next = JSON.stringify(d.schedules.map((s) => [s.id, s.enabled, s.running, s.nextRunAt, s.lastRun, s.name]));
      if (next === sig) return;
      sig = next;
      listHost.replaceChildren(table(['Name', 'Task', 'Profile', 'When', 'Next run', 'Last run', ''], d.schedules.map((s) => [
        s.name || '-', s.task.type + (s.workflowName ? ': ' + s.workflowName : ''), s.profileName || s.task.profileId, describe(s),
        s.running ? 'running now' : s.enabled ? when(s.nextRunAt) : 'paused',
        s.lastRun ? el('span', null, statusChip(s.lastRun.status), el('span', { class: 'hint', text: ' ' + when(s.lastRun.at) + (s.lastRun.durationMs != null ? ' · ' + fmtMs(s.lastRun.durationMs) : '') + (s.lastRun.error ? ' · ' + s.lastRun.error : '') })) : '-',
        el('div', { class: 'rowactions' },
          btn(s.enabled ? 'Pause' : 'Resume', () => guarded(async () => { await api('POST', '/schedules/' + enc(s.id) + '/' + (s.enabled ? 'pause' : 'resume'), {}); sig = ''; await load(); })),
          btn('Run now', () => guarded(async () => { await api('POST', '/schedules/' + enc(s.id) + '/run', {}); msg('Started; see the Runs tab'); sig = ''; setTimeout(load, 1200); })),
          btn('Delete', () => guarded(async () => { if (!confirm('Delete this schedule?')) return; await api('DELETE', '/schedules/' + enc(s.id)); sig = ''; await load(); }), 'danger')),
      ]), 'No schedules yet.'));
    }
    let off = null;
    return {
      async onShow() {
        await quietProfiles();
        prof.replaceChildren(...state.profiles.filter((p) => !p.deletedAt).map((p) => el('option', { value: p.id, text: p.name })));
        try { workflows = (await api('GET', '/workflows')).workflows; } catch { workflows = []; }
        wf.replaceChildren(...workflows.map((w) => el('option', { value: w.id, text: w.name })));
        sig = '';
        await guarded(load);
        if (!off) off = poll(host, 5000, load);
      },
    };
  },
};
