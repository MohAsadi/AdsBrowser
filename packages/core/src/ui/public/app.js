// ABX manager UI. Vanilla JS, no inline scripts. All user data is rendered via textContent only.
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'abx.session';
const state = { token: '', view: 'profiles', trash: false, profiles: [], states: {}, selected: new Set(), endpoints: {}, editing: null, extensions: [], pw: null, ckProfile: null };

// ---------- API (through the local /api proxy; the real API key never reaches the browser) ----------
async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: { 'x-abx-session': state.token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && !path.startsWith('/profiles/')) logout();
  if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status);
  return data;
}

function msg(text, isErr) {
  const m = $('msg');
  m.textContent = text || '';
  m.className = isErr ? 'err' : '';
}

// ---------- token handling ----------
function saveToken(t) { state.token = t; try { sessionStorage.setItem(TOKEN_KEY, t); } catch { /* ignore */ } }
function logout() {
  state.token = '';
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  clearTimeout(idleTimer); idleTimer = 0;
  for (const d of document.querySelectorAll('dialog[open]')) d.close(); // 'close' handler wipes secret fields
  $('engine-warn').hidden = true;
  showLogin();
}

// ---------- inactivity logout (token is dropped from sessionStorage after IDLE_MS without input) ----------
const IDLE_MS = 15 * 60 * 1000;
let idleTimer = 0;
function bumpIdle() {
  if (!state.token) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { logout(); msg('Signed out after 15 minutes of inactivity.', true); }, IDLE_MS);
}
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) document.addEventListener(ev, bumpIdle, { capture: true, passive: true });

// ---------- secrets never linger in closed dialogs (also covers Esc / backdrop close) ----------
function wipeDialog(d) {
  for (const f of d.querySelectorAll('textarea, input[type=password], #cdp-url, #rot-url')) f.value = '';
}
for (const d of document.querySelectorAll('dialog')) d.addEventListener('close', () => wipeDialog(d));

// ---------- stock-engine warning ----------
async function checkEngine() {
  try {
    const st = await api('GET', '/status');
    const stock = !!st && typeof st.engine === 'string' && st.engine.startsWith('stock');
    $('engine-warn').hidden = !stock;
  } catch { /* leave the banner as is */ }
}
function showLogin() {
  $('login').hidden = false; $('btn-logout').hidden = true;
  for (const id of ['app', 'view-history', 'view-templates', 'view-audit']) $(id).hidden = true;
  $('token-input').focus();
}

// ---------- helpers ----------
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const k of kids) if (k) n.append(k);
  return n;
}
function maskHost(h) {
  if (!h) return '';
  return h.length <= 5 ? '***' : h.slice(0, 2) + '***' + h.slice(-3);
}
function parseTags(s) { return [...new Set(String(s).split(',').map((t) => t.trim()).filter(Boolean))]; }

