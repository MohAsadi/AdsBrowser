// Platform accounts per profile: kebab item "Accounts..." -> dialog (also registered as a profile-editor tab).
// Secrets stay on the server (encrypted at rest). This UI only ever holds masked values; the explicit "Reveal" / "Copy password" actions ask
// for a fresh confirmation, call the audited reveal endpoint and keep the secret in memory only for a few seconds.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { askConfirm } from '../../core/ask.js';
import { loadCss } from '../../core/css.js';
import { t } from '../../core/i18n.js';
import { registerDialog, registerKebabItem, registerProfileTab, openDialog } from '../../registry.js';
import { totpWidget, stopAllTotp } from './totp.js';
import { copySecret, copyPlain } from './clip.js';
import { openAccountForm } from './form.js';
import { openImport } from './import.js';
import { openLogin } from './login.js';

loadCss('accounts');

const REVEAL_MS = 15000;
let presetsCache = null;
async function presets() {
  if (presetsCache) return presetsCache;
  try { presetsCache = (await api('GET', '/accounts/presets')).presets || []; } catch { presetsCache = []; }
  return presetsCache;
}

/** Renders the whole panel into `host` for profile `p`. Returns dispose(). */
function buildPanel(host, p) {
  let disposed = false;
  const timers = new Set();
  const status = el('p', { class: 'hint acct-status', role: 'status', 'aria-live': 'polite' });
  const setStatus = (s) => { if (!disposed) status.textContent = s || ''; };
  const list = el('div', { class: 'acct-list' });
  const settings = el('div', { class: 'acct-settings' });

  const addBtn = el('button', { type: 'button', class: 'primary', text: t('accounts.addBtn', 'Add account') });
  const impBtn = el('button', { type: 'button', text: t('accounts.importBtn', 'Import...') });
  host.replaceChildren(
    el('p', { class: 'hint', text: t('accounts.intro', 'Logins for the sites this profile uses. Passwords, authenticator secrets and notes are encrypted at rest and are never shown in lists, logs or history.') }),
    el('div', { class: 'acct-toolbar' }, addBtn, impBtn), list, status, settings);

  const later = (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; };

  async function reveal(a) {
    const ok = await askConfirm(t('accounts.revealTitle', 'Reveal secrets?'), t('accounts.revealText', 'This reads the stored password / notes of "{platform}" and is recorded in the audit log (without the secrets).', { platform: a.platform }), t('accounts.reveal', 'Reveal'));
    if (!ok) return null;
    try { return await api('POST', `/profiles/${enc(p.id)}/accounts/${enc(a.id)}/reveal`, { confirm: true }); }
    catch (e) { toast('err', t('accounts.revealFailed', 'Could not reveal'), e.message); return null; }
  }

  function card(a, running) {
    const secret = el('div', { class: 'acct-secret', hidden: '' });
    const actions = el('div', { class: 'acct-actions' });
    const b = (text, fn, cls, title) => { const x = el('button', { type: 'button', class: cls || '', text, ...(title ? { title } : {}) }); x.addEventListener('click', fn); actions.append(x); return x; };

    b(t('accounts.copyUser', 'Copy login'), () => copyPlain(a.username, setStatus, t('accounts.login', 'Login')));
    if (a.hasPassword) {
      b(t('accounts.copyPw', 'Copy password'), async () => { const r = await reveal(a); if (r) await copySecret(r.password, t('accounts.password', 'Password'), setStatus); });
      b(t('accounts.revealBtn', 'Reveal...'), async () => {
        const r = await reveal(a);
        if (!r) return;
        const hide = () => { secret.replaceChildren(); secret.hidden = true; };
        secret.replaceChildren(
          el('div', null, el('strong', { text: t('accounts.password', 'Password') + ': ' }), el('code', { text: r.password })),
          r.totp ? el('div', null, el('strong', { text: t('accounts.totpSecret', 'Authenticator secret') + ': ' }), el('code', { text: r.totp.secret })) : null,
          r.notes ? el('div', null, el('strong', { text: t('accounts.notesLabel', 'Notes') + ': ' }), el('span', { class: 'acct-notes', text: r.notes })) : null,
          el('p', { class: 'hint', text: t('accounts.autoHide', 'Hides itself in {s} s.', { s: REVEAL_MS / 1000 }) }));
        const x = el('button', { type: 'button', class: 'ghost', text: t('accounts.hide', 'Hide') });
        x.addEventListener('click', hide);
        secret.append(x);
        secret.hidden = false;
        later(hide, REVEAL_MS);
      });
    } else if (a.hasNotes || a.hasTotp) {
      b(t('accounts.revealBtn', 'Reveal...'), async () => {
        const r = await reveal(a);
        if (!r) return;
        secret.replaceChildren(r.totp ? el('div', null, el('strong', { text: t('accounts.totpSecret', 'Authenticator secret') + ': ' }), el('code', { text: r.totp.secret })) : null,
          r.notes ? el('div', null, el('strong', { text: t('accounts.notesLabel', 'Notes') + ': ' }), el('span', { class: 'acct-notes', text: r.notes })) : null);
        secret.hidden = false;
        later(() => { secret.replaceChildren(); secret.hidden = true; }, REVEAL_MS);
      });
    }
    const loginBtn = b(t('accounts.loginBtn', 'Open login page & fill'), () => openLogin({ profileId: p.id, account: a, onDone: refresh }), 'primary',
      !a.loginUrl ? t('accounts.noLoginUrl', 'Set a login page first (Edit)') : !running ? t('accounts.needRunning', 'Start the profile first') : '');
    loginBtn.disabled = !a.loginUrl || !running;
    b(t('accounts.edit', 'Edit'), async () => openAccountForm({ profileId: p.id, account: a, presets: await presets(), onSaved: refresh }));
    b(t('accounts.delete', 'Delete'), async () => {
      if (!(await askConfirm(t('accounts.deleteTitle', 'Delete account?'), t('accounts.deleteText', 'Delete the stored login of "{platform}" ({user})? This cannot be undone.', { platform: a.platform, user: a.username }), t('accounts.delete', 'Delete'), true))) return;
      try { await api('DELETE', `/profiles/${enc(p.id)}/accounts/${enc(a.id)}`); toast('ok', t('accounts.deleted', 'Account deleted')); await refresh(); }
      catch (e) { toast('err', t('accounts.deleteFailed', 'Could not delete'), e.message); }
    }, 'danger');

    const meta = el('div', { class: 'acct-meta' },
      el('strong', { class: 'acct-platform', text: a.platform }), el('span', { class: 'acct-user', text: a.username }),
      el('span', { class: 'acct-mask', title: t('accounts.maskedTitle', 'Stored encrypted; never shown in lists'), text: a.hasPassword ? '••••••••' : t('accounts.noPassword', 'no password') }),
      ...(a.tags || []).map((x) => el('span', { class: 'tag', text: x })));
    const sub = el('div', { class: 'hint acct-sub', text: [a.loginUrl, a.lastUsed ? t('accounts.lastUsed', 'last used {when}', { when: new Date(a.lastUsed).toLocaleString() }) : ''].filter(Boolean).join(' - ') });
    return el('div', { class: 'acct-card' }, meta, sub, a.hasTotp ? totpWidget(p.id, a.id, setStatus).node : null, secret, actions);
  }

  async function refresh() {
    if (disposed) return;
    stopAllTotp();
    try {
      const [d, fresh, st] = await Promise.all([api('GET', `/profiles/${enc(p.id)}/accounts`), api('GET', `/profiles/${enc(p.id)}`), api('GET', `/profiles/${enc(p.id)}/state`)]);
      if (disposed) return;
      const running = !!(st && st.running);
      list.replaceChildren(...(d.accounts.length ? d.accounts.map((a) => card(a, running)) : [el('p', { class: 'hint acct-empty', text: t('accounts.empty', 'No accounts yet. Add one, or import a list.') })]));
      renderSettings(fresh);
    } catch (e) { list.replaceChildren(el('p', { class: 'err', text: e.message })); }
  }

  function renderSettings(prof) {
    const box = el('input', { type: 'checkbox', id: 'acct-autolaunch' });
    box.checked = prof.autoLaunch === true;
    box.addEventListener('change', async () => {
      box.disabled = true;
      try {
        await api('POST', `/profiles/${enc(p.id)}/auto-launch`, { enabled: box.checked });
        toast('ok', box.checked ? t('accounts.autoOn', 'Will launch at app start') : t('accounts.autoOff', 'Will not launch at app start'));
      } catch (e) { box.checked = !box.checked; toast('err', t('accounts.autoFailed', 'Could not change the setting'), e.message); }
      finally { box.disabled = false; }
    });
    settings.replaceChildren(
      el('h3', { text: t('accounts.profileSettings', 'In the browser window') }),
      el('label', { class: 'inline', for: 'acct-autolaunch' }, box, t('accounts.autoLaunch', 'Launch this profile when the app starts')),
      el('p', { class: 'hint', text: t('accounts.autoHint', 'The desktop app starts every profile with this option on at startup (it reads the list from the local API: profiles?autoLaunch=1).') }),
      el('p', { class: 'hint', text: t('accounts.identityNote', 'At every launch the profile name and colour are written into the browser\'s own settings: the name is the accessible name / label of the toolbar profile button and the colour recolours the window frame (the OS window title does not change). Verified on Chrome 158 and the bundled engine.') }));
  }

  addBtn.addEventListener('click', async () => openAccountForm({ profileId: p.id, presets: await presets(), onSaved: refresh }));
  impBtn.addEventListener('click', () => openImport({ profileId: p.id, onDone: refresh }));
  void refresh();
  return () => { disposed = true; for (const id of timers) clearTimeout(id); timers.clear(); stopAllTotp(); host.replaceChildren(); };
}

// ---- dialog ----
let dlg = null, disposePanel = null;
registerDialog({
  id: 'accounts',
  open(p) {
    if (!dlg) {
      dlg = createDialog({
        id: 'dlg-accounts', title: t('accounts.title', 'Accounts'), wide: true,
        onOpen: (body, h, prof) => {
          h.dialog.querySelector('h2').textContent = t('accounts.titleFor', 'Accounts - {name}', { name: prof.name });
          if (disposePanel) disposePanel();
          disposePanel = buildPanel(body, prof);
        },
        onClose: () => { if (disposePanel) { disposePanel(); disposePanel = null; } },
      });
    }
    return dlg.open(p);
  },
});

registerKebabItem({ id: 'accounts', order: 26, build: (p) => (p.deletedAt ? null : { label: t('accounts.kebab', 'Accounts...'), fn: () => openDialog('accounts', p) }) });

// Same panel as a tab of the (future) profile editor.
registerProfileTab({ id: 'accounts', label: t('accounts.tab', 'Accounts'), order: 60, build: (container, p) => { buildPanel(container, p); } });
