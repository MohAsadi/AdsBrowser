// "Duplicate..." dialog: N copies from one profile with a name template ({{COUNT.ID}}, {{DATE}}) and copy options. Done server-side
// (POST /profiles/:id/duplicate): the real proxy login is copied on the server, never through the browser.
import { el } from '../../core/dom.js';
import { duplicate } from '../../core/profile-actions.js';
import { formDialog } from '../../core/ask.js';
import { attachFolderList, refreshOrganizer } from '../../core/organizer.js';
import { loadCss } from '../../core/css.js';
import { registerDialog } from '../../registry.js';

loadCss('profiles');
const OPTIONS = [
  ['newSeed', 'New fingerprint seed (recommended)', true], ['copyProxy', 'Proxy (with its login)', true], ['copyStartPages', 'Start pages', true], ['copyBookmarks', 'Bookmarks', true],
  ['copyExtensions', 'Extensions', true], ['copyStatus', 'Status', true], ['copyTags', 'Tags', true], ['copyNotes', 'Notes', true], ['copyFolder', 'Folder', true], ['copyColor', 'Colour', true],
];

async function open(p) {
  if (!p) return;
  await refreshOrganizer();
  const name = el('input', { type: 'text', maxlength: '200', placeholder: p.name + ' (copy)', 'aria-label': 'Name or template' });
  const count = el('input', { type: 'number', min: '1', max: '100', value: '1', 'aria-label': 'Number of copies' });
  const start = el('input', { type: 'number', min: '0', max: '1000000', value: '1', 'aria-label': 'First number' });
  const folder = el('input', { type: 'text', maxlength: '200', placeholder: '(keep the source folder)', 'aria-label': 'Target folder' });
  attachFolderList(folder);
  const boxes = OPTIONS.map(([k, label, d]) => { const cb = el('input', { type: 'checkbox', 'data-k': k }); cb.checked = d; return [k, cb, el('label', { class: 'inline' }, cb, el('span', { text: label })) ]; });
  const r = await formDialog(`Duplicate "${p.name}"`, {
    nodes: [
      el('div', { class: 'row' }, el('label', { class: 'grow' }, 'Name / template', name), el('label', null, 'Copies', count), el('label', null, 'First {{COUNT.ID}}', start)),
      el('p', { class: 'hint', text: 'With several copies the name gets a number automatically; use {{COUNT.ID}} and {{DATE}} to place it yourself.' }),
      el('label', null, 'Target folder', folder),
      el('fieldset', { class: 'dupopts' }, el('legend', { text: 'Copy' }), ...boxes.map((b) => b[2])),
      el('p', { class: 'hint', text: 'Cookies and browser data are not copied. Locked (password) profiles are copied without their password.' }),
    ],
    focus: name,
    read: () => {
      const n = Number(count.value);
      if (!Number.isInteger(n) || n < 1 || n > 100) return { error: 'Copies must be between 1 and 100.' };
      const out = { count: n, startCount: Math.max(0, Number(start.value) || 0) };
      if (name.value.trim()) out.name = name.value.trim();
      if (folder.value.trim()) out.folder = folder.value.trim();
      for (const [k, cb] of boxes) out[k] = cb.checked;
      return out;
    },
  }, { okText: 'Create copies', wide: true });
  if (r) await duplicate(p, r);
}
registerDialog({ id: 'duplicate', open });
