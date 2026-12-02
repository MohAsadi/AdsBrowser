// Profile list view model (filters, sort, group-by, columns, density) shared by the list renderer and the profile-management features.
// Pure data + helpers; the UI around it lives in views/profiles.js and features/profiles/*.
import { t, fmtRelative, fmtDate } from './i18n.js';
import { state } from './state.js';
import { presetOf } from './data.js';
import { prefGet, prefSet } from './store.js';

// SORTS / GROUPS / COLUMNS labels are getters so they follow the active language (t() runs at read time, never at import).
export const SORTS = {
  get name() { return t('core.view.sort.name', 'Name'); }, get createdAt() { return t('core.view.sort.createdAt', 'Newest'); },
  get running() { return t('core.view.sort.running', 'Running first'); }, get group() { return t('core.view.sort.group', 'Folder'); },
  get lastUsedAt() { return t('core.view.sort.lastUsedAt', 'Last used'); }, get launchCount() { return t('core.view.sort.launchCount', 'Most launched'); },
  get status() { return t('core.view.sort.status', 'Status'); }, get os() { return t('core.view.sort.os', 'OS / hardware'); },
  get proxy() { return t('core.view.sort.proxy', 'Proxy'); }, get tags() { return t('core.view.sort.tags', 'Tags'); },
};
export const COLUMNS = [
  { id: 'name', get label() { return t('core.view.col.name', 'Name'); }, always: true, sort: 'name' }, { id: 'folder', get label() { return t('core.view.col.folder', 'Folder'); }, sort: 'group' },
  { id: 'tags', get label() { return t('core.view.col.tags', 'Tags'); }, sort: 'tags' }, { id: 'os', get label() { return t('core.view.col.os', 'Hardware'); }, sort: 'os' },
  { id: 'proxy', get label() { return t('core.view.col.proxy', 'Proxy'); }, sort: 'proxy' }, { id: 'status', get label() { return t('core.view.col.status', 'Status'); }, sort: 'status' },
  { id: 'lastUsed', get label() { return t('core.view.col.lastUsed', 'Last used'); }, sort: 'lastUsedAt' }, { id: 'launches', get label() { return t('core.view.col.launches', 'Launches'); }, sort: 'launchCount' },
  { id: 'created', get label() { return t('core.view.col.created', 'Created'); }, sort: 'createdAt' }, { id: 'state', get label() { return t('core.view.col.state', 'State'); }, sort: 'running' },
];
const DEFAULT_COLUMNS = ['name', 'folder', 'tags', 'os', 'proxy', 'status', 'lastUsed', 'state'];
export const GROUPS = {
  get none() { return t('core.view.group.none', 'No grouping'); }, get folder() { return t('core.view.group.folder', 'Folder'); },
  get status() { return t('core.view.group.status', 'Status'); }, get os() { return t('core.view.group.os', 'OS'); },
};

export const pv = {
  folder: 'all', // all | fav | recent | unfiled | f:<path>
  status: '', os: '', proxy: '', favOnly: false,
  sortKey: 'name', sortDir: 'asc', groupBy: 'none', density: 'comfortable', columns: [...DEFAULT_COLUMNS],
};
const SAVED = ['sortKey', 'sortDir', 'groupBy', 'density', 'columns'];
try {
  const s = JSON.parse(prefGet('pv') || '{}');
  if (s.sortKey in SORTS) pv.sortKey = s.sortKey;
  if (s.sortDir === 'desc') pv.sortDir = 'desc';
  if (s.groupBy in GROUPS) pv.groupBy = s.groupBy;
  if (s.density === 'compact') pv.density = 'compact';
  if (Array.isArray(s.columns)) pv.columns = COLUMNS.filter((c) => c.always || s.columns.includes(c.id)).map((c) => c.id);
} catch { /* defaults */ }
export function persistView() { prefSet('pv', JSON.stringify(Object.fromEntries(SAVED.map((k) => [k, pv[k]])))); }

export const inFolder = (g, f) => !!g && (g === f || g.startsWith(f + '/'));
export function osOf(p) { return presetOf(p).os || (p.fingerprint && p.fingerprint.os) || ''; }
export function proxyState(p) {
  if (!p.proxy) return 'none';
  if (!p.proxyCheck) return 'unchecked';
  return p.proxyCheck.ok ? 'ok' : 'failed';
}

