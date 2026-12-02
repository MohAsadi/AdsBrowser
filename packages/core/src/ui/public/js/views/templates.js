// Templates view.
import { t, tn } from '../core/i18n.js';
import { $, el, btn, showTable } from '../core/dom.js';
import { parseTags, enc, lines } from '../core/util.js';
import { api } from '../core/api.js';
import { msg } from '../core/toast.js';
import { registerView, registerSidebarItem } from '../registry.js';

// ---------- templates ----------
async function loadTemplates() {
  try {
    const { templates } = await api('GET', '/templates');
    showTable('t-table', [t('view.templates.name', 'Name'), t('view.templates.pattern', 'Name pattern'), t('view.templates.group', 'Group'), t('view.templates.tags', 'Tags'), t('view.templates.urls', 'Start URLs'), t('view.templates.actions', 'Actions')], templates.map((tpl) => [
      tpl.name, tpl.namePattern || '', tpl.group || '', (tpl.tags || []).join(', '), (tpl.startUrls || []).join(' '),
      el('div', { class: 'rowactions' },
        btn(t('view.templates.create', 'Create profiles...'), async () => {
          const n = Number(prompt(t('view.templates.howMany', 'How many profiles to create from "{name}"?', { name: tpl.name }), '1'));
          if (!Number.isInteger(n) || n < 1) return;
          try {
            const r = await api('POST', '/profiles/from-template', { templateId: tpl.id, count: n });
            msg(tn('view.templates.created', r.created.length, { one: 'Created {n} profile', other: 'Created {n} profiles' }));
          } catch (e) { msg(e.message, true); }
        }),
        btn(t('view.templates.delete', 'Delete'), async () => {
          if (!confirm(t('view.templates.confirmDelete', 'Delete template "{name}"?', { name: tpl.name }))) return;
          try { await api('DELETE', `/templates/${enc(tpl.id)}`); await loadTemplates(); } catch (e) { msg(e.message, true); }
        }, 'danger')),
    ]), t('view.templates.empty', 'No templates yet.'));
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
    msg(t('view.templates.saved', 'Template saved'));
  } catch (e) { $('t-err').textContent = e.message; }
}

function init() {
  $('tpl-form').addEventListener('submit', saveTemplate);
}

registerView({ id: 'templates', elId: 'view-templates', show: loadTemplates, init });
registerSidebarItem({ id: 'templates', domId: 'tab-templates', label: () => t('nav.templates', 'Templates'), icon: 'copy', order: 60, section: 'views', view: 'templates' });
