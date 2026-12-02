// Data vault dialog.
import { $, el, btn, say, guard, showTable } from '../core/dom.js';
import { enc } from '../core/util.js';
import { api } from '../core/api.js';
import { nameOf, quietProfiles } from '../core/data.js';
import { t, fmtBytes } from '../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- data vault ----------
function vaultLabel(p) {
  if (p.enabled) return p.explicit === null ? t('dlg.vault.on-global', 'on (global)') : t('dlg.vault.on', 'on');
  return p.explicit === null ? t('dlg.vault.off-global', 'off (global)') : t('dlg.vault.off', 'off');
}
async function renderVault() {
  try {
    const d = await api('GET', '/vault/status');
    await quietProfiles();
    $('va-global').textContent = d.global ? t('html.va.global-on', 'Global default: on') : t('html.va.global-off', 'Global default: off');
    $('va-global-on').disabled = d.global === true;
    $('va-global-off').disabled = d.global === false;
    const att = $('va-attention');
    att.replaceChildren(...(d.needsAttention.length ? [
      el('p', { class: 'err', role: 'alert', text: t('dlg.vault.attention', 'Needs attention: these profiles have plaintext data that could not be re-sealed. It was kept, not deleted. Do not delete it by hand.') }),
      el('ul', { class: 'plain' }, ...d.needsAttention.map((n) => el('li', { class: 'err', text: t('dlg.vault.attention-item', '{name}: {reason}', { name: nameOf(n.id), reason: n.reason }) }))),
    ] : []));
    const setOne = (p, en) => guard('va-msg', async () => {
      await api('POST', `/profiles/${enc(p.id)}/vault`, { enabled: en });
      const who = { name: nameOf(p.id) };
      say('va-msg', en === null ? t('dlg.vault.msg-follow', 'Vault now follows the global default for {name}.', who) : en ? t('dlg.vault.msg-enabled', 'Vault enabled for {name}.', who) : t('dlg.vault.msg-disabled', 'Vault disabled for {name}.', who));
      await renderVault();
    });
    showTable('va-list', [t('dlg.vault.col-profile', 'Profile'), t('dlg.vault.col-vault', 'Vault'), t('dlg.vault.col-sealed', 'Sealed'), t('dlg.vault.col-state', 'State'), t('dlg.vault.col-actions', 'Actions')], d.profiles.map((p) => [
      nameOf(p.id), vaultLabel(p), p.sealed ? fmtBytes(p.sealedBytes) : t('dlg.vault.no', 'no'), p.open ? t('dlg.vault.in-use', 'in use') : t('dlg.vault.idle', 'idle'),
      el('div', { class: 'rowactions' },
        btn(t('dlg.vault.enable', 'Enable'), setOne(p, true)), btn(t('dlg.vault.disable', 'Disable'), setOne(p, false)), btn(t('dlg.vault.follow', 'Follow global'), setOne(p, null))),
    ]), t('dlg.vault.none', 'No profiles.'));
  } catch (e) { $('va-list').replaceChildren(); say('va-msg', e.message, true); }
}
async function vaultGlobal(en) {
  await api('POST', '/vault/status', { enabled: en });
  say('va-msg', en ? t('dlg.vault.global-set-on', 'Global default set to on. It applies to profiles without their own setting, from their next start.') : t('dlg.vault.global-set-off', 'Global default set to off. It applies to profiles without their own setting, from their next start.'));
  await renderVault();
}
async function openVault() { say('va-msg', ''); $('dlg-vault').showModal(); await renderVault(); }

function init() {
  $('va-global-on').addEventListener('click', guard('va-msg', () => vaultGlobal(true)));
  $('va-global-off').addEventListener('click', guard('va-msg', () => vaultGlobal(false)));
  $('va-close').addEventListener('click', () => $('dlg-vault').close());
}

registerDialog({ id: 'vault', open: openVault, init });
registerSidebarItem({ id: 'vault', domId: 'btn-vault', label: () => t('dlg.vault.nav', 'Vault'), icon: 'lock', order: 30, section: 'tools', dialog: 'vault' });
