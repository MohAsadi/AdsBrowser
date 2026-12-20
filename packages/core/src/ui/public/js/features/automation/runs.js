// Automation > Runs: persisted history of every run (workflow / robot / sync / schedule), details, retention.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { state } from '../../core/state.js';
import { enc } from '../../core/util.js';
import { t } from '../../core/i18n.js';
import { field, section, table, poll, guarded, errText, quietProfiles, statusChip, fmtTime, fmtMs, runDetail, statusLabel, kindLabel, runCount } from './kit.js';

export const runsTab = {
  id: 'runs', label: () => t('auto.runs.tab', 'Runs'),
  build(host) {
    const status = el('select', { 'aria-label': t('auto.runs.status', 'Status') }, el('option', { value: '', text: t('auto.runs.anyStatus', 'Any status') }), ...['queued', 'running', 'ok', 'error', 'aborted'].map((s) => el('option', { value: s, text: statusLabel(s) })));
    const kind = el('select', { 'aria-label': t('auto.runs.kind', 'Kind') }, el('option', { value: '', text: t('auto.runs.anyKind', 'Any kind') }), ...['workflow', 'robot', 'sync', 'start', 'stop', 'task'].map((s) => el('option', { value: s, text: kindLabel(s) })));
    const prof = el('select', { 'aria-label': t('auto.runs.profile', 'Profile') }, el('option', { value: '', text: t('auto.runs.anyProfile', 'Any profile') }));
    const listHost = el('div');
    const detailHost = el('div');
    const maxRuns = el('input', { type: 'number', min: '1', max: '5000' });
    const maxDays = el('input', { type: 'number', min: '0', max: '3650' });
    let selected = null, sig = '', selSig = '';

    async function load(force) {
      const q = new URLSearchParams({ limit: '200' });
      if (status.value) q.set('status', status.value);
      if (kind.value) q.set('kind', kind.value);
      if (prof.value) q.set('profileId', prof.value);
      const d = await api('GET', '/runs?' + q.toString());
      const next = JSON.stringify(d.runs.map((r) => [r.id, r.status, r.durationMs, r.logCount]));
      if (force || next !== sig) {
        sig = next;
        listHost.replaceChildren(table([t('auto.runs.colStarted', 'Started'), t('auto.runs.kind', 'Kind'), t('auto.runs.colWhat', 'What'), t('auto.runs.profile', 'Profile'), t('auto.runs.status', 'Status'), t('auto.runs.colTime', 'Time'), t('auto.runs.colSource', 'Source'), ''], d.runs.map((r) => [
          fmtTime(r.startedAt || r.createdAt), kindLabel(r.kind), r.workflowName || (r.kind === 'robot' ? kindLabel('robot') : r.kind === 'sync' ? kindLabel('sync') : ''), r.profileName || '',
          statusChip(r.status), fmtMs(r.durationMs), r.scheduleId ? t('auto.runs.fromSchedule', '{source} (schedule)', { source: r.source }) : r.source,
          el('div', { class: 'rowactions' }, btn(t('auto.runs.details', 'Details'), () => { selected = r.id; selSig = ''; showDetail(); }),
            r.status === 'running' || r.status === 'queued' ? btn(t('auto.runs.abort', 'Abort'), () => guarded(async () => { await api('POST', '/runs/' + enc(r.id) + '/abort', {}); await load(true); }), 'danger')
              : btn(t('auto.runs.delete', 'Delete'), () => guarded(async () => { await api('DELETE', '/runs/' + enc(r.id)); if (selected === r.id) { selected = null; detailHost.replaceChildren(); } await load(true); }), 'ghost')),
        ]), t('auto.runs.empty', 'No runs yet. Runs appear here as soon as you run a workflow, the robot, the synchronizer or a schedule.')));
      }
    }
    async function showDetail() {
      if (!selected) return;
      try {
        const r = await api('GET', '/runs/' + enc(selected));
        const s = JSON.stringify([r.status, r.logCount, r.results && r.results.length]);
        if (s === selSig) return;
        selSig = s;
        detailHost.replaceChildren(section(t('auto.runs.detailsTitle', 'Run details'), runDetail(r, { live: r.status === 'running' || r.status === 'queued' })));
      } catch { selected = null; detailHost.replaceChildren(); }
    }
    for (const s of [status, kind, prof]) s.addEventListener('change', () => guarded(() => load(true)));

    async function loadRetention() {
      const r = await api('GET', '/runs/settings');
      maxRuns.value = String(r.maxRuns); maxDays.value = String(r.maxDays);
    }
    host.append(
      el('div', { class: 'toolbar' }, field(t('auto.runs.status', 'Status'), status), field(t('auto.runs.kind', 'Kind'), kind), field(t('auto.runs.profile', 'Profile'), prof), btn(t('auto.runs.refresh', 'Refresh'), () => guarded(() => load(true)), 'primary'),
        btn(t('auto.runs.clearFinished', 'Clear finished runs'), () => guarded(async () => { if (!confirm(t('auto.runs.clearConfirm', 'Delete all finished runs and their screenshots?'))) return; const r = await api('POST', '/runs/clear', {}); msg(t('auto.runs.removed', 'Removed {runs}', { runs: runCount(r.removed) })); selected = null; detailHost.replaceChildren(); await load(true); }), 'danger')),
      listHost, detailHost,
      section(t('auto.runs.retention', 'Retention'),
        el('p', { class: 'hint', text: t('auto.runs.retentionHint', 'Older runs and their screenshots are deleted automatically. Run logs never contain typed text, variable values or URL queries.') }),
        el('div', { class: 'row' }, field(t('auto.runs.keepRuns', 'Keep at most (runs)'), maxRuns), field(t('auto.runs.keepDays', 'Keep for (days, 0 = no age limit)'), maxDays),
          btn(t('auto.runs.saveRetention', 'Save retention'), () => guarded(async () => { await api('PATCH', '/runs/settings', { maxRuns: Number(maxRuns.value), maxDays: Number(maxDays.value) }); msg(t('auto.runs.retentionSaved', 'Retention saved')); await load(true); }), 'primary'))));
    let off = null;
    return {
      async onShow() {
        await quietProfiles();
        const cur = prof.value;
        prof.replaceChildren(el('option', { value: '', text: t('auto.runs.anyProfile', 'Any profile') }), ...state.profiles.map((p) => el('option', { value: p.id, text: p.name })));
        prof.value = state.profiles.some((p) => p.id === cur) ? cur : '';
        try { await load(true); await loadRetention(); } catch (e) { msg(errText(e), true); }
        if (!off) off = poll(host, 2500, async () => { await load(false); await showDetail(); });
      },
    };
  },
};
