// Edit profile dialog (#dlg). openDialog("edit", profile).
import { $, el } from '../core/dom.js';
import { parseTags, parseProxy, proxyToString, enc, lines } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { msg } from '../core/toast.js';
import { load } from '../core/data.js';
import { attachFolderList, refreshOrganizer } from '../core/organizer.js';
import { t } from '../core/i18n.js';
import { registerDialog } from '../registry.js';

async function fillFormLists(p) {
  const sel = $('p-status');
  let statuses = [];
  try { statuses = (await api('GET', '/statuses')).statuses; } catch { /* not enabled */ }
  sel.replaceChildren(el('option', { value: '', text: t('html.edit.none', '(none)') }), ...statuses.map((v) => el('option', { value: v, text: v })));
  sel.value = p && p.status && statuses.includes(p.status) ? p.status : '';
  try { state.extensions = (await api('GET', '/extensions')).extensions; } catch { state.extensions = []; }
  const box = $('p-ext');
  box.replaceChildren();
  for (const x of state.extensions) {
    const cb = el('input', { type: 'checkbox', value: x.id });
    cb.checked = !!(p && (p.extensions || []).includes(x.id));
    box.append(el('label', { class: 'inline' }, cb, el('span', { text: `${x.name} ${x.version}` })));
  }
  $('p-ext-empty').hidden = state.extensions.length > 0;
}
function parseBookmarks(text) {
  return lines(text).map((l) => {
    const [title, url, folder] = l.split('|').map((x) => x.trim());
    if (!title || !url) throw new Error(t('dlg.edit.err-bookmark', 'Bookmarks: use "title | url | folder" per line'));
    return folder ? { title, url, folder } : { title, url };
  });
}
async function openForm(p) {
  state.editing = p || null;
  $('dlg-title').textContent = p ? t('dlg.edit.title-edit', 'Edit profile') : t('dlg.edit.title-new', 'New profile');
  $('p-name').value = p ? p.name : '';
  $('p-os').value = p ? (p.fingerprint && p.fingerprint.os) || 'windows' : 'windows';
  $('p-group').value = (p && p.group) || '';
  $('p-color').value = p && /^#[0-9a-f]{6}$/i.test(p.color || '') ? p.color : '#3b82f6';
  $('p-wm').value = (p && p.windowMode) || 'natural';
  $('p-tags').value = p ? (p.tags || []).join(', ') : '';
  $('p-notes').value = (p && p.notes) || '';
  $('p-proxy').value = p ? proxyToString(p.proxy) : '';
  $('p-startpages').value = p ? (p.startPages || []).join('\n') : '';
  $('p-bookmarks').value = p ? (p.bookmarks || []).map((b) => [b.title, b.url, b.folder].filter((x) => x !== undefined).join(' | ')).join('\n') : '';
  $('p-err').textContent = '';
  await fillFormLists(p);
  await refreshOrganizer();
  attachFolderList($('p-group'));
  $('dlg').showModal();
  $('p-name').focus();
}

async function submitForm(ev) {
  ev.preventDefault();
  $('p-err').textContent = '';
  try {
    const proxy = parseProxy($('p-proxy').value);
    const body = { name: $('p-name').value.trim(), group: $('p-group').value.trim() || undefined, notes: $('p-notes').value, tags: parseTags($('p-tags').value), proxy };
    const os = $('p-os').value;
    const status = $('p-status').value, startPages = lines($('p-startpages').value), bookmarks = parseBookmarks($('p-bookmarks').value);
    const extensions = [...$('p-ext').querySelectorAll('input')].filter((i) => i.checked).map((i) => i.value);
    if (state.editing) {
      const fp = { ...state.editing.fingerprint, os };
      body.group = $('p-group').value.trim(); // allow clearing
      const extra = { ...($('p-color').value !== (state.editing.color || '#3b82f6') ? { color: $('p-color').value } : {}), ...($('p-wm').value !== (state.editing.windowMode || 'natural') ? { windowMode: $('p-wm').value } : {}) };
      await api('PATCH', `/profiles/${enc(state.editing.id)}`, { ...body, ...extra, fingerprint: fp, status: status || null, startPages, bookmarks, ...(state.extensions.length || (state.editing.extensions || []).length ? { extensions } : {}) });
    } else {
      const seed = crypto.getRandomValues(new Uint32Array(1))[0];
      if (proxy === null) delete body.proxy;
      if (status) body.status = status;
      if (startPages.length) body.startPages = startPages;
      if (bookmarks.length) body.bookmarks = bookmarks;
      if (extensions.length) body.extensions = extensions;
      await api('POST', '/profiles', { ...body, fingerprint: { seed, os } });
    }
    $('dlg').close();
    await load();
    msg(t('dlg.edit.saved', 'Saved'));
  } catch (e) { $('p-err').textContent = e.message; }
}

function init() {
  $('pform').addEventListener('submit', submitForm);
  $('p-cancel').addEventListener('click', () => $('dlg').close());
}

registerDialog({ id: 'edit', open: openForm, init });
