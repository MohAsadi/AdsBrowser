// Actions on profiles shared by cards, menus, bulk bar and dialogs.
import { t, fmtNumber } from './i18n.js';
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
    toast(p.proxyCheck && p.proxyCheck.ok ? 'ok' : 'err', p.proxyCheck && p.proxyCheck.ok ? t('core.actions.proxyOk', 'Proxy works for {name}', { name: p.name }) : t('core.actions.proxyFailedFor', 'Proxy check failed for {name}', { name: p.name }), p.proxyCheck && p.proxyCheck.ok ? describeCheck(p.proxyCheck) : (p.proxyCheck && p.proxyCheck.error) || '');
  } catch (e) {
    toast('err', t('core.actions.proxyFailed', 'Proxy check failed'), e.status === 404 ? t('core.actions.proxyUnsupported', 'This server version does not support proxy checks yet.') : explainProxyError(e.message));
  }
  state.checking.delete(p.id);
  state.sig = signature();
  emit('render');
}
export async function act(fn, okText) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  await load();
  if (err) msg(err.message, true); else msg(okText || t('core.actions.done', 'Done'));
}
// ---------- launch / stop ----------
const warnText = (code) => ({
  engine_drift: () => t('core.actions.warn.engineDrift', 'The browser engine binary differs from the one this profile was pinned to. Launched anyway; re-pin the profile if the change is expected.'),
  engine_unverified: () => t('core.actions.warn.engineUnverified', 'The engine binary could not be hashed, so it was not verified.'),
  geo_fail_open: () => t('core.actions.warn.geoFailOpen', 'The proxy exit-IP lookup failed; the profile launched without timezone/locale matching.'),
  webrtc_forced: () => t('core.actions.warn.webrtcForced', 'WebRTC was restricted because a proxy is in use.'),
}[code] || (() => ''))();
export function describeLaunchError(e) {
  const m = e.message || t('core.actions.launchFailed', 'Launch failed');
  if (/password protected|wrong or missing password/i.test(m) || e.status === 423) return { kind: 'locked', title: t('core.actions.lockedTitle', 'Profile is locked'), text: t('core.actions.lockedText', 'Enter the profile password to launch it.') };
  if (/engine binary|verify the engine|engine_drift/i.test(m)) return { kind: 'engine_drift', title: t('core.actions.driftTitle', 'Engine changed (engine_drift)'), text: t('core.actions.driftText', '{message} Re-pin the profile to the current engine to accept the change.', { message: m }) };
  if (/geo lookup|geo_lookup/i.test(m)) return { kind: 'geo', title: t('core.actions.geoTitle', 'Proxy geo lookup failed (geo_lookup_failed)'), text: t('core.actions.geoText', 'The launch was refused so your real location cannot leak. Test the proxy, then try again. {message}', { message: m }) };
  if (/already running/i.test(m)) return { kind: 'running', title: t('core.actions.runningTitle', 'Already running'), text: m };
  if (/no engine|engine not found/i.test(m)) return { kind: 'engine', title: t('core.actions.noEngineTitle', 'No browser engine found'), text: m };
  return { kind: 'other', title: t('core.actions.launchErrTitle', 'Could not launch'), text: m };
}
export async function launch(p, password) {
  if (p.passwordProtected && password === undefined) return openDialog('password', { mode: 'start', p });
  state.busy.add(p.id); emit('render');
  try {
    const r = await api('POST', `/profiles/${enc(p.id)}/start`, { headless: false, ...(password !== undefined ? { password } : {}) });
    state.endpoints[p.id] = r.wsEndpoint;
    toast('ok', t('core.actions.launched', 'Launched {name}', { name: p.name }), r.geo && (r.geo.country || r.geo.timezone) ? t('core.actions.exitLocation', 'Exit location: {place}', { place: [r.geo.city, r.geo.country, r.geo.timezone].filter(Boolean).join(', ') }) : '');
    for (const w of r.warnings || []) toast('warn', w.code ? w.code.replace(/_/g, ' ') : t('core.actions.warning', 'Warning'), warnText(w.code) || w.message || String(w));
    if (r.emulationLimitations && r.emulationLimitations.length) toast('warn', t('core.actions.emuLimits', 'Emulation limits'), r.emulationLimitations.join('; '));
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
  try { await api('POST', `/profiles/${enc(p.id)}/stop`, {}); toast('ok', t('core.actions.stopped', 'Stopped {name}', { name: p.name })); }
  catch (e) { toast('err', t('core.actions.stopFailed', 'Could not stop'), e.message); }
  state.busy.delete(p.id);
  await load();
}
/** Server-side duplicate: copies the real proxy credentials, start pages, bookmarks, extensions, status, tags, notes and folder; new fingerprint seed. */
export async function duplicate(p, opts) {
  try {
    const r = await api('POST', `/profiles/${enc(p.id)}/duplicate`, opts || {});
    await load();
    const n = (r.profiles || []).length;
    toast('ok', n > 1 ? t('core.actions.copies', 'Created {count} copies', { count: fmtNumber(n) }) : t('core.actions.duplicated', 'Profile duplicated'), t('core.actions.dupNote', 'The copy has a new fingerprint seed; the proxy login was copied on the server.'));
    return r.profiles || [];
  } catch (e) { toast('err', t('core.actions.dupFailed', 'Could not duplicate'), e.message); return []; }
}
/** Star / pin toggle (POST /profiles/:id/meta). */
export async function setFlag(p, flag, value) {
  try { await api('POST', `/profiles/${enc(p.id)}/meta`, { [flag]: value }); p[flag] = value; await load(); }
  catch (e) { toast('err', t('core.actions.updateFailed', 'Could not update'), e.message); }
}
// ---------- quick profile ----------
export async function quick() {
  try {
    const r = await api('POST', '/profiles/quick', { start: true });
    await load();
    toast('ok', t('core.actions.quickStarted', 'Temporary profile started'), t('core.actions.quickNote', 'It is wiped when it stops, unless you choose Keep in its menu.'));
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
  msg(fail ? t('core.actions.bulkFail', '{ok} ok, {fail} failed ({error})', { ok: fmtNumber(ids.length - fail), fail: fmtNumber(fail), error: last }) : t('core.actions.bulkDone', '{label}: {count} done', { label, count: fmtNumber(ids.length) }), fail > 0);
}
