// Session bundle export / import dialog.
import { $, el, say } from '../core/dom.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { load, nameOf, quietProfiles } from '../core/data.js';
import { t, fmtNumber, fmtBytes } from '../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- session bundles ----------
async function openSessions() {
  say('ss-msg', ''); $('ss-result').replaceChildren();
  await quietProfiles();
  const box = $('ss-profiles');
  box.replaceChildren(el('strong', { text: t('dlg.sessions.profiles', 'Profiles to export (must be stopped)') }));
  for (const p of state.profiles) {
    const cb = el('input', { type: 'checkbox', value: p.id });
    cb.checked = state.selected.has(p.id);
    box.append(el('label', { class: 'inline' }, cb, el('span', { text: p.name })));
  }
  if (!state.profiles.length) box.append(el('p', { class: 'hint', text: t('dlg.sessions.none', 'No profiles.') }));
  $('dlg-sessions').showModal();
}
function closeSessions() { for (const i of ['ss-pw', 'ss-ipw']) $(i).value = ''; $('ss-result').replaceChildren(); $('dlg-sessions').close(); }
async function ssExport(ev) {
  ev.preventDefault();
  try {
    const ids = [...$('ss-profiles').querySelectorAll('input')].filter((i) => i.checked).map((i) => i.value);
    if (!ids.length) throw new Error(t('dlg.sessions.err-none', 'Tick at least one profile'));
    const body = { ids, path: $('ss-path').value.trim(), password: $('ss-pw').value, includeData: $('ss-data').checked, oversize: $('ss-over').value };
    const mb = $('ss-max').value.trim(); if (mb) body.maxMBPerProfile = Number(mb);
    if ($('ss-overwrite').checked) body.overwrite = true;
    say('ss-msg', t('dlg.sessions.exporting', 'Exporting... this can take a while for large profiles.'));
    const r = await api('POST', '/export-sessions', body);
    $('ss-pw').value = '';
    say('ss-msg', t('dlg.sessions.exported', 'Exported {profiles} profile(s), {withData} with browser data ({size}) to {path}.', { profiles: fmtNumber(r.profiles), withData: fmtNumber(r.withData.length), size: fmtBytes(r.bytes), path: r.path }));
    $('ss-result').replaceChildren(...r.skipped.map((s) => el('p', { class: 'err', text: t('dlg.sessions.skipped', 'Skipped {name}: {reason}', { name: nameOf(s.id), reason: s.reason }) })));
  } catch (e) { say('ss-msg', e.message, true); }
}
async function ssImport(ev) {
  ev.preventDefault();
  try {
    say('ss-msg', t('dlg.sessions.importing', 'Importing...'));
    const r = await api('POST', '/import-sessions', { path: $('ss-ipath').value.trim(), password: $('ss-ipw').value });
    $('ss-ipw').value = '';
    say('ss-msg', t('dlg.sessions.imported', 'Imported {created} profile(s); {errors} error(s).', { created: fmtNumber(r.created.length), errors: fmtNumber(r.errors.length) }), r.errors.length > 0);
    $('ss-result').replaceChildren(...r.created.map((c) => el('p', { text: c.dataRestored ? t('dlg.sessions.restored', '{name} (browser data restored)', { name: c.name }) : c.name })), ...r.errors.map((x) => el('p', { class: 'err', text: x.sourceId + ': ' + x.message })));
    await load();
  } catch (e) { say('ss-msg', e.message, true); }
}

function init() {
  $('ss-export').addEventListener('submit', ssExport);
  $('ss-import').addEventListener('submit', ssImport);
  $('ss-close').addEventListener('click', closeSessions);
}

registerDialog({ id: 'sessions', open: openSessions, init });
registerSidebarItem({ id: 'sessions', domId: 'btn-sessions', label: () => t('dlg.sessions.nav', 'Sessions'), icon: 'archive', order: 40, section: 'tools', dialog: 'sessions' });
