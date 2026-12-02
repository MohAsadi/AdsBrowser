// Profile statuses dialog.
import { $, el, btn, say, guard } from '../core/dom.js';
import { enc } from '../core/util.js';
import { api } from '../core/api.js';
import { load } from '../core/data.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- statuses ----------
async function renderStatuses() {
  const ul = $('st-list');
  try {
    const { statuses } = await api('GET', '/statuses');
    ul.replaceChildren(...statuses.map((n) => el('li', null,
      el('span', { text: n }),
      btn('Rename', guard('st-msg', async () => {
        const to = (prompt('New name for "' + n + '":', n) || '').trim();
        if (!to || to === n) return;
        const r = await api('PATCH', `/statuses/${enc(n)}`, { name: to });
        say('st-msg', `Renamed; ${r.updated} profile(s) updated.`); await renderStatuses(); await load();
      })),
      btn('Delete', guard('st-msg', async () => {
        if (!confirm(`Delete status "${n}"? It is cleared from profiles that use it.`)) return;
        const r = await api('DELETE', `/statuses/${enc(n)}`);
        say('st-msg', `Deleted; cleared on ${r.cleared} profile(s).`); await renderStatuses(); await load();
      }), 'danger'))));
    if (!statuses.length) ul.append(el('li', { class: 'hint', text: 'No statuses yet.' }));
  } catch (e) { ul.replaceChildren(); say('st-msg', e.message, true); }
}
async function openStatuses() { say('st-msg', ''); $('dlg-status').showModal(); await renderStatuses(); }

function init() {
  $('st-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/statuses', { name: $('st-name').value.trim() }); $('st-name').value = ''; say('st-msg', 'Added.'); await renderStatuses(); }
    catch (err) { say('st-msg', err.message, true); }
  });
  $('st-close').addEventListener('click', () => $('dlg-status').close());
}

registerDialog({ id: 'statuses', open: openStatuses, init });
registerSidebarItem({ id: 'statuses', domId: 'btn-statuses', label: 'Statuses', icon: 'tag', order: 20, section: 'tools', dialog: 'statuses' });
