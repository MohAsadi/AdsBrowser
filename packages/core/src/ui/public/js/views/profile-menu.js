// Built-in profile card buttons, "..." menu entries and bulk-bar actions. Features add theirs with
// registerCardAction / registerKebabItem / registerBulkAction (see js/registry.js); nothing else has to change.
import { el, svgIcon, btn } from '../core/dom.js';
import { enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { isRunning } from '../core/data.js';
import { act, launch, stopProfile, duplicate, runBulk } from '../core/profile-actions.js';
import { registerCardAction, registerKebabItem, registerBulkAction, openDialog } from '../registry.js';

// ---------- card / list-row buttons ----------
function primaryButton(p, small) {
  const running = isRunning(p), busy = state.busy.has(p.id);
  const b = el('button', { type: 'button', class: running ? 'danger-solid' : 'primary', 'aria-label': (running ? 'Stop ' : 'Launch ') + p.name });
  if (busy) b.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: running ? 'Stopping...' : 'Launching...' }));
  else b.append(svgIcon(running ? 'stop' : 'play'), el('span', { text: running ? 'Stop' : 'Launch' }));
  b.disabled = busy;
  b.addEventListener('click', () => (running ? stopProfile(p) : launch(p)));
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
registerKebabItem({ id: 'duplicate', order: 20, build: (p) => ({ label: 'Duplicate', fn: () => duplicate(p) }) });
registerKebabItem({ id: 'cookies', order: 30, build: (p) => ({ label: 'Cookies', fn: () => openDialog('cookies', p), separatorBefore: true, ...needsRunning(p) }) });
registerKebabItem({ id: 'storage', order: 40, build: (p) => ({ label: 'Storage', fn: () => openDialog('storage', p), ...needsRunning(p) }) });
registerKebabItem({ id: 'cdp', order: 50, build: (p) => (isRunning(p) ? { label: 'CDP endpoint', fn: () => openDialog('cdp', { p, url: state.states[p.id].wsEndpoint }) } : null) });
registerKebabItem({ id: 'password', order: 60, build: (p) => ({ label: 'Password...', fn: () => openDialog('password', { mode: p.passwordProtected ? 'change' : 'set', p }) }) });
registerKebabItem({ id: 'vault', order: 70, build: () => ({ label: 'Data vault...', fn: () => openDialog('vault') }) });
registerKebabItem({ id: 'keep', order: 80, build: (p) => (p.ephemeral ? { label: 'Keep (save as regular)', fn: () => act(() => api('POST', `/profiles/${enc(p.id)}/save-regular`, {}), 'Saved as a regular profile') } : null) });
registerKebabItem({ id: 'trash', order: 90, build: (p) => ({ label: 'Move to trash', danger: true, separatorBefore: true, fn: () => act(() => api('DELETE', `/profiles/${enc(p.id)}`), 'Moved to trash') }) });

// ---------- bulk bar ----------
async function bulk(kind) {
  const ids = [...state.selected];
  const byId = (id) => state.profiles.find((p) => p.id === id);
  let tag = '';
  if (kind === 'proxies') { openDialog('proxies'); return; }
  if (kind === 'tag') { tag = (prompt('Tag to add to selected profiles:') || '').trim(); if (!tag) return; }
  if (kind === 'trash' && !confirm(`Move ${ids.length} profile(s) to trash?`)) return;
  if (kind === 'purge' && !confirm(`Permanently delete ${ids.length} profile(s)? This cannot be undone.`)) return;
  await runBulk(kind, ids, async (id) => {
    const e = enc(id);
    if (kind === 'start') await api('POST', `/profiles/${e}/start`, {});
    else if (kind === 'stop') await api('POST', `/profiles/${e}/stop`, {});
    else if (kind === 'trash') await api('DELETE', `/profiles/${e}`);
    else if (kind === 'purge') await api('DELETE', `/profiles/${e}?purge=1`);
    else if (kind === 'restore') await api('POST', `/profiles/${e}/restore`);
    else if (kind === 'tag') await api('PATCH', `/profiles/${e}`, { tags: [...new Set([...(byId(id).tags || []), tag])] });
  });
}
registerBulkAction({ id: 'start', label: 'Start', order: 10, scope: 'normal', run: () => bulk('start') });
registerBulkAction({ id: 'stop', label: 'Stop', order: 20, scope: 'normal', run: () => bulk('stop') });
registerBulkAction({ id: 'tag', label: 'Add tag...', order: 30, scope: 'normal', run: () => bulk('tag') });
registerBulkAction({ id: 'proxies', label: 'Assign proxies...', order: 40, scope: 'normal', run: () => bulk('proxies') });
registerBulkAction({ id: 'trash', label: 'Trash', order: 50, scope: 'normal', danger: true, run: () => bulk('trash') });
registerBulkAction({ id: 'restore', label: 'Restore', order: 60, scope: 'trash', run: () => bulk('restore') });
registerBulkAction({ id: 'purge', label: 'Purge', order: 70, scope: 'trash', danger: true, run: () => bulk('purge') });
