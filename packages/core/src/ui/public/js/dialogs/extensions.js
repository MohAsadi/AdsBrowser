// Extensions dialog.
import { $, el, btn, say, guard } from '../core/dom.js';
import { enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- extensions ----------
async function renderExtensions() {
  const box = $('ex-list');
  try {
    const { extensions } = await api('GET', '/extensions');
    state.extensions = extensions;
    box.replaceChildren(...extensions.map((x) => el('div', { class: 'ext' },
      el('strong', { text: `${x.name} ${x.version}` }), ' ', el('code', { text: x.id }),
      el('ul', { class: 'plain' }, ...x.warnings.map((w) => el('li', { class: 'warn-' + w.severity, text: `[${w.severity}] ${w.message}` }))),
      el('div', { class: 'row' },
        btn('Verify', guard('ex-msg', async () => { const v = await api('GET', `/extensions/${enc(x.id)}/verify`); say('ex-msg', v.ok ? 'Integrity OK.' : 'FAILED: ' + v.problems.join('; '), !v.ok); })),
        btn('Remove', guard('ex-msg', async () => {
          if (!confirm(`Remove extension "${x.name}"?`)) return;
          await api('DELETE', `/extensions/${enc(x.id)}`); say('ex-msg', 'Removed.'); await renderExtensions();
        }), 'danger')))));
    if (!extensions.length) box.append(el('p', { class: 'hint', text: 'No extensions installed.' }));
  } catch (e) { box.replaceChildren(); say('ex-msg', e.message, true); }
}
async function installExtension(ev) {
  ev.preventDefault();
  try {
    const r = await api('POST', '/extensions/install', { [$('ex-kind').value]: $('ex-path').value.trim() });
    $('ex-path').value = '';
    say('ex-msg', `Installed ${r.extension.name}. Review the warnings below before enabling it in a profile.`);
    await renderExtensions();
  } catch (e) { say('ex-msg', e.message, true); }
}
async function openExtensions() { say('ex-msg', ''); $('dlg-ext').showModal(); await renderExtensions(); }

function init() {
  $('ex-form').addEventListener('submit', installExtension);
  $('ex-close').addEventListener('click', () => $('dlg-ext').close());
}

registerDialog({ id: 'extensions', open: openExtensions, init });
registerSidebarItem({ id: 'extensions', domId: 'btn-ext', label: 'Extensions', icon: 'puzzle', order: 40, section: 'views', dialog: 'extensions' });
