// Small promise-based dialogs (Electron has no window.prompt): askText / askChoice / askConfirm.
import { t } from './i18n.js';
import { el } from './dom.js';
import { watchDialog } from './dialog.js';

function shell(title, fields, okText, danger, wide) {
  return new Promise((resolve) => {
    const err = el('p', { class: 'err', role: 'alert' });
    const ok = el('button', { type: 'submit', class: danger ? 'danger-solid' : 'primary', text: okText || t('core.ask.ok', 'OK') });
    const cancel = el('button', { type: 'button', text: t('core.ask.cancel', 'Cancel') });
    const form = el('form', { method: 'dialog', autocomplete: 'off' }, el('h2', { text: title }), ...fields.nodes, err, el('div', { class: 'actions' }, cancel, ok));
    const d = el('dialog', { class: 'ask' + (wide ? ' wide' : ''), 'aria-label': title }, form);
    watchDialog(d);
    document.body.append(d);
    let done = false;
    const finish = (v) => { if (done) return; done = true; d.close(); d.remove(); resolve(v); };
    cancel.addEventListener('click', () => finish(null));
    d.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const r = fields.read();
      if (r && r.error) { err.textContent = r.error; return; }
      finish(r);
    });
    d.showModal();
    if (fields.focus) fields.focus.focus();
  });
}
/** Resolves the trimmed string, or null when cancelled. opts: {label, value, placeholder, okText, allowEmpty, type, maxLength, hint}. */
export function askText(title, opts = {}) {
  const input = el('input', { type: opts.type || 'text', maxlength: String(opts.maxLength || 200), value: opts.value || '', ...(opts.placeholder ? { placeholder: opts.placeholder } : {}) });
  return shell(title, {
    nodes: [el('label', null, opts.label || '', input), opts.hint ? el('p', { class: 'hint', text: opts.hint }) : null].filter(Boolean), focus: input,
    read: () => { const v = input.value.trim(); return !v && !opts.allowEmpty ? { error: t('core.ask.enterValue', 'Enter a value.') } : v; },
  }, opts.okText, false);
}
/** options: [{value,label}]. Resolves the chosen value or null. */
export function askChoice(title, options, opts = {}) {
  const sel = el('select', null, ...options.map((o) => el('option', { value: o.value, text: o.label })));
  if (opts.value !== undefined) sel.value = opts.value;
  return shell(title, { nodes: [el('label', null, opts.label || '', sel), opts.hint ? el('p', { class: 'hint', text: opts.hint }) : null].filter(Boolean), focus: sel, read: () => sel.value }, opts.okText, false);
}
export async function askConfirm(title, text, okText, danger) {
  const r = await shell(title, { nodes: [el('p', { text })], read: () => true }, okText || t('core.ask.ok', 'OK'), danger);
  return r === true;
}

/** Generic form dialog: fields = {nodes, read(), focus?}; read() returns the value (or {error}). Resolves it, or null when cancelled. */
export function formDialog(title, fields, opts = {}) { return shell(title, fields, opts.okText, opts.danger, opts.wide); }
