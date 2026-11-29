/** Cookie + localStorage import/export. Formats: JSON (EditThisCookie/Chrome), Netscape cookies.txt, Name=Value. */

export type SameSite = 'strict' | 'lax' | 'none';

export interface Cookie {
  name: string;
  value: string;
  /** Leading dot = domain cookie (sent to subdomains); no dot = host-only. */
  domain: string;
  path: string;
  /** Unix seconds; undefined = session cookie. */
  expires?: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: SameSite;
}

export type CookieFormat = 'json' | 'netscape' | 'header';

export class CookieParseError extends Error {
  constructor(message: string) { super(message); this.name = 'CookieParseError'; }
}

export interface ParseCookieOptions {
  format?: CookieFormat;
  /** Domain applied to Name=Value cookies (which carry none). */
  defaultDomain?: string;
}

function normDomain(d: string, hostOnly: boolean): string {
  const bare = d.trim().replace(/^\./, '').toLowerCase();
  return hostOnly ? bare : '.' + bare;
}

function parseSameSite(v: unknown): SameSite | undefined {
  if (typeof v !== 'string') return undefined;
  switch (v.toLowerCase()) {
    case 'strict': return 'strict';
    case 'lax': return 'lax';
    case 'none': case 'no_restriction': return 'none';
    default: return undefined; // unspecified
  }
}

export function detectCookieFormat(text: string): CookieFormat {
  const t = text.replace(/^﻿/, '').trim();
  if (t.startsWith('[') || t.startsWith('{')) return 'json';
  if (t.split(/\r?\n/).some((l) => l.split('\t').length >= 7)) return 'netscape';
  return 'header';
}

function finish(c: Cookie): Cookie {
  if (!c.name) throw new CookieParseError('Cookie with empty name');
  if (/[\s;=,]/.test(c.name)) throw new CookieParseError(`Invalid cookie name: ${JSON.stringify(c.name)}`);
  return c;
}

