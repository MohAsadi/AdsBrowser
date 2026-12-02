// Bulk import dialog (CSV / TSV / TXT / XLSX).
import { $, el, say, guard } from '../core/dom.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { load } from '../core/data.js';
import { t, fmtNumber } from '../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- bulk import ----------
function openImport() { say('im-msg', ''); $('im-errors').replaceChildren(); $('dlg-import').showModal(); }
function closeImport() { state.imXlsx = null; $('im-text').value = ''; $('im-file').value = ''; $('dlg-import').close(); }
async function doImport(dry) {
  const text = $('im-text').value;
  if (!state.imXlsx && !text.trim()) throw new Error(t('dlg.bulk-import.err-empty', 'Paste or load some text first'));
  const body = state.imXlsx ? { xlsx: state.imXlsx.b64, dryRun: dry } : { text, dryRun: dry };
  const d = $('im-delim').value; if (d) body.delimiter = d === 'tab' ? '\t' : d;
  const dn = $('im-default').value.trim(); if (dn) body.defaultName = dn;
  const r = await api('POST', '/profiles/import', body);
  const v = { created: fmtNumber(r.created.length), skipped: fmtNumber(r.errors.length), dups: fmtNumber(r.duplicates.length) };
  const summary = r.duplicates.length
    ? (dry ? t('dlg.bulk-import.result-dry-dups', 'Would create {created} profile(s); {skipped} row(s) skipped ({dups} duplicate names).', v) : t('dlg.bulk-import.result-dups', 'Created {created} profile(s); {skipped} row(s) skipped ({dups} duplicate names).', v))
    : (dry ? t('dlg.bulk-import.result-dry', 'Would create {created} profile(s); {skipped} row(s) skipped.', v) : t('dlg.bulk-import.result', 'Created {created} profile(s); {skipped} row(s) skipped.', v));
  say('im-msg', summary, r.errors.length > 0);
  $('im-errors').replaceChildren(...r.errors.slice(0, 200).map((e) => el('li', { class: 'err', text: t('dlg.bulk-import.line-error', 'line {line}: {message}', { line: e.line, message: e.message }) })));
  if (!dry) await load();
}

function init() {
  $('im-dry').addEventListener('click', guard('im-msg', () => doImport(true)));
  $('im-go').addEventListener('click', guard('im-msg', () => doImport(false)));
  $('im-close').addEventListener('click', closeImport);
  $('im-file').addEventListener('change', guard('im-msg', async () => {
    const f = $('im-file').files[0];
    if (!f) return;
    state.imXlsx = null;
    if (/\.xlsx$/i.test(f.name)) {
      if (f.size > 8 * 1024 * 1024) throw new Error(t('dlg.bulk-import.err-xlsx-size', 'Workbook is larger than 8 MB'));
      const b64 = await new Promise((ok, no) => {
        const fr = new FileReader();
        fr.onload = () => ok(String(fr.result).slice(String(fr.result).indexOf(',') + 1));
        fr.onerror = () => no(new Error(t('dlg.bulk-import.err-read', 'Could not read the file')));
        fr.readAsDataURL(f);
      });
      state.imXlsx = { b64, name: f.name };
      $('im-text').value = '';
      say('im-msg', t('dlg.bulk-import.xlsx-loaded', 'Workbook loaded: {name} (first sheet). Press Validate or Import.', { name: f.name }));
      return;
    }
    if (f.size > 1000000) throw new Error(t('dlg.bulk-import.err-size', 'File is larger than 1 MB'));
    $('im-text').value = await f.text();
  }));
}

registerDialog({ id: 'import', open: openImport, init });
registerSidebarItem({ id: 'import', domId: 'btn-import', label: () => t('dlg.bulk-import.nav', 'Bulk import'), icon: 'upload', order: 10, section: 'tools', dialog: 'import' });
