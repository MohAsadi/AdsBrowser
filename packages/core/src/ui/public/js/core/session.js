// Session token handling and inactivity logout. The token lives in sessionStorage only and is dropped after 15 minutes idle.
import { t } from './i18n.js';
import { state } from './state.js';
import { $ } from './dom.js';
import { msg } from './toast.js';
import { setUnauthorizedHandler } from './api.js';
import { listViews } from '../registry.js';

export const TOKEN_KEY = 'abx.session';
export const IDLE_MS = 15 * 60 * 1000;
let idleTimer = 0;

export function saveToken(t) { state.token = t; try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* ignore */ } }
export function loadStoredToken() { try { state.token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch { /* ignore */ } }
export function logout() {
  state.token = '';
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  clearTimeout(idleTimer); idleTimer = 0;
  for (const d of document.querySelectorAll('dialog[open]')) d.close(); // 'close' handler wipes secret fields
  $('engine-warn').hidden = true;
  showLogin();
}
export function showLogin() {
  $('login').hidden = false; $('btn-logout').hidden = true;
  for (const id of new Set([...listViews().map((v) => v.elId), 'topbar'])) { const n = id && $(id); if (n) n.hidden = true; }
  $('token-input').focus();
}

// ---------- inactivity logout ----------
export function bumpIdle() {
  if (!state.token) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { logout(); msg(t('core.session.idle', 'Signed out after 15 minutes of inactivity.'), true); }, IDLE_MS);
}
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) document.addEventListener(ev, bumpIdle, { capture: true, passive: true });
setUnauthorizedHandler(logout);
