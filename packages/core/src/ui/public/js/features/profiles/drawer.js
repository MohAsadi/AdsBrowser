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
import { t, fmtDateTime, fmtNumber, onLocaleChange } from '../../core/i18n.js';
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
    box.replaceChildren(...(ev.length ? ev.map((e) => el('li', null, el('span', { class: 'when', text: ago(e.ts) }), el('span', { text: ' ' + e.action.replace(/_/g, ' ') }), e.details || e.after !== undefined ? el('span', { class: 'hint', text: ' ' + brief(e.details ?? { before: e.before, after: e.after }) }) : null)) : [el('li', { class: 'hint', text: t('prof.drawer.noHistory', 'No history yet.') })]));
  } catch { box.replaceChildren(el('li', { class: 'hint', text: t('prof.drawer.historyUnavailable', 'History is not available.') })); }
}

function fill() {
  const p = state.profiles.find((x) => x.id === openId);
  if (!p) { close(); return; }
  const running = isRunning(p), { os, label } = presetOf(p);
  const none = t('prof.drawer.none', 'None');
  const hist = el('ul', { class: 'plain hist' });
  const proxyUrl = `${p.proxy ? p.proxy.type : ''}://${p.proxy ? p.proxy.host : ''}:${p.proxy ? p.proxy.port : ''}`;
  const proxy = p.proxy ? el('div', { class: 'stack' },
    el('span', { text: p.proxy.username ? t('prof.drawer.proxyLogin', '{url} (login set)', { url: proxyUrl }) : proxyUrl }),
    p.proxyCheck ? el('span', { class: p.proxyCheck.ok ? 'ok' : 'err', text: (p.proxyCheck.ok ? t('prof.drawer.proxyWorking', 'Working: {info}', { info: describeCheck(p.proxyCheck) }) : t('prof.drawer.proxyFailed', 'Last check failed')) + ' - ' + ago(p.proxyCheck.at) }) : el('span', { class: 'hint', text: t('prof.drawer.notChecked', 'Not checked yet') }),
    btnOf(state.checking.has(p.id) ? t('prof.drawer.checking', 'Checking...') : t('prof.drawer.checkProxy', 'Check proxy now'), () => checkProxy(p), 'ghost')) : el('span', { class: 'hint', text: t('prof.drawer.noProxy', 'No proxy (direct connection)') });
  const tags = el('span', { class: 'chips' }, ...(p.tags || []).map((tg) => tint(el('span', { class: 'tag', text: tg }), tagColor(tg))));
  const head = el('div', { class: 'dhead' }, avatar(p, 'big', running), el('div', { class: 'grow' }, el('h2', { id: 'pm-drawer-title', text: p.name }), el('p', { class: 'hint', text: running ? t('prof.drawer.running', 'Running') : t('prof.drawer.stopped', 'Stopped') })),
    btnOf(t('prof.drawer.close', 'Close'), close, 'ghost'));
  const actions = el('div', { class: 'actions dact' },
    running ? btnOf(t('prof.drawer.stop', 'Stop'), () => stopProfile(p), 'danger-solid') : btnOf(t('prof.drawer.launch', 'Launch'), () => launch(p), 'primary'),
    btnOf(t('prof.drawer.edit', 'Edit'), () => { close(); openDialog('edit', p); }), btnOf(t('prof.drawer.duplicate', 'Duplicate...'), () => { close(); openDialog('duplicate', p); }),
    btnOf(t('prof.drawer.trash', 'Move to trash'), () => { close(); act(() => api('DELETE', `/profiles/${enc(p.id)}`), t('prof.drawer.movedToTrash', 'Moved to trash')); }, 'danger'));
  panel.replaceChildren(head, actions, el('dl', { class: 'ddl' },
    row(t('prof.drawer.folder', 'Folder'), p.group || t('prof.drawer.unfiled', 'Unfiled')),
    row(t('prof.drawer.status', 'Status'), p.status ? tint(el('span', { class: 'chip status-chip', text: p.status }), statusColor(p.status)) : none),
    row(t('prof.drawer.hardware', 'Hardware'), `${OS_LABEL[os] || os || t('prof.drawer.default', 'Default')}${label ? ' - ' + label : ''}`),
    row(t('prof.drawer.window', 'Window'), p.windowMode === 'emulated' ? t('prof.drawer.winEmulated', 'Emulated screen size') : t('prof.drawer.winNatural', 'Natural window')),
    row(t('prof.drawer.tags', 'Tags'), p.tags && p.tags.length ? tags : none),
    row(t('prof.drawer.created', 'Created'), p.createdAt ? fmtDateTime(p.createdAt) : ''),
    row(t('prof.drawer.lastUsed', 'Last used'), p.lastUsedAt ? `${fmtDateTime(p.lastUsedAt)} (${ago(p.lastUsedAt)})` : t('prof.drawer.never', 'Never')),
    row(t('prof.drawer.launches', 'Launches'), fmtNumber(p.launchCount || 0)),
    row(t('prof.drawer.startPages', 'Start pages'), p.startPages && p.startPages.length ? p.startPages.join(', ') : none),
    row(t('prof.drawer.extensions', 'Extensions'), fmtNumber((p.extensions || []).length)),
    row(t('prof.drawer.notes', 'Notes'), p.notes || none),
    row(t('prof.drawer.proxy', 'Proxy'), proxy)), el('h3', { text: t('prof.drawer.recent', 'Recent history') }), hist);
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
  onLocaleChange(() => { if (!panel.hidden && openId) fill(); }); // re-label the open drawer in place
});
