// Templates view.
import { $, el, btn, showTable } from '../core/dom.js';
import { parseTags, enc, lines } from '../core/util.js';
import { api } from '../core/api.js';
import { msg } from '../core/toast.js';
import { registerView, registerSidebarItem } from '../registry.js';

// ---------- templates ----------
async function loadTemplates() {
  try {
    const { templates } = await api('GET', '/templates');
    showTable('t-table', ['Name', 'Name pattern', 'Group', 'Tags', 'Start URLs', 'Actions'], templates.map((t) => [
      t.name, t.namePattern || '', t.group || '', (t.tags || []).join(', '), (t.startUrls || []).join(' '),
      el('div', { class: 'rowactions' },
        btn('Create profiles...', async () => {
          const n = Number(prompt('How many profiles to create from "' + t.name + '"?', '1'));
          if (!Number.isInteger(n) || n < 1) return;
          try {
            const r = await api('POST', '/profiles/from-template', { templateId: t.id, count: n });
            msg(`Created ${r.created.length} profile(s)`);
          } catch (e) { msg(e.message, true); }
        }),
        btn('Delete', async () => {
          if (!confirm(`Delete template "${t.name}"?`)) return;
          try { await api('DELETE', `/templates/${enc(t.id)}`); await loadTemplates(); } catch (e) { msg(e.message, true); }
        }, 'danger')),
    ]), 'No templates yet.');
  } catch (e) { msg(e.message, true); }
}
async function saveTemplate(ev) {
  ev.preventDefault();
  $('t-err').textContent = '';
  try {
    const body = { name: $('t-name').value.trim(), fingerprint: { os: $('t-os').value } };
    const pat = $('t-pattern').value.trim(); if (pat) body.namePattern = pat;
    const g = $('t-group').value.trim(); if (g) body.group = g;
    const tags = parseTags($('t-tags').value); if (tags.length) body.tags = tags;
    const urls = lines($('t-urls').value); if (urls.length) body.startUrls = urls;
    const notes = $('t-notes').value; if (notes) body.notes = notes;
    await api('POST', '/templates', body);
    $('tpl-form').reset();
    await loadTemplates();
    msg('Template saved');
  } catch (e) { $('t-err').textContent = e.message; }
}

function init() {
  $('tpl-form').addEventListener('submit', saveTemplate);
}

registerView({ id: 'templates', elId: 'view-templates', show: loadTemplates, init });
registerSidebarItem({ id: 'templates', domId: 'tab-templates', label: 'Templates', icon: 'copy', order: 60, section: 'views', view: 'templates' });
