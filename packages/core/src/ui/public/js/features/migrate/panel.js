// Settings > "Move to another PC": entry points to the export / import wizards plus the "what travels" help.
import { registerSettingsPanel } from '../../registry.js';
import { el } from '../../core/dom.js';
import { t } from '../../core/i18n.js';
import { loadCss } from '../../core/css.js';
import { openWizard } from './wizard.js';

loadCss('migrate');

registerSettingsPanel({
  id: 'migrate', label: () => t('mig.panel.title', 'Move to another PC'), order: 80,
  build: (b) => {
    const row = el('div', { class: 'row nowrap' },
      el('button', { type: 'button', id: 'mig-export', text: t('mig.panel.export', 'Export…'), onclick: () => openWizard('export') }),
      el('button', { type: 'button', id: 'mig-import', text: t('mig.panel.import', 'Import…'), onclick: () => openWizard('import') }));
    const li = (s) => el('li', { text: s });
    b.append(
      el('p', { class: 'hint', text: t('mig.panel.intro', 'Packs your profiles (with their cookies and saved passwords), accounts and settings into ONE file protected by a passphrase, so you can continue unchanged on another PC.') }),
      row,
      el('details', { class: 'mighelp' },
        el('summary', { text: t('mig.help.title', 'What travels and what does not') }),
        el('h4', { text: t('mig.help.yes', 'Travels') }),
        el('ul', null,
          li(t('mig.help.y1', 'Profiles with their settings, fingerprints, proxies, notes, bookmarks, local storage, history and extensions data.')),
          li(t('mig.help.y2', 'Cookies and saved passwords: re-encrypted for the new PC (Chrome ties them to your Windows account, so a plain copy would lose them). They are applied before the profile runs for the first time.')),
          li(t('mig.help.y3', 'Platform accounts, templates, workflows, proxy library, status labels, verified extensions, and the data vault of vaulted profiles.')),
          li(t('mig.help.y4', 'Schedules arrive PAUSED so nothing runs on the new PC unexpectedly.'))),
        el('h4', { text: t('mig.help.no', 'Does not travel') }),
        el('ul', null,
          li(t('mig.help.n1', 'The browser engine itself: install the same engine on the new PC (Engines). Its location on this PC is not saved.')),
          li(t('mig.help.n2', 'Device-bound fingerprint surfaces such as WebGL, audio and canvas hashes and installed fonts: they come from the hardware and will differ on the new PC.')),
          li(t('mig.help.n3', 'The remembered master password (protected by Windows for this account) and the desktop API key: type your master password again; a new API key is created.')),
          li(t('mig.help.n4', 'Passwords set on individual profiles, caches, and cookies or passwords that Chrome protects with app-bound encryption (they are reported as skipped).')),
          li(t('mig.help.n5', 'On a brand-new PC choose "Restore from a move file" on the first screen: your ORIGINAL master password then opens everything.')))));
  },
});
