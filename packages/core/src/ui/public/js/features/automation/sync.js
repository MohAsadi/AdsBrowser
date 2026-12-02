// Automation > Synchronizer: master + followers (running profiles), start/stop/pause/resume, designated text, window tiling.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { t, tn } from '../../core/i18n.js';
import { field, checkbox, section, table, poll, guarded, errText, quietProfiles, profilePicker, fmtTime } from './kit.js';

const roleLabel = (r) => (r === 'master' ? t('auto.sync.roleMaster', 'master') : r === 'follower' ? t('auto.sync.roleFollower', 'follower') : String(r));

export const syncTab = {
  id: 'sync', label: () => t('auto.sync.tab', 'Synchronizer'),
  build(host) {
    const master = profilePicker({ runningOnly: true, single: true, label: t('auto.sync.master', 'Master') });
    const followers = profilePicker({ runningOnly: true, label: t('auto.sync.followers', 'Followers') });
    const err = el('p', { class: 'err', role: 'alert' });
    const statusHost = el('div');
    const setupHost = el('div');
    const tileHost = el('div');
    let last = { running: false };
    let sig = '';
    const replayed = el('span');
    const sinceText = () => t('auto.sync.since', 'Since {time} · {events}', { time: fmtTime(last.startedAt), events: tn('auto.sync.replayed', last.replayed, { one: '{n} event replayed', other: '{n} events replayed' }) });

    async function refreshStatus() {
      last = await api('GET', '/sync');
      // redraw only when something changed, so text being typed in a field is never wiped by the poll
      const next = JSON.stringify([last.running, last.paused, last.members]);
      if (next === sig) { replayed.textContent = last.running ? sinceText() : ''; return; }
      sig = next;
      drawStatus();
    }
    function drawStatus() {
      setupHost.hidden = !!last.running;
      if (!last.running) { statusHost.replaceChildren(el('p', { class: 'hint', text: t('auto.sync.none', 'No synchronizer session is running.') })); return; }
      const rows = last.members.map((m) => {
        const ti = el('input', { type: 'text', maxlength: '1000', placeholder: m.hasText ? t('auto.sync.textSet', '(text set; type to replace)') : t('auto.sync.textPh', 'designated text'), 'aria-label': t('auto.sync.textFor', 'Designated text for {name}', { name: m.name || m.id }), autocomplete: 'off' });
        return [m.name || m.id, roleLabel(m.role), m.connected ? t('auto.sync.connected', 'connected') : t('auto.sync.disconnected', 'disconnected'), el('div', { class: 'row nowrap' }, ti,
          btn(t('auto.sync.set', 'Set'), () => guarded(async () => { last = await api('POST', '/sync/text', { profileId: m.id, text: ti.value }); ti.value = ''; sig = ''; await refreshStatus(); }), 'secondary'),
          btn(t('auto.sync.clear', 'Clear'), () => guarded(async () => { last = await api('POST', '/sync/text', { profileId: m.id, text: '' }); sig = ''; await refreshStatus(); }), 'ghost'))];
      });
      replayed.textContent = sinceText();
      const incl = checkbox(t('auto.sync.inclMaster', 'Also type into the master window'), false);
      const human = checkbox(t('auto.sync.human', 'Type like a human'), true);
      const bc = el('textarea', { rows: '2', maxlength: '1000', placeholder: t('auto.sync.bcPh', 'Text to type into every follower'), 'aria-label': t('auto.sync.bcAria', 'Broadcast text') });
      statusHost.replaceChildren(
        el('div', { class: 'row' }, el('span', { class: 'chip ' + (last.paused ? 'warn' : 'ok'), text: last.paused ? t('auto.sync.paused', 'paused') : t('auto.sync.mirroring', 'mirroring') }),
          replayed,
          btn(last.paused ? t('auto.sync.resume', 'Resume') : t('auto.sync.pause', 'Pause'), () => guarded(async () => { await api('POST', '/sync/' + (last.paused ? 'resume' : 'pause'), {}); await refreshStatus(); }), 'secondary'),
          btn(t('auto.sync.stop', 'Stop synchronizer'), () => guarded(async () => { await api('POST', '/sync/stop', {}); await refreshStatus(); msg(t('auto.sync.stopped', 'Synchronizer stopped')); }), 'danger')),
        table([t('auto.sync.colWindow', 'Window'), t('auto.sync.colRole', 'Role'), t('auto.sync.colState', 'State'), t('auto.sync.colText', 'Designated text')], rows, ''),
        el('div', { class: 'row' }, incl.el, human.el,
          btn(t('auto.sync.typeText', 'Type designated text'), () => guarded(async () => { await api('POST', '/sync/type', { includeMaster: incl.input.checked, humanize: human.input.checked }); msg(t('auto.sync.typed', 'Typed')); }), 'primary')),
        field(t('auto.sync.broadcast', 'Broadcast'), bc),
        el('div', { class: 'row' }, btn(t('auto.sync.send', 'Send to followers'), () => guarded(async () => { if (!bc.value) return; await api('POST', '/sync/broadcast', { text: bc.value }); bc.value = ''; msg(t('auto.sync.sent', 'Sent')); }), 'primary')));
    }

    const start = btn(t('auto.sync.start', 'Start synchronizer'), async () => {
      err.textContent = '';
      const m = master.ids()[0];
      const f = followers.ids().filter((x) => x !== m);
      if (!m) { err.textContent = t('auto.sync.errMaster', 'Pick a master profile.'); return; }
      if (!f.length) { err.textContent = t('auto.sync.errFollowers', 'Pick at least one follower (different from the master).'); return; }
      try { await api('POST', '/sync/start', { master: m, followers: f }); msg(t('auto.sync.started', 'Synchronizer started')); await refreshStatus(); } catch (e) { err.textContent = errText(e); }
    }, 'primary');
    setupHost.append(section(t('auto.sync.secStart', 'Start a session'),
      el('p', { class: 'hint', text: t('auto.sync.startHint', 'Everything you click, type and scroll in the master window is repeated in the followers. All chosen profiles must be running.') }),
      el('div', { class: 'cols' }, el('div', null, el('h3', { text: t('auto.sync.master', 'Master') }), master.el), el('div', null, el('h3', { text: t('auto.sync.followers', 'Followers') }), followers.el)),
      err, el('div', { class: 'row' }, start)));

    // ---- tiling ----
    const sw = el('input', { type: 'number', min: '100', max: '20000', value: String(window.screen.availWidth || 1920) });
    const sh = el('input', { type: 'number', min: '100', max: '20000', value: String(window.screen.availHeight || 1080) });
    const sx = el('input', { type: 'number', value: '0' });
    const sy = el('input', { type: 'number', value: '0' });
    const mode = el('select', { 'aria-label': t('auto.sync.layout', 'Layout') }, el('option', { value: 'grid', text: t('auto.sync.modeGrid', 'Grid (side by side)') }), el('option', { value: 'overlap', text: t('auto.sync.modeOverlap', 'Overlap (cascade)') }));
    const tilePick = profilePicker({ runningOnly: true, label: t('auto.sync.windowsToArrange', 'Windows to arrange') });
    const tileOut = el('p', { class: 'hint', role: 'status' });
    tileHost.append(section(t('auto.sync.secLayout', 'Window layout'),
      el('p', { class: 'hint', text: t('auto.sync.layoutHint', 'Arrange the windows of running profiles on your screen.') }),
      el('div', { class: 'row' }, field(t('auto.sync.screenW', 'Screen width'), sw), field(t('auto.sync.screenH', 'Screen height'), sh), field(t('auto.sync.offX', 'Left offset'), sx), field(t('auto.sync.offY', 'Top offset'), sy), field(t('auto.sync.mode', 'Mode'), mode)),
      tilePick.el,
      el('div', { class: 'row' },
        btn(t('auto.sync.useSync', 'Use sync windows'), () => { tilePick.setIds(last.running ? last.members.map((m) => m.id) : []); }, 'secondary'),
        btn(t('auto.sync.apply', 'Apply layout'), () => guarded(async () => {
          const ids = tilePick.ids();
          if (!ids.length) { tileOut.textContent = t('auto.sync.errWindow', 'Pick at least one window.'); return; }
          const r = await api('POST', '/layout/tile', { profileIds: ids, screen: { width: Number(sw.value), height: Number(sh.value), x: Number(sx.value) || 0, y: Number(sy.value) || 0 }, mode: mode.value });
          tileOut.textContent = tn('auto.sync.arranged', r.rects.length, { one: 'Arranged {applied} of {n} window.', other: 'Arranged {applied} of {n} windows.' }, { applied: r.applied });
        }), 'primary')), tileOut));

    host.append(setupHost, section(t('auto.sync.secSession', 'Session'), statusHost), tileHost);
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