/** Accepts scheme://[user:pass@]host:port, or host:port, or host:port:user:pass. */
function parseProxy(str) {
  const s = str.trim();
  if (!s) return null;
  let type = 'http', rest = s;
  const m = /^(https?|socks[45]):\/\/(.*)$/i.exec(s);
  if (m) { type = m[1].toLowerCase(); rest = m[2]; }
  let host, port, username, password;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const cred = rest.slice(0, at), hp = rest.slice(at + 1);
    const c = cred.indexOf(':');
    username = c >= 0 ? cred.slice(0, c) : cred;
    password = c >= 0 ? cred.slice(c + 1) : undefined;
    [host, port] = splitHostPort(hp);
  } else {
    const parts = rest.split(':');
    if (parts.length >= 4) { host = parts[0]; port = parts[1]; username = parts[2]; password = parts.slice(3).join(':'); }
    else [host, port] = splitHostPort(rest);
  }
  const p = Number(port);
  if (!host || !Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Invalid proxy (expected scheme://user:pass@host:port)');
  const out = { type, host, port: p };
  if (username) out.username = username;
  if (password !== undefined) out.password = password;
  return out;
}
function splitHostPort(hp) {
  const i = hp.lastIndexOf(':');
  return i < 0 ? [hp, ''] : [hp.slice(0, i).replace(/^\[|\]$/g, ''), hp.slice(i + 1)];
}
function proxyToString(p) {
  if (!p) return '';
  const cred = p.username ? p.username + (p.password ? ':' + p.password : '') + '@' : '';
  return `${p.type}://${cred}${p.host}:${p.port}`;
}

// ---------- data ----------
async function load() {
  msg('Loading...');
  try {
    const { profiles } = await api('GET', '/profiles' + (state.trash ? '?trash=1' : ''));
    state.profiles = profiles;
    state.selected = new Set([...state.selected].filter((id) => profiles.some((p) => p.id === id)));
    state.states = {};
    // The list response already carries each profile's running state (one request, no rate-limit pressure).
    if (!state.trash) for (const p of profiles) state.states[p.id] = p.state;
    msg('');
  } catch (e) { msg(e.message, true); }
  render();
}

function visible() {
  const q = $('q').value.trim().toLowerCase();
  const g = $('f-group').value, t = $('f-tag').value;
  return state.profiles.filter((p) => {
    if (g && (p.group || '') !== g) return false;
    if (t && !(p.tags || []).includes(t)) return false;
    if (!q) return true;
    return [p.name, p.group, p.notes, ...(p.tags || [])].some((x) => (x || '').toLowerCase().includes(q));
  });
}

function refreshFilters() {
  const fill = (sel, values) => {
    const cur = sel.value;
    sel.replaceChildren(el('option', { value: '', text: 'All' }), ...[...values].sort().map((v) => el('option', { value: v, text: v })));
    sel.value = values.has(cur) ? cur : '';
  };
  fill($('f-group'), new Set(state.profiles.map((p) => p.group).filter(Boolean)));
  fill($('f-tag'), new Set(state.profiles.flatMap((p) => p.tags || [])));
}

function render() {
  refreshFilters();
  const rows = visible();
  const tb = $('rows');
  tb.replaceChildren();
  for (const p of rows) tb.append(row(p));
  $('empty').hidden = rows.length > 0;
  $('empty').textContent = state.trash ? 'Trash is empty.' : 'No profiles.';
  renderBulk();
}

function row(p) {
  const st = state.states[p.id];
  const running = !!(st && st.running);
  const cb = el('input', { type: 'checkbox', 'aria-label': 'Select ' + p.name });
  cb.checked = state.selected.has(p.id);
  cb.addEventListener('change', () => { cb.checked ? state.selected.add(p.id) : state.selected.delete(p.id); renderBulk(); });
  const tags = el('td');
  for (const t of p.tags || []) tags.append(el('span', { class: 'tag', text: t }));
  const actions = el('div', { class: 'rowactions' });
  if (state.trash) {
    actions.append(btn('Restore', () => act(() => api('POST', `/profiles/${enc(p.id)}/restore`), 'Restored')));
    actions.append(btn('Purge', () => { if (confirm(`Permanently delete "${p.name}"? This cannot be undone.`)) act(() => api('DELETE', `/profiles/${enc(p.id)}?purge=1`), 'Purged'); }, 'danger'));
  } else {
    if (running) {
      actions.append(btn('Stop', () => act(() => api('POST', `/profiles/${enc(p.id)}/stop`, {}), 'Stopped')));
      actions.append(btn('CDP', () => showCdp(p, st.wsEndpoint)));
      actions.append(btn('Cookies', () => openCookies(p)));
      actions.append(btn('Storage', () => openLs(p)));
    } else {
      actions.append(btn('Start', async () => {
        if (p.passwordProtected) return openPw('start', p);
        await act(async () => { const r = await api('POST', `/profiles/${enc(p.id)}/start`, {}); showCdp(p, r.wsEndpoint); }, 'Started');
      }));
    }
    if (p.ephemeral) actions.append(btn('Keep', () => act(() => api('POST', `/profiles/${enc(p.id)}/save-regular`, {}), 'Saved as a regular profile')));
    actions.append(btn('Password', () => openPw(p.passwordProtected ? 'change' : 'set', p)));
    actions.append(btn('Edit', () => openForm(p)));
    actions.append(btn('Trash', () => act(() => api('DELETE', `/profiles/${enc(p.id)}`), 'Moved to trash'), 'danger'));
  }
  const status = el('span', { class: 'status ' + (running ? 'running' : 'stopped'), text: state.trash ? 'trashed' : running ? 'running' : 'stopped' });
  return el('tr', null,
    el('td', null, cb),
    el('th', { scope: 'row', text: (p.passwordProtected ? '[locked] ' : '') + (p.ephemeral ? '[quick] ' : '') + p.name }),
    el('td', { text: p.group || '' }),
    el('td', { text: p.status || '' }),
    tags,
    el('td', null, status),
    el('td', { text: p.proxy ? `${p.proxy.type}://${maskHost(p.proxy.host)}:${p.proxy.port}` : 'none' }),
    el('td', { text: (p.fingerprint && p.fingerprint.os) || '' }),
    el('td', null, actions));
}
const enc = encodeURIComponent;
function btn(text, fn, cls) { return el('button', { type: 'button', class: cls || '', onclick: fn, text }); }

async function act(fn, okText) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  await load();
  if (err) msg(err.message, true); else msg(okText || 'Done');
}

// ---------- bulk ----------
function renderBulk() {
  const n = state.selected.size;
  $('bulk').hidden = n === 0;
  $('bulk-count').textContent = n + ' selected';
  for (const b of $('bulk').querySelectorAll('button')) {
    const k = b.dataset.bulk;
    b.hidden = state.trash ? !['restore', 'purge'].includes(k) : ['restore', 'purge'].includes(k);
  }
  $('sel-all').checked = n > 0 && visible().every((p) => state.selected.has(p.id));
}

async function bulk(kind) {
  const ids = [...state.selected];
  const byId = (id) => state.profiles.find((p) => p.id === id);
  let tag = '';
  if (kind === 'proxies') { openProxies(); return; }
  if (kind === 'tag') { tag = (prompt('Tag to add to selected profiles:') || '').trim(); if (!tag) return; }
  if (kind === 'trash' && !confirm(`Move ${ids.length} profile(s) to trash?`)) return;
  if (kind === 'purge' && !confirm(`Permanently delete ${ids.length} profile(s)? This cannot be undone.`)) return;
  let fail = 0, last = '';
  for (const id of ids) {
    try {
      const e = enc(id);
      if (kind === 'start') await api('POST', `/profiles/${e}/start`, {});
      else if (kind === 'stop') await api('POST', `/profiles/${e}/stop`, {});
      else if (kind === 'trash') await api('DELETE', `/profiles/${e}`);
      else if (kind === 'purge') await api('DELETE', `/profiles/${e}?purge=1`);
      else if (kind === 'restore') await api('POST', `/profiles/${e}/restore`);
      else if (kind === 'tag') await api('PATCH', `/profiles/${e}`, { tags: [...new Set([...(byId(id).tags || []), tag])] });
    } catch (err) { fail++; last = err.message; }
  }
  state.selected.clear();
  await load();
  msg(fail ? `${ids.length - fail} ok, ${fail} failed (${last})` : `${kind}: ${ids.length} profile(s) done`, fail > 0);
}

