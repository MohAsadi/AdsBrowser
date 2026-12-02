// Tag manager (rename / merge / delete / colour) and status colours (a panel in Settings). Colours tint chips in the profile list.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { load } from '../../core/data.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { askText, askConfirm } from '../../core/ask.js';
import { org, refreshOrganizer, tint } from '../../core/organizer.js';
import { loadCss } from '../../core/css.js';
import { registerDialog, registerSidebarItem, registerSettingsPanel } from '../../registry.js';

loadCss('profiles');
let dlg, body;

async function act(path, payload, okText) {
  try {
    const r = await api('POST', path, payload);
    if (okText) toast('ok', okText(r));
  } catch (e) { toast('err', 'Could not update', e.message); return; }
  await load();
  await refreshOrganizer();
  render();
}
function render() {
  if (!body) return;
  const rows = org.tags.map((t) => {
    const color = el('input', { type: 'color', value: t.color || '#64748b', 'aria-label': 'Colour of tag ' + t.tag });
    color.addEventListener('change', () => act('/tags/color', { tag: t.tag, color: color.value }));
    const clear = el('button', { type: 'button', class: 'ghost', text: 'No colour', ...(t.color ? {} : { disabled: '' }) });
    clear.addEventListener('click', () => act('/tags/color', { tag: t.tag, color: null }));
    const ren = el('button', { type: 'button', text: 'Rename / merge...' });
    ren.addEventListener('click', async () => {
      const to = await askText(`Rename "${t.tag}"`, { label: 'New name', value: t.tag, okText: 'Rename', hint: 'If the new name is an existing tag, the two are merged.', maxLength: 100 });
      if (to !== null && to !== t.tag) await act('/tags/rename', { from: t.tag, to }, (r) => (r.merged ? `Merged into "${to}" (${r.updated} profiles)` : `Renamed on ${r.updated} profile(s)`));
    });
    const del = el('button', { type: 'button', class: 'danger', text: 'Delete' });
    del.addEventListener('click', async () => { if (await askConfirm('Delete tag', `Remove "${t.tag}" from ${t.count} profile(s)?`, 'Delete tag', true)) await act('/tags/delete', { tag: t.tag }, (r) => `Removed from ${r.updated} profile(s)`); });
    return el('tr', null, el('td', null, tint(el('span', { class: 'tag', text: t.tag }), t.color)), el('td', { text: String(t.count) }), el('td', null, color, clear), el('td', null, el('div', { class: 'rowactions' }, ren, del)));
  });
  body.replaceChildren(rows.length
    ? el('div', { class: 'tablewrap' }, el('table', null, el('thead', null, el('tr', null, ...['Tag', 'Profiles', 'Colour', 'Actions'].map((h) => el('th', { scope: 'col', text: h })))), el('tbody', null, ...rows)))
    : el('p', { class: 'hint', text: 'No tags yet. Add tags when you create or edit a profile, or from the bulk bar.' }));
}
async function open() {
  if (!dlg) { dlg = createDialog({ id: 'dlg-tagmgr', title: 'Tags', wide: true }); body = dlg.body; }
  await refreshOrganizer();
  render();
  dlg.dialog.showModal();
}
registerDialog({ id: 'tagmgr', open });
registerSidebarItem({ id: 'tagmgr', domId: 'btn-tagmgr', label: 'Tags', icon: 'tag', order: 35, section: 'tools', dialog: 'tagmgr' });

// ---- status colours (Settings panel) ----
let panel;
function renderStatuses() {
  if (!panel) return;
  const rows = org.statuses.map((s) => {
    const c = el('input', { type: 'color', value: org.statusColors[s] || '#64748b', 'aria-label': 'Colour of status ' + s });
    c.addEventListener('change', async () => { try { const r = await api('POST', '/status-colors', { status: s, color: c.value }); org.statusColors = r.statusColors; await load(); } catch (e) { toast('err', 'Could not save colour', e.message); } });
    const clear = el('button', { type: 'button', class: 'ghost', text: 'Clear' });
    clear.addEventListener('click', async () => { try { const r = await api('POST', '/status-colors', { status: s, color: null }); org.statusColors = r.statusColors; renderStatuses(); await load(); } catch (e) { toast('err', 'Could not clear', e.message); } });
    return el('div', { class: 'row nowrap' }, tint(el('span', { class: 'chip status-chip', text: s }), org.statusColors[s]), c, clear);
  });
  panel.replaceChildren(rows.length ? el('div', { class: 'stack' }, ...rows) : el('p', { class: 'hint', text: 'No statuses yet (Tools > Statuses).' }));
}
registerSettingsPanel({
  id: 'status-colors', label: 'Status colours', order: 40,
  build: (box) => { box.append(el('p', { class: 'hint', text: 'Colours apply immediately to status chips in the profile list.' })); panel = el('div'); box.append(panel); },
  onOpen: async () => { await refreshOrganizer(); renderStatuses(); },
});
