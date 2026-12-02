// Clipboard with auto-clear: a copied secret is overwritten with an empty string after CLEAR_MS when the browser permits it.
// The visible status line says what will happen ("cleared in 30 s") and what did ("clipboard cleared" / "could not clear it").
import { t } from '../../core/i18n.js';

export const CLEAR_MS = 30000;
let pending = null; // { timer, tick, text }

function cancel() {
  if (!pending) return;
  clearTimeout(pending.timer); clearInterval(pending.tick); pending = null;
}

async function clearIfOurs(text, setStatus) {
  try {
    // When reading is permitted only clear what WE put there (the user may have copied something else meanwhile).
    const cur = await navigator.clipboard.readText();
    if (cur !== text) { setStatus(t('accounts.clip.changed', 'Clipboard left as is (you copied something else).')); return; }
  } catch { /* reading not permitted: overwrite anyway */ }
  try { await navigator.clipboard.writeText(''); setStatus(t('accounts.clip.cleared', 'Clipboard cleared.')); }
  catch { setStatus(t('accounts.clip.clearFailed', 'The browser did not allow clearing the clipboard automatically - copy something else to replace it.')); }
}

/** Copies `text`; setStatus(message) receives the live countdown text. Returns true when the copy itself worked. */
export async function copySecret(text, what, setStatus) {
  cancel();
  try { await navigator.clipboard.writeText(text); }
  catch { setStatus(t('accounts.clip.failed', 'Could not copy: the browser blocked clipboard access.')); return false; }
  const until = Date.now() + CLEAR_MS;
  const say = () => setStatus(t('accounts.clip.copied', '{what} copied - clipboard is cleared in {s} s.', { what, s: Math.max(0, Math.ceil((until - Date.now()) / 1000)) }));
  say();
  const tick = setInterval(say, 1000);
  const timer = setTimeout(() => { clearInterval(tick); pending = null; void clearIfOurs(text, setStatus); }, CLEAR_MS);
  pending = { timer, tick, text };
  return true;
}

/** Copies non-secret text without scheduling a clear. */
export async function copyPlain(text, setStatus, what) {
  try { await navigator.clipboard.writeText(text); setStatus(t('accounts.clip.copiedPlain', '{what} copied.', { what })); return true; }
  catch { setStatus(t('accounts.clip.failed', 'Could not copy: the browser blocked clipboard access.')); return false; }
}