// ---------- create / edit ----------
async function fillFormLists(p) {
  const sel = $('p-status');
  let statuses = [];
  try { statuses = (await api('GET', '/statuses')).statuses; } catch { /* not enabled */ }
  sel.replaceChildren(el('option', { value: '', text: '(none)' }), ...statuses.map((v) => el('option', { value: v, text: v })));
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
    if (!title || !url) throw new Error('Bookmarks: use "title | url | folder" per line');
    return folder ? { title, url, folder } : { title, url };
  });
}
async function openForm(p) {
  state.editing = p || null;
  $('dlg-title').textContent = p ? 'Edit profile' : 'New profile';
  $('p-name').value = p ? p.name : '';
  $('p-os').value = p ? (p.fingerprint && p.fingerprint.os) || 'windows' : 'windows';
  $('p-group').value = (p && p.group) || '';
  $('p-tags').value = p ? (p.tags || []).join(', ') : '';
  $('p-notes').value = (p && p.notes) || '';
  $('p-proxy').value = p ? proxyToString(p.proxy) : '';
  $('p-startpages').value = p ? (p.startPages || []).join('\n') : '';
  $('p-bookmarks').value = p ? (p.bookmarks || []).map((b) => [b.title, b.url, b.folder].filter((x) => x !== undefined).join(' | ')).join('\n') : '';
  $('p-err').textContent = '';
  await fillFormLists(p);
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
      await api('PATCH', `/profiles/${enc(state.editing.id)}`, { ...body, fingerprint: fp, status: status || null, startPages, bookmarks, ...(state.extensions.length || (state.editing.extensions || []).length ? { extensions } : {}) });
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
    msg('Saved');
  } catch (e) { $('p-err').textContent = e.message; }
}

// ---------- CDP ----------
function showCdp(p, url) {
  state.endpoints[p.id] = url;
  $('cdp-name').textContent = p.name;
  $('cdp-url').value = url || '(not available)';
  $('dlg-cdp').showModal();
  $('cdp-copy').focus();
}
async function copyCdp() {
  const input = $('cdp-url');
  try { await navigator.clipboard.writeText(input.value); }
  catch { input.select(); document.execCommand('copy'); }
  $('cdp-copy').textContent = 'Copied';
  setTimeout(() => { $('cdp-copy').textContent = 'Copy'; }, 1500);
}

