// Local storage import/export dialog. openDialog("storage", profile).
import { $, say, guard } from '../core/dom.js';
import { enc, lines } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { t, fmtNumber } from '../core/i18n.js';
import { registerDialog } from '../registry.js';

// ---------- local storage ----------
function closeLs() { $('ls-out').value = ''; $('ls-in').value = ''; state.lsProfile = null; $('dlg-ls').close(); }
function openLs(p) {
  state.lsProfile = p; $('ls-name').textContent = p.name;
  $('ls-out').value = ''; $('ls-in').value = ''; say('ls-msg', '');
  $('dlg-ls').showModal();
}
async function lsExport() {
  const origins = lines($('ls-origins').value);
  if (!origins.length) throw new Error(t('dlg.storage.err-origin', 'Enter at least one origin'));
  if (origins.length > 20) throw new Error(t('dlg.storage.err-origins-max', 'At most 20 origins'));
  const d = await api('GET', `/profiles/${enc(state.lsProfile.id)}/localstorage?origins=${enc(origins.join(','))}`);
  $('ls-out').value = JSON.stringify(d.entries, null, 2);
  say('ls-msg', t('dlg.storage.exported', 'Exported {count} item(s) from {origins} origin(s).', { count: fmtNumber(d.count), origins: fmtNumber(d.entries.length) }));
}
async function lsImport() {
  const text = $('ls-in').value;
  if (!text.trim()) throw new Error(t('dlg.storage.err-empty', 'Paste local storage JSON first'));
  let v;
  try { v = JSON.parse(text); } catch { throw new Error(t('dlg.storage.err-json', 'Not valid JSON')); }
  const entries = Array.isArray(v) ? v : v && typeof v === 'object' ? v.entries : null;
  if (!Array.isArray(entries)) throw new Error(t('dlg.storage.err-shape', 'Expected an array of origin/items objects'));
  const d = await api('POST', `/profiles/${enc(state.lsProfile.id)}/localstorage`, { entries });
  $('ls-in').value = '';
  say('ls-msg', t('dlg.storage.imported', 'Imported {count} item(s) into {origins} origin(s).', { count: fmtNumber(d.imported), origins: fmtNumber(d.origins) }));
}
async function lsCopy() {
  const box = $('ls-out');
  try { await navigator.clipboard.writeText(box.value); } catch { box.select(); document.execCommand('copy'); }
  say('ls-msg', t('dlg.storage.copied', 'Copied.'));
}

function init() {
  $('ls-export').addEventListener('click', guard('ls-msg', lsExport));
  $('ls-import').addEventListener('click', guard('ls-msg', lsImport));
  $('ls-copy').addEventListener('click', lsCopy);
  $('ls-close').addEventListener('click', closeLs);
  $('dlg-ls').addEventListener('cancel', () => { $('ls-out').value = ''; $('ls-in').value = ''; });
}

registerDialog({ id: 'storage', open: openLs, init });
