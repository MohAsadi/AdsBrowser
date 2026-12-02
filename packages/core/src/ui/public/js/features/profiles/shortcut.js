// Per-profile desktop / Start Menu shortcut (Windows .lnk -> AdsBrowser.exe --launch-profile=<id>). Only the packaged desktop app can create one.
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { t } from '../../core/i18n.js';
import { registerKebabItem } from '../../registry.js';

async function make(p, location) {
  try {
    await api('POST', `/profiles/${enc(p.id)}/shortcut`, { location });
    toast('ok', location === 'desktop' ? t('prof.shortcut.desktopDone', 'Desktop shortcut created') : t('prof.shortcut.startDone', 'Added to the Start menu'), t('prof.shortcut.opens', 'Opening it launches "{name}" in AdsBrowser.', { name: p.name }));
  } catch (e) { toast(e.status === 409 ? 'warn' : 'err', t('prof.shortcut.none', 'No shortcut created'), e.message); }
}
registerKebabItem({ id: 'shortcut-desktop', order: 75, build: (p) => (p.deletedAt ? null : { label: t('prof.shortcut.desktop', 'Create desktop shortcut'), fn: () => make(p, 'desktop'), separatorBefore: true }) });
registerKebabItem({ id: 'shortcut-start', order: 76, build: (p) => (p.deletedAt ? null : { label: t('prof.shortcut.start', 'Add to Start menu'), fn: () => make(p, 'startmenu') }) });
