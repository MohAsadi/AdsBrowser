// Engine status (stock-engine warning banner + status bar).
import { t, fmtNumber } from './i18n.js';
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
  $('sb-engine').textContent = t('core.status.engine', 'Engine: {engine}', { engine: (typeof st.engine === 'string' ? st.engine : t('core.status.unknown', 'unknown')) + (ver ? ' ' + ver : '') });
  $('sb-running').textContent = t('core.status.running', '{count} running', { count: fmtNumber(runningCount()) });
  $('sb-conn').textContent = typeof st.kdf === 'string' ? t('core.status.kdf', 'Store KDF: {kdf}', { kdf: st.kdf }) : '';
}
