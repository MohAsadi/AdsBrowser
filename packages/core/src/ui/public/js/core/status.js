// Engine status (stock-engine warning banner + status bar).
import { $ } from './dom.js';
import { state } from './state.js';
import { api } from './api.js';

// ---------- stock-engine warning ----------
export async function checkEngine() {
  try {
    const st = await api('GET', '/status');
    state.status = st;
    const stock = !!st && typeof st.engine === 'string' && st.engine.startsWith('stock');
    $('engine-warn').hidden = !stock;
    renderStatusBar();
  } catch { /* leave the banner as is */ }
}
export function runningCount() {
  const st = state.status;
  if (st) {
    if (typeof st.running === 'number') return st.running;
    if (Array.isArray(st.runningProfiles)) return st.runningProfiles.length;
    if (Array.isArray(st.running)) return st.running.length;
  }
  return Object.values(state.states).filter((s) => s && s.running).length;
}
export function renderStatusBar() {
  const st = state.status || {};
  const ver = st.engineVersion || st.version || '';
  $('sb-engine').textContent = 'Engine: ' + (typeof st.engine === 'string' ? st.engine : 'unknown') + (ver ? ' ' + ver : '');
  $('sb-running').textContent = runningCount() + ' running';
  $('sb-conn').textContent = typeof st.kdf === 'string' ? 'Store KDF: ' + st.kdf : '';
}
