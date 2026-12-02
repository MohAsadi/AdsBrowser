import { buildRow, clean, norm, short, type FieldDefs, type RawRow } from './common.js';
import type { Input } from './input.js';
import { asObj, jsonRecords, pick, tableContext } from './table.js';
import { ImportError, type ImportRow, type ParseOptions, type ParsedImport } from './types.js';

/**
 * Dolphin{anty} importer (docs/IMPORT-FORMATS.md section 3).
 * VERIFIED: the Smart Data Import dialog auto-detects columns for auth login, password, email login, email password, user-agent, cookies,
 * proxy type, proxy and auth token; tags / status / folder / start pages / OS are chosen once in the dialog (here: the import options).
 * VERIFIED: the remote-API creation template body (name, platform, browserType, mainWebsite, useragent{mode,value}, webrtc, canvas, webgl,
 * webglInfo, timezone{mode,value}, locale{mode,value}, cpu{mode,value}, memory{mode,value}, screen{mode,resolution}, doNotTrack, osVersion).
 * ASSUMED: every exact spreadsheet COLUMN NAME below (the template header row is not public) and the API keys tags / notes / folder / proxy / cookies.
 * Column names are therefore matched tolerantly and can be re-mapped by hand in the wizard.
 */
const a = (aliases: string[], unused?: string): FieldDefs[string] => ({ aliases, confidence: 'assumed', ...(unused ? { unused } : {}) });
const NO_HOME = 'no equivalent in our account store: never imported';

export const DOLPHIN_FIELDS: FieldDefs = {
  name: a(['name', 'profilename', 'title']),
  notes: a(['notes', 'note', 'comment', 'comments']),
  tags: a(['tags', 'tag']),
  group: a(['folder', 'foldername', 'group']),
  status: a(['status']),
  startUrls: a(['startpages', 'startpage', 'starturls', 'starturl', 'mainwebsite', 'website', 'url']),
  login: a(['authlogin', 'login', 'accountlogin', 'username']),
  password: a(['authpassword', 'password', 'accountpassword', 'pass']),
  email: a(['emaillogin', 'email', 'emailaddress']),
  emailPassword: a(['emailpassword', 'emailpass'], NO_HOME),
  authToken: a(['authtoken', 'token', 'accesstoken'], NO_HOME),
  ua: a(['useragent', 'ua']),
  cookies: a(['cookies', 'cookie']),
  proxyType: a(['proxytype']),
  proxy: a(['proxy', 'proxystring', 'proxyurl']),
  proxyHost: a(['proxyhost', 'host', 'ip']),
  proxyPort: a(['proxyport', 'port']),
  proxyUser: a(['proxylogin', 'proxyuser', 'proxyusername']),
  proxyPass: a(['proxypassword', 'proxypass'], 'proxy password is read through the proxy field'),
  os: a(['os', 'platform']),
};

export function dolphinHeaderScore(headers: string[]): number {
  const distinct = new Set(['authlogin', 'authpassword', 'emaillogin', 'emailpassword', 'authtoken', 'useragent', 'cookies', 'startpages']);
  return headers.map(norm).filter((h) => distinct.has(h)).length;
}

function fromTable(input: Extract<Input, { kind: 'table' }>, opts: ParseOptions): ParsedImport {
  const ctx = tableContext(input.headers, DOLPHIN_FIELDS, opts.columnMap);
  if (Object.keys(ctx.idx).length === 0) throw new ImportError('No Dolphin{anty} columns found: the first row must be a header row (for example name, proxy, cookies, user agent). Map the columns by hand if your headers differ.', 'unreadable');
  const rows: ImportRow[] = [];
  input.rows.forEach((r) => {
    if (r.cells.every((c) => !clean(c))) return;
    const get = ctx.get(r.cells);
    const { mapped, ignored } = ctx.classify(r.cells);
    const parts = ctx.idx.proxyHost !== undefined && !get('proxy') ? { type: get('proxyType'), host: get('proxyHost'), port: get('proxyPort'), username: get('proxyUser'), password: ctx.idx.proxyPass !== undefined ? clean(r.cells[ctx.idx.proxyPass]) : '' } : undefined;
    const raw: RawRow = {
      line: r.line, name: get('name'), notes: get('notes'), tags: get('tags'), group: get('group'), status: undefined, startUrls: get('startUrls'),
      login: get('login'), email: get('email'), ua: get('ua'), cookies: get('cookies') || undefined, os: get('os'),
      proxy: parts ?? (get('proxy') || undefined), proxyType: get('proxyType'),
      account: { platform: get('startUrls').split(/[\s,;|]+/)[0] || undefined, username: get('login'), password: get('password') },
      accountPlatformFallback: 'Dolphin{anty}', accountsDropped: [get('authToken'), get('emailPassword')].filter(Boolean).length,
      mapped, ignored, ...(opts.defaultDomain ? { cookieDomain: opts.defaultDomain } : {}),
    };
    rows.push(buildRow(raw));
  });
  return { format: 'dolphin', rows, columns: ctx.report, notes: ['Dolphin{anty} column names are ASSUMED (not documented publicly): check the mapping below'], fields: Object.keys(DOLPHIN_FIELDS).filter((k) => !DOLPHIN_FIELDS[k]!.unused) };
}

