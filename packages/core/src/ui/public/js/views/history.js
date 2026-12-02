// History view (per-profile change history).
import { t, fmtDateTime } from '../core/i18n.js';
import { $, el, showTable } from '../core/dom.js';
import { brief } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { msg } from '../core/toast.js';
import { nameOf, quietProfiles } from '../core/data.js';
import { registerView, registerSidebarItem } from '../registry.js';

const ACTIONS = ['created', 'started', 'stopped', 'renamed', 'trashed', 'restored', 'cookies_imported', 'cookies_exported', 'localstorage_imported', 'localstorage_exported', 'proxy_changed', 'status_changed', 'tags_changed', 'notes_changed', 'group_changed'];
// ---------- history ----------
async function openHistory() {
  await quietProfiles();
  const sel = $('h-profile'), cur = sel.value;
  sel.replaceChildren(el('option', { value: '', text: t('view.history.all', 'All') }), ...state.profiles.map((p) => el('option', { value: p.id, text: p.name })));
  sel.value = state.profiles.some((p) => p.id === cur) ? cur : '';
  const as = $('h-action');
  if (as.options.length < 2) for (const a of ACTIONS) as.append(el('option', { value: a, text: a }));
  await loadHistory();
}
async function loadHistory() {
  try {
    const q = new URLSearchParams({ limit: '200' });
    if ($('h-profile').value) q.set('profileId', $('h-profile').value);
    if ($('h-action').value) q.set('action', $('h-action').value);
    const d = await api('GET', '/history?' + q.toString());
    showTable('h-table', [t('view.history.time', 'Time'), t('view.history.profile', 'Profile'), t('view.history.action', 'Action'), t('view.history.user', 'User'), t('view.history.details', 'Details')], [...d.events].reverse().map((e) => [
      fmtDateTime(e.ts), nameOf(e.profileId), e.action, e.user, brief(e.details ?? (e.after !== undefined ? { before: e.before, after: e.after } : undefined)),
    ]), t('view.history.empty', 'No events yet.'));
  } catch (e) { msg(e.message, true); }
}

function init() {
  $('h-refresh').addEventListener('click', loadHistory);
}

registerView({ id: 'history', elId: 'view-history', show: openHistory, init });
registerSidebarItem({ id: 'history', domId: 'tab-history', label: () => t('nav.history', 'History'), icon: 'clock', order: 50, section: 'views', view: 'history' });
