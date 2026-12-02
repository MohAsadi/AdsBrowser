// Extensions dialog.
import { $, el, btn, say, guard } from '../core/dom.js';
import { enc } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { t } from '../core/i18n.js';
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
        btn(t('dlg.extensions.verify', 'Verify'), guard('ex-msg', async () => { const v = await api('GET', `/extensions/${enc(x.id)}/verify`); say('ex-msg', v.ok ? t('dlg.extensions.integrity-ok', 'Integrity OK.') : t('dlg.extensions.integrity-failed', 'FAILED: {problems}', { problems: v.problems.join('; ') }), !v.ok); })),
        btn(t('dlg.extensions.remove', 'Remove'), guard('ex-msg', async () => {
          if (!confirm(t('dlg.extensions.confirm-remove', 'Remove extension "{name}"?', { name: x.name }))) return;
          await api('DELETE', `/extensions/${enc(x.id)}`); say('ex-msg', t('dlg.extensions.removed', 'Removed.')); await renderExtensions();
        }), 'danger')))));
    if (!extensions.length) box.append(el('p', { class: 'hint', text: t('html.ext.none', 'No extensions installed.') }));
  } catch (e) { box.replaceChildren(); say('ex-msg', e.message, true); }
}
async function installExtension(ev) {
  ev.preventDefault();
  try {
    const r = await api('POST', '/extensions/install', { [$('ex-kind').value]: $('ex-path').value.trim() });
    $('ex-path').value = '';
    say('ex-msg', t('dlg.extensions.installed', 'Installed {name}. Review the warnings below before enabling it in a profile.', { name: r.extension.name }));
    await renderExtensions();
  } catch (e) { say('ex-msg', e.message, true); }
}
async function openExtensions() { say('ex-msg', ''); $('dlg-ext').showModal(); await renderExtensions(); }

function init() {
  $('ex-form').addEventListener('submit', installExtension);
  $('ex-close').addEventListener('click', () => $('dlg-ext').close());
}

registerDialog({ id: 'extensions', open: openExtensions, init });
registerSidebarItem({ id: 'extensions', domId: 'btn-ext', label: () => t('dlg.extensions.nav', 'Extensions'), icon: 'puzzle', order: 40, section: 'views', dialog: 'extensions' });
