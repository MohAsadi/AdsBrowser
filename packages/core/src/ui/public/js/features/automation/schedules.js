// Automation > Schedules: list (next run, last result), create (once / interval / daily), pause/resume, run now, delete.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { state } from '../../core/state.js';
import { enc, lines } from '../../core/util.js';
import { t, tn, fmtDateTime } from '../../core/i18n.js';
import { field, checkbox, section, table, poll, guarded, errText, quietProfiles, statusChip, when, fmtMs, kindLabel } from './kit.js';

const UNITS = { minutes: 60000, hours: 3600000, days: 86400000 };
const unitLabel = (u) => (u === 'minutes' ? t('auto.sched.unitMinutes', 'minutes') : u === 'hours' ? t('auto.sched.unitHours', 'hours') : t('auto.sched.unitDays', 'days'));
const taskLabel = (ty) => (ty === 'workflow' ? t('auto.sched.taskWorkflow', 'workflow') : ty === 'robot' ? kindLabel('robot') : ty === 'start' ? kindLabel('start') : ty === 'stop' ? kindLabel('stop') : String(ty));

function describe(s) {
  const x = s.schedule;
  if (x.kind === 'once') return t('auto.sched.descOnce', 'once at {time}', { time: fmtDateTime(x.at) });
  if (x.kind === 'daily') return t('auto.sched.descDaily', 'daily at {time}', { time: x.at });
  const m = x.everyMs / 60000;
  if (m >= 1440 && m % 1440 === 0) return tn('auto.sched.everyDays', m / 1440, { one: 'every {n} day', other: 'every {n} days' });
  if (m >= 60 && m % 60 === 0) return tn('auto.sched.everyHours', m / 60, { one: 'every {n} hour', other: 'every {n} hours' });
  return t('auto.sched.everyMin', 'every {n} min', { n: m });
}

