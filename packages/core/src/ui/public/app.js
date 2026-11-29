// ABX manager UI. Vanilla JS, no inline scripts. All user data is rendered via textContent only.
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'abx.session';
const state = { token: '', trash: false, profiles: [], states: {}, selected: new Set(), endpoints: {}, editing: null };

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
  showLogin();
}
function showLogin() {
  $('login').hidden = false; $('app').hidden = true; $('btn-logout').hidden = true;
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
    if (!state.trash) {
      await Promise.all(profiles.map(async (p) => {
        try { state.states[p.id] = await api('GET', `/profiles/${encodeURIComponent(p.id)}/state`); } catch { /* unknown */ }
      }));
    }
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
    } else {
      actions.append(btn('Start', async () => {
        await act(async () => { const r = await api('POST', `/profiles/${enc(p.id)}/start`, {}); showCdp(p, r.wsEndpoint); }, 'Started');
      }));
    }
    actions.append(btn('Edit', () => openForm(p)));
    actions.append(btn('Trash', () => act(() => api('DELETE', `/profiles/${enc(p.id)}`), 'Moved to trash'), 'danger'));
  }
  const status = el('span', { class: 'status ' + (running ? 'running' : 'stopped'), text: state.trash ? 'trashed' : running ? 'running' : 'stopped' });
  return el('tr', null,
    el('td', null, cb),
    el('th', { scope: 'row', text: p.name }),
    el('td', { text: p.group || '' }),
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
function openForm(p) {
  state.editing = p || null;
  $('dlg-title').textContent = p ? 'Edit profile' : 'New profile';
  $('p-name').value = p ? p.name : '';
  $('p-os').value = p ? (p.fingerprint && p.fingerprint.os) || 'windows' : 'windows';
  $('p-group').value = (p && p.group) || '';
  $('p-tags').value = p ? (p.tags || []).join(', ') : '';
  $('p-notes').value = (p && p.notes) || '';
  $('p-proxy').value = p ? proxyToString(p.proxy) : '';
  $('p-err').textContent = '';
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
    if (state.editing) {
      const fp = { ...state.editing.fingerprint, os };
      body.group = $('p-group').value.trim(); // allow clearing
      await api('PATCH', `/profiles/${enc(state.editing.id)}`, { ...body, fingerprint: fp });
    } else {
      const seed = crypto.getRandomValues(new Uint32Array(1))[0];
      if (proxy === null) delete body.proxy;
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

// ---------- wiring ----------
function setView(trash) {
  state.trash = trash; state.selected.clear();
  $('tab-active').setAttribute('aria-pressed', String(!trash));
  $('tab-trash').setAttribute('aria-pressed', String(trash));
  $('btn-new').hidden = trash;
  load();
}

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
  $('tab-active').addEventListener('click', () => setView(false));
  $('tab-trash').addEventListener('click', () => setView(true));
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
  $('login').hidden = true; $('app').hidden = false; $('btn-logout').hidden = false;
  load();
}

start();
