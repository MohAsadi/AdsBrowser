import './locales/index.js'; // MUST stay first: registers catalogs + picks the startup language before any t() runs
import './core/i18n.js'; // t(key, englishDefault, vars): every user-visible string goes through it
import './core/css.js'; // feature stylesheets: features call loadCss('<name>') from core/css.js
// ABX manager UI bootstrap. Vanilla ES modules, no inline scripts. All user data is rendered via textContent only.
// Layout: core/ (api, state, dom, toast, dialog, store, session, ...), views/, dialogs/, features/ (plug-ins), registry.js.
import { applyStatic } from './core/i18n.js';
import { state } from './core/state.js';
import { $, hydrateIcons } from './core/dom.js';
import './core/dialog.js'; // secrets are wiped from every dialog on close
import { saveToken, loadStoredToken, logout, showLogin, bumpIdle } from './core/session.js';
import { checkEngine } from './core/status.js';
import { mountViews, buildSidebar, showView } from './core/router.js';
import { runInits } from './registry.js';

// built-in views and dialogs (each registers itself with the registry)
import './views/profiles.js';
import './views/trash.js';
import './views/history.js';
import './views/templates.js';
import './views/audit.js';
import './views/profile-menu.js';
import './dialogs/create.js';
import './dialogs/edit.js';
import './dialogs/cookies.js';
import './dialogs/storage.js';
import './dialogs/cdp.js';
import './dialogs/password.js';
import './dialogs/vault.js';
import './dialogs/proxies.js';
import './dialogs/extensions.js';
import './dialogs/statuses.js';
import './dialogs/bulk-import.js';
import './dialogs/sessions.js';
import './dialogs/security.js';
import './dialogs/settings.js';
import './dialogs/language.js'; // language picker (sidebar footer + Settings panel)
// plug-in features (see features/index.js)
import './features/index.js';

function start() {
  $('login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('token-input').value.trim();
    if (!v) return;
    $('token-input').value = '';
    saveToken(v);
    enter();
  });
  $('btn-logout').addEventListener('click', logout);
  mountViews();
  buildSidebar();
  runInits();
  hydrateIcons();
  applyStatic(document); // data-i18n markup of index.html

  // Token from URL fragment (never sent to the server), then scrubbed from the address bar.
  const m = /(?:^#|&)token=([^&]+)/.exec(location.hash);
  if (m) {
    saveToken(decodeURIComponent(m[1]));
    history.replaceState(null, '', location.pathname);
  } else {
    loadStoredToken();
  }
  state.token ? enter() : showLogin();
}

function enter() {
  $('login').hidden = true; $('btn-logout').hidden = false;
  bumpIdle();
  checkEngine();
  showView(state.view);
}

start();