export const schedulesTab = {
  id: 'schedules', label: () => t('auto.sched.tab', 'Schedules'),
  build(host) {
    const listHost = el('div');
    const err = el('p', { class: 'err', role: 'alert' });
    let workflows = [];
    let sig = '';

    // ---- create form ----
    const name = el('input', { type: 'text', maxlength: '100', placeholder: t('auto.sched.namePh', 'Name (optional)') });
    const type = el('select', { 'aria-label': t('auto.sched.task', 'Task') },
      el('option', { value: 'workflow', text: t('auto.sched.typeWorkflow', 'Run a saved workflow') }),
      el('option', { value: 'robot', text: t('auto.sched.typeRobot', 'Run the cookie robot') }),
      el('option', { value: 'start', text: t('auto.sched.typeStart', 'Start the profile') }),
      el('option', { value: 'stop', text: t('auto.sched.typeStop', 'Stop the profile') }));
    const prof = el('select', { 'aria-label': t('auto.sched.profile', 'Profile') });
    const wf = el('select', { 'aria-label': t('auto.sched.workflow', 'Workflow') });
    const sites = el('textarea', { rows: '4', class: 'mono', placeholder: t('auto.sched.sitesPh', 'Sites, one per line'), 'aria-label': t('auto.sched.sitesAria', 'Robot sites'), spellcheck: 'false' });
    const kind = el('select', { 'aria-label': t('auto.sched.when', 'When') },
      el('option', { value: 'interval', text: t('auto.sched.kindInterval', 'Repeat every...') }),
      el('option', { value: 'daily', text: t('auto.sched.kindDaily', 'Every day at...') }),
      el('option', { value: 'once', text: t('auto.sched.kindOnce', 'Once at...') }));
    const num = el('input', { type: 'number', min: '1', value: '60', 'aria-label': t('auto.sched.intervalLen', 'Interval length') });
    const unit = el('select', { 'aria-label': t('auto.sched.unit', 'Unit') }, ...Object.keys(UNITS).map((u) => el('option', { value: u, text: unitLabel(u) })));
    unit.value = 'minutes';
    const time = el('input', { type: 'time', value: '09:00', 'aria-label': t('auto.sched.timeOfDay', 'Time of day') });
    const at = el('input', { type: 'datetime-local', 'aria-label': t('auto.sched.dateTime', 'Date and time') });
    const auto = checkbox(t('auto.sched.optAuto', 'Start the profile if it is not running'));
    const headless = checkbox(t('auto.sched.optHeadless', 'Start it headless'));
    const stopAfter = checkbox(t('auto.sched.optStop', 'Stop it again afterwards'));
    const rows = {
      interval: el('div', { class: 'row' }, field(t('auto.sched.every', 'Every'), num), field(t('auto.sched.unit', 'Unit'), unit)),
      daily: el('div', { class: 'row' }, field(t('auto.sched.time', 'Time'), time)),
      once: el('div', { class: 'row' }, field(t('auto.sched.dateTime', 'Date and time'), at)),
    };
    const flags = el('div', null, auto.el, headless.el, stopAfter.el);
    const wfRow = el('div', null, field(t('auto.sched.workflow', 'Workflow'), wf));
    const robotRow = el('div', null, field(t('auto.sched.sites', 'Sites'), sites));
    function sync() {
      for (const [k, r] of Object.entries(rows)) r.hidden = k !== kind.value;
      wfRow.hidden = type.value !== 'workflow'; robotRow.hidden = type.value !== 'robot';
      flags.hidden = type.value === 'stop';
      auto.el.hidden = type.value === 'start'; stopAfter.el.hidden = type.value === 'start';
    }
    kind.addEventListener('change', sync); type.addEventListener('change', sync);

    const create = btn(t('auto.sched.create', 'Create schedule'), async () => {
      err.textContent = '';
      try {
        let schedule;
        if (kind.value === 'interval') schedule = { kind: 'interval', everyMs: Math.round(Number(num.value) * UNITS[unit.value]) };
        else if (kind.value === 'daily') schedule = { kind: 'daily', at: time.value };
        else { const ts = new Date(at.value).getTime(); if (!Number.isFinite(ts)) throw new Error(t('auto.sched.errDate', 'Pick a date and time')); schedule = { kind: 'once', at: ts }; }
        if (!prof.value) throw new Error(t('auto.sched.errProfile', 'Pick a profile'));
        const task = { type: type.value, profileId: prof.value };
        if (type.value === 'workflow') {
          if (!wf.value) throw new Error(t('auto.sched.errWorkflow', 'Save a workflow first, then pick it here'));
          task.workflowId = wf.value;
        }
        if (type.value === 'robot') { const l = lines(sites.value); if (!l.length) throw new Error(t('auto.sched.errSites', 'Add at least one site')); task.sites = l; }
        if (type.value === 'workflow' || type.value === 'robot') { task.autoStart = auto.input.checked; task.headless = auto.input.checked && headless.input.checked; task.stopAfter = auto.input.checked && stopAfter.input.checked; }
        if (type.value === 'start') task.headless = headless.input.checked;
        await api('POST', '/schedules', { ...(name.value.trim() ? { name: name.value.trim() } : {}), schedule, task });
        msg(t('auto.sched.created', 'Schedule created')); name.value = '';
        await load();
      } catch (e) { err.textContent = errText(e); }
    }, 'primary');

    const form = section(t('auto.sched.secNew', 'New schedule'),
      el('div', { class: 'row' }, field(t('auto.sched.name', 'Name'), name), field(t('auto.sched.task', 'Task'), type), field(t('auto.sched.profile', 'Profile'), prof)),
      wfRow, robotRow, el('div', { class: 'row' }, field(t('auto.sched.when', 'When'), kind)), ...Object.values(rows), flags, err, el('div', { class: 'row' }, create),
      el('p', { class: 'hint', text: t('auto.sched.hint', 'Schedules run while the app is open. A one-time schedule whose time passes while the app is closed is dropped, never run late.') }));

    host.append(section(t('auto.sched.tab', 'Schedules'), listHost), form);
    sync();

    async function load() {
      const d = await api('GET', '/schedules');
      const next = JSON.stringify(d.schedules.map((s) => [s.id, s.enabled, s.running, s.nextRunAt, s.lastRun, s.name]));
      if (next === sig) return;
      sig = next;
      listHost.replaceChildren(table([t('auto.sched.name', 'Name'), t('auto.sched.task', 'Task'), t('auto.sched.profile', 'Profile'), t('auto.sched.when', 'When'), t('auto.sched.colNext', 'Next run'), t('auto.sched.colLast', 'Last run'), ''], d.schedules.map((s) => [
        s.name || '-', s.workflowName ? t('auto.sched.taskNamed', '{task}: {name}', { task: taskLabel(s.task.type), name: s.workflowName }) : taskLabel(s.task.type), s.profileName || s.task.profileId, describe(s),
        s.running ? t('auto.sched.runningNow', 'running now') : s.enabled ? when(s.nextRunAt) : t('auto.sched.paused', 'paused'),
        s.lastRun ? el('span', null, statusChip(s.lastRun.status), el('span', { class: 'hint', text: ' ' + t('auto.sched.lastLine', '{when}{duration}{error}', { when: when(s.lastRun.at), duration: s.lastRun.durationMs != null ? ' · ' + fmtMs(s.lastRun.durationMs) : '', error: s.lastRun.error ? ' · ' + s.lastRun.error : '' }) })) : '-',
        el('div', { class: 'rowactions' },
          btn(s.enabled ? t('auto.sched.pause', 'Pause') : t('auto.sched.resume', 'Resume'), () => guarded(async () => { await api('POST', '/schedules/' + enc(s.id) + '/' + (s.enabled ? 'pause' : 'resume'), {}); sig = ''; await load(); })),
          btn(t('auto.sched.runNow', 'Run now'), () => guarded(async () => { await api('POST', '/schedules/' + enc(s.id) + '/run', {}); msg(t('auto.sched.started', 'Started; see the Runs tab')); sig = ''; setTimeout(load, 1200); })),
          btn(t('auto.sched.delete', 'Delete'), () => guarded(async () => { if (!confirm(t('auto.sched.deleteConfirm', 'Delete this schedule?'))) return; await api('DELETE', '/schedules/' + enc(s.id)); sig = ''; await load(); }), 'danger')),
      ]), t('auto.sched.empty', 'No schedules yet.')));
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
