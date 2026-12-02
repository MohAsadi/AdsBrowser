import { parseProxy } from '../bulkImport.js';
import { CookieParseError, parseCookies, type Cookie } from '../cookies.js';
import { normalizeTags } from '../organize.js';
import { IMPORT_LIMITS, ImportError, type ColumnConfidence, type ColumnReport, type FingerprintHints, type ImportRow, type ProxyConfig } from './types.js';

// eslint-disable-next-line no-control-regex
export const CTRL_ALL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
export const CTRL_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/; // tab/LF/CR allowed in notes

export const norm = (h: string): string => h.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Undo the spreadsheet formula-injection guard our own exporter writes (leading apostrophe before = + - @) and trim. */
export const clean = (v: unknown): string => (v === undefined || v === null ? '' : String(v)).trim().replace(/^'(?=[=+\-@])/, '');
export const short = (s: string, n = 40): string => (s.length > n ? s.slice(0, n) + '...' : s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

// ---------- columns ----------
export interface FieldDef { aliases: string[]; confidence: ColumnConfidence; /** Recognised but never imported (reason shown to the user). */ unused?: string }
export type FieldDefs = Record<string, FieldDef>;

/** Maps canonical fields to column indexes: user overrides first, then header aliases (normalised: lower-case, letters and digits only). */
export function resolveColumns(headers: string[], defs: FieldDefs, override?: Record<string, string>): { idx: Record<string, number>; report: ColumnReport[] } {
  const idx: Record<string, number> = {};
  const used = new Set<number>();
  const conf: Record<number, { field: string; confidence: ColumnConfidence; unused?: string }> = {};
  const hn = headers.map(norm);
  for (const [field, header] of Object.entries(override ?? {})) {
    if (!(field in defs)) throw new ImportError(`Unknown field "${short(field, 30)}" in the column mapping`, 'bad_option');
    if (header === '' || header === null) continue;
    const i = hn.indexOf(norm(String(header)));
    if (i < 0) throw new ImportError(`Column "${short(String(header), 40)}" (for ${field}) is not in the file`, 'bad_option');
    idx[field] = i; used.add(i); conf[i] = { field, confidence: 'ours' };
  }
  for (const [field, def] of Object.entries(defs)) {
    if (field in idx) continue;
    const i = hn.findIndex((h, k) => !used.has(k) && h !== '' && def.aliases.includes(h));
    if (i >= 0) { idx[field] = i; used.add(i); conf[i] = { field, confidence: def.confidence, ...(def.unused ? { unused: def.unused } : {}) }; }
  }
  const report = headers.map((h, i): ColumnReport => (conf[i] ? { header: short(h, 60), mappedTo: conf[i]!.field, confidence: conf[i]!.confidence, ...(conf[i]!.unused ? { unused: conf[i]!.unused } : {}) } : { header: short(h, 60), mappedTo: null }));
  return { idx, report };
}

// ---------- proxy ----------
const TYPES = new Set(['http', 'https', 'socks4', 'socks5']);

function proxyReason(m: string): string {
  if (/host:port/i.test(m)) return 'needs host:port';
  if (/port/i.test(m)) return 'invalid port';
  if (/host/i.test(m)) return 'invalid host';
  if (/scheme/i.test(m)) return 'unsupported scheme';
  return 'unrecognised format';
}

/** Credential-safe: the error text never contains the input. `forcedType` applies when the string has no scheme of its own. */
export function safeProxy(input: string, forcedType?: string): { proxy?: ProxyConfig; error?: string; warning?: string } {
  const s = input.trim();
  if (!s) return {};
  if (CTRL_ALL.test(s)) return { error: 'Proxy contains control characters' };
  if (forcedType !== undefined && !TYPES.has(forcedType)) return { error: `Proxy type "${short(forcedType, 20)}" is not supported (use http, https, socks4 or socks5)` };
  const hasScheme = /^[a-z0-9]+:\/\//i.test(s);
  try {
    let p: ProxyConfig | undefined;
    // [IPv6]:port:user:pass (AdsPower's IPv6 form)
    const v6 = /^(?:([a-z0-9]+):\/\/)?\[([0-9a-fA-F:.]+)\]:(\d+)(?::([^:]*):(.*))?$/.exec(s);
    let warning: string | undefined;
    if (v6 && (v6[4] !== undefined || !hasScheme)) {
      const port = Number(v6[3]);
      if (port < 1 || port > 65535) return { error: 'Invalid proxy (invalid port)' };
      const t = (v6[1] ?? forcedType ?? 'http').toLowerCase();
      if (!TYPES.has(t)) return { error: 'Invalid proxy (unsupported scheme)' };
      p = { type: t as ProxyConfig['type'], host: v6[2]!, port, ...(v6[4] ? { username: v6[4] } : {}), ...(v6[5] ? { password: v6[5] } : {}) };
    } else {
      // host:port@login:password (third-party guides for Dolphin; not in the official docs). Only when the left side looks like an IP:port.
      const alt = /^(?:([a-z0-9]+):\/\/)?((?:\d{1,3}\.){3}\d{1,3}:\d{1,5})@([^@:]+):(.*)$/i.exec(s);
      if (alt && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(alt[3]!)) {
        p = parseProxy(`${alt[1] ? alt[1] + '://' : ''}${alt[3]}:${alt[4]}@${alt[2]}`);
        warning = 'Proxy written as host:port@login:password was read that way (unofficial variant)';
      } else p = parseProxy(s);
    }
    if (!hasScheme && !v6?.[1] && forcedType) p = { ...p, type: forcedType as ProxyConfig['type'] };
    if ([p.host, p.username, p.password].some((x) => typeof x === 'string' && CTRL_ALL.test(x))) return { error: 'Proxy contains control characters' };
    return { proxy: p, ...(warning ? { warning } : {}) };
  } catch (e) {
    return { error: `Invalid proxy (${proxyReason(e instanceof Error ? e.message : '')})` };
  }
}

/** Proxy given as separate pieces (host/port/type/user/pass columns or a JSON object). */
export function proxyFromParts(p: { type?: unknown; host?: unknown; port?: unknown; username?: unknown; password?: unknown }): { proxy?: ProxyConfig; error?: string } {
  const host = clean(p.host);
  if (!host) return {};
  const type = clean(p.type).toLowerCase() || 'http';
  if (!TYPES.has(type)) return { error: `Proxy type "${short(type, 20)}" is not supported (use http, https, socks4 or socks5)` };
  const port = Number(clean(p.port));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'Invalid proxy (invalid port)' };
  if (CTRL_ALL.test(host) || /[\s/@]/.test(host)) return { error: 'Invalid proxy (invalid host)' };
  const username = clean(p.username), password = p.password === undefined || p.password === null ? '' : String(p.password);
  if (CTRL_ALL.test(username) || CTRL_ALL.test(password)) return { error: 'Proxy contains control characters' };
  return { proxy: { type: type as ProxyConfig['type'], host: host.replace(/^\[|\]$/g, ''), port, ...(username ? { username } : {}), ...(password ? { password } : {}) } };
}

// ---------- URLs ----------
export function normalizeStartUrl(u: string): string | undefined {
  const s = u.trim();
  if (!s || CTRL_ALL.test(s)) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : 'https://' + s;
  try {
    const url = new URL(withScheme);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return undefined;
    return url.toString();
  } catch { return undefined; }
}

export function splitList(v: unknown, seps = /[;,|\s]+/): string[] {
  if (Array.isArray(v)) return v.map((x) => clean(x)).filter(Boolean);
  const s = clean(v);
  return s ? s.split(seps).map((x) => x.trim()).filter(Boolean) : [];
}

// ---------- cookies ----------
function cookieReason(m: string): string {
  if (/Invalid JSON/i.test(m)) return 'not valid JSON';
  if (/domain/i.test(m)) return 'a cookie has no domain';
  if (/JSON must be/i.test(m)) return 'JSON is not a cookie list';
  if (/7 tab/i.test(m)) return 'not a Netscape cookie line';
  if (/expiry/i.test(m)) return 'bad expiry';
  return 'unrecognised cookie format';
}

/** Cookies from a column / field. Never throws and never echoes cookie text: a problem is a warning and the cookies are dropped. */
export function parseCookieField(v: unknown, defaultDomain?: string): { cookies?: Cookie[]; warning?: string } {
  if (v === undefined || v === null) return {};
  try {
    let text: string;
    if (typeof v === 'string') {
      text = v.trim();
      if (!text) return {};
      // AdsPower's cookies endpoint returns the JSON array as a string, sometimes encoded twice.
      if (text.startsWith('"')) { try { const inner = JSON.parse(text); if (typeof inner === 'string') text = inner; } catch { /* leave */ } }
      text = text.replace(/^'(?=[=+\-@])/, '');
    } else text = JSON.stringify(v);
    if (CTRL_TEXT.test(text.replace(/\\[nrt]/g, ''))) return { warning: 'Cookies dropped: control characters' };
    const cookies = parseCookies(text, defaultDomain ? { defaultDomain } : {});
    if (cookies.length > IMPORT_LIMITS.maxCookiesPerRow) return { warning: `Cookies dropped: more than ${IMPORT_LIMITS.maxCookiesPerRow}` };
    if (cookies.some((c) => /[\u0000-\u001f\u007f]/.test(c.domain + c.path + c.name))) return { warning: 'Cookies dropped: control characters' };
    return cookies.length ? { cookies } : {};
  } catch (e) {
    return { warning: `Cookies dropped (${e instanceof CookieParseError ? cookieReason(e.message) : 'unreadable'}); the profile is still imported` };
  }
}

// ---------- hints ----------
export function osFrom(v: unknown): FingerprintHints['os'] | undefined {
  const s = clean(v).toLowerCase();
  if (!s) return undefined;
  if (/^(win|windows|win32|win64|win10|win11|windows ?(nt)?.*)$/.test(s) || s.startsWith('windows')) return 'windows';
  if (/^(mac|macos|osx|os x|macintel|darwin)$/.test(s) || s.startsWith('mac')) return 'macos';
  if (s.startsWith('linux') || s === 'ubuntu') return 'linux';
  return undefined;
}

export function resolutionFrom(v: unknown): { width: number; height: number } | undefined {
  const m = /^(\d{3,5})\s*[x_×*]\s*(\d{3,5})$/i.exec(clean(v));
  return m ? { width: Number(m[1]), height: Number(m[2]) } : undefined;
}

export function languagesFrom(v: unknown): string[] | undefined {
  const list = Array.isArray(v) ? v.map((x) => clean(x)) : clean(v).split(/[,;|]/).map((x) => x.trim());
  const out = list.map((x) => x.replace(/;q=.*$/i, '').trim()).filter((x) => /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(x));
  return out.length ? [...new Set(out)].slice(0, 10) : undefined;
}

// ---------- row assembly ----------
export interface RawRow {
  line: number;
  name?: unknown; group?: unknown; tags?: unknown; notes?: unknown;
  /** String (URL / host:port[:user:pass]) or an object with host/port/type/username/password. */
  proxy?: unknown; proxyType?: unknown;
  startUrls?: unknown; platform?: unknown;
  cookies?: unknown; cookieDomain?: string;
  login?: unknown; email?: unknown; status?: unknown; color?: unknown;
  os?: unknown; ua?: unknown; resolution?: unknown; timezone?: unknown; languages?: unknown;
  hardwareConcurrency?: unknown; deviceMemory?: unknown; gpuVendor?: unknown; gpuRenderer?: unknown; preset?: unknown;
  /** The row's platform account (login/password/2FA secret). Secrets are never echoed in messages. */
  account?: { platform?: unknown; username?: unknown; password?: unknown; totp?: unknown };
  /** Account-like secrets with no home in our account store (mailbox password, auth token). */
  accountsDropped?: number;
  /** Platform label when the file has none. */
  accountPlatformFallback?: string;
  mapped?: string[]; ignored?: { field: string; reason: string }[];
  fallbackName?: string;
}

/** Turns loosely typed source values into a validated ImportRow. Every problem is a row `error` (fatal) or a `warning`; no secrets are echoed. */
export function buildRow(r: RawRow, defaultDomain?: string): ImportRow {
  const row: ImportRow = { line: r.line, tags: [], startUrls: [], hints: {}, mapped: r.mapped ?? [], ignored: r.ignored ?? [], warnings: [], accountsDropped: r.accountsDropped ?? 0 };
  const warn = (m: string) => { row.warnings.push(m); };
  const fail = (m: string) => { if (!row.error) row.error = m; };

  let name = clean(r.name);
  if (!name) { name = r.fallbackName ?? `Imported ${r.line}`; warn('No profile name in the row; a placeholder name was used'); }
  if (name.length > 200) fail('Name longer than 200 characters');
  else if (CTRL_ALL.test(name)) fail('Name contains control characters');
  else row.name = name;

  const group = clean(r.group);
  if (group) { if (group.length > 200 || CTRL_ALL.test(group)) warn('Folder name ignored (too long or has control characters)'); else row.group = group; }
  const tags = normalizeTags(splitList(r.tags, /[;,|]+/).slice(0, 100));
  row.tags = tags.filter((t) => t.length <= 100 && !CTRL_ALL.test(t));
  if (row.tags.length !== tags.length) warn('Some tags were dropped (too long or control characters)');
  const notes = r.notes === undefined || r.notes === null ? '' : String(r.notes).trim();
  if (notes) { if (CTRL_TEXT.test(notes)) fail('Notes contain control characters'); else row.notes = notes.slice(0, 20000); }

  // proxy
  const pt = clean(r.proxyType).toLowerCase();
  if (r.proxy && typeof r.proxy === 'object') {
    const o = r.proxy as Record<string, unknown>;
    const res = proxyFromParts({ type: o.type ?? o.proxy_type ?? pt, host: o.host ?? o.proxy_host, port: o.port ?? o.proxy_port, username: o.username ?? o.login ?? o.user ?? o.proxy_user, password: o.password ?? o.pass ?? o.proxy_password });
    if (res.error) fail(res.error); else if (res.proxy) row.proxy = res.proxy;
  } else if (typeof r.proxy === 'string' && r.proxy.trim()) {
    if (pt === 'noproxy' || pt === 'none' || pt === 'no_proxy') warn('Proxy type says "no proxy" but a proxy value is present; the proxy was ignored');
    else {
      const res = safeProxy(r.proxy, pt || undefined);
      if (res.error) fail(res.error); else if (res.proxy) { row.proxy = res.proxy; if (res.warning) warn(res.warning); }
    }
  }

  // start URLs
  const urls: string[] = [];
  for (const u of splitList(r.startUrls, /[\s,;|]+/)) {
    const n = normalizeStartUrl(u);
    if (!n) { warn(`Start URL ignored: ${short(u, 40)}`); continue; }
    if (!urls.includes(n)) urls.push(n);
  }
  if (urls.length > IMPORT_LIMITS.maxStartUrls) { warn(`Only the first ${IMPORT_LIMITS.maxStartUrls} start tabs were kept`); urls.length = IMPORT_LIMITS.maxStartUrls; }
  row.startUrls = urls;
  const platform = clean(r.platform);
  if (platform && !urls.length) {
    const n = normalizeStartUrl(platform);
    if (n) { row.startUrls = [n]; row.mapped.push('platform (as start page)'); }
  }

  // cookies
  const host = (() => { try { return new URL(row.startUrls[0] ?? (platform ? 'https://' + platform.replace(/^https?:\/\//, '') : '')).hostname; } catch { return undefined; } })();
  if (r.cookies !== undefined && r.cookies !== null && r.cookies !== '') {
    const res = parseCookieField(r.cookies, r.cookieDomain ?? defaultDomain ?? host);
    if (res.warning) warn(res.warning);
    if (res.cookies) row.cookies = res.cookies;
  }

  // platform account: kept only on the row (memory), written to the encrypted account store at commit. Messages never echo a value.
  const login = clean(r.login), email = clean(r.email);
  if (login) row.login = login.slice(0, 200);
  if (email) row.email = email.slice(0, 200);
  if (r.account) {
    const username = clean(r.account.username);
    const password = r.account.password === undefined || r.account.password === null ? '' : String(r.account.password).replace(/^'(?=[=+\-@])/, '');
    const totp = clean(r.account.totp);
    if (username || password || totp) {
      if (!username) warn('A password or 2FA secret has no login next to it: no account was imported');
      else if (CTRL_ALL.test(username) || CTRL_ALL.test(password) || CTRL_ALL.test(totp) || password.length > 1024 || username.length > 320) warn('Account not imported: a field is too long or has control characters');
      else {
        let platform = clean(r.account.platform) || host || r.accountPlatformFallback || 'Imported';
        const bare = platform.replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '');
        const loginUrl = /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(bare) ? normalizeStartUrl(bare) : undefined;
        platform = bare.slice(0, 100) || 'Imported';
        row.account = { platform, username, ...(password ? { password } : {}), ...(totp ? { totp } : {}), ...(loginUrl ? { loginUrl } : {}) };
      }
    }
  }
  const status = clean(r.status);
  if (status) { if (status.length > 40 || CTRL_ALL.test(status)) warn('Status ignored (invalid)'); else row.status = status; }
  const color = clean(r.color);
  if (color) { if (/^#[0-9a-fA-F]{6}$/.test(color)) row.color = color.toLowerCase(); else warn('Colour ignored (must be #rrggbb)'); }

  // fingerprint hints (turned into presets/overrides later, only where coherent)
  const h = row.hints;
  const os = osFrom(r.os);
  if (clean(r.os) && !os) warn(`OS "${short(clean(r.os), 20)}" not recognised`);
  if (os) h.os = os;
  const ua = clean(r.ua);
  if (ua && !/^(default|auto|random)$/i.test(ua)) { if (ua.length > 500 || CTRL_ALL.test(ua)) warn('User agent ignored (invalid)'); else h.userAgent = ua; }
  const resol = resolutionFrom(r.resolution);
  if (resol) h.screen = resol; else if (clean(r.resolution) && !/^(default|none|random|real|auto)$/i.test(clean(r.resolution))) warn(`Screen resolution "${short(clean(r.resolution), 20)}" not understood`);
  const tz = clean(r.timezone);
  if (tz && !/^(auto|real|default|none)$/i.test(tz)) h.timezone = tz;
  const langs = languagesFrom(r.languages);
  if (langs) h.languages = langs;
  const hc = Number(clean(r.hardwareConcurrency));
  if (Number.isInteger(hc) && hc >= 1 && hc <= 32) h.hardwareConcurrency = hc;
  const mem = Number(clean(r.deviceMemory));
  if (Number.isFinite(mem) && mem > 0) h.deviceMemory = mem;
  const gv = clean(r.gpuVendor), gr = clean(r.gpuRenderer);
  if (gv && gv.length < 200) h.gpuVendor = gv;
  if (gr && gr.length < 300) h.gpuRenderer = gr;
  const preset = clean(r.preset);
  if (preset) h.preset = preset;
  return row;
}

/** Table row -> value getter by canonical field. */
export function tableGetter(idx: Record<string, number>, cells: string[]) {
  return (field: string): string => (idx[field] === undefined ? '' : clean(cells[idx[field]!] ?? ''));
}

/** Names of unmapped columns that hold something in this row (values are never reported). */
export function unmappedColumns(headers: string[], idx: Record<string, number>, cells: string[], secretHeaders: Set<string> = new Set()): { field: string; reason: string }[] {
  const used = new Set(Object.values(idx));
  const out: { field: string; reason: string }[] = [];
  headers.forEach((h, i) => {
    if (used.has(i) || !clean(cells[i] ?? '')) return;
    out.push({ field: short(h, 60), reason: secretHeaders.has(norm(h)) ? 'secret: never imported' : 'column not used' });
  });
  return out;
}
