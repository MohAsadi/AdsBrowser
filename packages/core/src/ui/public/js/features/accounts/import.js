// Bulk import: one account per line "platform|login|password|totpSecret|loginUrl". "Check" is a dry run; per-line problems are listed by line
// number with a fixed reason (the server never echoes a line back, and neither does this dialog). The textarea is wiped when the dialog closes.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { t } from '../../core/i18n.js';

let handle = null;

function build(body, h, arg) {
  const { profileId, onDone } = arg;
  h.dialog.querySelector('h2').textContent = t('accounts.importTitle', 'Import accounts');
  const text = el('textarea', { rows: '9', spellcheck: 'false', autocomplete: 'off', placeholder: 'GitHub|octocat|my-password|JBSWY3DPEHPK3PXP' }); // i18n-ok example
  const out = el('div', { class: 'acct-import-out', role: 'status' });
  const check = el('button', { type: 'button', text: t('accounts.importCheck', 'Check') });
  const go = el('button', { type: 'button', class: 'primary', text: t('accounts.importGo', 'Import') });
  body.replaceChildren(
    el('p', { class: 'hint', text: t('accounts.importHint', 'One account per line: platform|login|password|totpSecret|loginUrl. The last two columns are optional; the secret may be a base32 key or an otpauth link. A password may not contain "|". Lines starting with # are ignored.') }),
    text, out, el('div', { class: 'actions' }, check, go));

  async function run(dry) {
    out.replaceChildren();
    if (!text.value.trim()) { out.append(el('p', { class: 'err', text: t('accounts.importEmpty', 'Paste at least one line.') })); return; }
    check.disabled = go.disabled = true;
    try {
      const r = await api('POST', `/profiles/${enc(profileId)}/accounts/import`, { text: text.value, dryRun: dry });
      out.append(el('p', { class: r.errors.length ? 'hint' : 'ok', text: dry
        ? t('accounts.importChecked', '{valid} of {lines} line(s) are valid.', { valid: r.valid, lines: r.lines })
        : t('accounts.importDone', '{n} account(s) imported.', { n: r.added }) }));
      if (r.errors.length) out.append(el('ul', { class: 'acct-errors' }, ...r.errors.map((e) => el('li', { class: 'err', text: t('accounts.importLine', 'Line {line}: {reason}', { line: e.line, reason: e.reason }) }))));
      if (!dry && r.added) { toast('ok', t('accounts.importDone', '{n} account(s) imported.', { n: r.added })); if (onDone) await onDone(); if (!r.errors.length) h.close(); }
    } catch (e) { out.append(el('p', { class: 'err', text: e.message })); }
    finally { check.disabled = go.disabled = false; }
  }
  check.addEventListener('click', () => run(true));
  go.addEventListener('click', () => run(false));
  text.focus();
}

/** arg: { profileId, onDone() } */
export function openImport(arg) {
  if (!handle) handle = createDialog({ id: 'dlg-account-import', title: t('accounts.importTitle', 'Import accounts'), wide: true, onOpen: (body, h, a) => build(body, h, a), onClose: () => { if (handle) handle.body.replaceChildren(); } });
  return handle.open(arg);
}
