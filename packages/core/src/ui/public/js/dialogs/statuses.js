// Profile statuses dialog.
import { $, el, btn, say, guard } from '../core/dom.js';
import { enc } from '../core/util.js';
import { api } from '../core/api.js';
import { load } from '../core/data.js';
import { t, fmtNumber } from '../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- statuses ----------
async function renderStatuses() {
  const ul = $('st-list');
  try {
    const { statuses } = await api('GET', '/statuses');
    ul.replaceChildren(...statuses.map((n) => el('li', null,
      el('span', { text: n }),
      btn(t('dlg.statuses.rename', 'Rename'), guard('st-msg', async () => {
        const to = (prompt(t('dlg.statuses.rename-prompt', 'New name for "{name}":', { name: n }), n) || '').trim();
        if (!to || to === n) return;
        const r = await api('PATCH', `/statuses/${enc(n)}`, { name: to });
        say('st-msg', t('dlg.statuses.renamed', 'Renamed; {count} profile(s) updated.', { count: fmtNumber(r.updated) })); await renderStatuses(); await load();
      })),
      btn(t('dlg.statuses.delete', 'Delete'), guard('st-msg', async () => {
        if (!confirm(t('dlg.statuses.confirm-delete', 'Delete status "{name}"? It is cleared from profiles that use it.', { name: n }))) return;
        const r = await api('DELETE', `/statuses/${enc(n)}`);
        say('st-msg', t('dlg.statuses.deleted', 'Deleted; cleared on {count} profile(s).', { count: fmtNumber(r.cleared) })); await renderStatuses(); await load();
      }), 'danger'))));
    if (!statuses.length) ul.append(el('li', { class: 'hint', text: t('dlg.statuses.none', 'No statuses yet.') }));
  } catch (e) { ul.replaceChildren(); say('st-msg', e.message, true); }
}
async function openStatuses() { say('st-msg', ''); $('dlg-status').showModal(); await renderStatuses(); }

function init() {
  $('st-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/statuses', { name: $('st-name').value.trim() }); $('st-name').value = ''; say('st-msg', t('dlg.statuses.added', 'Added.')); await renderStatuses(); }
    catch (err) { say('st-msg', err.message, true); }
  });
  $('st-close').addEventListener('click', () => $('dlg-status').close());
}

registerDialog({ id: 'statuses', open: openStatuses, init });
registerSidebarItem({ id: 'statuses', domId: 'btn-statuses', label: () => t('dlg.statuses.nav', 'Statuses'), icon: 'tag', order: 20, section: 'tools', dialog: 'statuses' });
