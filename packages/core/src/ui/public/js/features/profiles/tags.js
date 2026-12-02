// Tag manager (rename / merge / delete / colour) and status colours (a panel in Settings). Colours tint chips in the profile list.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { load } from '../../core/data.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { askText, askConfirm } from '../../core/ask.js';
import { org, refreshOrganizer, tint } from '../../core/organizer.js';
import { loadCss } from '../../core/css.js';
import { t, tn } from '../../core/i18n.js';
import { registerDialog, registerSidebarItem, registerSettingsPanel } from '../../registry.js';

loadCss('profiles');
let dlg, body;
const nProfiles = (n) => tn('prof.tags.nProfiles', n, { one: '{n} profile', other: '{n} profiles' });

async function act(path, payload, okText) {
  try {
    const r = await api('POST', path, payload);
    if (okText) toast('ok', okText(r));
  } catch (e) { toast('err', t('prof.tags.updateFailed', 'Could not update'), e.message); return; }
  await load();
  await refreshOrganizer();
  render();
}
function render() {
  if (!body) return;
  const rows = org.tags.map((tg) => {
    const color = el('input', { type: 'color', value: tg.color || '#64748b', 'aria-label': t('prof.tags.colorOfTag', 'Colour of tag {tag}', { tag: tg.tag }) });
    color.addEventListener('change', () => act('/tags/color', { tag: tg.tag, color: color.value }));
    const clear = el('button', { type: 'button', class: 'ghost', text: t('prof.tags.noColor', 'No colour'), ...(tg.color ? {} : { disabled: '' }) });
    clear.addEventListener('click', () => act('/tags/color', { tag: tg.tag, color: null }));
    const ren = el('button', { type: 'button', text: t('prof.tags.rename', 'Rename / merge...') });
    ren.addEventListener('click', async () => {
      const to = await askText(t('prof.tags.renameTitle', 'Rename "{tag}"', { tag: tg.tag }), { label: t('prof.tags.newName', 'New name'), value: tg.tag, okText: t('prof.tags.renameOk', 'Rename'), hint: t('prof.tags.renameHint', 'If the new name is an existing tag, the two are merged.'), maxLength: 100 });
      if (to !== null && to !== tg.tag) await act('/tags/rename', { from: tg.tag, to }, (r) => (r.merged ? t('prof.tags.merged', 'Merged into "{to}" ({count})', { to, count: nProfiles(r.updated) }) : t('prof.tags.renamed', 'Renamed on {count}', { count: nProfiles(r.updated) })));
    });
    const del = el('button', { type: 'button', class: 'danger', text: t('prof.tags.delete', 'Delete') });
    del.addEventListener('click', async () => { if (await askConfirm(t('prof.tags.deleteTitle', 'Delete tag'), t('prof.tags.deleteConfirm', 'Remove "{tag}" from {count}?', { tag: tg.tag, count: nProfiles(tg.count) }), t('prof.tags.deleteOk', 'Delete tag'), true)) await act('/tags/delete', { tag: tg.tag }, (r) => t('prof.tags.removed', 'Removed from {count}', { count: nProfiles(r.updated) })); });
    return el('tr', null, el('td', null, tint(el('span', { class: 'tag', text: tg.tag }), tg.color)), el('td', { text: String(tg.count) }), el('td', null, color, clear), el('td', null, el('div', { class: 'rowactions' }, ren, del)));
  });
  body.replaceChildren(rows.length
    ? el('div', { class: 'tablewrap' }, el('table', null, el('thead', null, el('tr', null, ...[t('prof.tags.colTag', 'Tag'), t('prof.tags.colProfiles', 'Profiles'), t('prof.tags.colColor', 'Colour'), t('prof.tags.colActions', 'Actions')].map((h) => el('th', { scope: 'col', text: h })))), el('tbody', null, ...rows)))
    : el('p', { class: 'hint', text: t('prof.tags.empty', 'No tags yet. Add tags when you create or edit a profile, or from the bulk bar.') }));
}
async function open() {
  if (!dlg) { dlg = createDialog({ id: 'dlg-tagmgr', title: t('prof.tags.title', 'Tags'), wide: true }); body = dlg.body; }
  dlg.dialog.querySelector('h2').textContent = t('prof.tags.title', 'Tags'); // the dialog is built once: re-title it in the active language
  await refreshOrganizer();
  render();
  dlg.dialog.showModal();
}
registerDialog({ id: 'tagmgr', open });
registerSidebarItem({ id: 'tagmgr', domId: 'btn-tagmgr', label: () => t('prof.tags.nav', 'Tags'), icon: 'tag', order: 35, section: 'tools', dialog: 'tagmgr' });

// ---- status colours (Settings panel) ----
let panel;
function renderStatuses() {
  if (!panel) return;
  const rows = org.statuses.map((s) => {
    const c = el('input', { type: 'color', value: org.statusColors[s] || '#64748b', 'aria-label': t('prof.tags.colorOfStatus', 'Colour of status {status}', { status: s }) });
    c.addEventListener('change', async () => { try { const r = await api('POST', '/status-colors', { status: s, color: c.value }); org.statusColors = r.statusColors; await load(); } catch (e) { toast('err', t('prof.tags.saveColorFailed', 'Could not save colour'), e.message); } });
    const clear = el('button', { type: 'button', class: 'ghost', text: t('prof.tags.clear', 'Clear') });
    clear.addEventListener('click', async () => { try { const r = await api('POST', '/status-colors', { status: s, color: null }); org.statusColors = r.statusColors; renderStatuses(); await load(); } catch (e) { toast('err', t('prof.tags.clearFailed', 'Could not clear'), e.message); } });
    return el('div', { class: 'row nowrap' }, tint(el('span', { class: 'chip status-chip', text: s }), org.statusColors[s]), c, clear);
  });
  panel.replaceChildren(rows.length ? el('div', { class: 'stack' }, ...rows) : el('p', { class: 'hint', text: t('prof.tags.noStatuses', 'No statuses yet (Tools > Statuses).') }));
}
registerSettingsPanel({
  id: 'status-colors', label: () => t('prof.tags.statusColors', 'Status colours'), order: 40,
  build: (box) => { box.append(el('p', { class: 'hint', text: t('prof.tags.statusColorsHint', 'Colours apply immediately to status chips in the profile list.') })); panel = el('div'); box.append(panel); },
  onOpen: async () => { await refreshOrganizer(); renderStatuses(); },
});
