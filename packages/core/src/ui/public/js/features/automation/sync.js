// Automation > Synchronizer: master + followers (running profiles), start/stop/pause/resume, designated text, window tiling.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { field, checkbox, section, table, poll, guarded, errText, quietProfiles, profilePicker, fmtTime } from './kit.js';

export const syncTab = {
  id: 'sync', label: 'Synchronizer',
  build(host) {
    const master = profilePicker({ runningOnly: true, single: true, label: 'Master' });
    const followers = profilePicker({ runningOnly: true, label: 'Followers' });
    const err = el('p', { class: 'err', role: 'alert' });
    const statusHost = el('div');
    const setupHost = el('div');
    const tileHost = el('div');
    let last = { running: false };
    let sig = '';
    const replayed = el('span');

    async function refreshStatus() {
      last = await api('GET', '/sync');
      // redraw only when something changed, so text being typed in a field is never wiped by the poll
      const next = JSON.stringify([last.running, last.paused, last.members]);
      if (next === sig) { replayed.textContent = last.running ? 'Since ' + fmtTime(last.startedAt) + ' · ' + last.replayed + ' event(s) replayed' : ''; return; }
      sig = next;
      drawStatus();
    }
    function drawStatus() {
      setupHost.hidden = !!last.running;
      if (!last.running) { statusHost.replaceChildren(el('p', { class: 'hint', text: 'No synchronizer session is running.' })); return; }
      const rows = last.members.map((m) => {
        const t = el('input', { type: 'text', maxlength: '1000', placeholder: m.hasText ? '(text set; type to replace)' : 'designated text', 'aria-label': 'Designated text for ' + (m.name || m.id), autocomplete: 'off' });
        return [m.name || m.id, m.role, m.connected ? 'connected' : 'disconnected', el('div', { class: 'row nowrap' }, t,
          btn('Set', () => guarded(async () => { last = await api('POST', '/sync/text', { profileId: m.id, text: t.value }); t.value = ''; sig = ''; await refreshStatus(); }), 'secondary'),
          btn('Clear', () => guarded(async () => { last = await api('POST', '/sync/text', { profileId: m.id, text: '' }); sig = ''; await refreshStatus(); }), 'ghost'))];
      });
      replayed.textContent = 'Since ' + fmtTime(last.startedAt) + ' · ' + last.replayed + ' event(s) replayed';
      const incl = checkbox('Also type into the master window', false);
      const human = checkbox('Type like a human', true);
      const bc = el('textarea', { rows: '2', maxlength: '1000', placeholder: 'Text to type into every follower', 'aria-label': 'Broadcast text' });
      statusHost.replaceChildren(
        el('div', { class: 'row' }, el('span', { class: 'chip ' + (last.paused ? 'warn' : 'ok'), text: last.paused ? 'paused' : 'mirroring' }),
          replayed,
          btn(last.paused ? 'Resume' : 'Pause', () => guarded(async () => { await api('POST', '/sync/' + (last.paused ? 'resume' : 'pause'), {}); await refreshStatus(); }), 'secondary'),
          btn('Stop synchronizer', () => guarded(async () => { await api('POST', '/sync/stop', {}); await refreshStatus(); msg('Synchronizer stopped'); }), 'danger')),
        table(['Window', 'Role', 'State', 'Designated text'], rows, ''),
        el('div', { class: 'row' }, incl.el, human.el,
          btn('Type designated text', () => guarded(async () => { await api('POST', '/sync/type', { includeMaster: incl.input.checked, humanize: human.input.checked }); msg('Typed'); }), 'primary')),
        field('Broadcast', bc),
        el('div', { class: 'row' }, btn('Send to followers', () => guarded(async () => { if (!bc.value) return; await api('POST', '/sync/broadcast', { text: bc.value }); bc.value = ''; msg('Sent'); }), 'primary')));
    }

    const start = btn('Start synchronizer', async () => {
      err.textContent = '';
      const m = master.ids()[0];
      const f = followers.ids().filter((x) => x !== m);
      if (!m) { err.textContent = 'Pick a master profile.'; return; }
      if (!f.length) { err.textContent = 'Pick at least one follower (different from the master).'; return; }
      try { await api('POST', '/sync/start', { master: m, followers: f }); msg('Synchronizer started'); await refreshStatus(); } catch (e) { err.textContent = errText(e); }
    }, 'primary');
    setupHost.append(section('Start a session',
      el('p', { class: 'hint', text: 'Everything you click, type and scroll in the master window is repeated in the followers. All chosen profiles must be running.' }),
      el('div', { class: 'cols' }, el('div', null, el('h3', { text: 'Master' }), master.el), el('div', null, el('h3', { text: 'Followers' }), followers.el)),
      err, el('div', { class: 'row' }, start)));

    // ---- tiling ----
    const sw = el('input', { type: 'number', min: '100', max: '20000', value: String(window.screen.availWidth || 1920) });
    const sh = el('input', { type: 'number', min: '100', max: '20000', value: String(window.screen.availHeight || 1080) });
    const sx = el('input', { type: 'number', value: '0' });
    const sy = el('input', { type: 'number', value: '0' });
    const mode = el('select', { 'aria-label': 'Layout' }, el('option', { value: 'grid', text: 'Grid (side by side)' }), el('option', { value: 'overlap', text: 'Overlap (cascade)' }));
    const tilePick = profilePicker({ runningOnly: true, label: 'Windows to arrange' });
    const tileOut = el('p', { class: 'hint', role: 'status' });
    tileHost.append(section('Window layout',
      el('p', { class: 'hint', text: 'Arrange the windows of running profiles on your screen.' }),
      el('div', { class: 'row' }, field('Screen width', sw), field('Screen height', sh), field('Left offset', sx), field('Top offset', sy), field('Mode', mode)),
      tilePick.el,
      el('div', { class: 'row' },
        btn('Use sync windows', () => { tilePick.setIds(last.running ? last.members.map((m) => m.id) : []); }, 'secondary'),
        btn('Apply layout', () => guarded(async () => {
          const ids = tilePick.ids();
          if (!ids.length) { tileOut.textContent = 'Pick at least one window.'; return; }
          const r = await api('POST', '/layout/tile', { profileIds: ids, screen: { width: Number(sw.value), height: Number(sh.value), x: Number(sx.value) || 0, y: Number(sy.value) || 0 }, mode: mode.value });
          tileOut.textContent = 'Arranged ' + r.applied + ' of ' + r.rects.length + ' window(s).';
        }), 'primary')), tileOut));

    host.append(setupHost, section('Session', statusHost), tileHost);
    let stopPoll = null;
    return {
      async onShow() {
        await quietProfiles();
        await Promise.all([master.refresh(), followers.refresh(), tilePick.refresh()]);
        await guarded(refreshStatus);
        if (!stopPoll) stopPoll = poll(host, 2500, refreshStatus);
      },
    };
  },
};