/** Applies the folder/status/OS/proxy/favorites filters (the text search and the group/tag selects stay in views/profiles.js). */
export function matchesView(p) {
  if (state.trash) return true;
  const f = pv.folder;
  if (f === 'fav' && !p.favorite) return false;
  if (f === 'recent' && !p.lastUsedAt) return false;
  if (f === 'unfiled' && p.group) return false;
  if (f.startsWith('f:') && !inFolder(p.group, f.slice(2))) return false;
  if (pv.favOnly && !p.favorite) return false;
  if (pv.status && (pv.status === '__none' ? !!p.status : p.status !== pv.status)) return false;
  if (pv.os && osOf(p) !== pv.os) return false;
  if (pv.proxy) {
    const s = proxyState(p);
    if (pv.proxy === 'has' ? s === 'none' : s !== pv.proxy) return false;
  }
  return true;
}
export function viewIsFiltered() { return pv.folder !== 'all' || !!(pv.status || pv.os || pv.proxy || pv.favOnly); }
export function clearView() { pv.folder = 'all'; pv.status = ''; pv.os = ''; pv.proxy = ''; pv.favOnly = false; }

const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const running = (p) => (state.states[p.id] && state.states[p.id].running ? 1 : 0);
const KEYS = {
  name: (p) => p.name, createdAt: (p) => p.createdAt || 0, running, group: (p) => p.group || '', lastUsedAt: (p) => p.lastUsedAt || 0,
  launchCount: (p) => p.launchCount || 0, status: (p) => p.status || '', os: (p) => { const x = presetOf(p); return x.label || x.os || ''; },
  proxy: (p) => (p.proxy ? p.proxy.host : ''), tags: (p) => (p.tags || []).join(','),
};
const NUMERIC = new Set(['createdAt', 'running', 'lastUsedAt', 'launchCount']);
export function sortProfiles(rows) {
  const recent = pv.folder === 'recent' && pv.sortKey === 'name';
  const key = recent ? 'lastUsedAt' : pv.sortKey;
  const dir = recent || pv.sortDir === 'desc' ? -1 : 1;
  const get = KEYS[key] || KEYS.name;
  const numeric = NUMERIC.has(key);
  return [...rows].sort((a, b) => {
    if (!state.trash && !!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1; // pinned profiles stay on top
    const x = get(a), y = get(b);
    let c;
    if (numeric) c = (x - y) * dir;
    else if (!x && !y) c = 0; else if (!x) c = 1; else if (!y) c = -1; else c = coll.compare(String(x), String(y)) * dir; // empty values last
    return c || coll.compare(a.name, b.name);
  });
}
/** [{key,label,rows}] or null when grouping is off. */
export function groupProfiles(rows) {
  if (pv.groupBy === 'none' || state.trash) return null;
  const os = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
  const label = { folder: (p) => p.group || t('core.view.unfiled', 'Unfiled'), status: (p) => p.status || t('core.view.noStatus', 'No status'), os: (p) => os[osOf(p)] || t('core.view.unknownOs', 'Unknown OS') }[pv.groupBy];
  const m = new Map();
  for (const p of rows) { const k = label(p); (m.get(k) || m.set(k, []).get(k)).push(p); }
  return [...m].map(([key, rs]) => ({ key, label: key, rows: rs }));
}
export function ago(ts) {
  if (!ts) return t('core.view.never', 'never');
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return t('core.view.justNow', 'just now');
  if (s < 86400 * 60) return fmtRelative(ts);
  return fmtDate(ts);
}
/** Serializable snapshot for "saved views" (server side, /v1/views). */
export function snapshotView(q) {
  return { folder: pv.folder, status: pv.status, os: pv.os, proxy: pv.proxy, favOnly: pv.favOnly, sortKey: pv.sortKey, sortDir: pv.sortDir, groupBy: pv.groupBy, density: pv.density, columns: pv.columns, q: q || '' };
}
export function applySnapshot(c) {
  if (!c || typeof c !== 'object') return;
  pv.folder = typeof c.folder === 'string' ? c.folder : 'all';
  pv.status = typeof c.status === 'string' ? c.status : ''; pv.os = typeof c.os === 'string' ? c.os : ''; pv.proxy = typeof c.proxy === 'string' ? c.proxy : '';
  pv.favOnly = c.favOnly === true;
  if (c.sortKey in SORTS) pv.sortKey = c.sortKey;
  pv.sortDir = c.sortDir === 'desc' ? 'desc' : 'asc';
  if (c.groupBy in GROUPS) pv.groupBy = c.groupBy;
  pv.density = c.density === 'compact' ? 'compact' : 'comfortable';
  if (Array.isArray(c.columns)) pv.columns = COLUMNS.filter((x) => x.always || c.columns.includes(x.id)).map((x) => x.id);
  persistView();
}
