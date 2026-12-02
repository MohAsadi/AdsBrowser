// "Duplicate..." dialog: N copies from one profile with a name template ({{COUNT.ID}}, {{DATE}}) and copy options. Done server-side
// (POST /profiles/:id/duplicate): the real proxy login is copied on the server, never through the browser.
import { el } from '../../core/dom.js';
import { duplicate } from '../../core/profile-actions.js';
import { formDialog } from '../../core/ask.js';
import { attachFolderList, refreshOrganizer } from '../../core/organizer.js';
import { loadCss } from '../../core/css.js';
import { t } from '../../core/i18n.js';
import { registerDialog } from '../../registry.js';

loadCss('profiles');
const options = () => [
  ['newSeed', t('prof.dup.optSeed', 'New fingerprint seed (recommended)'), true], ['copyProxy', t('prof.dup.optProxy', 'Proxy (with its login)'), true], ['copyStartPages', t('prof.dup.optStartPages', 'Start pages'), true], ['copyBookmarks', t('prof.dup.optBookmarks', 'Bookmarks'), true],
  ['copyExtensions', t('prof.dup.optExtensions', 'Extensions'), true], ['copyStatus', t('prof.dup.optStatus', 'Status'), true], ['copyTags', t('prof.dup.optTags', 'Tags'), true], ['copyNotes', t('prof.dup.optNotes', 'Notes'), true], ['copyFolder', t('prof.dup.optFolder', 'Folder'), true], ['copyColor', t('prof.dup.optColor', 'Colour'), true],
];

async function open(p) {
  if (!p) return;
  await refreshOrganizer();
  const name = el('input', { type: 'text', maxlength: '200', placeholder: t('prof.dup.copyName', '{name} (copy)', { name: p.name }), 'aria-label': t('prof.dup.nameTemplate', 'Name or template') });
  const count = el('input', { type: 'number', min: '1', max: '100', value: '1', 'aria-label': t('prof.dup.numCopies', 'Number of copies') });
  const start = el('input', { type: 'number', min: '0', max: '1000000', value: '1', 'aria-label': t('prof.dup.firstNumber', 'First number') });
  const folder = el('input', { type: 'text', maxlength: '200', placeholder: t('prof.dup.keepFolder', '(keep the source folder)'), 'aria-label': t('prof.dup.targetFolder', 'Target folder') });
  attachFolderList(folder);
  const boxes = options().map(([k, label, d]) => { const cb = el('input', { type: 'checkbox', 'data-k': k }); cb.checked = d; return [k, cb, el('label', { class: 'inline' }, cb, el('span', { text: label })) ]; });
  const r = await formDialog(t('prof.dup.title', 'Duplicate "{name}"', { name: p.name }), {
    nodes: [
      el('div', { class: 'row' }, el('label', { class: 'grow' }, t('prof.dup.nameLabel', 'Name / template'), name), el('label', null, t('prof.dup.copies', 'Copies'), count), el('label', null, t('prof.dup.first', 'First {{COUNT.ID}}'), start)),
      el('p', { class: 'hint', text: t('prof.dup.nameHint', 'With several copies the name gets a number automatically; use {{COUNT.ID}} and {{DATE}} to place it yourself.') }),
      el('label', null, t('prof.dup.targetFolder', 'Target folder'), folder),
      el('fieldset', { class: 'dupopts' }, el('legend', { text: t('prof.dup.copy', 'Copy') }), ...boxes.map((b) => b[2])),
      el('p', { class: 'hint', text: t('prof.dup.hint', 'Cookies and browser data are not copied. Locked (password) profiles are copied without their password.') }),
    ],
    focus: name,
    read: () => {
      const n = Number(count.value);
      if (!Number.isInteger(n) || n < 1 || n > 100) return { error: t('prof.dup.copiesRange', 'Copies must be between 1 and 100.') };
      const out = { count: n, startCount: Math.max(0, Number(start.value) || 0) };
      if (name.value.trim()) out.name = name.value.trim();
      if (folder.value.trim()) out.folder = folder.value.trim();
      for (const [k, cb] of boxes) out[k] = cb.checked;
      return out;
    },
  }, { okText: t('prof.dup.create', 'Create copies'), wide: true });
  if (r) await duplicate(p, r);
}
registerDialog({ id: 'duplicate', open });
