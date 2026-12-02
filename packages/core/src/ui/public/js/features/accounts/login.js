// "Open login page & fill": runs a tiny generated workflow on the RUNNING profile (open the login URL, wait for load, type the login and
// password like a person). It never submits on its own: a submit selector is clicked only if you enter one here (or saved it on the account).
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { createDialog } from '../../core/dialog.js';
import { t } from '../../core/i18n.js';

let handle = null;
const stepStatus = (s) => (s === 'ok' ? t('accounts.step.ok', 'ok') : s === 'error' ? t('accounts.step.error', 'error') : s === 'skipped' ? t('accounts.step.skipped', 'skipped') : s);

function build(body, h, arg) {
  const { profileId, account: a, onDone } = arg;
  h.dialog.querySelector('h2').textContent = t('accounts.loginTitle', 'Open login page & fill');
  const sSubmit = el('input', { type: 'text', maxlength: '500', value: (a.selectors && a.selectors.submit) || '', placeholder: t('accounts.loginSubmitPh', 'leave empty: nothing is submitted') });
  const sTotp = el('input', { type: 'text', maxlength: '500', value: (a.selectors && a.selectors.totp) || '', placeholder: t('accounts.loginTotpPh', 'code field (needs a submit selector for 2-page logins)') });
  const go = el('button', { type: 'button', class: 'primary', text: t('accounts.loginGo', 'Open & fill') });
  const out = el('div', { class: 'acct-login-out', role: 'status' });
  body.replaceChildren(
    el('p', { text: t('accounts.loginIntro', 'Opens {platform} in the running profile and types the login and password. The secrets go straight into the page; they are not shown here or saved in the run history.', { platform: a.platform }) }),
    el('p', { class: 'hint', text: t('accounts.loginNever', 'Nothing is submitted unless you enter a submit button selector below.') }),
    a.hasTotp ? el('label', null, t('accounts.loginTotp', 'Authenticator code field (optional)'), sTotp) : null,
    el('label', null, t('accounts.loginSubmit', 'Submit button selector (optional)'), sSubmit),
    out, el('div', { class: 'actions' }, go));
  go.addEventListener('click', async () => {
    out.replaceChildren();
    const o = {};
    if (sSubmit.value.trim()) o.submitSelector = sSubmit.value.trim();
    if (a.hasTotp && sTotp.value.trim()) o.totpSelector = sTotp.value.trim();
    go.disabled = true;
    out.append(el('p', { class: 'hint', text: t('accounts.loginRunning', 'Working... (typing like a person takes a few seconds)') }));
    try {
      const r = await api('POST', `/profiles/${enc(profileId)}/accounts/${enc(a.id)}/login`, o);
      out.replaceChildren(
        el('p', { class: r.ok ? 'ok' : 'err', text: r.ok
          ? (r.submitted ? t('accounts.loginDoneSubmitted', 'Filled and submitted.') : t('accounts.loginDone', 'Filled. Review the page and press the sign-in button yourself.'))
          : t('accounts.loginFailed', 'Failed: {error}', { error: r.error || r.status }) },
        ), el('ul', { class: 'acct-steps' }, ...r.steps.map((s) => el('li', { class: s.status === 'error' ? 'err' : '', text: `${s.type}: ${stepStatus(s.status)}${s.message ? ' - ' + s.message : ''}` }))));
      if (onDone) await onDone();
    } catch (e) { out.replaceChildren(el('p', { class: 'err', text: e.message })); }
    finally { go.disabled = false; }
  });
}

/** arg: { profileId, account, onDone() } */
export function openLogin(arg) {
  if (!handle) handle = createDialog({ id: 'dlg-account-login', title: t('accounts.loginTitle', 'Open login page & fill'), onOpen: (body, h, a) => build(body, h, a), onClose: () => { if (handle) handle.body.replaceChildren(); } });
  return handle.open(arg);
}
