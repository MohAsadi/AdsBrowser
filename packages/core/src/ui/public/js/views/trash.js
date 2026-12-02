// Trash view: the profile list showing trashed profiles (same container and renderer as the Profiles view).
import { t } from '../core/i18n.js';
import { load } from '../core/data.js';
import { registerView, registerSidebarItem } from '../registry.js';

registerView({ id: 'trash', elId: 'app', topbar: true, newButton: false, show: load });
registerSidebarItem({ id: 'trash', domId: 'tab-trash', label: () => t('nav.trash', 'Trash'), icon: 'trash', order: 20, section: 'views', view: 'trash' });
