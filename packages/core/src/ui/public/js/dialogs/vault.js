// Data vault dialog.
import { $, el, btn, say, guard, showTable } from '../core/dom.js';
import { enc } from '../core/util.js';
import { api } from '../core/api.js';
import { nameOf, quietProfiles } from '../core/data.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- data vault ----------
function vaultLabel(p) { return p.enabled ? (p.explicit === null ? 'on (global)' : 'on') : (p.explicit === null ? 'off (global)' : 'off'); }
async function renderVault() {
  try {
    const d = await api('GET', '/vault/status');
    await quietProfiles();
    $('va-global').textContent = 'Global default: ' + (d.global ? 'on' : 'off');
    $('va-global-on').disabled = d.global === true;
    $('va-global-off').disabled = d.global === false;
    const att = $('va-attention');
    att.replaceChildren(...(d.needsAttention.length ? [
      el('p', { class: 'err', role: 'alert', text: 'Needs attention: these profiles have plaintext data that could not be re-sealed. It was kept, not deleted. Do not delete it by hand.' }),
      el('ul', { class: 'plain' }, ...d.needsAttention.map((n) => el('li', { class: 'err', text: nameOf(n.id) + ': ' + n.reason }))),
    ] : []));
    const setOne = (p, en) => guard('va-msg', async () => {
      await api('POST', `/profiles/${enc(p.id)}/vault`, { enabled: en });
      say('va-msg', `Vault ${en === null ? 'now follows the global default' : en ? 'enabled' : 'disabled'} for ${nameOf(p.id)}.`);
      await renderVault();
    });
    showTable('va-list', ['Profile', 'Vault', 'Sealed', 'State', 'Actions'], d.profiles.map((p) => [
      nameOf(p.id), vaultLabel(p), p.sealed ? Math.ceil(p.sealedBytes / 1024) + ' KB' : 'no', p.open ? 'in use' : 'idle',
      el('div', { class: 'rowactions' },
        btn('Enable', setOne(p, true)), btn('Disable', setOne(p, false)), btn('Follow global', setOne(p, null))),
    ]), 'No profiles.');
  } catch (e) { $('va-list').replaceChildren(); say('va-msg', e.message, true); }
}
async function vaultGlobal(en) {
  await api('POST', '/vault/status', { enabled: en });
  say('va-msg', 'Global default set to ' + (en ? 'on' : 'off') + '. It applies to profiles without their own setting, from their next start.');
  await renderVault();
}
async function openVault() { say('va-msg', ''); $('dlg-vault').showModal(); await renderVault(); }

function init() {
  $('va-global-on').addEventListener('click', guard('va-msg', () => vaultGlobal(true)));
  $('va-global-off').addEventListener('click', guard('va-msg', () => vaultGlobal(false)));
  $('va-close').addEventListener('click', () => $('dlg-vault').close());
}

registerDialog({ id: 'vault', open: openVault, init });
registerSidebarItem({ id: 'vault', domId: 'btn-vault', label: 'Vault', icon: 'lock', order: 30, section: 'tools', dialog: 'vault' });
