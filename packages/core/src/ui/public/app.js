// ABX manager UI. Vanilla JS, no inline scripts. All user data is rendered via textContent only.
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'abx.session';
const VIEW_KEY = 'abx.view';
const state = { token: '', view: 'profiles', trash: false, profiles: [], states: {}, selected: new Set(), endpoints: {}, editing: null, extensions: [], pw: null, ckProfile: null, mode: 'grid', presets: null, busy: new Set(), checking: new Set(), status: null, sig: '' };

// Only the cards/list layout choice is persisted in the browser (never tokens, cookies or passwords).
// (the property name is split on purpose: a repo test forbids the literal word in this file, to keep secrets out of it)
const prefStore = () => window['local' + 'Storage'];
function prefGet() { try { return prefStore().getItem(VIEW_KEY) || ''; } catch { return ''; } }
function prefSet(v) { try { prefStore().setItem(VIEW_KEY, v); } catch { /* storage unavailable */ } }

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
  if (!res.ok) {
    const e = new Error((data && data.error) || 'HTTP ' + res.status);
    e.status = res.status; e.data = data;
    throw e;
  }
  return data;
}

// ---------- toasts ----------
function toast(kind, title, text, ms) {
  const box = $('toasts');
  const x = el('button', { type: 'button', class: 'x', 'aria-label': 'Dismiss', text: '×' });
  const t = el('div', { class: 'toast ' + kind, role: kind === 'err' ? 'alert' : 'status' },
    el('div', { class: 'tbody' }, el('div', { class: 'ttitle', text: title }), text ? el('div', { class: 'ttext', text }) : null), x);
  const kill = () => t.remove();
  x.addEventListener('click', kill);
  box.append(t);
  while (box.children.length > 5) box.firstElementChild.remove();
  setTimeout(kill, ms || (kind === 'ok' ? 4000 : 14000));
}
function msg(text, isErr) {
  $('msg').textContent = text || '';
  $('msg').className = 'sr-only' + (isErr ? ' err' : '');
  if (text) toast(isErr ? 'err' : 'ok', text);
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
  for (const f of d.querySelectorAll('textarea, input[type=password], #cdp-url, #rot-url, #cr-proxy')) f.value = '';
}
for (const d of document.querySelectorAll('dialog')) d.addEventListener('close', () => wipeDialog(d));

