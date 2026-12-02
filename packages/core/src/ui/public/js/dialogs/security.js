// Store security (KDF upgrade) dialog.
import { $, say } from '../core/dom.js';
import { api } from '../core/api.js';
import { t } from '../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- security / store ----------
async function openSecurity() {
  say('sc-msg', ''); $('sc-pw').value = '';
  $('sc-kdf').textContent = '...'; $('sc-form').hidden = true;
  $('dlg-security').showModal();
  await renderSecurity();
}
async function renderSecurity() {
  try {
    const st = await api('GET', '/status');
    const kdf = typeof st.kdf === 'string' ? st.kdf : t('dlg.security.unknown', 'unknown');
    $('sc-kdf').textContent = kdf;
    const scrypt = kdf === 'scrypt';
    $('sc-form').hidden = !scrypt;
    $('sc-hint').textContent = scrypt
      ? t('dlg.security.hint-scrypt', 'Your store key is derived with scrypt. Argon2id is stronger against GPU cracking. The upgrade re-wraps the store key with your master password and keeps a store.db.scrypt-backup next to the database. It can take a few seconds.')
      : kdf === 'argon2id' ? t('dlg.security.hint-argon', 'Already using Argon2id. Nothing to do.') : '';
  } catch (e) { say('sc-msg', e.message, true); }
}
async function upgradeKdf(ev) {
  ev.preventDefault();
  try {
    const pw = $('sc-pw').value;
    if (!pw) throw new Error(t('dlg.security.err-pw', 'Enter the master password'));
    if (!confirm(t('dlg.security.confirm', 'Upgrade the store key derivation to Argon2id?\n\nA backup (store.db.scrypt-backup) is kept, but you will need the same master password afterwards. Continue?'))) return;
    say('sc-msg', t('dlg.security.upgrading', 'Upgrading...'));
    const r = await api('POST', '/store/upgrade-kdf', { password: pw });
    $('sc-pw').value = '';
    say('sc-msg', r.upgraded
      ? (r.backup ? t('dlg.security.upgraded-backup', 'Upgraded to {kdf}. Backup kept as {backup}.', { kdf: r.kdf, backup: r.backup }) : t('dlg.security.upgraded', 'Upgraded to {kdf}.', { kdf: r.kdf }))
      : t('dlg.security.already', 'Already {kdf}.', { kdf: r.kdf }));
    await renderSecurity();
  } catch (e) { say('sc-msg', e.message, true); }
}

function init() {
  $('sc-form').addEventListener('submit', upgradeKdf);
  $('sc-close').addEventListener('click', () => { $('sc-pw').value = ''; $('dlg-security').close(); });
}

registerDialog({ id: 'security', open: openSecurity, init });
registerSidebarItem({ id: 'security', domId: 'btn-security', label: () => t('dlg.security.nav', 'Security'), icon: 'shield', order: 50, section: 'tools', dialog: 'security' });
