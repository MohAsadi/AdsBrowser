import { expandMacros, MacroError } from '../macros.js';
import { buildRow, clean, parseCookieField, short, type FieldDefs, type RawRow } from './common.js';
import type { Input } from './input.js';
import { asObj, jsonRecords, tableContext } from './table.js';
import { ImportError, type ImportRow, type ParseOptions, type ParsedImport } from './types.js';

/**
 * Generic importer: (1) our own export (CSV/XLSX columns name, folder, tags, notes, os, preset, proxy, startUrls, login, email, status, color: the
 * round trip of POST /v1/profiles/export, and the template with {{COUNT.ID}} macros), (2) any spreadsheet with similar headers, (3) our API
 * profile list JSON, (4) a bare COOKIE FILE (EditThisCookie / Cookie-Editor JSON, Netscape cookies.txt, "name=value; ..." header string,
 * Playwright storageState) which becomes ONE new profile that carries those cookies.
 */
const o = (aliases: string[]): FieldDefs[string] => ({ aliases, confidence: 'ours' });
const a = (aliases: string[], unused?: string): FieldDefs[string] => ({ aliases, confidence: 'assumed', ...(unused ? { unused } : {}) });

export const GENERIC_FIELDS: FieldDefs = {
  name: o(['name', 'profile', 'profilename', 'title']),
  group: o(['folder', 'group']),
  tags: o(['tags', 'tag', 'labels']),
  notes: o(['notes', 'note', 'comment', 'comments', 'description', 'remark']),
  os: o(['os', 'platform']),
  preset: o(['preset', 'hardware', 'hardwarepreset']),
  proxy: o(['proxy']),
  startUrls: o(['starturls', 'starturl', 'urls', 'url', 'starttabs', 'tabs', 'startpages']),
  login: o(['login', 'authlogin', 'username', 'user']),
  email: o(['email', 'mail', 'emailaddress']),
  status: o(['status']),
  color: o(['color', 'colour']),
  cookies: a(['cookies', 'cookie']),
  ua: a(['ua', 'useragent']),
  resolution: a(['resolution', 'screen', 'screenresolution']),
  timezone: a(['timezone', 'tz']),
  languages: a(['language', 'languages', 'locale']),
  proxyType: a(['proxytype']),
  proxyHost: a(['proxyhost']),
  proxyPort: a(['proxyport']),
  proxyUser: a(['proxyuser', 'proxyusername', 'proxylogin']),
  proxyPass: a(['proxypassword', 'proxypass'], 'read together with the proxy host'),
  password: a(['password']),
};

function fromTable(input: Extract<Input, { kind: 'table' }>, opts: ParseOptions): ParsedImport {
  const ctx = tableContext(input.headers, GENERIC_FIELDS, opts.columnMap);
  if (Object.keys(ctx.idx).length === 0) throw new ImportError('No known columns: the first row must be a header row (name, folder, tags, notes, proxy, startUrls, ...). Use the column mapping to point fields at your headers.', 'unreadable');
  const rows: ImportRow[] = [];
  const now = new Date();
  input.rows.forEach((r, n) => {
    if (r.cells.every((c) => !clean(c))) return;
    const get = ctx.get(r.cells);
    const { mapped, ignored } = ctx.classify(r.cells);
    const ms = { counter: n + 1, now, login: get('login') || undefined, email: get('email') || undefined };
    let macroErr: string | undefined;
    const mac = (s: string) => { if (!s.includes('{{')) return s; try { return expandMacros(s, ms); } catch (e) { macroErr = e instanceof MacroError ? e.message : 'bad macro'; return s; } };
    const parts = ctx.idx.proxyHost !== undefined && !get('proxy') ? { type: get('proxyType'), host: get('proxyHost'), port: get('proxyPort'), username: get('proxyUser'), password: ctx.idx.proxyPass !== undefined ? clean(r.cells[ctx.idx.proxyPass]) : '' } : undefined;
    const raw: RawRow = {
      line: r.line, name: mac(get('name')), group: mac(get('group')), tags: get('tags'), notes: mac(get('notes')), os: get('os'), preset: get('preset'),
      proxy: parts ?? (get('proxy') || undefined), proxyType: get('proxyType'), startUrls: get('startUrls'), login: get('login'), email: get('email'),
      status: get('status'), color: get('color'), cookies: get('cookies') || undefined, ua: get('ua'), resolution: get('resolution'), timezone: get('timezone'), languages: get('languages'),
      // our own `login` column only feeds the {{AUTH.LOGIN}} macro: an account is created only when a password column is filled too
      ...(get('password') ? { account: { platform: get('startUrls').split(/[\s,;|]+/)[0] || undefined, username: get('login'), password: get('password') } } : {}), accountPlatformFallback: 'Imported', mapped, ignored, ...(opts.defaultDomain ? { cookieDomain: opts.defaultDomain } : {}),
    };
    const row = buildRow(raw);
    if (macroErr && !row.error) row.error = macroErr;
    rows.push(row);
  });
  return { format: 'generic', rows, columns: ctx.report, notes: [], fields: Object.keys(GENERIC_FIELDS).filter((k) => !GENERIC_FIELDS[k]!.unused) };
}