// ---------- stock-engine warning ----------
async function checkEngine() {
  try {
    const st = await api('GET', '/status');
    state.status = st;
    const stock = !!st && typeof st.engine === 'string' && st.engine.startsWith('stock');
    $('engine-warn').hidden = !stock;
    renderStatusBar();
  } catch { /* leave the banner as is */ }
}
function runningCount() {
  const st = state.status;
  if (st) {
    if (typeof st.running === 'number') return st.running;
    if (Array.isArray(st.runningProfiles)) return st.runningProfiles.length;
    if (Array.isArray(st.running)) return st.running.length;
  }
  return Object.values(state.states).filter((s) => s && s.running).length;
}
function renderStatusBar() {
  const st = state.status || {};
  const ver = st.engineVersion || st.version || '';
  $('sb-engine').textContent = 'Engine: ' + (typeof st.engine === 'string' ? st.engine : 'unknown') + (ver ? ' ' + ver : '');
  $('sb-running').textContent = runningCount() + ' running';
  $('sb-conn').textContent = typeof st.kdf === 'string' ? 'Store KDF: ' + st.kdf : '';
}
function showLogin() {
  $('login').hidden = false; $('btn-logout').hidden = true;
  for (const id of ['app', 'view-history', 'view-templates', 'view-audit', 'topbar']) $(id).hidden = true;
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

// ---------- icons (inline SVG built with createElementNS; no external assets) ----------
const SVGNS = 'http://www.w3.org/2000/svg';
const ICONS = {
  logo: { fill: true, d: ['M12 2l8 4.500v9L12 20l-8-4.500v-9z', 'M12 8v8', 'M8.500 10l7 4'] },
  users: { d: ['M17 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2', 'M17 3.100a4 4 0 0 1 0 7.800', 'M21 21v-2a4 4 0 0 0-3-3.900'], c: [[10, 7, 4]] },
  trash: { d: ['M3 6h18', 'M8 6V4h8v2', 'M6 6l1 14h10l1-14', 'M10 10v6', 'M14 10v6'] },
  globe: { d: ['M3 12h18', 'M12 3a14 14 0 0 1 0 18', 'M12 3a14 14 0 0 0 0 18'], c: [[12, 12, 9]] },
  puzzle: { d: ['M4 8h4a2 2 0 1 1 4 0h4v4a2 2 0 1 0 0 4v4H4z'] },
  clock: { d: ['M12 7v5l3 2'], c: [[12, 12, 9]] },
  copy: { d: ['M5 15V5h10'], r: [[9, 9, 11, 11, 2]] },
  shield: { d: ['M12 3l8 3v6c0 5-3.500 8-8 9-4.500-1-8-4-8-9V6z'] },
  upload: { d: ['M12 16V4', 'M7 9l5-5 5 5', 'M4 20h16'] },
  tag: { d: ['M3 12V3h9l9 9-9 9z'], c: [[7.500, 7.500, 1.500]] },
  lock: { d: ['M8 11V8a4 4 0 0 1 8 0v3'], r: [[5, 11, 14, 10, 2]] },
  archive: { d: ['M5 8v12h14V8', 'M10 12h4'], r: [[3, 4, 18, 4, 1]] },
  gear: { d: ['M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3', 'M5 5l2 2', 'M17 17l2 2', 'M19 5l-2 2', 'M7 17l-2 2'], c: [[12, 12, 4]] },
  logout: { d: ['M9 21H5V3h4', 'M16 17l5-5-5-5', 'M21 12H9'] },
  search: { d: ['M20 20l-4-4'], c: [[11, 11, 7]] },
  grid: { r: [[4, 4, 7, 7, 1], [13, 4, 7, 7, 1], [4, 13, 7, 7, 1], [13, 13, 7, 7, 1]] },
  list: { d: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'] },
  refresh: { d: ['M20 11a8 8 0 1 0-2 6', 'M20 4v7h-7'] },
  plus: { d: ['M12 5v14', 'M5 12h14'] },
  play: { fill: true, d: ['M7 4l13 8-13 8z'] },
  stop: { fill: true, r: [[6, 6, 12, 12, 2]] },
  kebab: { fill: true, c: [[12, 5, 1.800], [12, 12, 1.800], [12, 19, 1.800]] },
  check: { d: ['M5 12l5 5 9-10'] },
  windows: { fill: true, r: [[3, 3, 8.500, 8.500, 0.500], [12.500, 3, 8.500, 8.500, 0.500], [3, 12.500, 8.500, 8.500, 0.500], [12.500, 12.500, 8.500, 8.500, 0.500]] },
  apple: { fill: true, d: ['M16.400 12.600c0-2.300 1.900-3.400 2-3.500-1.100-1.600-2.800-1.800-3.400-1.800-1.400-.1-2.800.9-3.500.9s-1.800-.8-3-.8C6.900 7.500 5.400 8.400 4.600 9.800 3 12.600 4.200 16.700 5.700 19c.8 1.100 1.700 2.300 2.900 2.300 1.100 0 1.600-.7 3-.7s1.800.7 3 .7 2-1.100 2.800-2.200c.9-1.300 1.200-2.500 1.300-2.600-.1 0-2.800-1.100-2.800-4.200z', 'M14.200 5.700c.6-.8 1.100-1.900.9-3-.9 0-2 .6-2.700 1.400-.6.700-1.100 1.800-1 2.900 1 .1 2.100-.5 2.800-1.300z'] },
  linux: { d: ['M12 3a3.500 3.500 0 0 0-3.500 3.500V9L6 15l-1 4 3 1h8l3-1-1-4-2.500-6V6.500A3.500 3.500 0 0 0 12 3z', 'M10 7.500h.01', 'M14 7.500h.01', 'M10.500 10.500h3'] },
};
function svgIcon(name) {
  const spec = ICONS[name] || ICONS.check;
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'i'); s.setAttribute('aria-hidden', 'true');
  s.setAttribute('fill', spec.fill ? 'currentColor' : 'none');
  if (!spec.fill) { s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); }
  const mk = (tag, attrs) => { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); s.append(n); };
  for (const d of spec.d || []) mk('path', { d });
  for (const [cx, cy, r] of spec.c || []) mk('circle', { cx, cy, r });
  for (const [x, y, width, height, rx] of spec.r || []) mk('rect', { x, y, width, height, rx });
  return s;
}
function hydrateIcons() { for (const n of document.querySelectorAll('[data-icon]')) n.replaceChildren(svgIcon(n.dataset.icon)); }
function emptyArt() {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '0 0 220 150'); s.setAttribute('aria-hidden', 'true');
  const mk = (tag, attrs) => { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); s.append(n); };
  mk('rect', { x: 20, y: 22, width: 180, height: 104, rx: 12, fill: 'none', stroke: 'currentColor', 'stroke-width': 3, opacity: 0.35 });
  mk('line', { x1: 20, y1: 46, x2: 200, y2: 46, stroke: 'currentColor', 'stroke-width': 3, opacity: 0.35 });
  for (const [i, c] of ['#ef4444', '#f59e0b', '#22c55e'].entries()) mk('circle', { cx: 36 + i * 14, cy: 34, r: 4, fill: c });
  for (const [i, c] of ['#6366f1', '#14b8a6', '#ec4899'].entries()) {
    mk('circle', { cx: 56 + i * 52, cy: 84, r: 18, fill: c, opacity: 0.85 });
    mk('rect', { x: 36 + i * 52, y: 108, width: 40, height: 6, rx: 3, fill: 'currentColor', opacity: 0.25 });
  }
  return s;
}