function parseJson(text: string, defaultDomain?: string): Cookie[] {
  let data: unknown;
  try { data = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { throw new CookieParseError('Invalid JSON: ' + (e as Error).message); }
  const arr = Array.isArray(data) ? data : (data && typeof data === 'object' && Array.isArray((data as any).cookies) ? (data as any).cookies : null);
  if (!arr) throw new CookieParseError('JSON must be an array of cookies or { cookies: [...] }');
  return arr.map((raw: any, i: number) => {
    if (!raw || typeof raw !== 'object') throw new CookieParseError(`Cookie #${i}: not an object`);
    if (typeof raw.name !== 'string') throw new CookieParseError(`Cookie #${i}: missing name`);
    const value = raw.value === undefined || raw.value === null ? '' : String(raw.value);
    const rawDomain = typeof raw.domain === 'string' && raw.domain ? raw.domain : defaultDomain;
    if (!rawDomain) throw new CookieParseError(`Cookie #${i} (${raw.name}): missing domain`);
    const hostOnly = typeof raw.hostOnly === 'boolean' ? raw.hostOnly : !rawDomain.startsWith('.');
    const expRaw = raw.expirationDate ?? raw.expires ?? raw.expiry;
    let expires: number | undefined;
    if (raw.session === true) expires = undefined;
    else if (typeof expRaw === 'number' && Number.isFinite(expRaw) && expRaw > 0) expires = Math.floor(expRaw);
    else if (typeof expRaw === 'string' && expRaw && !Number.isNaN(Date.parse(expRaw))) expires = Math.floor(Date.parse(expRaw) / 1000);
    const sameSite = parseSameSite(raw.sameSite);
    return finish({
      name: raw.name, value, domain: normDomain(rawDomain, hostOnly),
      path: typeof raw.path === 'string' && raw.path ? raw.path : '/',
      ...(expires !== undefined ? { expires } : {}),
      httpOnly: !!raw.httpOnly, secure: !!raw.secure,
      ...(sameSite ? { sameSite } : {}),
    });
  });
}

function parseNetscape(text: string): Cookie[] {
  const out: Cookie[] = [];
  text.replace(/^﻿/, '').split(/\r?\n/).forEach((line, idx) => {
    let l = line.trim();
    if (!l) return;
    let httpOnly = false;
    if (l.startsWith('#HttpOnly_')) { httpOnly = true; l = l.slice('#HttpOnly_'.length); }
    else if (l.startsWith('#')) return;
    const f = l.split('\t');
    if (f.length < 7) throw new CookieParseError(`Line ${idx + 1}: expected 7 tab-separated fields, got ${f.length}`);
    const [domain, sub, path, secure, exp, name, ...rest] = f;
    const expN = Number(exp);
    if (!Number.isFinite(expN)) throw new CookieParseError(`Line ${idx + 1}: bad expiry`);
    const hostOnly = sub.toUpperCase() !== 'TRUE';
    out.push(finish({
      name, value: rest.join('\t'), domain: normDomain(domain, hostOnly), path: path || '/',
      ...(expN > 0 ? { expires: Math.floor(expN) } : {}),
      httpOnly, secure: secure.toUpperCase() === 'TRUE',
    }));
  });
  return out;
}

function parseHeader(text: string, defaultDomain?: string): Cookie[] {
  if (!defaultDomain) throw new CookieParseError('Name=Value cookies need a defaultDomain');
  const out: Cookie[] = [];
  for (const part of text.replace(/^﻿/, '').split(/[;\r\n]+/)) {
    const p = part.trim();
    if (!p) continue;
    const eq = p.indexOf('=');
    if (eq <= 0) throw new CookieParseError(`Not a Name=Value pair: ${JSON.stringify(p)}`);
    out.push(finish({ name: p.slice(0, eq).trim(), value: p.slice(eq + 1).trim(), domain: normDomain(defaultDomain, true), path: '/', httpOnly: false, secure: false }));
  }
  return out;
}

export function parseCookies(text: string, opts: ParseCookieOptions = {}): Cookie[] {
  const fmt = opts.format ?? detectCookieFormat(text);
  if (fmt === 'json') return parseJson(text, opts.defaultDomain);
  if (fmt === 'netscape') return parseNetscape(text);
  return parseHeader(text, opts.defaultDomain);
}

export function serializeCookies(cookies: Cookie[], format: CookieFormat): string {
  if (format === 'json') {
    return JSON.stringify(cookies.map((c, i) => ({
      domain: c.domain, ...(c.expires !== undefined ? { expirationDate: c.expires } : {}),
      hostOnly: !c.domain.startsWith('.'), httpOnly: c.httpOnly,
      name: c.name, path: c.path,
      sameSite: c.sameSite === 'none' ? 'no_restriction' : c.sameSite ?? 'unspecified',
      secure: c.secure, session: c.expires === undefined, storeId: '0', value: c.value, id: i + 1,
    })), null, 2);
  }
  if (format === 'netscape') {
    const lines = ['# Netscape HTTP Cookie File'];
    for (const c of cookies) {
      lines.push([(c.httpOnly ? '#HttpOnly_' : '') + c.domain, c.domain.startsWith('.') ? 'TRUE' : 'FALSE', c.path,
        c.secure ? 'TRUE' : 'FALSE', String(c.expires ?? 0), c.name, c.value].join('\t'));
    }
    return lines.join('\n') + '\n';
  }
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
}

// ---- CDP (Network.setCookies / Network.getAllCookies) ----

export interface CdpCookie {
  name: string; value: string; domain: string; path: string;
  expires: number; // -1 = session
  httpOnly: boolean; secure: boolean; session?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}
export type CdpCookieParam = Omit<CdpCookie, 'session'>;

export function toCdpCookies(cookies: Cookie[]): CdpCookieParam[] {
  return cookies.map((c) => {
    const p: CdpCookieParam = {
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      expires: c.expires ?? -1, httpOnly: c.httpOnly, secure: c.secure,
    };
    if (c.sameSite) p.sameSite = c.sameSite === 'strict' ? 'Strict' : c.sameSite === 'lax' ? 'Lax' : 'None';
    return p;
  });
}

export function fromCdpCookies(cdp: CdpCookie[]): Cookie[] {
  return cdp.map((c) => {
    const session = c.session === true || !(c.expires > 0);
    const ss = parseSameSite(c.sameSite);
    return {
      name: c.name, value: c.value, domain: c.domain.toLowerCase(), path: c.path || '/',
      ...(session ? {} : { expires: Math.floor(c.expires) }),
      httpOnly: !!c.httpOnly, secure: !!c.secure,
      ...(ss ? { sameSite: ss } : {}),
    };
  });
}

// ---- localStorage ----

export interface LocalStorageEntry { origin: string; items: Record<string, string> }

function normOrigin(o: string): string {
  try { return new URL(o).origin; } catch { throw new CookieParseError(`Invalid origin: ${JSON.stringify(o)}`); }
}

/** Accepts `{ origin: {k:v} }` or `[{ origin, items|localStorage }]`. */
export function parseLocalStorage(text: string): LocalStorageEntry[] {
  let data: unknown;
  try { data = JSON.parse(text); } catch (e) { throw new CookieParseError('Invalid JSON: ' + (e as Error).message); }
  const toItems = (o: unknown, where: string): Record<string, string> => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new CookieParseError(`${where}: items must be an object`);
    const items: Record<string, string> = {};
    for (const [k, v] of Object.entries(o)) items[k] = typeof v === 'string' ? v : JSON.stringify(v);
    return items;
  };
  if (Array.isArray(data)) {
    return data.map((e: any, i) => {
      if (!e || typeof e.origin !== 'string') throw new CookieParseError(`Entry #${i}: missing origin`);
      return { origin: normOrigin(e.origin), items: toItems(e.items ?? e.localStorage, `Entry #${i}`) };
    });
  }
  if (data && typeof data === 'object') {
    return Object.entries(data).map(([o, items]) => ({ origin: normOrigin(o), items: toItems(items, o) }));
  }
  throw new CookieParseError('localStorage JSON must be an object or array');
}

export function serializeLocalStorage(entries: LocalStorageEntry[]): string {
  return JSON.stringify(entries, null, 2);
}

/** JS expression to evaluate (Runtime.evaluate) on a page of `entry.origin` to restore its items. */
export function localStorageRestoreScript(entry: LocalStorageEntry): string {
  return `(() => { const d = ${JSON.stringify(entry.items)}; for (const k of Object.keys(d)) localStorage.setItem(k, d[k]); return Object.keys(d).length; })()`;
}

/** JS expression returning the current page's localStorage as a plain object. */
export const LOCAL_STORAGE_DUMP_SCRIPT = '(() => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } return o; })()';
