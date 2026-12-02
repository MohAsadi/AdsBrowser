// Profile details drawer: click a card or row to see everything about a profile, its proxy check, recent history and quick actions.
import { el } from '../../core/dom.js';
import { avatar } from '../../core/avatar.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { enc, describeCheck, brief } from '../../core/util.js';
import { isRunning, presetOf, OS_LABEL } from '../../core/data.js';
import { on } from '../../core/bus.js';
import { launch, stopProfile, checkProxy, act } from '../../core/profile-actions.js';
import { ago } from '../../core/profile-view.js';
import { tint, tagColor, statusColor } from '../../core/organizer.js';
import { loadCss } from '../../core/css.js';
import { registerInit, openDialog } from '../../registry.js';

loadCss('profiles');
let panel, openId = null, lastFocus = null, token = 0;

function row(label, ...val) { return el('div', { class: 'drow' }, el('dt', { text: label }), el('dd', null, ...val.filter((v) => v !== null && v !== undefined && v !== ''))); }
const btnOf = (text, fn, cls) => { const b = el('button', { type: 'button', class: cls || '', text }); b.addEventListener('click', fn); return b; };

async function history(p, box) {
  const my = ++token;
  try {
    const d = await api('GET', '/history?' + new URLSearchParams({ limit: '8', profileId: p.id }).toString());
    if (my !== token || openId !== p.id) return;
    const ev = [...(d.events || [])].reverse();
    box.replaceChildren(...(ev.length ? ev.map((e) => el('li', null, el('span', { class: 'when', text: ago(e.ts) }), el('span', { text: ' ' + e.action.replace(/_/g, ' ') }), e.details || e.after !== undefined ? el('span', { class: 'hint', text: ' ' + brief(e.details ?? { before: e.before, after: e.after }) }) : null)) : [el('li', { class: 'hint', text: 'No history yet.' })]));
  } catch { box.replaceChildren(el('li', { class: 'hint', text: 'History is not available.' })); }
}

function fill() {
  const p = state.profiles.find((x) => x.id === openId);
  if (!p) { close(); return; }
  const running = isRunning(p), { os, label } = presetOf(p);
  const hist = el('ul', { class: 'plain hist' });
  const proxy = p.proxy ? el('div', { class: 'stack' },
    el('span', { text: `${p.proxy.type}://${p.proxy.host}:${p.proxy.port}${p.proxy.username ? ' (login set)' : ''}` }),
    p.proxyCheck ? el('span', { class: p.proxyCheck.ok ? 'ok' : 'err', text: (p.proxyCheck.ok ? 'Working: ' + describeCheck(p.proxyCheck) : 'Last check failed') + ' - ' + ago(p.proxyCheck.at) }) : el('span', { class: 'hint', text: 'Not checked yet' }),
    btnOf(state.checking.has(p.id) ? 'Checking...' : 'Check proxy now', () => checkProxy(p), 'ghost')) : el('span', { class: 'hint', text: 'No proxy (direct connection)' });
  const tags = el('span', { class: 'chips' }, ...(p.tags || []).map((t) => tint(el('span', { class: 'tag', text: t }), tagColor(t))));
  const head = el('div', { class: 'dhead' }, avatar(p, 'big', running), el('div', { class: 'grow' }, el('h2', { id: 'pm-drawer-title', text: p.name }), el('p', { class: 'hint', text: running ? 'Running' : 'Stopped' })),
    btnOf('Close', close, 'ghost'));
  const actions = el('div', { class: 'actions dact' },
    running ? btnOf('Stop', () => stopProfile(p), 'danger-solid') : btnOf('Launch', () => launch(p), 'primary'),
    btnOf('Edit', () => { close(); openDialog('edit', p); }), btnOf('Duplicate...', () => { close(); openDialog('duplicate', p); }),
    btnOf('Move to trash', () => { close(); act(() => api('DELETE', `/profiles/${enc(p.id)}`), 'Moved to trash'); }, 'danger'));
  panel.replaceChildren(head, actions, el('dl', { class: 'ddl' },
    row('Folder', p.group || 'Unfiled'),
    row('Status', p.status ? tint(el('span', { class: 'chip status-chip', text: p.status }), statusColor(p.status)) : 'None'),
    row('Hardware', `${OS_LABEL[os] || os || 'Default'}${label ? ' - ' + label : ''}`),
    row('Window', p.windowMode === 'emulated' ? 'Emulated screen size' : 'Natural window'),
    row('Tags', p.tags && p.tags.length ? tags : 'None'),
    row('Created', p.createdAt ? new Date(p.createdAt).toLocaleString() : ''),
    row('Last used', p.lastUsedAt ? `${new Date(p.lastUsedAt).toLocaleString()} (${ago(p.lastUsedAt)})` : 'Never'),
    row('Launches', String(p.launchCount || 0)),
    row('Start pages', p.startPages && p.startPages.length ? p.startPages.join(', ') : 'None'),
    row('Extensions', String((p.extensions || []).length)),
    row('Notes', p.notes || 'None'),
    row('Proxy', proxy)), el('h3', { text: 'Recent history' }), hist);
  history(p, hist);
}
function openFor(id) {
  if (openId !== id) lastFocus = document.activeElement;
  openId = id;
  panel.hidden = false;
  fill();
  panel.querySelector('button').focus();
}
function close() {
  if (!panel || panel.hidden) return;
  panel.hidden = true; openId = null; token++;
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
}

registerInit(() => {
  panel = el('aside', { id: 'pm-drawer', class: 'drawer', role: 'dialog', 'aria-labelledby': 'pm-drawer-title', 'aria-modal': 'false', hidden: '' });
  document.body.append(panel);
  document.addEventListener('click', (ev) => {
    const host = ev.target.closest && ev.target.closest('.pcard, #rows tr[data-id]');
    if (host && !state.trash && !ev.target.closest('button, input, a, select, label, .menu, dialog')) { openFor(host.dataset.id); return; }
    if (!panel.hidden && !ev.target.closest('#pm-drawer, dialog, .menu, .toasts') && !host) close();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !panel.hidden && !document.querySelector('dialog[open]') && !document.querySelector('.menu')) { ev.preventDefault(); close(); }
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches && ev.target.matches('.pcard, #rows tr[data-id]') && ev.key === ' ' && !state.trash) { ev.preventDefault(); openFor(ev.target.dataset.id); }
  });
  on('render', () => { if (!panel.hidden && openId && !document.querySelector('dialog[open]')) fill(); });
});