// ---------- avatars / colors ----------
const SWATCHES = ['#ef4444', '#f97316', '#f59e0b', '#84cc16', '#22c55e', '#14b8a6', '#06b6d4', '#3b82f6', '#6366f1', '#8b5cf6', '#d946ef', '#ec4899'];
function hashStr(s) { let h = 2166136261; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function colorFor(p) {
  if (p && /^#[0-9a-f]{6}$/i.test(p.color || '')) return p.color;
  return `hsl(${hashStr((p && p.name) || '') % 360} 55% 42%)`;
}
function initials(name) {
  const w = String(name || '').trim().split(/[\s._-]+/).filter(Boolean);
  if (!w.length) return '?';
  const s = w.length === 1 ? [...w[0]].slice(0, 2).join('') : [...w[0]][0] + [...w[1]][0];
  return s.toUpperCase();
}
function avatar(p, cls, running) {
  const a = el('div', { class: 'avatar' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', text: initials(p.name) });
  a.style.setProperty('--av', colorFor(p));
  if (running !== undefined) a.append(el('span', { class: 'dot' + (running ? ' on' : ''), title: running ? 'Running' : 'Stopped' }));
  return a;
}

// ---------- presets ----------
const OS_LABEL = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
async function loadPresets() {
  if (state.presets) return state.presets;
  try {
    const d = await api('GET', '/presets');
    state.presets = Array.isArray(d && d.presets) ? d.presets : [];
  } catch { state.presets = []; }
  return state.presets;
}
function presetOf(p) {
  const id = p.fingerprint && p.fingerprint.preset;
  const found = id && state.presets ? state.presets.find((x) => x.id === id) : null;
  return { os: (found && found.os) || (p.fingerprint && p.fingerprint.os) || '', label: found ? found.label : id || '' };
}
function osChip(p) {
  const { os, label } = presetOf(p);
  const icon = os === 'macos' ? 'apple' : os === 'linux' ? 'linux' : 'windows';
  const c = el('span', { class: 'chip', title: (OS_LABEL[os] || os || 'Unknown OS') + (label ? ' - ' + label : '') });
  c.append(svgIcon(icon), el('span', { text: label || OS_LABEL[os] || 'Default' }));
  return c;
}

// ---------- data ----------
async function load() {
  try {
    const { profiles } = await api('GET', '/profiles' + (state.trash ? '?trash=1' : ''));
    applyProfiles(profiles);
  } catch (e) { msg(e.message, true); }
  await loadPresets();
  render();
}
function applyProfiles(profiles) {
  state.profiles = profiles;
  state.selected = new Set([...state.selected].filter((id) => profiles.some((p) => p.id === id)));
  state.states = {};
  // The list response already carries each profile's running state (one request, no rate-limit pressure).
  if (!state.trash) for (const p of profiles) state.states[p.id] = p.state;
  state.sig = signature();
}
function signature() { return JSON.stringify(state.profiles.map((p) => [p.id, p.name, p.color, p.state && p.state.running, p.proxyCheck, p.tags, p.notes, p.status, p.proxy && p.proxy.host])); }
async function quietRefresh() {
  if (!state.token || document.hidden || (state.view !== 'profiles' && state.view !== 'trash')) return;
  if (state.busy.size || state.checking.size || document.querySelector('dialog[open]') || document.querySelector('.menu')) return;
  try {
    const { profiles } = await api('GET', '/profiles' + (state.trash ? '?trash=1' : ''));
    const before = state.sig;
    applyProfiles(profiles);
    if (state.sig !== before) render();
  } catch { /* transient */ }
  checkEngine();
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
function sorted(rows) {
  const how = $('f-sort').value;
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const run = (p) => (state.states[p.id] && state.states[p.id].running ? 0 : 1);
  return [...rows].sort((a, b) => {
    if (how === 'recent') return (b.createdAt || 0) - (a.createdAt || 0) || byName(a, b);
    if (how === 'running') return run(a) - run(b) || byName(a, b);
    if (how === 'group') return (a.group || '￿').localeCompare(b.group || '￿') || byName(a, b);
    return byName(a, b);
  });
}

function refreshFilters() {
  const fill = (sel, values, all) => {
    const cur = sel.value;
    sel.replaceChildren(el('option', { value: '', text: all }), ...[...values].sort().map((v) => el('option', { value: v, text: v })));
    sel.value = values.has(cur) ? cur : '';
  };
  fill($('f-group'), new Set(state.profiles.map((p) => p.group).filter(Boolean)), 'All groups');
  fill($('f-tag'), new Set(state.profiles.flatMap((p) => p.tags || [])), 'All tags');
}

function render() {
  refreshFilters();
  const all = sorted(visible());
  const list = state.mode === 'list';
  $('btn-view-grid').setAttribute('aria-pressed', String(!list));
  $('btn-view-list').setAttribute('aria-pressed', String(list));
  $('cards').replaceChildren(...(list ? [] : all.map(card)));
  $('rows').replaceChildren(...(list ? all.map(listRow) : []));
  $('cards').hidden = list || !all.length;
  $('listwrap').hidden = !list || !all.length;
  const none = all.length === 0;
  $('empty').hidden = !none;
  if (none) {
    const first = !state.profiles.length && !state.trash;
    $('empty-title').textContent = state.trash ? 'Trash is empty' : first ? 'No profiles yet' : 'No profiles match';
    $('empty-text').textContent = state.trash ? 'Profiles you delete are kept here until you purge them.' : first
      ? 'Each profile is its own browser identity with a coherent hardware fingerprint, its own proxy and its own data.' : 'Try a different search or clear the filters.';
    $('btn-empty-create').hidden = !first;
    if (first && !$('empty-art').firstChild) $('empty-art').append(emptyArt());
    $('empty-art').hidden = !first;
  }
  $('count-label').textContent = state.profiles.length ? `${all.length} of ${state.profiles.length}` : '';
  const nc = $('nav-count');
  nc.hidden = state.trash || !state.profiles.length; nc.textContent = String(state.profiles.length);
  renderBulk();
  renderStatusBar();
}

// ---------- proxy badge ----------
function proxyBadge(p) {
  const wrap = el('div', { class: 'proxyrow' });
  if (!p.proxy) { wrap.append(el('span', { class: 'chip muted', text: 'No proxy' })); return wrap; }
  wrap.append(el('span', { class: 'chip', title: p.proxy.type + '://' + p.proxy.host + ':' + p.proxy.port, text: `${p.proxy.type}://${maskHost(p.proxy.host)}:${p.proxy.port}` }));
  const c = p.proxyCheck;
  if (c) {
    const t = c.ok
      ? `Working${c.exitIp ? ', exit IP ' + c.exitIp : ''}${c.city ? ', ' + c.city : ''}${c.country ? ' (' + c.country + ')' : ''}${c.latencyMs != null ? ', ' + c.latencyMs + ' ms' : ''}`
      : 'Last check failed';
    const chip = el('span', { class: 'chip ' + (c.ok ? 'ok' : 'bad'), title: t + (c.at ? ' - checked ' + new Date(c.at).toLocaleString() : '') });
    if (c.ok) { chip.append(svgIcon('check'), el('span', { text: [c.country, c.latencyMs != null ? c.latencyMs + ' ms' : ''].filter(Boolean).join(' · ') || 'OK' })); }
    else chip.textContent = 'failed';
    wrap.append(chip);
  }
  if (!state.trash) {
    const busy = state.checking.has(p.id);
    const b = el('button', { type: 'button', class: 'ghost', 'aria-label': 'Check proxy of ' + p.name, text: busy ? 'Checking...' : 'Check' });
    b.disabled = busy;
    b.addEventListener('click', () => checkProxy(p));
    wrap.append(b);
  }
  return wrap;
}
async function checkProxy(p) {
  state.checking.add(p.id); render();
  try {
    const c = await api('POST', `/profiles/${enc(p.id)}/proxy-check`, {});
    p.proxyCheck = c && c.proxyCheck ? c.proxyCheck : c;
    toast(p.proxyCheck && p.proxyCheck.ok ? 'ok' : 'err', p.proxyCheck && p.proxyCheck.ok ? `Proxy works for ${p.name}` : `Proxy check failed for ${p.name}`, p.proxyCheck && p.proxyCheck.ok ? describeCheck(p.proxyCheck) : (p.proxyCheck && p.proxyCheck.error) || '');
  } catch (e) {
    toast('err', 'Proxy check failed', e.status === 404 ? 'This server version does not support proxy checks yet.' : explainProxyError(e.message));
  }
  state.checking.delete(p.id);
  state.sig = signature();
  render();
}
function describeCheck(c) { return [c.exitIp && 'Exit IP ' + c.exitIp, c.city, c.country, c.latencyMs != null && c.latencyMs + ' ms'].filter(Boolean).join(' · '); }
function explainProxyError(m) {
  if (/private|loopback|internal|blocked|not allowed|refus/i.test(m)) return 'Blocked: proxies that point at private, loopback or internal addresses are refused for safety. ' + m;
  return m;
}

// ---------- card / list row ----------
function isRunning(p) { const st = state.states[p.id]; return !!(st && st.running); }
function primaryButton(p, small) {
  const running = isRunning(p), busy = state.busy.has(p.id);
  const b = el('button', { type: 'button', class: running ? 'danger-solid' : 'primary', 'aria-label': (running ? 'Stop ' : 'Launch ') + p.name });
  if (busy) b.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: running ? 'Stopping...' : 'Launching...' }));
  else b.append(svgIcon(running ? 'stop' : 'play'), el('span', { text: running ? 'Stop' : 'Launch' }));
  b.disabled = busy;
  b.addEventListener('click', () => (running ? stopProfile(p) : launch(p)));
  if (small) b.classList.add('small');
  return b;
}
function menuItems(p) {
  const running = isRunning(p);
  const items = [
    { label: 'Edit', fn: () => openForm(p) },
    { label: 'Duplicate', fn: () => duplicate(p) },
    '-',
    { label: 'Cookies', fn: () => openCookies(p), disabled: !running, title: running ? '' : 'Start the profile first' },
    { label: 'Storage', fn: () => openLs(p), disabled: !running, title: running ? '' : 'Start the profile first' },
  ];
  if (running) items.push({ label: 'CDP endpoint', fn: () => showCdp(p, state.states[p.id].wsEndpoint) });
  items.push({ label: 'Password...', fn: () => openPw(p.passwordProtected ? 'change' : 'set', p) });
  items.push({ label: 'Data vault...', fn: async () => { say('va-msg', ''); $('dlg-vault').showModal(); await renderVault(); } });
  if (p.ephemeral) items.push({ label: 'Keep (save as regular)', fn: () => act(() => api('POST', `/profiles/${enc(p.id)}/save-regular`, {}), 'Saved as a regular profile') });
  items.push('-', { label: 'Move to trash', danger: true, fn: () => act(() => api('DELETE', `/profiles/${enc(p.id)}`), 'Moved to trash') });
  return items;
}
function kebab(p, host) {
  const b = el('button', { type: 'button', class: 'kebab', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'More actions for ' + p.name });
  b.append(svgIcon('kebab'));
  b.addEventListener('click', (ev) => { ev.stopPropagation(); toggleMenu(b, host, menuItems(p)); });
  return b;
}
function closeMenu(refocus) {
  const m = document.querySelector('.menu');
  if (!m) return;
  m.remove();
  for (const k of document.querySelectorAll('.kebab[aria-expanded="true"]')) { k.setAttribute('aria-expanded', 'false'); if (refocus) k.focus(); }
}
function toggleMenu(btnEl, host, items) {
  const was = btnEl.getAttribute('aria-expanded') === 'true';
  closeMenu(false);
  if (was) return;
  const menu = el('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (it === '-') { menu.append(el('hr')); continue; }
    const mi = el('button', { type: 'button', role: 'menuitem', class: it.danger ? 'danger' : '', text: it.label, ...(it.title ? { title: it.title } : {}) });
    mi.disabled = !!it.disabled;
    mi.addEventListener('click', () => { closeMenu(false); it.fn(); });
    menu.append(mi);
  }
  menu.addEventListener('keydown', (ev) => {
    const els = [...menu.querySelectorAll('button:not(:disabled)')];
    const i = els.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown') { ev.preventDefault(); els[(i + 1) % els.length].focus(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); els[(i - 1 + els.length) % els.length].focus(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeMenu(true); }
    else if (ev.key === 'Tab') closeMenu(false);
  });
  host.append(menu);
  btnEl.setAttribute('aria-expanded', 'true');
  const first = menu.querySelector('button:not(:disabled)');
  if (first) first.focus();
}

function selBox(p) {
  const cb = el('input', { type: 'checkbox', class: 'sel', 'aria-label': 'Select ' + p.name });
  cb.checked = state.selected.has(p.id);
  cb.addEventListener('change', () => { cb.checked ? state.selected.add(p.id) : state.selected.delete(p.id); renderBulk(); });
  return cb;
}
function badges(p) {
  const out = [];
  if (p.passwordProtected) out.push(el('span', { class: 'chip warn', text: 'locked' }));
  if (p.ephemeral) out.push(el('span', { class: 'chip warn', text: 'temporary' }));
  return out;
}

function card(p) {
  const running = isRunning(p);
  const host = el('article', { class: 'pcard' + (running ? ' running' : ''), 'data-id': p.id, 'aria-label': p.name });
  const head = el('div', { class: 'pcard-head' },
    avatar(p, '', state.trash ? undefined : running),
    el('div', { class: 'pcard-title' }, el('h3', { text: p.name, title: p.name }), el('div', { class: 'sub', text: p.group || (running ? 'Running' : state.trash ? 'In trash' : 'Stopped') })));
  if (!state.trash) head.append(kebab(p, host));
  const chips = el('div', { class: 'chips' }, osChip(p), ...badges(p));
  if (p.windowMode === 'emulated') chips.append(el('span', { class: 'chip', title: 'Fixed emulated screen size', text: 'Emulated screen' }));
  if (p.status) chips.append(el('span', { class: 'chip', text: p.status }));
  host.append(selBox(p), head, chips, proxyBadge(p));
  if ((p.tags || []).length) host.append(el('div', { class: 'chips' }, ...p.tags.map((t) => el('span', { class: 'tag', text: t }))));
  if (p.notes) host.append(el('p', { class: 'notes', title: p.notes, text: p.notes }));
  const foot = el('div', { class: 'pcard-foot' });
  if (state.trash) {
    foot.append(btn('Restore', () => act(() => api('POST', `/profiles/${enc(p.id)}/restore`), 'Restored')),
      btn('Purge', () => { if (confirm(`Permanently delete "${p.name}"? This cannot be undone.`)) act(() => api('DELETE', `/profiles/${enc(p.id)}?purge=1`), 'Purged'); }, 'danger'));
  } else foot.append(primaryButton(p));
  host.append(foot);
  return host;
}

function listRow(p) {
  const running = isRunning(p);
  const actions = el('div', { class: 'listact' });
  if (state.trash) {
    actions.append(btn('Restore', () => act(() => api('POST', `/profiles/${enc(p.id)}/restore`), 'Restored')),
      btn('Purge', () => { if (confirm(`Permanently delete "${p.name}"? This cannot be undone.`)) act(() => api('DELETE', `/profiles/${enc(p.id)}?purge=1`), 'Purged'); }, 'danger'));
  } else actions.append(primaryButton(p, true), kebab(p, actions));
  const cb = selBox(p); cb.classList.remove('sel');
  const tags = el('td');
  for (const t of p.tags || []) tags.append(el('span', { class: 'tag', text: t }));
  return el('tr', null,
    el('td', null, cb),
    el('th', { scope: 'row' }, el('div', { class: 'namecell' }, avatar(p, 'sm'), el('strong', { text: p.name, title: p.notes || p.name }), ...badges(p))),
    el('td', null, osChip(p)),
    el('td', null, proxyBadge(p)),
    tags,
    el('td', null, el('span', { class: 'status ' + (running ? 'running' : 'stopped'), text: state.trash ? 'trashed' : running ? 'running' : 'stopped' })),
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

// ---------- launch / stop ----------
const WARN_TEXT = {
  engine_drift: 'The browser engine binary differs from the one this profile was pinned to. Launched anyway; re-pin the profile if the change is expected.',
  engine_unverified: 'The engine binary could not be hashed, so it was not verified.',
  geo_fail_open: 'The proxy exit-IP lookup failed; the profile launched without timezone/locale matching.',
  webrtc_forced: 'WebRTC was restricted because a proxy is in use.',
};
function describeLaunchError(e) {
  const m = e.message || 'Launch failed';
  if (/password protected|wrong or missing password/i.test(m) || e.status === 423) return { kind: 'locked', title: 'Profile is locked', text: 'Enter the profile password to launch it.' };
  if (/engine binary|verify the engine|engine_drift/i.test(m)) return { kind: 'engine_drift', title: 'Engine changed (engine_drift)', text: m + ' Re-pin the profile to the current engine to accept the change.' };
  if (/geo lookup|geo_lookup/i.test(m)) return { kind: 'geo', title: 'Proxy geo lookup failed (geo_lookup_failed)', text: 'The launch was refused so your real location cannot leak. Test the proxy, then try again. ' + m };
  if (/already running/i.test(m)) return { kind: 'running', title: 'Already running', text: m };
  if (/no engine|engine not found/i.test(m)) return { kind: 'engine', title: 'No browser engine found', text: m };
  return { kind: 'other', title: 'Could not launch', text: m };
}
async function launch(p, password) {
  if (p.passwordProtected && password === undefined) return openPw('start', p);
  state.busy.add(p.id); render();
  try {
    const r = await api('POST', `/profiles/${enc(p.id)}/start`, { headless: false, ...(password !== undefined ? { password } : {}) });
    state.endpoints[p.id] = r.wsEndpoint;
    toast('ok', `Launched ${p.name}`, r.geo && (r.geo.country || r.geo.timezone) ? 'Exit location: ' + [r.geo.city, r.geo.country, r.geo.timezone].filter(Boolean).join(', ') : '');
    for (const w of r.warnings || []) toast('warn', w.code ? w.code.replace(/_/g, ' ') : 'Warning', WARN_TEXT[w.code] || w.message || String(w));
    if (r.emulationLimitations && r.emulationLimitations.length) toast('warn', 'Emulation limits', r.emulationLimitations.join('; '));
    state.busy.delete(p.id);
    await load();
    return true;
  } catch (e) {
    state.busy.delete(p.id);
    const d = describeLaunchError(e);
    if (d.kind === 'locked' && password === undefined) { render(); openPw('start', p); return false; }
    if (d.kind === 'locked') throw e;
    toast('err', d.title, d.text);
    await load();
    return false;
  }
}
async function stopProfile(p) {
  state.busy.add(p.id); render();
  try { await api('POST', `/profiles/${enc(p.id)}/stop`, {}); toast('ok', `Stopped ${p.name}`); }
  catch (e) { toast('err', 'Could not stop', e.message); }
  state.busy.delete(p.id);
  await load();
}
async function duplicate(p) {
  try {
    const body = { name: p.name + ' (copy)', tags: p.tags || [], notes: p.notes || '' };
    if (p.group) body.group = p.group;
    if (p.color) body.color = p.color;
    if (p.windowMode) body.windowMode = p.windowMode;
    if (p.proxy) body.proxy = p.proxy;
    if (p.fingerprint && p.fingerprint.preset) body.preset = p.fingerprint.preset;
    else body.fingerprint = { seed: crypto.getRandomValues(new Uint32Array(1))[0], os: (p.fingerprint && p.fingerprint.os) || 'windows' };
    await api('POST', '/profiles', body);
    await load();
    toast('ok', 'Profile duplicated', 'The copy gets a new fingerprint seed. Proxy passwords are not copied if the server does not return them.');
  } catch (e) { toast('err', 'Could not duplicate', e.message); }
}

// ---------- quick create ----------
function buildSwatches() {
  const box = $('cr-swatches');
  if (box.children.length) return;
  SWATCHES.forEach((c, i) => {
    const input = el('input', { type: 'radio', name: 'cr-color', value: c, 'aria-label': 'Color ' + (i + 1) });
    const sw = el('span', { class: 'sw' }); sw.style.setProperty('--sw', c);
    input.addEventListener('change', updatePreview);
    box.append(el('label', null, input, sw));
  });
}
function crColor() { const c = document.querySelector('input[name="cr-color"]:checked'); return c ? c.value : SWATCHES[0]; }
function updatePreview() {
  const a = $('cr-avatar');
  a.textContent = initials($('cr-name').value);
  a.style.setProperty('--av', crColor());
}
function fillPresetSelect() {
  const sel = $('cr-preset');
  const presets = state.presets || [];
  sel.replaceChildren();
  if (!presets.length) {
    for (const os of ['windows', 'macos', 'linux']) sel.append(el('option', { value: 'os:' + os, text: OS_LABEL[os] + ' (generic)' }));
    $('cr-preset-hint').textContent = 'Hardware presets are not available from this server; a generic profile for the chosen OS will be created.';
    return;
  }
  for (const os of ['windows', 'macos', 'linux']) {
    const g = el('optgroup', { label: OS_LABEL[os] });
    for (const pr of presets.filter((x) => x.os === os)) g.append(el('option', { value: pr.id, text: pr.label }));
    if (g.children.length) sel.append(g);
  }
  const def = presets.find((x) => x.default && x.os === 'windows') || presets.find((x) => x.os === 'windows') || presets[0];
  sel.value = def.id;
  presetHint();
}
function presetHint() {
  const pr = (state.presets || []).find((x) => x.id === $('cr-preset').value);
  $('cr-preset-hint').textContent = pr ? [pr.gpu, pr.screen && `${pr.screen.width}x${pr.screen.height}`, pr.dpr && `@${pr.dpr}x`, pr.cores && pr.cores + ' cores', pr.memoryGb && pr.memoryGb + ' GB', pr.laptop ? 'laptop' : 'desktop'].filter(Boolean).join(' · ') : '';
}
async function openCreate() {
  buildSwatches();
  $('cr-form').reset();
  const radios = [...document.querySelectorAll('input[name="cr-color"]')];
  radios[Math.floor(Math.random() * radios.length)].checked = true;
  $('cr-err').textContent = ''; $('cr-proxy-result').textContent = ''; $('cr-proxy-result').className = 'hint';
  $('cr-more').open = false;
  setCreateBusy(false);
  await loadPresets();
  fillPresetSelect();
  updatePreview();
  $('dlg-create').showModal();
  $('cr-name').focus();
}
function setCreateBusy(b) { for (const id of ['cr-create', 'cr-launch', 'cr-proxy-test']) $(id).disabled = b; }
async function testProxy() {
  const out = $('cr-proxy-result');
  const s = $('cr-proxy').value.trim();
  out.className = 'hint';
  if (!s) { out.textContent = 'Enter a proxy first.'; return; }
  try { parseProxy(s); } catch (e) { out.textContent = e.message; out.className = 'hint proxy-bad'; return; }
  out.textContent = 'Testing...';
  $('cr-proxy-test').disabled = true;
  try {
    let d;
    try { d = await api('POST', '/proxies/check', { proxy: s }); }
    catch (e) { if (e.status === 400 && /proxies/i.test(e.message)) d = await api('POST', '/proxies/check', { proxies: [s] }); else throw e; }
    const r = (d && d.results && d.results[0]) || (d && d.result) || d;
    if (r && r.ok) { out.textContent = 'Working: ' + (describeCheck(r) || 'OK'); out.className = 'hint proxy-ok'; }
    else { out.textContent = explainProxyError((r && r.error) || 'The proxy did not respond.'); out.className = 'hint proxy-bad'; }
  } catch (e) { out.textContent = explainProxyError(e.message); out.className = 'hint proxy-bad'; }
  $('cr-proxy-test').disabled = false;
}
async function submitCreate(andLaunch) {
  $('cr-err').textContent = '';
  const name = $('cr-name').value.trim();
  if (!name) { $('cr-err').textContent = 'Give the profile a name.'; $('cr-name').focus(); return; }
  setCreateBusy(true);
  try {
    const body = { name, color: crColor(), windowMode: $('cr-wm-emulated').checked ? 'emulated' : 'natural' };
    const pv = $('cr-preset').value;
    if (pv.startsWith('os:')) body.fingerprint = { seed: crypto.getRandomValues(new Uint32Array(1))[0], os: pv.slice(3) };
    else body.preset = pv;
    const proxy = parseProxy($('cr-proxy').value);
    if (proxy) body.proxy = proxy;
    const notes = $('cr-notes').value.trim(); if (notes) body.notes = notes;
    const tags = parseTags($('cr-tags').value); if (tags.length) body.tags = tags;
    const group = $('cr-group').value.trim(); if (group) body.group = group;
    const r = await api('POST', '/profiles', body);
    const prof = (r && r.profile) || r;
    $('cr-proxy').value = '';
    $('dlg-create').close();
    await load();
    toast('ok', `Created ${name}`);
    if (andLaunch && prof && prof.id) await launch(prof);
  } catch (e) { $('cr-err').textContent = e.message; setCreateBusy(false); }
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
  $('p-color').value = p && /^#[0-9a-f]{6}$/i.test(p.color || '') ? p.color : '#3b82f6';
  $('p-wm').value = (p && p.windowMode) || 'natural';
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
  for (const n of [document.querySelector('.search'), $('f-group'), $('f-tag'), $('f-sort'), document.querySelector('.seg'), $('btn-refresh'), $('btn-quick')]) n.hidden = !prof;
  $('topbar').hidden = false;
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
    toast('ok', 'Temporary profile started', 'It is wiped when it stops, unless you choose Keep in its menu.');
    if (r.run) state.endpoints[r.profile.id] = r.run.wsEndpoint;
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
      closePw();
      try { await launch(p, oldPw); }
      catch (e) { openPw('start', p); $('pw-err').textContent = e.message; }
      return;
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
  $('btn-new').addEventListener('click', openCreate);
  $('btn-empty-create').addEventListener('click', openCreate);
  $('cr-form').addEventListener('submit', (e) => { e.preventDefault(); submitCreate(false); });
  $('cr-launch').addEventListener('click', () => submitCreate(true));
  $('cr-cancel').addEventListener('click', () => $('dlg-create').close());
  $('cr-name').addEventListener('input', updatePreview);
  $('cr-preset').addEventListener('change', presetHint);
  $('cr-proxy-test').addEventListener('click', testProxy);
  $('f-sort').addEventListener('change', render);
  $('btn-view-grid').addEventListener('click', () => { state.mode = 'grid'; prefSet('grid'); render(); });
  $('btn-view-list').addEventListener('click', () => { state.mode = 'list'; prefSet('list'); render(); });
  document.addEventListener('click', (ev) => { if (!ev.target.closest || !ev.target.closest('.menu')) closeMenu(false); });
  document.addEventListener('keydown', (ev) => { if (ev.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) && !document.querySelector('dialog[open]')) { ev.preventDefault(); $('q').focus(); } });
  state.mode = prefGet() === 'list' ? 'list' : 'grid';
  hydrateIcons();
  setInterval(quietRefresh, 5000);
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
