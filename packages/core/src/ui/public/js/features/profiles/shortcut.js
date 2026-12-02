// Per-profile desktop / Start Menu shortcut (Windows .lnk -> AdsBrowser.exe --launch-profile=<id>). Only the packaged desktop app can create one.
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { registerKebabItem } from '../../registry.js';

async function make(p, location) {
  try {
    await api('POST', `/profiles/${enc(p.id)}/shortcut`, { location });
    toast('ok', location === 'desktop' ? 'Desktop shortcut created' : 'Added to the Start menu', `Opening it launches "${p.name}" in AdsBrowser.`);
  } catch (e) { toast(e.status === 409 ? 'warn' : 'err', 'No shortcut created', e.message); }
}
registerKebabItem({ id: 'shortcut-desktop', order: 75, build: (p) => (p.deletedAt ? null : { label: 'Create desktop shortcut', fn: () => make(p, 'desktop'), separatorBefore: true }) });
registerKebabItem({ id: 'shortcut-start', order: 76, build: (p) => (p.deletedAt ? null : { label: 'Add to Start menu', fn: () => make(p, 'startmenu') }) });
