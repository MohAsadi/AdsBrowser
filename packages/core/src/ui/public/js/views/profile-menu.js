// Built-in profile card buttons, "..." menu entries and bulk-bar actions. Features add theirs with
// registerCardAction / registerKebabItem / registerBulkAction (see js/registry.js); nothing else has to change.
// Rich bulk actions (start/stop with progress, move, tags, status, proxy, preset, notes, export, duplicate) live in features/profiles/bulk.js.
import { t, tn } from '../core/i18n.js';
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
  const b = el('button', { type: 'button', class: running ? 'danger-solid' : 'primary', 'aria-label': running ? t('view.menu.stopAria', 'Stop {name}', { name: p.name }) : t('view.menu.launchAria', 'Launch {name}', { name: p.name }) });
  if (busy) b.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: running ? t('view.menu.stopping', 'Stopping...') : t('view.menu.launching', 'Launching...') }));
  else b.append(svgIcon(running ? 'stop' : 'play'), el('span', { text: running ? t('view.menu.stop', 'Stop') : t('view.menu.launch', 'Launch') }));
  b.disabled = busy;
  b.addEventListener('click', (ev) => { ev.stopPropagation(); (running ? stopProfile(p) : launch(p)); });
  if (small) b.classList.add('small');
  return b;
}
registerCardAction({ id: 'launch', order: 10, build: (p, ctx) => (ctx.trash ? null : primaryButton(p, ctx.small)) });
registerCardAction({ id: 'restore', order: 20, build: (p, ctx) => (ctx.trash ? btn(t('view.menu.restore', 'Restore'), () => act(() => api('POST', `/profiles/${enc(p.id)}/restore`), t('view.menu.restored', 'Restored'))) : null) });
registerCardAction({
  id: 'purge', order: 30,
  build: (p, ctx) => (ctx.trash ? btn(t('view.menu.purge', 'Purge'), () => { if (confirm(t('view.menu.confirmPurge', 'Permanently delete "{name}"? This cannot be undone.', { name: p.name }))) act(() => api('DELETE', `/profiles/${enc(p.id)}?purge=1`), t('view.menu.purged', 'Purged')); }, 'danger') : null),
});

// ---------- "..." menu ----------
const needsRunning = (p) => { const running = isRunning(p); return { disabled: !running, title: running ? '' : t('view.menu.startFirst', 'Start the profile first') }; };
registerKebabItem({ id: 'edit', order: 10, build: (p) => ({ label: t('view.menu.edit', 'Edit'), fn: () => openDialog('edit', p) }) });
registerKebabItem({ id: 'duplicate', order: 20, build: (p) => ({ label: t('view.menu.duplicate', 'Duplicate...'), fn: () => openDialog('duplicate', p) }) });
registerKebabItem({ id: 'favorite', order: 22, build: (p) => ({ label: p.favorite ? t('view.menu.unfavorite', 'Remove from favorites') : t('view.menu.favorite', 'Add to favorites'), fn: () => setFlag(p, 'favorite', !p.favorite) }) });
registerKebabItem({ id: 'pin', order: 24, build: (p) => ({ label: p.pinned ? t('view.menu.unpin', 'Unpin') : t('view.menu.pin', 'Pin to top'), fn: () => setFlag(p, 'pinned', !p.pinned) }) });
registerKebabItem({ id: 'cookies', order: 30, build: (p) => ({ label: t('view.menu.cookies', 'Cookies'), fn: () => openDialog('cookies', p), separatorBefore: true, ...needsRunning(p) }) });
registerKebabItem({ id: 'storage', order: 40, build: (p) => ({ label: t('view.menu.storage', 'Storage'), fn: () => openDialog('storage', p), ...needsRunning(p) }) });
registerKebabItem({ id: 'cdp', order: 50, build: (p) => (isRunning(p) ? { label: t('view.menu.cdp', 'CDP endpoint'), fn: () => openDialog('cdp', { p, url: state.states[p.id].wsEndpoint }) } : null) });
registerKebabItem({ id: 'password', order: 60, build: (p) => ({ label: t('view.menu.password', 'Password...'), fn: () => openDialog('password', { mode: p.passwordProtected ? 'change' : 'set', p }) }) });
registerKebabItem({ id: 'vault', order: 70, build: () => ({ label: t('view.menu.vault', 'Data vault...'), fn: () => openDialog('vault') }) });
registerKebabItem({ id: 'keep', order: 80, build: (p) => (p.ephemeral ? { label: t('view.menu.keep', 'Keep (save as regular)'), fn: () => act(() => api('POST', `/profiles/${enc(p.id)}/save-regular`, {}), t('view.menu.kept', 'Saved as a regular profile')) } : null) });
registerKebabItem({ id: 'trash', order: 90, build: (p) => ({ label: t('view.menu.trash', 'Move to trash'), danger: true, separatorBefore: true, fn: () => act(() => api('DELETE', `/profiles/${enc(p.id)}`), t('view.menu.trashed', 'Moved to trash')) }) });

// ---------- bulk bar (trash view + trash/restore) ----------
async function bulkTrashOp(op, label, confirmText, danger) {
  // label / confirmText arrive already translated (confirmText may be null)
  const ids = [...state.selected];
  if (!ids.length) return;
  if (confirmText && !(await askConfirm(label, confirmText(ids.length), label, danger))) return;
  await runChunked({ title: label, ids, chunk: 50, call: (part) => bulkOp(part, op) });
}
async function bulkPurge() {
  const ids = [...state.selected];
  if (!ids.length || !(await askConfirm(t('view.menu.purgeTitle', 'Delete permanently'), tn('view.menu.purgeConfirm', ids.length, { one: 'Permanently delete {n} profile? This cannot be undone.', other: 'Permanently delete {n} profiles? This cannot be undone.' }), t('view.menu.purgeTitle', 'Delete permanently'), true))) return;
  await runChunked({ title: t('view.menu.purgeTitle', 'Delete permanently'), ids, chunk: 1, call: async ([id]) => { try { await api('DELETE', `/profiles/${enc(id)}?purge=1`); return { results: [{ id, ok: true }] }; } catch (e) { return { results: [{ id, ok: false, error: e.message }] }; } } });
}
registerBulkAction({ id: 'trash', label: () => t('view.menu.bulkTrash', 'Trash'), order: 900, scope: 'normal', danger: true, run: () => bulkTrashOp('trash', t('view.menu.trash', 'Move to trash'), (n) => tn('view.menu.trashConfirm', n, { one: 'Move {n} profile to the trash? Running profiles are skipped.', other: 'Move {n} profiles to the trash? Running profiles are skipped.' }), true) });
registerBulkAction({ id: 'restore', label: () => t('view.menu.restore', 'Restore'), order: 60, scope: 'trash', run: () => bulkTrashOp('restore', t('view.menu.restore', 'Restore')) });
registerBulkAction({ id: 'purge', label: () => t('view.menu.purge', 'Purge'), order: 70, scope: 'trash', danger: true, run: bulkPurge });
