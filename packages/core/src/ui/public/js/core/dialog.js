// Dialog helpers: secrets never linger in closed dialogs, plus a generic builder for dialogs created from JS.
import { $, el } from './dom.js';
import { t } from './i18n.js';

// ---------- secrets never linger in closed dialogs (also covers Esc / backdrop close) ----------
export function wipeDialog(d) {
  for (const f of d.querySelectorAll('textarea, input[type=password], #cdp-url, #rot-url, #cr-proxy')) f.value = '';
}
export function watchDialog(d) { d.addEventListener('close', () => wipeDialog(d)); }
for (const d of document.querySelectorAll('dialog')) watchDialog(d);

/** Copies an input/textarea value to the clipboard (falls back to select + execCommand when the Clipboard API is unavailable). */
export async function copyField(input) {
  try { await navigator.clipboard.writeText(input.value); }
  catch { input.select(); document.execCommand('copy'); }
}

/**
 * Builds a modal <dialog> from JS (for features that do not add markup to index.html).
 *   const dlg = createDialog({ id: 'dlg-foo', title: dialogTitle, wide: true, build(body, dlg) { body.append(...) } });
 *   dlg.open(); dlg.close();
 * The dialog gets a heading, a body, a Close button and the standard "wipe secrets on close" behaviour.
 * Content must be built with el()/textContent (never HTML strings).
 */
export function createDialog({ id, title, wide, build, onOpen, onClose }) {
  const existing = $(id);
  if (existing) throw new Error(`createDialog: id "${id}" already exists`); // i18n-ok: developer error
  const closeBtn = el('button', { type: 'button', text: t('core.dialog.close', 'Close') });
  const body = el('div', { class: 'dlg-body' });
  const dialog = el('dialog', { id, class: wide ? 'wide' : '', 'aria-labelledby': id + '-title' },
    el('h2', { id: id + '-title', text: title }), body, el('div', { class: 'actions' }, closeBtn));
  closeBtn.addEventListener('click', () => dialog.close());
  watchDialog(dialog);
  if (onClose) dialog.addEventListener('close', onClose);
  document.body.append(dialog);
  const handle = {
    dialog, body,
    async open(arg) { if (onOpen) await onOpen(body, handle, arg); dialog.showModal(); },
    close() { dialog.close(); },
  };
  if (build) build(body, handle);
  return handle;
}
