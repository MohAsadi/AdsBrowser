// Settings dialog + proxy IP rotation.
import { $, el, btn, say, guard, showTable } from '../core/dom.js';
import { splitHostPort, enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { nameOf, quietProfiles } from '../core/data.js';
import { t, fmtNumber, fmtDateTime, fmtTime } from '../core/i18n.js';
import { registerDialog, registerSidebarItem, settingsPanelList, labelOf } from '../registry.js';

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
      ? t('dlg.settings.private-on', 'Change-IP URLs may target private/LAN addresses (enabled by the operator at startup).')
      : t('dlg.settings.private-off', 'Change-IP URLs may not target private, loopback or internal addresses (set ABX_ALLOW_PRIVATE_CHANGE_IP=1 at startup to change; not possible from here).');
  } catch (e) { say('se-msg', e.message, true); }
}
async function saveSettings(ev) {
  ev.preventDefault();
  try {
    const days = Number($('se-trash').value);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error(t('dlg.settings.err-days', 'Days must be a whole number from 0 to 3650'));
    const cur = state.settings ? state.settings.trashRetentionDays : 0;
    if (days > 0 && (cur === 0 || days < cur) && !confirm(t('dlg.settings.confirm-trash', 'Trashed profiles older than {days} day(s) will be PERMANENTLY deleted (including their data) within the hour. Continue?', { days: fmtNumber(days) }))) return;
    state.settings = await api('PATCH', '/settings', { oneByOne: $('se-onebyone').checked, trashRetentionDays: days });
    for (const pn of settingsPanelList()) if (pn.onSave) await pn.onSave();
    say('se-msg', t('dlg.settings.saved', 'Settings saved.'));
  } catch (e) { say('se-msg', e.message, true); }
}
function rotTarget(r) {
  return r.profileId ? t('dlg.settings.target-profile', 'Profile: {name}', { name: nameOf(r.profileId) }) : t('dlg.settings.target-proxy', 'Proxy: {host}:{port}', { host: r.proxy.host, port: r.proxy.port });
}
function rotResult(l) {
  const v = { time: fmtTime(l.at), status: l.status, error: l.error || '' };
  return l.ok ? t('dlg.settings.result-ok', 'ok (HTTP {status}) at {time}', v) : t('dlg.settings.result-failed', 'failed: {error} at {time}', v);
}
async function renderRotations() {
  try {
    const { rotations } = await api('GET', '/rotations');
    showTable('rot-list', [t('dlg.settings.col-target', 'Target'), t('dlg.settings.col-url', 'URL'), t('dlg.settings.col-every', 'Every'), t('dlg.settings.col-next', 'Next'), t('dlg.settings.col-last', 'Last result'), t('dlg.settings.col-actions', 'Actions')], rotations.map((r) => [
      rotTarget(r), r.changeIpUrl, r.intervalSec ? t('dlg.settings.every-s', '{n} s', { n: fmtNumber(r.intervalSec) }) : t('dlg.settings.manual', 'manual'), r.nextRotationAt ? fmtDateTime(r.nextRotationAt) : '',
      r.lastResult ? rotResult(r.lastResult) : '',
      el('div', { class: 'rowactions' },
        btn(t('dlg.settings.change-now', 'Change IP now'), guard('se-msg', async () => {
          say('se-msg', t('dlg.settings.calling', 'Calling...'));
          const d = await api('POST', '/proxies/change-ip', { rotationId: r.id });
          say('se-msg', t('dlg.settings.change-ok', 'Change-IP request succeeded (HTTP {status}).', { status: d.status })); await renderRotations();
        })),
        btn(t('dlg.settings.remove', 'Remove'), guard('se-msg', async () => {
          if (!confirm(t('dlg.settings.confirm-remove', 'Remove this rotation?'))) return;
          await api('DELETE', '/rotations/' + enc(r.id)); say('se-msg', t('dlg.settings.removed', 'Removed.')); await renderRotations();
        }), 'danger')),
    ]), t('dlg.settings.none', 'No rotations configured.'));
  } catch (e) { $('rot-list').replaceChildren(); say('se-msg', e.message, true); }
}
async function addRotation(ev) {
  ev.preventDefault();
  try {
    const body = { changeIpUrl: $('rot-url').value.trim() };
    if ($('rot-kind').value === 'profile') {
      if (!$('rot-profile').value) throw new Error(t('dlg.settings.err-profile', 'Choose a profile'));
      body.profileId = $('rot-profile').value;
    } else {
      const [host, port] = splitHostPort($('rot-proxy').value.trim());
      if (!host || !/^\d{1,5}$/.test(port)) throw new Error(t('dlg.settings.err-proxy', 'Proxy must be host:port'));
      body.proxy = { host, port: Number(port) };
    }
    const iv = $('rot-interval').value.trim();
    if (iv) body.intervalSec = Number(iv);
    await api('POST', '/rotations', body);
    $('rot-url').value = ''; $('rot-interval').value = '';
    say('se-msg', t('dlg.settings.added', 'Rotation added.'));
    await renderRotations();
  } catch (e) { say('se-msg', e.message, true); }
}

function init() {
  // panels contributed by features (registerSettingsPanel) get their own fieldset
  for (const pn of settingsPanelList()) {
    const box = el('fieldset', { id: 'se-panel-' + pn.id }, el('legend', { text: labelOf(pn) }));
    $('se-panels').append(box);
    pn.build(box);
  }
  $('se-form').addEventListener('submit', saveSettings);
  $('se-close').addEventListener('click', () => { $('rot-url').value = ''; $('dlg-settings').close(); });
  $('rot-form').addEventListener('submit', addRotation);
  $('rot-kind').addEventListener('change', () => { const pr = $('rot-kind').value === 'profile'; $('rot-profile-wrap').hidden = !pr; $('rot-proxy-wrap').hidden = pr; });
}

registerDialog({ id: 'settings', open: openSettings, init });
registerSidebarItem({ id: 'settings', domId: 'btn-settings', label: () => t('dlg.settings.nav', 'Settings'), icon: 'gear', order: 60, section: 'tools', dialog: 'settings' });
