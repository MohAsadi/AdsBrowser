// Add / edit one platform account. Secrets are never pre-filled (the server only has masked values): an empty secret field on edit
// means "unchanged"; the "Remove" checkboxes clear a stored secret. The password / secret fields are type=password with a
// Show/Hide button that asks for confirmation first, and the whole form is wiped from the DOM when the dialog closes.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { enc, parseTags } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { askConfirm } from '../../core/ask.js';
import { t } from '../../core/i18n.js';

let handle = null;
let ctxNow = null;

function secretField(label, placeholder) {
  const input = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: placeholder || '' });
  const show = el('button', { type: 'button', class: 'ghost', text: t('accounts.show', 'Show') });
  show.addEventListener('click', async () => {
    if (input.type === 'text') { input.type = 'password'; show.textContent = t('accounts.show', 'Show'); return; }
    const ok = await askConfirm(t('accounts.showTitle', 'Show on screen?'), t('accounts.showText', 'Anyone looking at your screen could read it. Show what you typed?'), t('accounts.show', 'Show'));
    if (ok) { input.type = 'text'; show.textContent = t('accounts.hide', 'Hide'); }
  });
  return { input, row: el('label', null, label, el('span', { class: 'acct-secretrow' }, input, show)) };
}

function build(body, h, arg) {
  ctxNow = arg;
  const { profileId, account: a, presets, onSaved } = arg;
  const edit = !!a;
  h.dialog.querySelector('h2').textContent = edit ? t('accounts.editTitle', 'Edit account') : t('accounts.addTitle', 'Add account');
  const err = el('p', { class: 'err', role: 'alert' });

  const dl = el('datalist', { id: 'acct-platforms' }, ...presets.map((p) => el('option', { value: p.label })));
  const platform = el('input', { type: 'text', maxlength: '100', list: 'acct-platforms', required: '', value: edit ? a.platform : '' });
  const loginUrl = el('input', { type: 'text', maxlength: '2048', inputmode: 'url', placeholder: t('accounts.loginUrlPh', 'sign-in page address'), value: edit && a.loginUrl ? a.loginUrl : '' });
  platform.addEventListener('change', () => {
    const p = presets.find((x) => x.label.toLowerCase() === platform.value.trim().toLowerCase());
    if (p && !loginUrl.value.trim()) loginUrl.value = p.loginUrl;
  });
  const username = el('input', { type: 'text', maxlength: '320', autocomplete: 'off', required: '', value: edit ? a.username : '' });
  const pw = secretField(t('accounts.password', 'Password'), edit && a.hasPassword ? t('accounts.unchanged', 'unchanged - type to replace') : '');
  const totp = secretField(t('accounts.totpLabel', 'Authenticator secret (base32) or otpauth link'), edit && a.hasTotp ? t('accounts.unchanged', 'unchanged - type to replace') : '');
  const notes = el('textarea', { rows: '3', maxlength: '5000', placeholder: edit && a.hasNotes ? t('accounts.unchanged', 'unchanged - type to replace') : t('accounts.notesPh', 'Recovery codes, security answers...') });
  const tags = el('input', { type: 'text', maxlength: '300', placeholder: t('accounts.tagsPh', 'tag1, tag2'), value: edit ? (a.tags || []).join(', ') : '' });
  const sel = (k, ph) => el('input', { type: 'text', maxlength: '500', placeholder: ph, value: edit && a.selectors && a.selectors[k] ? a.selectors[k] : '' });
  const sUser = sel('username', t('accounts.selUserPh', 'default: email / username field')), sPass = sel('password', t('accounts.selPassPh', 'default: input[type=password]'));
  const sTotp = sel('totp', t('accounts.selTotpPh', 'code field (optional)')), sSubmit = sel('submit', t('accounts.selSubmitPh', 'only clicked if you set it'));
  const clearPw = el('input', { type: 'checkbox' }), clearTotp = el('input', { type: 'checkbox' }), clearNotes = el('input', { type: 'checkbox' });
  const rm = (box, text) => el('label', { class: 'inline' }, box, text);

  const save = el('button', { type: 'submit', class: 'primary', text: edit ? t('accounts.save', 'Save') : t('accounts.add', 'Add') });
  const form = el('form', { method: 'dialog', autocomplete: 'off', class: 'acct-form' },
    el('label', null, t('accounts.platform', 'Platform / site'), platform), dl,
    el('label', null, t('accounts.loginUrl', 'Login page'), loginUrl),
    el('label', null, t('accounts.username', 'Login / email'), username),
    pw.row, edit && a.hasPassword ? rm(clearPw, t('accounts.removePw', 'Remove the stored password')) : null,
    totp.row, edit && a.hasTotp ? rm(clearTotp, t('accounts.removeTotp', 'Remove the authenticator secret')) : null,
    el('label', null, t('accounts.notes', 'Recovery notes (stored encrypted, treated as a secret)'), notes), edit && a.hasNotes ? rm(clearNotes, t('accounts.removeNotes', 'Remove the stored notes')) : null,
    el('label', null, t('accounts.tags', 'Tags'), tags),
    el('details', null, el('summary', { text: t('accounts.selectors', 'Form selectors (advanced)') }),
      el('p', { class: 'hint', text: t('accounts.selectorsHint', 'CSS selectors the "Open login page & fill" helper uses. Leave empty for the defaults. Two-page logins: set the submit selector, then the code field.') }),
      el('label', null, t('accounts.selUser', 'Username field'), sUser), el('label', null, t('accounts.selPass', 'Password field'), sPass),
      el('label', null, t('accounts.selTotp', 'Authenticator code field'), sTotp), el('label', null, t('accounts.selSubmit', 'Submit button'), sSubmit)),
    err, el('div', { class: 'actions' }, save));
  body.replaceChildren(form);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.textContent = '';
    const o = {};
    const put = (k, v) => { o[k] = v; };
    if (!edit || platform.value.trim() !== a.platform) put('platform', platform.value.trim());
    if (!edit || (a.loginUrl || '') !== loginUrl.value.trim()) put('loginUrl', loginUrl.value.trim() || null);
    if (!edit || username.value !== a.username) put('username', username.value);
    if (pw.input.value) put('password', pw.input.value); else if (clearPw.checked) put('password', null);
    if (totp.input.value.trim()) put('totp', totp.input.value.trim()); else if (clearTotp.checked) put('totp', null);
    if (notes.value) put('notes', notes.value); else if (clearNotes.checked) put('notes', null);
    const tg = parseTags(tags.value);
    if (!edit || JSON.stringify(tg) !== JSON.stringify(a.tags || [])) put('tags', tg);
    const selectors = {};
    for (const [k, i] of [['username', sUser], ['password', sPass], ['totp', sTotp], ['submit', sSubmit]]) selectors[k] = i.value.trim() || null;
    if (!edit || JSON.stringify(Object.fromEntries(Object.entries(selectors).filter(([, v]) => v))) !== JSON.stringify(a.selectors || {})) put('selectors', selectors);
    save.disabled = true;
    try {
      if (edit) await api('PATCH', `/profiles/${enc(profileId)}/accounts/${enc(a.id)}`, o);
      else await api('POST', `/profiles/${enc(profileId)}/accounts`, o);
      toast('ok', edit ? t('accounts.saved', 'Account saved') : t('accounts.added', 'Account added'));
      h.close();
      if (onSaved) await onSaved();
    } catch (e) { err.textContent = e.message; }
    finally { save.disabled = false; }
  });
  platform.focus();
}

/** arg: { profileId, account?, presets, onSaved() } */
export function openAccountForm(arg) {
  if (!handle) {
    handle = createDialog({ id: 'dlg-account-form', title: t('accounts.addTitle', 'Add account'), onOpen: (body, h, a) => build(body, h, a), onClose: () => { if (handle) handle.body.replaceChildren(); ctxNow = null; } });
  }
  return handle.open(arg);
}
