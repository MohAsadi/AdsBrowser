// Built-in profile card buttons, "..." menu entries and bulk-bar actions. Features add theirs with
// registerCardAction / registerKebabItem / registerBulkAction (see js/registry.js); nothing else has to change.
// Rich bulk actions (start/stop with progress, move, tags, status, proxy, preset, notes, export, duplicate) live in features/profiles/bulk.js.
import { el, svgIcon, btn } from '../core/dom.js';
import { enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { isRunning } from '../core/data.js';
import { act, launch, stopProfile, setFlag } from '../core/profile-actions.js';
import { runChunked, bulkOp } from '../core/bulk.js';
import { askConfirm } from '../core/ask.js';
import { registerCardAction, registerKebabItem, registerBulkAction, openDialog } from '../registry.js';

// ---------- card / list-row buttons ----------
function primaryButton(p, small) {
  const running = isRunning(p), busy = state.busy.has(p.id);
  const b = el('button', { type: 'button', class: running ? 'danger-solid' : 'primary', 'aria-label': (running ? 'Stop ' : 'Launch ') + p.name });
  if (busy) b.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: running ? 'Stopping...' : 'Launching...' }));
  else b.append(svgIcon(running ? 'stop' : 'play'), el('span', { text: running ? 'Stop' : 'Launch' }));
  b.disabled = busy;
  b.addEventListener('click', (ev) => { ev.stopPropagation(); (running ? stopProfile(p) : launch(p)); });
  if (small) b.classList.add('small');
  return b;
}
registerCardAction({ id: 'launch', order: 10, build: (p, ctx) => (ctx.trash ? null : primaryButton(p, ctx.small)) });
registerCardAction({ id: 'restore', order: 20, build: (p, ctx) => (ctx.trash ? btn('Restore', () => act(() => api('POST', `/profiles/${enc(p.id)}/restore`), 'Restored')) : null) });
registerCardAction({
  id: 'purge', order: 30,
  build: (p, ctx) => (ctx.trash ? btn('Purge', () => { if (confirm(`Permanently delete "${p.name}"? This cannot be undone.`)) act(() => api('DELETE', `/profiles/${enc(p.id)}?purge=1`), 'Purged'); }, 'danger') : null),
});

// ---------- "..." menu ----------
const needsRunning = (p) => { const running = isRunning(p); return { disabled: !running, title: running ? '' : 'Start the profile first' }; };
registerKebabItem({ id: 'edit', order: 10, build: (p) => ({ label: 'Edit', fn: () => openDialog('edit', p) }) });
registerKebabItem({ id: 'duplicate', order: 20, build: (p) => ({ label: 'Duplicate...', fn: () => openDialog('duplicate', p) }) });
registerKebabItem({ id: 'favorite', order: 22, build: (p) => ({ label: p.favorite ? 'Remove from favorites' : 'Add to favorites', fn: () => setFlag(p, 'favorite', !p.favorite) }) });
registerKebabItem({ id: 'pin', order: 24, build: (p) => ({ label: p.pinned ? 'Unpin' : 'Pin to top', fn: () => setFlag(p, 'pinned', !p.pinned) }) });
registerKebabItem({ id: 'cookies', order: 30, build: (p) => ({ label: 'Cookies', fn: () => openDialog('cookies', p), separatorBefore: true, ...needsRunning(p) }) });
registerKebabItem({ id: 'storage', order: 40, build: (p) => ({ label: 'Storage', fn: () => openDialog('storage', p), ...needsRunning(p) }) });
registerKebabItem({ id: 'cdp', order: 50, build: (p) => (isRunning(p) ? { label: 'CDP endpoint', fn: () => openDialog('cdp', { p, url: state.states[p.id].wsEndpoint }) } : null) });
registerKebabItem({ id: 'password', order: 60, build: (p) => ({ label: 'Password...', fn: () => openDialog('password', { mode: p.passwordProtected ? 'change' : 'set', p }) }) });
registerKebabItem({ id: 'vault', order: 70, build: () => ({ label: 'Data vault...', fn: () => openDialog('vault') }) });
registerKebabItem({ id: 'keep', order: 80, build: (p) => (p.ephemeral ? { label: 'Keep (save as regular)', fn: () => act(() => api('POST', `/profiles/${enc(p.id)}/save-regular`, {}), 'Saved as a regular profile') } : null) });
registerKebabItem({ id: 'trash', order: 90, build: (p) => ({ label: 'Move to trash', danger: true, separatorBefore: true, fn: () => act(() => api('DELETE', `/profiles/${enc(p.id)}`), 'Moved to trash') }) });

// ---------- bulk bar (trash view + trash/restore) ----------
async function bulkTrashOp(op, label, confirmText, danger) {
  const ids = [...state.selected];
  if (!ids.length) return;
  if (confirmText && !(await askConfirm(label, confirmText.replace('{n}', String(ids.length)), label, danger))) return;
  await runChunked({ title: label, ids, chunk: 50, call: (part) => bulkOp(part, op) });
}
async function bulkPurge() {
  const ids = [...state.selected];
  if (!ids.length || !(await askConfirm('Delete permanently', `Permanently delete ${ids.length} profile(s)? This cannot be undone.`, 'Delete permanently', true))) return;
  await runChunked({ title: 'Delete permanently', ids, chunk: 1, call: async ([id]) => { try { await api('DELETE', `/profiles/${enc(id)}?purge=1`); return { results: [{ id, ok: true }] }; } catch (e) { return { results: [{ id, ok: false, error: e.message }] }; } } });
}
registerBulkAction({ id: 'trash', label: 'Trash', order: 900, scope: 'normal', danger: true, run: () => bulkTrashOp('trash', 'Move to trash', 'Move {n} profile(s) to the trash? Running profiles are skipped.', true) });
registerBulkAction({ id: 'restore', label: 'Restore', order: 60, scope: 'trash', run: () => bulkTrashOp('restore', 'Restore') });
registerBulkAction({ id: 'purge', label: 'Purge', order: 70, scope: 'trash', danger: true, run: bulkPurge });