/** `{ mode, value }` objects of the Dolphin API: only a manual/custom value is a real setting ("auto"/"real" carry none). */
function modeValue(v: unknown): unknown {
  const o = asObj(v);
  if (!o) return v === undefined || v === null ? undefined : v;
  const mode = clean(o.mode).toLowerCase();
  if (mode === 'auto' || mode === 'real' || mode === 'off') return undefined;
  return o.value === null ? undefined : o.value;
}

function fromJson(value: unknown, opts: ParseOptions): ParsedImport {
  const recs = jsonRecords(value);
  if (!recs.length) throw new ImportError('No profiles found in the JSON', 'empty');
  if (recs.length > 2000) throw new ImportError('Too many profiles (max 2000)', 'too_many_rows');
  const rows = recs.map((o, i): ImportRow => {
    const mapped: string[] = [], ignored: { field: string; reason: string }[] = [];
    const used = new Set<string>();
    const raw: RawRow = { line: i + 1, mapped, ignored };
    const m = (k: string) => { used.add(k); mapped.push(k); };
    if (o.name !== undefined) { raw.name = o.name; m('name'); }
    const plat = clean(o.platform);
    if (plat) { raw.os = plat; m('platform'); }
    if (o.mainWebsite) { raw.startUrls = String(o.mainWebsite) === 'none' ? '' : o.mainWebsite; m('mainWebsite'); }
    const ua = modeValue(o.useragent);
    if (ua) { raw.ua = ua; m('useragent'); }
    const tz = modeValue(o.timezone);
    if (tz) { raw.timezone = tz; m('timezone'); }
    const loc = modeValue(o.locale);
    if (loc) { raw.languages = String(loc).replace(/_/g, '-'); m('locale'); }
    const cpu = modeValue(o.cpu);
    if (cpu) { raw.hardwareConcurrency = cpu; m('cpu'); }
    const mem = modeValue(o.memory);
    if (mem) { raw.deviceMemory = mem; m('memory'); }
    const scr = asObj(o.screen);
    if (scr && clean(scr.mode).toLowerCase() !== 'real' && scr.resolution) { raw.resolution = scr.resolution; m('screen'); }
    const wi = asObj(o.webglInfo);
    if (wi && ['manual', 'custom'].includes(clean(wi.mode).toLowerCase())) { raw.gpuVendor = wi.vendor; raw.gpuRenderer = wi.renderer; m('webglInfo'); }
    // ASSUMED keys (not in the public creation template)
    if (Array.isArray(o.tags)) { raw.tags = o.tags.map((t) => (typeof t === 'string' ? t : clean(asObj(t)?.name))); m('tags'); }
    const nt = o.notes;
    if (typeof nt === 'string') { raw.notes = nt; m('notes'); }
    else if (asObj(nt) && typeof asObj(nt)!.content === 'string') { raw.notes = asObj(nt)!.content; m('notes'); }
    const folder = pick(o, 'folder', 'folderName', 'category');
    if (typeof folder === 'string') { raw.group = folder; m('folder'); }
    else if (asObj(folder) && typeof asObj(folder)!.name === 'string') { raw.group = asObj(folder)!.name; m('folder'); }
    const px = o.proxy;
    if (asObj(px)) { raw.proxy = px; m('proxy'); }
    else if (typeof px === 'string' && px.trim()) { raw.proxy = px; m('proxy'); }
    else if (o.proxyId !== undefined || o.proxy_id !== undefined) ignored.push({ field: 'proxyId', reason: 'refers to the Dolphin proxy list: no host/port in the file' });
    const ck = o.cookies;
    if (ck !== undefined && ck !== null && ck !== '') { raw.cookies = ck; m('cookies'); }
    if (opts.defaultDomain) raw.cookieDomain = opts.defaultDomain;
    for (const k of Object.keys(o)) if (!used.has(k) && o[k] !== undefined && o[k] !== null && o[k] !== '') ignored.push({ field: k, reason: ['webrtc', 'canvas', 'webgl', 'doNotTrack', 'osVersion', 'browserType'].includes(k) ? 'no per-parameter equivalent imported (the profile uses its hardware preset)' : 'not used' });
    const row = buildRow(raw);
    if (px === undefined && (o.proxyId !== undefined || o.proxy_id !== undefined) && !row.error) row.warnings.push('The proxy is a Dolphin proxy-list reference: the profile has no proxy until you assign one');
    return row;
  });
  return { format: 'dolphin', rows, columns: [], notes: ['Dolphin{anty} API JSON (documented keys: name, platform, mainWebsite, useragent, timezone, locale, cpu, memory, screen, webglInfo; tags/notes/folder/proxy/cookies are ASSUMED)'], fields: [] };
}

export function parseDolphin(input: Input, opts: ParseOptions = {}): ParsedImport {
  if (input.kind === 'table') return fromTable(input, opts);
  if (input.kind === 'json') return fromJson(input.value, opts);
  throw new ImportError('A Dolphin{anty} import needs a spreadsheet (CSV/TSV/XLSX) or API JSON', 'unreadable');
}
export { short };
