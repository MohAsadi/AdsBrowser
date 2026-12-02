// Profile data loading shared by every view and dialog. Re-rendering is requested through the bus ('render').
import { state } from './state.js';
import { api } from './api.js';
import { msg } from './toast.js';
import { checkEngine } from './status.js';
import { emit } from './bus.js';

// ---------- presets ----------
export const OS_LABEL = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
export async function loadPresets() {
  if (state.presets) return state.presets;
  try {
    const d = await api('GET', '/presets');
    state.presets = Array.isArray(d && d.presets) ? d.presets : [];
  } catch { state.presets = []; }
  return state.presets;
}
export function presetOf(p) {
  const id = p.fingerprint && p.fingerprint.preset;
  const found = id && state.presets ? state.presets.find((x) => x.id === id) : null;
  return { os: (found && found.os) || (p.fingerprint && p.fingerprint.os) || '', label: found ? found.label : id || '' };
}
// ---------- data ----------
export async function load() {
  try {
    const { profiles } = await api('GET', '/profiles' + (state.trash ? '?trash=1' : ''));
    applyProfiles(profiles);
    state.loadError = '';
  } catch (e) { state.loadError = e.message; msg(e.message, true); }
  state.loaded = true;
  await loadPresets();
  emit('render');
}
export function applyProfiles(profiles) {
  state.profiles = profiles;
  state.selected = new Set([...state.selected].filter((id) => profiles.some((p) => p.id === id)));
  state.states = {};
  // The list response already carries each profile's running state (one request, no rate-limit pressure).
  if (!state.trash) for (const p of profiles) state.states[p.id] = p.state;
  state.sig = signature();
}
export function signature() { return JSON.stringify(state.profiles.map((p) => [p.id, p.name, p.color, p.state && p.state.running, p.proxyCheck, p.tags, p.notes, p.status, p.proxy && p.proxy.host, p.group, p.favorite, p.pinned, p.lastUsedAt, p.launchCount, p.windowMode, p.fingerprint && p.fingerprint.preset])); }
export async function quietRefresh() {
  if (!state.token || document.hidden || (state.view !== 'profiles' && state.view !== 'trash')) return;
  if (state.busy.size || state.checking.size || document.querySelector('dialog[open]') || document.querySelector('.menu')) return;
  try {
    const { profiles } = await api('GET', '/profiles' + (state.trash ? '?trash=1' : ''));
    const before = state.sig;
    applyProfiles(profiles);
    if (state.sig !== before) emit('render');
  } catch { /* transient */ }
  checkEngine();
}

export function isRunning(p) { const st = state.states[p.id]; return !!(st && st.running); }
export function nameOf(id) { const p = state.profiles.find((x) => x.id === id); return p ? p.name : String(id).slice(0, 8); }
export async function quietProfiles() {
  try { state.profiles = (await api('GET', '/profiles')).profiles; } catch { /* keep what we have */ }
}
