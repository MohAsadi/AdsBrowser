// Server-side organisation data (folders, tags + colours, status colours, saved views): one GET /organizer, refreshed when the profile list changes.
import { state } from './state.js';
import { api } from './api.js';
import { on, emit } from './bus.js';

export const org = { loaded: false, total: 0, unfiled: 0, favorites: 0, folders: [], tags: [], statusColors: {}, statuses: [], views: [] };
let lastSig = null, lastAt = 0, inflight = null;

export async function refreshOrganizer() {
  if (!state.token) return;
  if (inflight) return inflight;
  inflight = (async () => {
    try { Object.assign(org, await api('GET', '/organizer'), { loaded: true }); lastSig = state.sig; lastAt = Date.now(); emit('organizer'); }
    catch { /* older server or transient: the list works without it */ }
    inflight = null;
  })();
  return inflight;
}
// A changed profile list (signature) means folder counts/tags may have changed.
on('render', () => { if (state.token && !state.trash && (state.sig !== lastSig || Date.now() - lastAt > 15000)) refreshOrganizer(); });

export const tagColor = (t) => (org.tags.find((x) => x.tag.toLowerCase() === String(t).toLowerCase()) || {}).color || '';
export const statusColor = (s) => org.statusColors[s] || '';
/** Sets --c on an element from a #rrggbb colour (CSP-safe: custom property, no style attribute). */
export function tint(node, color) {
  if (/^#[0-9a-f]{6}$/i.test(color || '')) { node.style.setProperty('--c', color); node.classList.add('tinted'); }
  return node;
}

/** Gives a text input autocomplete from the existing folders (shared <datalist>). */
export function attachFolderList(input) {
  let dl = document.getElementById('dl-folders');
  if (!dl) { dl = document.createElement('datalist'); dl.id = 'dl-folders'; document.body.append(dl); }
  dl.replaceChildren(...org.folders.map((f) => { const o = document.createElement('option'); o.value = f.path; return o; }));
  input.setAttribute('list', 'dl-folders');
}