// ---------- shared helpers for the extra panels ----------
const ACTIONS = ['created', 'started', 'stopped', 'renamed', 'trashed', 'restored', 'cookies_imported', 'cookies_exported', 'localstorage_imported', 'localstorage_exported', 'proxy_changed', 'status_changed', 'tags_changed', 'notes_changed', 'group_changed'];
function lines(text) { return String(text).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')); }
function say(id, text, isErr) { const n = $(id); n.textContent = text || ''; n.className = isErr ? 'err' : ''; }
function guard(msgId, fn) { return async () => { try { await fn(); } catch (e) { say(msgId, e.message, true); } }; }
function brief(v) { if (v === undefined) return ''; const s = JSON.stringify(v); return s.length > 160 ? s.slice(0, 157) + '...' : s; }
function nameOf(id) { const p = state.profiles.find((x) => x.id === id); return p ? p.name : String(id).slice(0, 8); }
function simpleTable(headers, rows) {
  const head = el('tr', null, ...headers.map((h) => el('th', { scope: 'col', text: h })));
  const body = el('tbody');
  for (const r of rows) body.append(el('tr', null, ...r.map((c) => (c instanceof Node ? el('td', null, c) : el('td', { text: c == null ? '' : String(c) })))));
  return el('table', null, el('thead', null, head), body);
}
function showTable(containerId, headers, rows, emptyText) {
  const c = $(containerId);
  c.replaceChildren(rows.length ? simpleTable(headers, rows) : el('p', { class: 'hint', text: emptyText }));
}
async function quietProfiles() {
  try { state.profiles = (await api('GET', '/profiles')).profiles; } catch { /* keep what we have */ }
}

// ---------- views ----------
function showView(v) {
  state.view = v; state.trash = v === 'trash'; state.selected.clear();
  for (const t of ['profiles', 'trash', 'history', 'templates', 'audit']) $('tab-' + t).setAttribute('aria-pressed', String(t === v));
  const prof = v === 'profiles' || v === 'trash';
  $('app').hidden = !prof;
  $('view-history').hidden = v !== 'history';
  $('view-templates').hidden = v !== 'templates';
  $('view-audit').hidden = v !== 'audit';
  $('btn-new').hidden = v === 'trash';
  msg('');
  if (prof) load();
  else if (v === 'history') openHistory();
  else if (v === 'templates') loadTemplates();
  else loadAudit(false);
}

// ---------- quick profile ----------
async function quick() {
  try {
    const r = await api('POST', '/profiles/quick', { start: true });
    await load();
    msg('Quick profile started. It is wiped when it stops, unless you press Keep.');
    if (r.run) showCdp(r.profile, r.run.wsEndpoint);
  } catch (e) { msg(e.message, true); }
}

// ---------- proxies ----------
function openProxies() {
  say('px-msg', ''); $('px-results').replaceChildren();
  $('px-sel').textContent = state.selected.size + ' profile(s) selected';
  $('dlg-proxy').showModal();
}
function closeProxies() { $('px-text').value = ''; $('px-results').replaceChildren(); $('dlg-proxy').close(); }
async function pxParse() {
  const d = await api('POST', '/proxies/parse', { text: $('px-text').value });
  showTable('px-results', ['Line', 'Proxy', 'Result'], [
    ...d.proxies.map((x) => [x.line, `${x.proxy.type}://${x.proxy.host}:${x.proxy.port}${x.proxy.username ? ' (auth)' : ''}`, 'valid']),
    ...d.errors.map((x) => [x.line, '', x.error]),
  ], 'Nothing to parse.');
  say('px-msg', `${d.proxies.length} valid, ${d.errors.length} invalid`, d.errors.length > 0);
}
async function pxCheck() {
  const list = lines($('px-text').value);
  if (!list.length) throw new Error('Paste at least one proxy');
  if (list.length > 50) throw new Error('At most 50 proxies per check');
  say('px-msg', 'Checking...');
  const d = await api('POST', '/proxies/check', { proxies: list });
  showTable('px-results', ['#', 'Proxy', 'Status', 'Latency', 'Exit IP', 'Country', 'Detail'], d.results.map((r) => [
    r.index + 1, r.proxy ? `${r.proxy.type}://${maskHost(r.proxy.host)}:${r.proxy.port}` : '', r.ok ? 'working' : 'failed',
    r.ok ? r.latencyMs + ' ms' : '', r.exitIp || '', r.country || '', r.ok ? '' : r.error || '',
  ]), 'No results.');
  say('px-msg', `${d.results.filter((r) => r.ok).length} of ${d.results.length} working`);
}
async function pxAssign() {
  const ids = [...state.selected];
  if (!ids.length) throw new Error('Select profiles in the table first');
  const list = lines($('px-text').value);
  if (!list.length) throw new Error('Paste at least one proxy');
  const mode = $('px-mode').value;
  const body = { profileIds: ids, proxies: list, mode, onlyWorking: $('px-working').checked };
  if (mode === 'everyN') body.n = Math.max(1, Number($('px-n').value) || 1);
  say('px-msg', 'Assigning...');
  const d = await api('POST', '/proxies/assign', body);
  say('px-msg', `Assigned ${d.assigned.length}, without proxy ${d.unassigned.length}, missing ${d.missing.length}${d.failed.length ? ', failed ' + d.failed.length : ''}. Running profiles pick it up on next start.`);
  await load();
}

// ---------- bulk import ----------
function openImport() { say('im-msg', ''); $('im-errors').replaceChildren(); $('dlg-import').showModal(); }
function closeImport() { state.imXlsx = null; $('im-text').value = ''; $('im-file').value = ''; $('dlg-import').close(); }
async function doImport(dry) {
  const text = $('im-text').value;
  if (!state.imXlsx && !text.trim()) throw new Error('Paste or load some text first');
  const body = state.imXlsx ? { xlsx: state.imXlsx.b64, dryRun: dry } : { text, dryRun: dry };
  const d = $('im-delim').value; if (d) body.delimiter = d === 'tab' ? '\t' : d;
  const dn = $('im-default').value.trim(); if (dn) body.defaultName = dn;
  const r = await api('POST', '/profiles/import', body);
  say('im-msg', `${dry ? 'Would create' : 'Created'} ${r.created.length} profile(s); ${r.errors.length} row(s) skipped${r.duplicates.length ? ' (' + r.duplicates.length + ' duplicate names)' : ''}.`, r.errors.length > 0);
  $('im-errors').replaceChildren(...r.errors.slice(0, 200).map((e) => el('li', { class: 'err', text: `line ${e.line}: ${e.message}` })));
  if (!dry) await load();
}

// ---------- cookies ----------
function openCookies(p) {
  state.ckProfile = p; $('ck-name').textContent = p.name;
  $('ck-out').value = ''; $('ck-in').value = ''; say('ck-msg', '');
  $('dlg-cookies').showModal();
}
function closeCookies() { $('ck-out').value = ''; $('ck-in').value = ''; state.ckProfile = null; $('dlg-cookies').close(); }
async function ckExport() {
  const d = await api('GET', `/profiles/${enc(state.ckProfile.id)}/cookies?format=${enc($('ck-format').value)}`);
  $('ck-out').value = d.data;
  say('ck-msg', `Exported ${d.count} cookie(s).`);
}
async function ckImport() {
  const data = $('ck-in').value;
  if (!data.trim()) throw new Error('Paste cookies first');
  const d = await api('POST', `/profiles/${enc(state.ckProfile.id)}/cookies`, { data });
  $('ck-in').value = '';
  say('ck-msg', `Imported ${d.imported} cookie(s).`);
}
async function ckCopy() {
  const t = $('ck-out');
  try { await navigator.clipboard.writeText(t.value); } catch { t.select(); document.execCommand('copy'); }
  say('ck-msg', 'Copied.');
}

// ---------- local storage ----------
function closeLs() { $('ls-out').value = ''; $('ls-in').value = ''; state.lsProfile = null; $('dlg-ls').close(); }
function openLs(p) {
  state.lsProfile = p; $('ls-name').textContent = p.name;
  $('ls-out').value = ''; $('ls-in').value = ''; say('ls-msg', '');
  $('dlg-ls').showModal();
}
async function lsExport() {
  const origins = lines($('ls-origins').value);
  if (!origins.length) throw new Error('Enter at least one origin');
  if (origins.length > 20) throw new Error('At most 20 origins');
  const d = await api('GET', `/profiles/${enc(state.lsProfile.id)}/localstorage?origins=${enc(origins.join(','))}`);
  $('ls-out').value = JSON.stringify(d.entries, null, 2);
  say('ls-msg', `Exported ${d.count} item(s) from ${d.entries.length} origin(s).`);
}
async function lsImport() {
  const text = $('ls-in').value;
  if (!text.trim()) throw new Error('Paste local storage JSON first');
  let v;
  try { v = JSON.parse(text); } catch { throw new Error('Not valid JSON'); }
  const entries = Array.isArray(v) ? v : v && typeof v === 'object' ? v.entries : null;
  if (!Array.isArray(entries)) throw new Error('Expected an array of {origin, items}');
  const d = await api('POST', `/profiles/${enc(state.lsProfile.id)}/localstorage`, { entries });
  $('ls-in').value = '';
  say('ls-msg', `Imported ${d.imported} item(s) into ${d.origins} origin(s).`);
}
async function lsCopy() {
  const t = $('ls-out');
  try { await navigator.clipboard.writeText(t.value); } catch { t.select(); document.execCommand('copy'); }
  say('ls-msg', 'Copied.');
}

// ---------- settings + proxy rotation ----------
async function openSettings() {
  say('se-msg', '');
  $('dlg-settings').showModal();
  await loadSettings();
  await quietProfiles();
  $('rot-profile').replaceChildren(...state.profiles.map((p) => el('option', { value: p.id, text: p.name })));
  await renderRotations();
}
async function loadSettings() {
  try {
    const s = await api('GET', '/settings');
    state.settings = s;
    $('se-onebyone').checked = s.oneByOne === true;
    $('se-trash').value = String(s.trashRetentionDays);
    $('se-private').textContent = s.allowPrivateChangeIp
      ? 'Change-IP URLs may target private/LAN addresses (enabled by the operator at startup).'
      : 'Change-IP URLs may not target private, loopback or internal addresses (set ABX_ALLOW_PRIVATE_CHANGE_IP=1 at startup to change; not possible from here).';
  } catch (e) { say('se-msg', e.message, true); }
}
async function saveSettings(ev) {
  ev.preventDefault();
  try {
    const days = Number($('se-trash').value);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error('Days must be a whole number from 0 to 3650');
    const cur = state.settings ? state.settings.trashRetentionDays : 0;
    if (days > 0 && (cur === 0 || days < cur) && !confirm(`Trashed profiles older than ${days} day(s) will be PERMANENTLY deleted (including their data) within the hour. Continue?`)) return;
    state.settings = await api('PATCH', '/settings', { oneByOne: $('se-onebyone').checked, trashRetentionDays: days });
    say('se-msg', 'Settings saved.');
  } catch (e) { say('se-msg', e.message, true); }
}
function rotTarget(r) { return r.profileId ? 'Profile: ' + nameOf(r.profileId) : 'Proxy: ' + r.proxy.host + ':' + r.proxy.port; }
async function renderRotations() {
  try {
    const { rotations } = await api('GET', '/rotations');
    showTable('rot-list', ['Target', 'URL', 'Every', 'Next', 'Last result', 'Actions'], rotations.map((r) => [
      rotTarget(r), r.changeIpUrl, r.intervalSec ? r.intervalSec + ' s' : 'manual', r.nextRotationAt ? new Date(r.nextRotationAt).toLocaleString() : '',
      r.lastResult ? (r.lastResult.ok ? 'ok (HTTP ' + r.lastResult.status + ')' : 'failed: ' + (r.lastResult.error || '')) + ' at ' + new Date(r.lastResult.at).toLocaleTimeString() : '',
      el('div', { class: 'rowactions' },
        btn('Change IP now', guard('se-msg', async () => {
          say('se-msg', 'Calling...');
          const d = await api('POST', '/proxies/change-ip', { rotationId: r.id });
          say('se-msg', 'Change-IP request succeeded (HTTP ' + d.status + ').'); await renderRotations();
        })),
        btn('Remove', guard('se-msg', async () => {
          if (!confirm('Remove this rotation?')) return;
          await api('DELETE', '/rotations/' + enc(r.id)); say('se-msg', 'Removed.'); await renderRotations();
        }), 'danger')),
    ]), 'No rotations configured.');
  } catch (e) { $('rot-list').replaceChildren(); say('se-msg', e.message, true); }
}
async function addRotation(ev) {
  ev.preventDefault();
  try {
    const body = { changeIpUrl: $('rot-url').value.trim() };
    if ($('rot-kind').value === 'profile') {
      if (!$('rot-profile').value) throw new Error('Choose a profile');
      body.profileId = $('rot-profile').value;
    } else {
      const [host, port] = splitHostPort($('rot-proxy').value.trim());
      if (!host || !/^\d{1,5}$/.test(port)) throw new Error('Proxy must be host:port');
      body.proxy = { host, port: Number(port) };
    }
    const iv = $('rot-interval').value.trim();
    if (iv) body.intervalSec = Number(iv);
    await api('POST', '/rotations', body);
    $('rot-url').value = ''; $('rot-interval').value = '';
    say('se-msg', 'Rotation added.');
    await renderRotations();
  } catch (e) { say('se-msg', e.message, true); }
}

// ---------- statuses ----------
async function renderStatuses() {
  const ul = $('st-list');
  try {
    const { statuses } = await api('GET', '/statuses');
    ul.replaceChildren(...statuses.map((n) => el('li', null,
      el('span', { text: n }),
      btn('Rename', guard('st-msg', async () => {
        const to = (prompt('New name for "' + n + '":', n) || '').trim();
        if (!to || to === n) return;
        const r = await api('PATCH', `/statuses/${enc(n)}`, { name: to });
        say('st-msg', `Renamed; ${r.updated} profile(s) updated.`); await renderStatuses(); await load();
      })),
      btn('Delete', guard('st-msg', async () => {
        if (!confirm(`Delete status "${n}"? It is cleared from profiles that use it.`)) return;
        const r = await api('DELETE', `/statuses/${enc(n)}`);
        say('st-msg', `Deleted; cleared on ${r.cleared} profile(s).`); await renderStatuses(); await load();
      }), 'danger'))));
    if (!statuses.length) ul.append(el('li', { class: 'hint', text: 'No statuses yet.' }));
  } catch (e) { ul.replaceChildren(); say('st-msg', e.message, true); }
}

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

// ---------- profile password ----------
function openPw(mode, p) {
  state.pw = { mode, p };
  $('pw-name').textContent = p.name;
  $('pw-title').textContent = mode === 'start' ? 'Password required' : mode === 'set' ? 'Set profile password' : 'Profile password';
  $('pw-old-label').textContent = mode === 'start' ? 'Profile password' : 'Current password';
  $('pw-old-wrap').hidden = mode === 'set';
  $('pw-new-wrap').hidden = mode === 'start';
  $('pw-old').value = ''; $('pw-new').value = ''; $('pw-err').textContent = '';
  $('dlg-pw').showModal();
  (mode === 'set' ? $('pw-new') : $('pw-old')).focus();
}
function closePw() { $('pw-old').value = ''; $('pw-new').value = ''; state.pw = null; $('dlg-pw').close(); }
async function submitPw(ev) {
  ev.preventDefault();
  const { mode, p } = state.pw;
  const oldPw = $('pw-old').value, newPw = $('pw-new').value;
  try {
    if (mode === 'start') {
      const r = await api('POST', `/profiles/${enc(p.id)}/start`, { password: oldPw });
      closePw(); await load(); showCdp(p, r.wsEndpoint); return;
    }
    if (mode === 'change' && !newPw) {
      if (!confirm('Remove the password from this profile?')) return;
      await api('POST', `/profiles/${enc(p.id)}/password`, { remove: true, oldPassword: oldPw });
      closePw(); await load(); msg('Password removed'); return;
    }
    await api('POST', `/profiles/${enc(p.id)}/password`, { newPassword: newPw, ...(mode === 'change' ? { oldPassword: oldPw } : {}) });
    closePw(); await load(); msg('Password set');
  } catch (e) { $('pw-err').textContent = e.message; }
}

// ---------- data vault ----------
function vaultLabel(p) { return p.enabled ? (p.explicit === null ? 'on (global)' : 'on') : (p.explicit === null ? 'off (global)' : 'off'); }
async function renderVault() {
  try {
    const d = await api('GET', '/vault/status');
    await quietProfiles();
    $('va-global').textContent = 'Global default: ' + (d.global ? 'on' : 'off');
    $('va-global-on').disabled = d.global === true;
    $('va-global-off').disabled = d.global === false;
    const att = $('va-attention');
    att.replaceChildren(...(d.needsAttention.length ? [
      el('p', { class: 'err', role: 'alert', text: 'Needs attention: these profiles have plaintext data that could not be re-sealed. It was kept, not deleted. Do not delete it by hand.' }),
      el('ul', { class: 'plain' }, ...d.needsAttention.map((n) => el('li', { class: 'err', text: nameOf(n.id) + ': ' + n.reason }))),
    ] : []));
    const setOne = (p, en) => guard('va-msg', async () => {
      await api('POST', `/profiles/${enc(p.id)}/vault`, { enabled: en });
      say('va-msg', `Vault ${en === null ? 'now follows the global default' : en ? 'enabled' : 'disabled'} for ${nameOf(p.id)}.`);
      await renderVault();
    });
    showTable('va-list', ['Profile', 'Vault', 'Sealed', 'State', 'Actions'], d.profiles.map((p) => [
      nameOf(p.id), vaultLabel(p), p.sealed ? Math.ceil(p.sealedBytes / 1024) + ' KB' : 'no', p.open ? 'in use' : 'idle',
      el('div', { class: 'rowactions' },
        btn('Enable', setOne(p, true)), btn('Disable', setOne(p, false)), btn('Follow global', setOne(p, null))),
    ]), 'No profiles.');
  } catch (e) { $('va-list').replaceChildren(); say('va-msg', e.message, true); }
}
async function vaultGlobal(en) {
  await api('POST', '/vault/status', { enabled: en });
  say('va-msg', 'Global default set to ' + (en ? 'on' : 'off') + '. It applies to profiles without their own setting, from their next start.');
  await renderVault();
}

// ---------- session bundles ----------
async function openSessions() {
  say('ss-msg', ''); $('ss-result').replaceChildren();
  await quietProfiles();
  const box = $('ss-profiles');
  box.replaceChildren(el('strong', { text: 'Profiles to export (must be stopped)' }));
  for (const p of state.profiles) {
    const cb = el('input', { type: 'checkbox', value: p.id });
    cb.checked = state.selected.has(p.id);
    box.append(el('label', { class: 'inline' }, cb, el('span', { text: p.name })));
  }
  if (!state.profiles.length) box.append(el('p', { class: 'hint', text: 'No profiles.' }));
  $('dlg-sessions').showModal();
}
function closeSessions() { for (const i of ['ss-pw', 'ss-ipw']) $(i).value = ''; $('ss-result').replaceChildren(); $('dlg-sessions').close(); }
async function ssExport(ev) {
  ev.preventDefault();
  try {
    const ids = [...$('ss-profiles').querySelectorAll('input')].filter((i) => i.checked).map((i) => i.value);
    if (!ids.length) throw new Error('Tick at least one profile');
    const body = { ids, path: $('ss-path').value.trim(), password: $('ss-pw').value, includeData: $('ss-data').checked, oversize: $('ss-over').value };
    const mb = $('ss-max').value.trim(); if (mb) body.maxMBPerProfile = Number(mb);
    if ($('ss-overwrite').checked) body.overwrite = true;
    say('ss-msg', 'Exporting... this can take a while for large profiles.');
    const r = await api('POST', '/export-sessions', body);
    $('ss-pw').value = '';
    say('ss-msg', `Exported ${r.profiles} profile(s), ${r.withData.length} with browser data (${Math.ceil(r.bytes / 1024)} KB) to ${r.path}.`);
    $('ss-result').replaceChildren(...r.skipped.map((s) => el('p', { class: 'err', text: `Skipped ${nameOf(s.id)}: ${s.reason}` })));
  } catch (e) { say('ss-msg', e.message, true); }
}
async function ssImport(ev) {
  ev.preventDefault();
  try {
    say('ss-msg', 'Importing...');
    const r = await api('POST', '/import-sessions', { path: $('ss-ipath').value.trim(), password: $('ss-ipw').value });
    $('ss-ipw').value = '';
    say('ss-msg', `Imported ${r.created.length} profile(s); ${r.errors.length} error(s).`, r.errors.length > 0);
    $('ss-result').replaceChildren(...r.created.map((c) => el('p', { text: c.name + (c.dataRestored ? ' (browser data restored)' : '') })), ...r.errors.map((x) => el('p', { class: 'err', text: x.sourceId + ': ' + x.message })));
    await load();
  } catch (e) { say('ss-msg', e.message, true); }
}

// ---------- security / store ----------
async function openSecurity() {
  say('sc-msg', ''); $('sc-pw').value = '';
  $('sc-kdf').textContent = '...'; $('sc-form').hidden = true;
  $('dlg-security').showModal();
  await renderSecurity();
}
async function renderSecurity() {
  try {
    const st = await api('GET', '/status');
    const kdf = typeof st.kdf === 'string' ? st.kdf : 'unknown';
    $('sc-kdf').textContent = kdf;
    const scrypt = kdf === 'scrypt';
    $('sc-form').hidden = !scrypt;
    $('sc-hint').textContent = scrypt
      ? 'Your store key is derived with scrypt. Argon2id is stronger against GPU cracking. The upgrade re-wraps the store key with your master password and keeps a store.db.scrypt-backup next to the database. It can take a few seconds.'
      : kdf === 'argon2id' ? 'Already using Argon2id. Nothing to do.' : '';
  } catch (e) { say('sc-msg', e.message, true); }
}
async function upgradeKdf(ev) {
  ev.preventDefault();
  try {
    const pw = $('sc-pw').value;
    if (!pw) throw new Error('Enter the master password');
    if (!confirm('Upgrade the store key derivation to Argon2id?\n\nA backup (store.db.scrypt-backup) is kept, but you will need the same master password afterwards. Continue?')) return;
    say('sc-msg', 'Upgrading...');
    const r = await api('POST', '/store/upgrade-kdf', { password: pw });
    $('sc-pw').value = '';
    say('sc-msg', r.upgraded ? 'Upgraded to ' + r.kdf + (r.backup ? '. Backup kept as ' + r.backup + '.' : '.') : 'Already ' + r.kdf + '.');
    await renderSecurity();
  } catch (e) { say('sc-msg', e.message, true); }
}

// ---------- history ----------
async function openHistory() {
  await quietProfiles();
  const sel = $('h-profile'), cur = sel.value;
  sel.replaceChildren(el('option', { value: '', text: 'All' }), ...state.profiles.map((p) => el('option', { value: p.id, text: p.name })));
  sel.value = state.profiles.some((p) => p.id === cur) ? cur : '';
  const as = $('h-action');
  if (as.options.length < 2) for (const a of ACTIONS) as.append(el('option', { value: a, text: a }));
  await loadHistory();
}
async function loadHistory() {
  try {
    const q = new URLSearchParams({ limit: '200' });
    if ($('h-profile').value) q.set('profileId', $('h-profile').value);
    if ($('h-action').value) q.set('action', $('h-action').value);
    const d = await api('GET', '/history?' + q.toString());
    showTable('h-table', ['Time', 'Profile', 'Action', 'User', 'Details'], [...d.events].reverse().map((e) => [
      new Date(e.ts).toLocaleString(), nameOf(e.profileId), e.action, e.user, brief(e.details ?? (e.after !== undefined ? { before: e.before, after: e.after } : undefined)),
    ]), 'No events yet.');
  } catch (e) { msg(e.message, true); }
}

// ---------- templates ----------
async function loadTemplates() {
  try {
    const { templates } = await api('GET', '/templates');
    showTable('t-table', ['Name', 'Name pattern', 'Group', 'Tags', 'Start URLs', 'Actions'], templates.map((t) => [
      t.name, t.namePattern || '', t.group || '', (t.tags || []).join(', '), (t.startUrls || []).join(' '),
      el('div', { class: 'rowactions' },
        btn('Create profiles...', async () => {
          const n = Number(prompt('How many profiles to create from "' + t.name + '"?', '1'));
          if (!Number.isInteger(n) || n < 1) return;
          try {
            const r = await api('POST', '/profiles/from-template', { templateId: t.id, count: n });
            msg(`Created ${r.created.length} profile(s)`);
          } catch (e) { msg(e.message, true); }
        }),
        btn('Delete', async () => {
          if (!confirm(`Delete template "${t.name}"?`)) return;
          try { await api('DELETE', `/templates/${enc(t.id)}`); await loadTemplates(); } catch (e) { msg(e.message, true); }
        }, 'danger')),
    ]), 'No templates yet.');
  } catch (e) { msg(e.message, true); }
}
async function saveTemplate(ev) {
  ev.preventDefault();
  $('t-err').textContent = '';
  try {
    const body = { name: $('t-name').value.trim(), fingerprint: { os: $('t-os').value } };
    const pat = $('t-pattern').value.trim(); if (pat) body.namePattern = pat;
    const g = $('t-group').value.trim(); if (g) body.group = g;
    const tags = parseTags($('t-tags').value); if (tags.length) body.tags = tags;
    const urls = lines($('t-urls').value); if (urls.length) body.startUrls = urls;
    const notes = $('t-notes').value; if (notes) body.notes = notes;
    await api('POST', '/templates', body);
    $('tpl-form').reset();
    await loadTemplates();
    msg('Template saved');
  } catch (e) { $('t-err').textContent = e.message; }
}

// ---------- audit ----------
async function loadAudit(verify) {
  const chain = $('a-chain');
  try {
    const d = await api('GET', '/audit?limit=200' + (verify ? '&verify=1' : ''));
    if (d.verify) {
      chain.textContent = `Hash chain ${d.verify.ok ? 'OK' : 'BROKEN'}: ${d.verify.entries} entries checked${d.verify.reason ? ' (' + d.verify.reason + ')' : ''}${d.verify.brokenAt ? ' at entry ' + d.verify.brokenAt : ''}.`;
      chain.className = d.verify.ok ? 'ok' : 'err';
    } else { chain.textContent = `${d.total} entries (not verified yet).`; chain.className = ''; }
    showTable('a-table', ['#', 'Time', 'Action', 'Profile', 'Detail'], [...d.entries].reverse().map((e) => [
      e.seq, new Date(e.ts).toLocaleString(), e.action, e.profileId ? nameOf(e.profileId) : '', brief(e.detail),
    ]), 'The audit log is empty.');
  } catch (e) { chain.textContent = ''; $('a-table').replaceChildren(); msg(e.message, true); }
}

// ---------- wiring ----------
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
  for (const t of ['profiles', 'trash', 'history', 'templates', 'audit']) $('tab-' + t).addEventListener('click', () => showView(t));
  $('btn-quick').addEventListener('click', quick);
  $('btn-proxies').addEventListener('click', openProxies);
  $('btn-import').addEventListener('click', openImport);
  $('btn-statuses').addEventListener('click', async () => { say('st-msg', ''); $('dlg-status').showModal(); await renderStatuses(); });
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-vault').addEventListener('click', async () => { say('va-msg', ''); $('dlg-vault').showModal(); await renderVault(); });
  $('va-global-on').addEventListener('click', guard('va-msg', () => vaultGlobal(true)));
  $('va-global-off').addEventListener('click', guard('va-msg', () => vaultGlobal(false)));
  $('va-close').addEventListener('click', () => $('dlg-vault').close());
  $('btn-sessions').addEventListener('click', openSessions);
  $('ss-export').addEventListener('submit', ssExport);
  $('ss-import').addEventListener('submit', ssImport);
  $('ss-close').addEventListener('click', closeSessions);
  $('btn-security').addEventListener('click', openSecurity);
  $('sc-form').addEventListener('submit', upgradeKdf);
  $('sc-close').addEventListener('click', () => { $('sc-pw').value = ''; $('dlg-security').close(); });
  $('se-form').addEventListener('submit', saveSettings);
  $('se-close').addEventListener('click', () => { $('rot-url').value = ''; $('dlg-settings').close(); });
  $('rot-form').addEventListener('submit', addRotation);
  $('rot-kind').addEventListener('change', () => { const pr = $('rot-kind').value === 'profile'; $('rot-profile-wrap').hidden = !pr; $('rot-proxy-wrap').hidden = pr; });
  $('ls-export').addEventListener('click', guard('ls-msg', lsExport));
  $('ls-import').addEventListener('click', guard('ls-msg', lsImport));
  $('ls-copy').addEventListener('click', lsCopy);
  $('ls-close').addEventListener('click', closeLs);
  $('dlg-ls').addEventListener('cancel', () => { $('ls-out').value = ''; $('ls-in').value = ''; });
  $('btn-ext').addEventListener('click', async () => { say('ex-msg', ''); $('dlg-ext').showModal(); await renderExtensions(); });
  $('px-parse').addEventListener('click', guard('px-msg', pxParse));
  $('px-check').addEventListener('click', guard('px-msg', pxCheck));
  $('px-assign').addEventListener('click', guard('px-msg', pxAssign));
  $('px-close').addEventListener('click', closeProxies);
  $('im-dry').addEventListener('click', guard('im-msg', () => doImport(true)));
  $('im-go').addEventListener('click', guard('im-msg', () => doImport(false)));
  $('im-close').addEventListener('click', closeImport);
  $('im-file').addEventListener('change', guard('im-msg', async () => {
    const f = $('im-file').files[0];
    if (!f) return;
    state.imXlsx = null;
    if (/\.xlsx$/i.test(f.name)) {
      if (f.size > 8 * 1024 * 1024) throw new Error('Workbook is larger than 8 MB');
      const b64 = await new Promise((ok, no) => {
        const fr = new FileReader();
        fr.onload = () => ok(String(fr.result).slice(String(fr.result).indexOf(',') + 1));
        fr.onerror = () => no(new Error('Could not read the file'));
        fr.readAsDataURL(f);
      });
      state.imXlsx = { b64, name: f.name };
      $('im-text').value = '';
      say('im-msg', 'Workbook loaded: ' + f.name + ' (first sheet). Press Validate or Import.');
      return;
    }
    if (f.size > 1000000) throw new Error('File is larger than 1 MB');
    $('im-text').value = await f.text();
  }));
  $('ck-export').addEventListener('click', guard('ck-msg', ckExport));
  $('ck-import').addEventListener('click', guard('ck-msg', ckImport));
  $('ck-copy').addEventListener('click', ckCopy);
  $('ck-close').addEventListener('click', closeCookies);
  $('dlg-cookies').addEventListener('cancel', () => { $('ck-out').value = ''; $('ck-in').value = ''; });
  $('st-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('POST', '/statuses', { name: $('st-name').value.trim() }); $('st-name').value = ''; say('st-msg', 'Added.'); await renderStatuses(); }
    catch (err) { say('st-msg', err.message, true); }
  });
  $('st-close').addEventListener('click', () => $('dlg-status').close());
  $('ex-form').addEventListener('submit', installExtension);
  $('ex-close').addEventListener('click', () => $('dlg-ext').close());
  $('pw-form').addEventListener('submit', submitPw);
  $('pw-cancel').addEventListener('click', closePw);
  $('h-refresh').addEventListener('click', loadHistory);
  $('tpl-form').addEventListener('submit', saveTemplate);
  $('a-refresh').addEventListener('click', () => loadAudit(false));
  $('a-verify').addEventListener('click', () => loadAudit(true));
  $('btn-refresh').addEventListener('click', load);
  $('btn-new').addEventListener('click', () => openForm(null));
  $('q').addEventListener('input', render);
  $('f-group').addEventListener('change', render);
  $('f-tag').addEventListener('change', render);
  $('sel-all').addEventListener('change', (e) => {
    for (const p of visible()) e.target.checked ? state.selected.add(p.id) : state.selected.delete(p.id);
    render();
  });
  for (const b of $('bulk').querySelectorAll('button')) b.addEventListener('click', () => bulk(b.dataset.bulk));
  $('pform').addEventListener('submit', submitForm);
  $('p-cancel').addEventListener('click', () => $('dlg').close());
  $('cdp-copy').addEventListener('click', copyCdp);
  $('cdp-close').addEventListener('click', () => $('dlg-cdp').close());

  // Token from URL fragment (never sent to the server), then scrubbed from the address bar.
  const m = /(?:^#|&)token=([^&]+)/.exec(location.hash);
  if (m) {
    saveToken(decodeURIComponent(m[1]));
    history.replaceState(null, '', location.pathname);
  } else {
    try { state.token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch { /* ignore */ }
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