const looksLikeCookie = (x: unknown): boolean => { const c = asObj(x); return !!c && typeof c.name === 'string' && 'value' in c && ('domain' in c || 'url' in c || 'host' in c); };
export function isCookieJson(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0 && value.every(looksLikeCookie);
  const v = asObj(value);
  return !!v && Array.isArray(v.cookies) && (v.cookies as unknown[]).every(looksLikeCookie) && !('parameters' in v);
}

function cookieFile(text: string | undefined, json: unknown, opts: ParseOptions, style: string): ParsedImport {
  const stem = (opts.filename ?? '').replace(/^.*[\\/]/, '').replace(/\.[^.]*$/, '').replace(/[^\w .()-]/g, '').trim().slice(0, 80);
  const name = stem || 'Imported cookies';
  const row: RawRow = { line: 1, name, mapped: [`cookies (${style})`], ignored: [], cookies: json !== undefined ? (Array.isArray(json) ? json : asObj(json)?.cookies) : text, cookieDomain: opts.defaultDomain };
  let ls = 0;
  const st = asObj(json);
  if (st && Array.isArray(st.origins)) for (const og of st.origins as unknown[]) ls += Array.isArray(asObj(og)?.localStorage) ? (asObj(og)!.localStorage as unknown[]).length : 0;
  if (ls) row.ignored!.push({ field: 'origins[].localStorage', reason: `${ls} localStorage entr${ls === 1 ? 'y' : 'ies'} are not imported (cookies only)` });
  const built = buildRow(row);
  if (style === 'name=value' && !opts.defaultDomain) built.error = 'A "name=value; ..." cookie string has no domain: enter the site (for example example.com) as the default domain';
  else if (!built.cookies) built.error = built.warnings.find((w) => w.startsWith('Cookies dropped')) ?? 'No cookies found';
  return { format: 'generic', rows: [built], columns: [], notes: [`Cookie file (${style}): creates one new profile that carries these cookies`], fields: [] };
}

function fromJson(value: unknown, opts: ParseOptions): ParsedImport {
  if (isCookieJson(value)) return cookieFile(undefined, value, opts, asObj(value)?.origins ? 'Playwright storageState' : 'JSON');
  const recs = jsonRecords(value);
  if (!recs.length) throw new ImportError('No profiles found in the JSON', 'empty');
  if (recs.length > 2000) throw new ImportError('Too many profiles (max 2000)', 'too_many_rows');
  const rows = recs.map((p, i): ImportRow => {
    const mapped: string[] = [], ignored: { field: string; reason: string }[] = [];
    const raw: RawRow = { line: i + 1, mapped, ignored };
    const take = (key: string, ...alts: string[]) => { for (const k of [key, ...alts]) if (p[k] !== undefined && p[k] !== null && p[k] !== '') { mapped.push(k); return p[k]; } return undefined; };
    raw.name = take('name'); raw.group = take('group', 'folder'); raw.notes = take('notes', 'remark');
    const tags = take('tags'); raw.tags = Array.isArray(tags) ? tags.map((t) => clean(t)) : tags;
    raw.status = take('status'); raw.color = take('color');
    const sp = take('startPages', 'startUrls', 'start_urls');
    raw.startUrls = Array.isArray(sp) ? sp.map((x) => clean(x)).join(' ') : sp;
    const fp = asObj(p.fingerprint);
    if (fp) { raw.os = fp.os; raw.preset = fp.preset; mapped.push('fingerprint.os', 'fingerprint.preset'); }
    const px = p.proxy;
    if (asObj(px)) {
      const pw = String(asObj(px)!.password ?? '');
      raw.proxy = pw === '***' ? { ...asObj(px)!, password: undefined } : px; mapped.push('proxy');
    } else if (typeof px === 'string') { raw.proxy = px; mapped.push('proxy'); }
    raw.cookies = take('cookies', 'cookie');
    if (opts.defaultDomain) raw.cookieDomain = opts.defaultDomain;
    const row = buildRow(raw);
    if (asObj(px) && String(asObj(px)!.password ?? '') === '***') row.warnings.push('The proxy password was masked in the source file: re-enter it after the import');
    for (const k of ['id', 'createdAt', 'engine', 'lastUsedAt', 'launchCount', 'proxyCheck']) if (p[k] !== undefined) row.ignored.push({ field: short(k, 30), reason: 'not used' });
    return row;
  });
  return { format: 'generic', rows, columns: [], notes: ['Profile list JSON'], fields: [] };
}

export function parseGeneric(input: Input, opts: ParseOptions = {}): ParsedImport {
  if (input.kind === 'table') return fromTable(input, opts);
  if (input.kind === 'json') return fromJson(input.value, opts);
  if (input.kind === 'cookies') return cookieFile(input.text, undefined, opts, input.style === 'netscape' ? 'Netscape' : 'name=value');
  throw new ImportError('Unsupported file for the generic importer', 'unreadable');
}

export { parseCookieField };
