// Settings dialog + proxy IP rotation.
import { $, el, btn, say, guard, showTable } from '../core/dom.js';
import { splitHostPort, enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { nameOf, quietProfiles } from '../core/data.js';
import { registerDialog, registerSidebarItem, settingsPanelList } from '../registry.js';

// ---------- settings + proxy rotation ----------
async function openSettings() {
  say('se-msg', '');
  $('dlg-settings').showModal();
  await loadSettings();
  await quietProfiles();
  $('rot-profile').replaceChildren(...state.profiles.map((p) => el('option', { value: p.id, text: p.name })));
  await renderRotations();
  for (const pn of settingsPanelList()) if (pn.onOpen) await pn.onOpen();
}
async function loadSettings() {
  try {
    const s = await api('GET', '/settings');
    state.settings = s;
    $('se-onebyone').checked = s.oneByOne === true;
    $('se-trash').value = String(s.trashRetentionDays);
    $('se-private').textContent = s.allowPrivateChangeIp
      ? 'Change-IP URLs may target private/LAN addresses (enabled by the operator at startup).'
      : 'Change-IP URLs may not target private, loopback or internal addresses (set ABX_ALLOW_PRIVATE_CHANGE_IP=1 at startup to change; not possible from here).';
  } catch (e) { say('se-msg', e.message, true); }
}
async function saveSettings(ev) {
  ev.preventDefault();
  try {
    const days = Number($('se-trash').value);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error('Days must be a whole number from 0 to 3650');
    const cur = state.settings ? state.settings.trashRetentionDays : 0;
    if (days > 0 && (cur === 0 || days < cur) && !confirm(`Trashed profiles older than ${days} day(s) will be PERMANENTLY deleted (including their data) within the hour. Continue?`)) return;
    state.settings = await api('PATCH', '/settings', { oneByOne: $('se-onebyone').checked, trashRetentionDays: days });
    for (const pn of settingsPanelList()) if (pn.onSave) await pn.onSave();
    say('se-msg', 'Settings saved.');
  } catch (e) { say('se-msg', e.message, true); }
}
function rotTarget(r) { return r.profileId ? 'Profile: ' + nameOf(r.profileId) : 'Proxy: ' + r.proxy.host + ':' + r.proxy.port; }
async function renderRotations() {
  try {
    const { rotations } = await api('GET', '/rotations');
    showTable('rot-list', ['Target', 'URL', 'Every', 'Next', 'Last result', 'Actions'], rotations.map((r) => [
      rotTarget(r), r.changeIpUrl, r.intervalSec ? r.intervalSec + ' s' : 'manual', r.nextRotationAt ? new Date(r.nextRotationAt).toLocaleString() : '',
      r.lastResult ? (r.lastResult.ok ? 'ok (HTTP ' + r.lastResult.status + ')' : 'failed: ' + (r.lastResult.error || '')) + ' at ' + new Date(r.lastResult.at).toLocaleTimeString() : '',
      el('div', { class: 'rowactions' },
        btn('Change IP now', guard('se-msg', async () => {
          say('se-msg', 'Calling...');
          const d = await api('POST', '/proxies/change-ip', { rotationId: r.id });
          say('se-msg', 'Change-IP request succeeded (HTTP ' + d.status + ').'); await renderRotations();
        })),
        btn('Remove', guard('se-msg', async () => {
          if (!confirm('Remove this rotation?')) return;
          await api('DELETE', '/rotations/' + enc(r.id)); say('se-msg', 'Removed.'); await renderRotations();
        }), 'danger')),
    ]), 'No rotations configured.');
  } catch (e) { $('rot-list').replaceChildren(); say('se-msg', e.message, true); }
}
async function addRotation(ev) {
  ev.preventDefault();
  try {
    const body = { changeIpUrl: $('rot-url').value.trim() };
    if ($('rot-kind').value === 'profile') {
      if (!$('rot-profile').value) throw new Error('Choose a profile');
      body.profileId = $('rot-profile').value;
    } else {
      const [host, port] = splitHostPort($('rot-proxy').value.trim());
      if (!host || !/^\d{1,5}$/.test(port)) throw new Error('Proxy must be host:port');
      body.proxy = { host, port: Number(port) };
    }
    const iv = $('rot-interval').value.trim();
    if (iv) body.intervalSec = Number(iv);
    await api('POST', '/rotations', body);
    $('rot-url').value = ''; $('rot-interval').value = '';
    say('se-msg', 'Rotation added.');
    await renderRotations();
  } catch (e) { say('se-msg', e.message, true); }
}

function init() {
  // panels contributed by features (registerSettingsPanel) get their own fieldset
  for (const pn of settingsPanelList()) {
    const box = el('fieldset', { id: 'se-panel-' + pn.id }, el('legend', { text: pn.label }));
    $('se-panels').append(box);
    pn.build(box);
  }
  $('se-form').addEventListener('submit', saveSettings);
  $('se-close').addEventListener('click', () => { $('rot-url').value = ''; $('dlg-settings').close(); });
  $('rot-form').addEventListener('submit', addRotation);
  $('rot-kind').addEventListener('change', () => { const pr = $('rot-kind').value === 'profile'; $('rot-profile-wrap').hidden = !pr; $('rot-proxy-wrap').hidden = pr; });
}

registerDialog({ id: 'settings', open: openSettings, init });
registerSidebarItem({ id: 'settings', domId: 'btn-settings', label: 'Settings', icon: 'gear', order: 60, section: 'tools', dialog: 'settings' });
