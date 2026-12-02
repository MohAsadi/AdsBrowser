// Access to the Electron shell bridge (window.abxDesktop, exposed by packages/desktop/src/preload-main.cjs). In a normal browser it is absent.
import { el } from '../../core/dom.js';
import { t } from '../../core/i18n.js';

/** The bridge, or null outside the desktop app. */
export function bridge() {
  const b = typeof window !== 'undefined' ? window.abxDesktop : null;
  return b && b.isDesktop === true ? b : null;
}

/** Calls a bridge method; the shell answers {ok:true,data} | {ok:false,code,message}. Throws Error(message) with .code on failure. */
export async function call(name, arg) {
  const b = bridge();
  if (!b || typeof b[name] !== 'function') throw Object.assign(new Error(t('desk.notAvailable', 'Not available outside the AdsBrowser desktop app.')), { code: 'no_bridge' });
  const r = await b[name](arg);
  if (!r || r.ok !== true) throw Object.assign(new Error((r && r.message) || t('desk.failed', 'Failed')), { code: (r && r.code) || 'error' });
  return r.data;
}

/** Clipboard write with a fallback for shells that deny the async Clipboard API. Resolves true on success. */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back */ }
  const ta = el('textarea', { class: 'sr-only', 'aria-hidden': 'true', tabindex: '-1', readonly: '' });
  ta.value = text;
  (document.querySelector('dialog[open]') || document.body).append(ta); // inside an open modal, the rest of the page is inert
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.value = '';
  ta.remove();
  return ok;
}
