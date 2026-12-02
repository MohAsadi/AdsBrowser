// Desktop shell integration: tray / startup settings (Settings > Desktop app) and commands pushed by the tray menu ("New profile...").
// Only active inside the Electron app (window.abxDesktop); a plain browser sees nothing.
import { registerSettingsPanel, registerInit, openDialog } from '../../registry.js';
import { el } from '../../core/dom.js';
import { t } from '../../core/i18n.js';
import { toast } from '../../core/toast.js';
import { loadCss } from '../../core/css.js';
import { bridge, call } from './bridge.js';

let area = null;

async function save(patch, box) {
  try { return await call('setShell', patch); }
  catch (e) { toast('err', t('desktop.shell.failed', 'Setting not changed'), e.message); box.checked = !box.checked; return null; }
}

async function render() {
  if (!area) return;
  let s;
  try { s = await call('getShell'); } catch (e) { area.replaceChildren(el('p', { class: 'err', text: e.message })); return; }
  const tray = el('input', { type: 'checkbox', id: 'dev-tray' });
  tray.checked = s.keepInTray;
  tray.addEventListener('change', () => save({ keepInTray: tray.checked }, tray));
  const start = el('input', { type: 'checkbox', id: 'dev-startup' });
  start.checked = s.launchAtStartup;
  if (!s.startupSupported) start.disabled = true;
  start.addEventListener('change', () => save({ launchAtStartup: start.checked }, start));
  area.replaceChildren(
    el('label', { class: 'inline' }, tray, el('span', { text: t('desktop.shell.tray', 'Keep running in the tray when the window is closed') })),
    el('p', { class: 'hint', text: t('desktop.shell.trayHint', 'Closing the window then hides it; the backend and running profiles keep going. Use the tray icon to show the window or quit.') }),
    el('label', { class: 'inline' }, start, el('span', { text: t('desktop.shell.startup', 'Launch at Windows startup') })),
    el('p', { class: 'hint', text: s.startupSupported
      ? t('desktop.shell.startupHint', 'Starts minimised in the tray. It unlocks by itself only if you chose to remember the master password; otherwise the unlock window appears.')
      : t('desktop.shell.unsupported', 'Unavailable: {reason}', { reason: s.startupReason }) }));
}

registerSettingsPanel({
  id: 'desktop-shell', label: t('desktop.shell.title', 'Desktop app'), order: 89,
  build: (box) => {
    if (!bridge()) { box.hidden = true; return; }
    loadCss('desktop');
    area = el('div', { class: 'stack' });
    box.append(area);
  },
  onOpen: async () => { if (bridge()) await render(); },
});

registerInit(() => {
  const b = bridge();
  if (!b) return;
  b.onCommand((name) => { if (name === 'new-profile') openDialog('create'); });
});
