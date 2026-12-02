// Session bundle export / import dialog.
import { $, el, say } from '../core/dom.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { load, nameOf, quietProfiles } from '../core/data.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- session bundles ----------
async function openSessions() {
  say('ss-msg', ''); $('ss-result').replaceChildren();
  await quietProfiles();
  const box = $('ss-profiles');
  box.replaceChildren(el('strong', { text: 'Profiles to export (must be stopped)' }));
  for (const p of state.profiles) {
    const cb = el('input', { type: 'checkbox', value: p.id });
    cb.checked = state.selected.has(p.id);
    box.append(el('label', { class: 'inline' }, cb, el('span', { text: p.name })));
  }
  if (!state.profiles.length) box.append(el('p', { class: 'hint', text: 'No profiles.' }));
  $('dlg-sessions').showModal();
}
function closeSessions() { for (const i of ['ss-pw', 'ss-ipw']) $(i).value = ''; $('ss-result').replaceChildren(); $('dlg-sessions').close(); }
async function ssExport(ev) {
  ev.preventDefault();
  try {
    const ids = [...$('ss-profiles').querySelectorAll('input')].filter((i) => i.checked).map((i) => i.value);
    if (!ids.length) throw new Error('Tick at least one profile');
    const body = { ids, path: $('ss-path').value.trim(), password: $('ss-pw').value, includeData: $('ss-data').checked, oversize: $('ss-over').value };
    const mb = $('ss-max').value.trim(); if (mb) body.maxMBPerProfile = Number(mb);
    if ($('ss-overwrite').checked) body.overwrite = true;
    say('ss-msg', 'Exporting... this can take a while for large profiles.');
    const r = await api('POST', '/export-sessions', body);
    $('ss-pw').value = '';
    say('ss-msg', `Exported ${r.profiles} profile(s), ${r.withData.length} with browser data (${Math.ceil(r.bytes / 1024)} KB) to ${r.path}.`);
    $('ss-result').replaceChildren(...r.skipped.map((s) => el('p', { class: 'err', text: `Skipped ${nameOf(s.id)}: ${s.reason}` })));
  } catch (e) { say('ss-msg', e.message, true); }
}
async function ssImport(ev) {
  ev.preventDefault();
  try {
    say('ss-msg', 'Importing...');
    const r = await api('POST', '/import-sessions', { path: $('ss-ipath').value.trim(), password: $('ss-ipw').value });
    $('ss-ipw').value = '';
    say('ss-msg', `Imported ${r.created.length} profile(s); ${r.errors.length} error(s).`, r.errors.length > 0);
    $('ss-result').replaceChildren(...r.created.map((c) => el('p', { text: c.name + (c.dataRestored ? ' (browser data restored)' : '') })), ...r.errors.map((x) => el('p', { class: 'err', text: x.sourceId + ': ' + x.message })));
    await load();
  } catch (e) { say('ss-msg', e.message, true); }
}

function init() {
  $('ss-export').addEventListener('submit', ssExport);
  $('ss-import').addEventListener('submit', ssImport);
  $('ss-close').addEventListener('click', closeSessions);
}

registerDialog({ id: 'sessions', open: openSessions, init });
registerSidebarItem({ id: 'sessions', domId: 'btn-sessions', label: 'Sessions', icon: 'archive', order: 40, section: 'tools', dialog: 'sessions' });
