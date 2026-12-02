// Store security (KDF upgrade) dialog.
import { $, say } from '../core/dom.js';
import { api } from '../core/api.js';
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
    const kdf = typeof st.kdf === 'string' ? st.kdf : 'unknown';
    $('sc-kdf').textContent = kdf;
    const scrypt = kdf === 'scrypt';
    $('sc-form').hidden = !scrypt;
    $('sc-hint').textContent = scrypt
      ? 'Your store key is derived with scrypt. Argon2id is stronger against GPU cracking. The upgrade re-wraps the store key with your master password and keeps a store.db.scrypt-backup next to the database. It can take a few seconds.'
      : kdf === 'argon2id' ? 'Already using Argon2id. Nothing to do.' : '';
  } catch (e) { say('sc-msg', e.message, true); }
}
async function upgradeKdf(ev) {
  ev.preventDefault();
  try {
    const pw = $('sc-pw').value;
    if (!pw) throw new Error('Enter the master password');
    if (!confirm('Upgrade the store key derivation to Argon2id?\n\nA backup (store.db.scrypt-backup) is kept, but you will need the same master password afterwards. Continue?')) return;
    say('sc-msg', 'Upgrading...');
    const r = await api('POST', '/store/upgrade-kdf', { password: pw });
    $('sc-pw').value = '';
    say('sc-msg', r.upgraded ? 'Upgraded to ' + r.kdf + (r.backup ? '. Backup kept as ' + r.backup + '.' : '.') : 'Already ' + r.kdf + '.');
    await renderSecurity();
  } catch (e) { say('sc-msg', e.message, true); }
}

function init() {
  $('sc-form').addEventListener('submit', upgradeKdf);
  $('sc-close').addEventListener('click', () => { $('sc-pw').value = ''; $('dlg-security').close(); });
}

registerDialog({ id: 'security', open: openSecurity, init });
registerSidebarItem({ id: 'security', domId: 'btn-security', label: 'Security', icon: 'shield', order: 50, section: 'tools', dialog: 'security' });
