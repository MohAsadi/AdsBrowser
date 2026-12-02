// Actions on profiles shared by cards, menus, bulk bar and dialogs.
import { describeCheck, explainProxyError, enc } from './util.js';
import { state } from './state.js';
import { api } from './api.js';
import { toast, msg } from './toast.js';
import { load, signature } from './data.js';
import { emit } from './bus.js';
import { openDialog } from '../registry.js';

export async function checkProxy(p) {
  state.checking.add(p.id); emit('render');
  try {
    const c = await api('POST', `/profiles/${enc(p.id)}/proxy-check`, {});
    p.proxyCheck = c && c.proxyCheck ? c.proxyCheck : c;
    toast(p.proxyCheck && p.proxyCheck.ok ? 'ok' : 'err', p.proxyCheck && p.proxyCheck.ok ? `Proxy works for ${p.name}` : `Proxy check failed for ${p.name}`, p.proxyCheck && p.proxyCheck.ok ? describeCheck(p.proxyCheck) : (p.proxyCheck && p.proxyCheck.error) || '');
  } catch (e) {
    toast('err', 'Proxy check failed', e.status === 404 ? 'This server version does not support proxy checks yet.' : explainProxyError(e.message));
  }
  state.checking.delete(p.id);
  state.sig = signature();
  emit('render');
}
export async function act(fn, okText) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  await load();
  if (err) msg(err.message, true); else msg(okText || 'Done');
}
// ---------- launch / stop ----------
const WARN_TEXT = {
  engine_drift: 'The browser engine binary differs from the one this profile was pinned to. Launched anyway; re-pin the profile if the change is expected.',
  engine_unverified: 'The engine binary could not be hashed, so it was not verified.',
  geo_fail_open: 'The proxy exit-IP lookup failed; the profile launched without timezone/locale matching.',
  webrtc_forced: 'WebRTC was restricted because a proxy is in use.',
};
export function describeLaunchError(e) {
  const m = e.message || 'Launch failed';
  if (/password protected|wrong or missing password/i.test(m) || e.status === 423) return { kind: 'locked', title: 'Profile is locked', text: 'Enter the profile password to launch it.' };
  if (/engine binary|verify the engine|engine_drift/i.test(m)) return { kind: 'engine_drift', title: 'Engine changed (engine_drift)', text: m + ' Re-pin the profile to the current engine to accept the change.' };
  if (/geo lookup|geo_lookup/i.test(m)) return { kind: 'geo', title: 'Proxy geo lookup failed (geo_lookup_failed)', text: 'The launch was refused so your real location cannot leak. Test the proxy, then try again. ' + m };
  if (/already running/i.test(m)) return { kind: 'running', title: 'Already running', text: m };
  if (/no engine|engine not found/i.test(m)) return { kind: 'engine', title: 'No browser engine found', text: m };
  return { kind: 'other', title: 'Could not launch', text: m };
}
export async function launch(p, password) {
  if (p.passwordProtected && password === undefined) return openDialog('password', { mode: 'start', p });
  state.busy.add(p.id); emit('render');
  try {
    const r = await api('POST', `/profiles/${enc(p.id)}/start`, { headless: false, ...(password !== undefined ? { password } : {}) });
    state.endpoints[p.id] = r.wsEndpoint;
    toast('ok', `Launched ${p.name}`, r.geo && (r.geo.country || r.geo.timezone) ? 'Exit location: ' + [r.geo.city, r.geo.country, r.geo.timezone].filter(Boolean).join(', ') : '');
    for (const w of r.warnings || []) toast('warn', w.code ? w.code.replace(/_/g, ' ') : 'Warning', WARN_TEXT[w.code] || w.message || String(w));
    if (r.emulationLimitations && r.emulationLimitations.length) toast('warn', 'Emulation limits', r.emulationLimitations.join('; '));
    state.busy.delete(p.id);
    await load();
    return true;
  } catch (e) {
    state.busy.delete(p.id);
    const d = describeLaunchError(e);
    if (d.kind === 'locked' && password === undefined) { emit('render'); openDialog('password', { mode: 'start', p }); return false; }
    if (d.kind === 'locked') throw e;
    toast('err', d.title, d.text);
    await load();
    return false;
  }
}
export async function stopProfile(p) {
  state.busy.add(p.id); emit('render');
  try { await api('POST', `/profiles/${enc(p.id)}/stop`, {}); toast('ok', `Stopped ${p.name}`); }
  catch (e) { toast('err', 'Could not stop', e.message); }
  state.busy.delete(p.id);
  await load();
}
/** Server-side duplicate: copies the real proxy credentials, start pages, bookmarks, extensions, status, tags, notes and folder; new fingerprint seed. */
export async function duplicate(p, opts) {
  try {
    const r = await api('POST', `/profiles/${enc(p.id)}/duplicate`, opts || {});
    await load();
    const n = (r.profiles || []).length;
    toast('ok', n > 1 ? `Created ${n} copies` : 'Profile duplicated', 'The copy has a new fingerprint seed; the proxy login was copied on the server.');
    return r.profiles || [];
  } catch (e) { toast('err', 'Could not duplicate', e.message); return []; }
}
/** Star / pin toggle (POST /profiles/:id/meta). */
export async function setFlag(p, flag, value) {
  try { await api('POST', `/profiles/${enc(p.id)}/meta`, { [flag]: value }); p[flag] = value; await load(); }
  catch (e) { toast('err', 'Could not update', e.message); }
}
// ---------- quick profile ----------
export async function quick() {
  try {
    const r = await api('POST', '/profiles/quick', { start: true });
    await load();
    toast('ok', 'Temporary profile started', 'It is wiped when it stops, unless you choose Keep in its menu.');
    if (r.run) state.endpoints[r.profile.id] = r.run.wsEndpoint;
  } catch (e) { msg(e.message, true); }
}

/**
 * Runs fn(id) for every selected profile id (sequentially), then clears the selection, reloads and reports
 * "label: N profile(s) done" or "N ok, M failed (last error)". Shared by built-in and feature bulk actions.
 */
export async function runBulk(label, ids, fn) {
  let fail = 0, last = '';
  for (const id of ids) {
    try { await fn(id); } catch (err) { fail++; last = err.message; }
  }
  state.selected.clear();
  await load();
  msg(fail ? `${ids.length - fail} ok, ${fail} failed (${last})` : `${label}: ${ids.length} profile(s) done`, fail > 0);
}
