// Cookie import/export dialog. openDialog("cookies", profile).
import { $, say, guard } from '../core/dom.js';
import { enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { t, fmtNumber } from '../core/i18n.js';
import { registerDialog } from '../registry.js';

// ---------- cookies ----------
function openCookies(p) {
  state.ckProfile = p; $('ck-name').textContent = p.name;
  $('ck-out').value = ''; $('ck-in').value = ''; say('ck-msg', '');
  $('dlg-cookies').showModal();
}
function closeCookies() { $('ck-out').value = ''; $('ck-in').value = ''; state.ckProfile = null; $('dlg-cookies').close(); }
async function ckExport() {
  const d = await api('GET', `/profiles/${enc(state.ckProfile.id)}/cookies?format=${enc($('ck-format').value)}`);
  $('ck-out').value = d.data;
  say('ck-msg', t('dlg.cookies.exported', 'Exported {count} cookie(s).', { count: fmtNumber(d.count) }));
}
async function ckImport() {
  const data = $('ck-in').value;
  if (!data.trim()) throw new Error(t('dlg.cookies.err-empty', 'Paste cookies first'));
  const d = await api('POST', `/profiles/${enc(state.ckProfile.id)}/cookies`, { data });
  $('ck-in').value = '';
  say('ck-msg', t('dlg.cookies.imported', 'Imported {count} cookie(s).', { count: fmtNumber(d.imported) }));
}
async function ckCopy() {
  const box = $('ck-out');
  try { await navigator.clipboard.writeText(box.value); } catch { box.select(); document.execCommand('copy'); }
  say('ck-msg', t('dlg.cookies.copied', 'Copied.'));
}

function init() {
  $('ck-export').addEventListener('click', guard('ck-msg', ckExport));
  $('ck-import').addEventListener('click', guard('ck-msg', ckImport));
  $('ck-copy').addEventListener('click', ckCopy);
  $('ck-close').addEventListener('click', closeCookies);
  $('dlg-cookies').addEventListener('cancel', () => { $('ck-out').value = ''; $('ck-in').value = ''; });
}

registerDialog({ id: 'cookies', open: openCookies, init });
