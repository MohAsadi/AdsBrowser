// Local storage import/export dialog. openDialog("storage", profile).
import { $, say, guard } from '../core/dom.js';
import { enc, lines } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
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
  if (!origins.length) throw new Error('Enter at least one origin');
  if (origins.length > 20) throw new Error('At most 20 origins');
  const d = await api('GET', `/profiles/${enc(state.lsProfile.id)}/localstorage?origins=${enc(origins.join(','))}`);
  $('ls-out').value = JSON.stringify(d.entries, null, 2);
  say('ls-msg', `Exported ${d.count} item(s) from ${d.entries.length} origin(s).`);
}
async function lsImport() {
  const text = $('ls-in').value;
  if (!text.trim()) throw new Error('Paste local storage JSON first');
  let v;
  try { v = JSON.parse(text); } catch { throw new Error('Not valid JSON'); }
  const entries = Array.isArray(v) ? v : v && typeof v === 'object' ? v.entries : null;
  if (!Array.isArray(entries)) throw new Error('Expected an array of {origin, items}');
  const d = await api('POST', `/profiles/${enc(state.lsProfile.id)}/localstorage`, { entries });
  $('ls-in').value = '';
  say('ls-msg', `Imported ${d.imported} item(s) into ${d.origins} origin(s).`);
}
async function lsCopy() {
  const t = $('ls-out');
  try { await navigator.clipboard.writeText(t.value); } catch { t.select(); document.execCommand('copy'); }
  say('ls-msg', 'Copied.');
}

function init() {
  $('ls-export').addEventListener('click', guard('ls-msg', lsExport));
  $('ls-import').addEventListener('click', guard('ls-msg', lsImport));
  $('ls-copy').addEventListener('click', lsCopy);
  $('ls-close').addEventListener('click', closeLs);
  $('dlg-ls').addEventListener('cancel', () => { $('ls-out').value = ''; $('ls-in').value = ''; });
}

registerDialog({ id: 'storage', open: openLs, init });
