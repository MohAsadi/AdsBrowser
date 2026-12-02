// Profile password dialog. openDialog("password", { mode: "start"|"set"|"change", p }).
import { $ } from '../core/dom.js';
import { enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { msg } from '../core/toast.js';
import { load } from '../core/data.js';
import { launch } from '../core/profile-actions.js';
import { t } from '../core/i18n.js';
import { registerDialog } from '../registry.js';

// ---------- profile password ----------
function openPw(mode, p) {
  state.pw = { mode, p };
  $('pw-name').textContent = p.name;
  $('pw-title').textContent = mode === 'start' ? t('dlg.password.title-start', 'Password required') : mode === 'set' ? t('dlg.password.title-set', 'Set profile password') : t('html.pw.title', 'Profile password');
  $('pw-old-label').textContent = mode === 'start' ? t('html.pw.title', 'Profile password') : t('dlg.password.current', 'Current password');
  $('pw-old-wrap').hidden = mode === 'set';
  $('pw-new-wrap').hidden = mode === 'start';
  $('pw-old').value = ''; $('pw-new').value = ''; $('pw-err').textContent = '';
  $('dlg-pw').showModal();
  (mode === 'set' ? $('pw-new') : $('pw-old')).focus();
}
function closePw() { $('pw-old').value = ''; $('pw-new').value = ''; state.pw = null; $('dlg-pw').close(); }
async function submitPw(ev) {
  ev.preventDefault();
  const { mode, p } = state.pw;
  const oldPw = $('pw-old').value, newPw = $('pw-new').value;
  try {
    if (mode === 'start') {
      closePw();
      try { await launch(p, oldPw); }
      catch (e) { openPw('start', p); $('pw-err').textContent = e.message; }
      return;
    }
    if (mode === 'change' && !newPw) {
      if (!confirm(t('dlg.password.confirm-remove', 'Remove the password from this profile?'))) return;
      await api('POST', `/profiles/${enc(p.id)}/password`, { remove: true, oldPassword: oldPw });
      closePw(); await load(); msg(t('dlg.password.removed', 'Password removed')); return;
    }
    await api('POST', `/profiles/${enc(p.id)}/password`, { newPassword: newPw, ...(mode === 'change' ? { oldPassword: oldPw } : {}) });
    closePw(); await load(); msg(t('dlg.password.set', 'Password set'));
  } catch (e) { $('pw-err').textContent = e.message; }
}

function init() {
  $('pw-form').addEventListener('submit', submitPw);
  $('pw-cancel').addEventListener('click', closePw);
}

registerDialog({ id: 'password', open: ({ mode, p }) => openPw(mode, p), init });
