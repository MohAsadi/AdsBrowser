// Toasts and the screen-reader status line. All text goes through textContent.
import { t } from './i18n.js';
import { $, el } from './dom.js';

// ---------- toasts ----------
export function toast(kind, title, text, ms) {
  const box = $('toasts');
  const x = el('button', { type: 'button', class: 'x', 'aria-label': t('core.toast.dismiss', 'Dismiss'), text: '×' });
  const node = el('div', { class: 'toast ' + kind, role: kind === 'err' ? 'alert' : 'status' },
    el('div', { class: 'tbody' }, el('div', { class: 'ttitle', text: title }), text ? el('div', { class: 'ttext', text }) : null), x);
  const kill = () => node.remove();
  x.addEventListener('click', kill);
  box.append(node);
  while (box.children.length > 5) box.firstElementChild.remove();
  setTimeout(kill, ms || (kind === 'ok' ? 4000 : 14000));
}
export function msg(text, isErr) {
  $('msg').textContent = text || '';
  $('msg').className = 'sr-only' + (isErr ? ' err' : '');
  if (text) toast(isErr ? 'err' : 'ok', text);
}
