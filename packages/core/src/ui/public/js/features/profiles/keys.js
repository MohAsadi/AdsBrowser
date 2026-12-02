// Keyboard shortcuts for the profile list: N new, / search, Enter launch/stop the focused (or only selected) profile,
// Delete trash selection, Ctrl+A select all visible, Esc clear selection, ? help. Ignored while typing or when a dialog is open.
import { $ } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { toast } from '../../core/toast.js';
import { t, tn } from '../../core/i18n.js';
import { emit } from '../../core/bus.js';
import { isRunning } from '../../core/data.js';
import { launch, stopProfile } from '../../core/profile-actions.js';
import { runChunked, bulkOp } from '../../core/bulk.js';
import { askConfirm } from '../../core/ask.js';
import { registerInit, openDialog } from '../../registry.js';

// A focused checkbox/radio/button is not "typing" (the row checkboxes keep focus after a click, and Delete / Ctrl+A must still work).
const typing = () => {
  const a = document.activeElement;
  if (!a) return false;
  if (a.isContentEditable || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') return true;
  return a.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'range', 'color'].includes(a.type);
};

function targetProfile() {
  const host = document.activeElement && document.activeElement.closest ? document.activeElement.closest('[data-id]') : null;
  const id = host ? host.dataset.id : state.selected.size === 1 ? [...state.selected][0] : null;
  return id ? state.profiles.find((p) => p.id === id) : null;
}
function onKey(ev) {
  if (ev.defaultPrevented || document.querySelector('dialog[open]') || state.view !== 'profiles' || !state.token) return;
  const plain = !ev.ctrlKey && !ev.metaKey && !ev.altKey;
  if (ev.key === '/' && plain && !typing()) { ev.preventDefault(); $('q').focus(); return; }
  if (typing()) return;
  if (ev.key === 'n' && plain) { ev.preventDefault(); openDialog('create'); return; }
  if ((ev.key === 'a' || ev.key === 'A') && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); $('sel-all').checked = true; $('sel-all').dispatchEvent(new Event('change')); return; }
  if (ev.key === 'Escape' && state.selected.size) { state.selected.clear(); emit('render'); return; }
  if (ev.key === '?' ) { toast('ok', t('prof.keys.title', 'Keyboard shortcuts'), t('prof.keys.help', 'N new profile · / search · Enter launch/stop the focused profile · Ctrl+A select all · Delete move selection to trash · Esc clear selection'), 12000); return; }
  if (ev.key === 'Enter' && plain && !(document.activeElement && document.activeElement.tagName === 'BUTTON')) {
    const p = targetProfile();
    if (p) { ev.preventDefault(); if (isRunning(p)) stopProfile(p); else launch(p); }
    return;
  }
  if (ev.key === 'Delete' && plain && state.selected.size) {
    ev.preventDefault();
    const ids = [...state.selected];
    askConfirm(t('prof.keys.trash', 'Move to trash'), t('prof.keys.trashConfirm', 'Move {count} to the trash? Running profiles are skipped.', { count: tn('prof.keys.nProfiles', ids.length, { one: '{n} profile', other: '{n} profiles' }) }), t('prof.keys.trash', 'Move to trash'), true).then((ok) => { if (ok) runChunked({ title: t('prof.keys.trash', 'Move to trash'), ids, chunk: 50, call: (part) => bulkOp(part, 'trash') }); });
  }
}
registerInit(() => document.addEventListener('keydown', onKey));
