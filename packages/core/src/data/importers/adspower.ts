import { BLOCK_KEYS, type Input } from './input.js';
import { buildRow, clean, norm, short, type FieldDefs, type RawRow } from './common.js';
import { asObj, jsonRecords, pick, tableContext } from './table.js';
import { ImportError, type ImportRow, type ParseOptions, type ParsedImport } from './types.js';

/**
 * AdsPower importer. Sources (docs/IMPORT-FORMATS.md section 2):
 *  - the Bulk Create Excel / TXT template: field keys name, remark, tab, platform, username, password, fakey, cookie, proxytype, ipchecker,
 *    proxy, proxyurl, ip, countrycode, regioncode, citycode, proxyid, ua, resolution   (VERIFIED: help.adspower.com/docs/Bulk-Create)
 *  - Local API profile JSON (create / list): name, group_id, group_name, remark, platform|domain_name, tabs|open_urls, username, password, fakey,
 *    cookie, user_proxy_config{proxy_soft, proxy_type, proxy_host, proxy_port, proxy_user, proxy_password}, fingerprint_config{...}  (VERIFIED)
 *  - group / tags / profile id columns of an export file: ASSUMED (the export columns are not publicly documented)
 */
const v = (aliases: string[], unused?: string): FieldDefs[string] => ({ aliases, confidence: 'verified', ...(unused ? { unused } : {}) });
const a = (aliases: string[], unused?: string): FieldDefs[string] => ({ aliases, confidence: 'assumed', ...(unused ? { unused } : {}) });

export const ADSPOWER_FIELDS: FieldDefs = {
  name: v(['name', 'profilename', 'title']),
  notes: v(['remark', 'remarks', 'notes', 'note']),
  startUrls: v(['tab', 'tabs', 'openurls', 'starturls']),
  platform: v(['platform', 'domainname']),
  login: v(['username']),
  password: v(['password']),
  fakey: v(['fakey', '2fa']),
  cookies: v(['cookie', 'cookies']),
  proxyType: v(['proxytype']),
  proxy: v(['proxy']),
  ipchecker: v(['ipchecker'], 'IP checker choice of AdsPower'),
  proxyurl: v(['proxyurl'], 'IP refresh link of a mobile proxy'),
  ip: v(['ip'], 'rotating-proxy region field'),
  countrycode: v(['countrycode'], 'rotating-proxy region field'),
  regioncode: v(['regioncode'], 'rotating-proxy region field'),
  citycode: v(['citycode'], 'rotating-proxy region field'),
  proxyid: v(['proxyid'], 'refers to the AdsPower proxy library'),
  ua: v(['ua', 'useragent']),
  resolution: v(['resolution']),
  group: a(['group', 'groupname', 'category', 'folder']),
  tags: a(['tags', 'tag']),
  profileId: a(['profileid', 'userid', 'id', 'profileno', 'serialnumber', 'no'], 'AdsPower internal id'),
};

const SECRET_HEADERS = new Set(['password', 'fakey', '2fa']);
const PROXY_TYPES = new Set(['http', 'https', 'socks5', 'socks4']);

/** AdsPower's Excel template has an explanatory 2nd row (long sentences in every cell): not a profile. */
function isExplanationRow(get: (f: string) => string): boolean {
  const pt = get('proxyType').toLowerCase();
  const known = new Set(['', 'noproxy', 'http', 'https', 'socks5', 'socks4', 'ssh']);
  return (!known.has(pt) && pt.length > 25) || /^(required|optional|the name|profile name|fill in)/i.test(get('name')) && get('name').length > 30;
}

/** Shared by the table, TXT and JSON paths: the proxy + proxytype rule of AdsPower. */
function proxyRule(row: RawRow, type: string, proxyValue: unknown, hasProxyId: boolean): string | undefined {
  const t = type.toLowerCase();
  if (t === 'noproxy' || t === 'no_proxy' || t === 'none') { row.proxy = undefined; row.proxyType = 'noproxy'; return undefined; }
  if (t && !PROXY_TYPES.has(t)) {
    return `Proxy type "${short(type, 20)}" is not supported (only http, https, socks5, socks4): the row was skipped so the profile never runs without its proxy`;
  }
  if (!proxyValue && (hasProxyId || t)) {
    return hasProxyId ? 'The proxy refers to the AdsPower proxy library (proxyid): the row was skipped so the profile never runs without its proxy. Put host:port in the proxy column' : undefined;
  }
  row.proxy = proxyValue; row.proxyType = t;
  return undefined;
}

function fromTable(input: Extract<Input, { kind: 'table' }>, opts: ParseOptions): ParsedImport {
  const ctx = tableContext(input.headers, ADSPOWER_FIELDS, opts.columnMap);
  if (ctx.idx.name === undefined && ctx.idx.proxy === undefined) throw new ImportError('No AdsPower columns found: the first row must contain the template field names (name, remark, tab, proxytype, proxy, cookie, ...)', 'unreadable');
  const notes: string[] = [];
  const rows: ImportRow[] = [];
  input.rows.forEach((r, n) => {
    if (r.cells.every((c) => !clean(c))) return;
    const get = ctx.get(r.cells);
    if (n === 0 && isExplanationRow(get)) { notes.push(`Row ${r.line} looks like the explanatory row of the AdsPower template and was skipped`); return; }
    const { mapped, ignored } = ctx.classify(r.cells);
    const raw: RawRow = {
      line: r.line, name: get('name'), group: get('group'), tags: get('tags'), notes: get('notes'),
      startUrls: get('startUrls'), platform: get('platform'), cookies: get('cookies') || undefined, login: get('login'),
      ua: get('ua'), resolution: get('resolution'),
      account: { platform: get('platform'), username: get('login'), password: get('password'), totp: get('fakey'), },
      accountPlatformFallback: 'AdsPower',
      mapped, ignored, ...(opts.defaultDomain ? { cookieDomain: opts.defaultDomain } : {}),
    };
    const err = proxyRule(raw, get('proxyType'), get('proxy') || undefined, !!get('proxyid') && !get('proxy'));
    const row = buildRow(raw);
    if (err && !row.error) row.error = err;
    rows.push(row);
  });
  return { format: 'adspower', rows, columns: ctx.report, notes, fields: Object.keys(ADSPOWER_FIELDS).filter((k) => !ADSPOWER_FIELDS[k]!.unused) };
}

function fromBlocks(input: Extract<Input, { kind: 'blocks' }>, opts: ParseOptions): ParsedImport {
  const headers = BLOCK_KEYS.filter((k) => input.blocks.some((b) => b.fields[k] !== undefined));
  const table: Extract<Input, { kind: 'table' }> = {
    kind: 'table', source: 'csv', headers,
    rows: input.blocks.map((b) => ({ line: b.line, cells: headers.map((h) => b.fields[h] ?? '') })),
  };
  const out = fromTable(table, opts);
  out.notes.unshift('AdsPower TXT template: key=value lines, profiles separated by a line of asterisks');
  return out;
}

const FP_USED = new Set(['ua', 'timezone', 'automatic_timezone', 'language', 'screen_resolution', 'hardware_concurrency', 'device_memory', 'webgl_config', 'webgl']);

function fromJson(value: unknown, opts: ParseOptions): ParsedImport {
  const recs = jsonRecords(value);
  if (!recs.length) throw new ImportError('No profiles found in the JSON', 'empty');
  if (recs.length > 2000) throw new ImportError('Too many profiles (max 2000)', 'too_many_rows');
  const rows = recs.map((o, i): ImportRow => {
    const mapped: string[] = [], ignored: { field: string; reason: string }[] = [];
    const used = new Set<string>();
    const take = (...keys: string[]): unknown => { for (const k of keys) { if (o[k] !== undefined && o[k] !== null && o[k] !== '') { used.add(k); mapped.push(k); return o[k]; } } return undefined; };
    const upc = asObj(o.user_proxy_config), fpc = asObj(o.fingerprint_config);
    if (upc) { used.add('user_proxy_config'); }
    const raw: RawRow = { line: i + 1, mapped, ignored };
    raw.name = take('name', 'profile_name');
    const gname = take('group_name');
    raw.group = gname;
    const gid = clean(o.group_id);
    if (!gname && gid && gid !== '0') ignored.push({ field: 'group_id', reason: 'only an id: the group name is not in this file (folder left empty)' });
    else if (o.group_id !== undefined) used.add('group_id');
    raw.notes = take('remark', 'notes');
    const tags = o.tags;
    if (Array.isArray(tags)) { raw.tags = tags.map((t) => (typeof t === 'string' ? t : clean(asObj(t)?.name))); used.add('tags'); mapped.push('tags'); }
    else if (typeof tags === 'string') { raw.tags = tags; used.add('tags'); mapped.push('tags'); }
    const tabs = take('tabs', 'open_urls');
    raw.startUrls = Array.isArray(tabs) ? tabs.map((x) => clean(x)).join(' ') : tabs;
    raw.platform = take('platform', 'domain_name');
    const cookie = take('cookie', 'cookies');
    raw.cookies = cookie;
    for (const k of ['username', 'password', 'fakey']) if (clean(o[k])) { used.add(k); }
    raw.login = clean(o.username) || undefined;
    raw.account = { platform: raw.platform, username: o.username, password: o.password, totp: o.fakey };
    raw.accountPlatformFallback = 'AdsPower';
    // proxy
    let proxyErr: string | undefined;
    if (upc) {
      const soft = clean(upc.proxy_soft).toLowerCase();
      if (soft === 'no_proxy' || soft === 'noproxy') { /* direct */ }
      else {
        const host = clean(upc.proxy_host);
        if (!host) proxyErr = soft && soft !== 'other' ? `Proxy provider "${short(soft, 20)}" has no host/port in the file: the row was skipped so the profile never runs without its proxy` : undefined;
        else {
          raw.proxy = { type: clean(upc.proxy_type) || 'http', host, port: upc.proxy_port, username: upc.proxy_user, password: upc.proxy_password };
          mapped.push('user_proxy_config');
        }
      }
    }
    if (!raw.proxy && !proxyErr && clean(o.proxyid) && !(upc && /^no_?proxy$/i.test(clean(upc.proxy_soft)))) proxyErr = 'The proxy refers to the AdsPower proxy library (proxyid): the row was skipped so the profile never runs without its proxy';
    for (const k of ['proxyid', 'repeat_config', 'ignore_cookie_error', 'sys_app_cate_id', 'ipchecker', 'ip', 'country', 'region', 'city']) if (o[k] !== undefined && o[k] !== '') { used.add(k); ignored.push({ field: k, reason: 'not used' }); }
    // fingerprint_config -> hints
    if (fpc) {
      const fp = (k: string) => (fpc[k] === undefined || fpc[k] === null || fpc[k] === '' ? undefined : fpc[k]);
      const res = String(fp('screen_resolution') ?? '').replace('_', 'x');
      raw.ua = fp('ua');
      if (clean(fpc.automatic_timezone) !== '1') raw.timezone = fp('timezone');
      raw.languages = fp('language');
      raw.resolution = res;
      raw.hardwareConcurrency = fp('hardware_concurrency');
      raw.deviceMemory = fp('device_memory');
      const wg = asObj(fpc.webgl_config);
      if (wg) { raw.gpuVendor = wg.unmasked_vendor; raw.gpuRenderer = wg.unmasked_renderer; }
      for (const k of FP_USED) if (fpc[k] !== undefined) mapped.push('fingerprint_config.' + k);
      let n = 0;
      for (const k of Object.keys(fpc)) if (!FP_USED.has(k) && fpc[k] !== undefined && fpc[k] !== null && n++ < 12) ignored.push({ field: 'fingerprint_config.' + k, reason: 'no equivalent setting (the profile uses its hardware preset)' });
    }
    for (const k of Object.keys(o)) if (!used.has(k) && !mapped.includes(k) && o[k] !== undefined && o[k] !== null && o[k] !== '' && !['name', 'profile_name', 'fingerprint_config', 'user_proxy_config'].includes(k)) ignored.push({ field: k, reason: 'not used' });
    if (opts.defaultDomain) raw.cookieDomain = opts.defaultDomain;
    const row = buildRow(raw);
    if (proxyErr && !row.error) row.error = proxyErr;
    return row;
  });
  return { format: 'adspower', rows, columns: [], notes: ['AdsPower Local API JSON'], fields: [] };
}

export function parseAdspower(input: Input, opts: ParseOptions = {}): ParsedImport {
  if (input.kind === 'table') return fromTable(input, opts);
  if (input.kind === 'blocks') return fromBlocks(input, opts);
  if (input.kind === 'json') return fromJson(input.value, opts);
  throw new ImportError('An AdsPower import needs the Excel/CSV template, the TXT template or API JSON', 'unreadable');
}

/** Header evidence for auto-detection (how many distinctive AdsPower template keys are present). */
export function adspowerHeaderScore(headers: string[]): number {
  const distinct = new Set(['proxytype', 'fakey', 'ipchecker', 'proxyurl', 'countrycode', 'regioncode', 'citycode', 'proxyid', 'remark', 'tab', 'resolution', 'username', 'ua']);
  return headers.map(norm).filter((h) => distinct.has(h)).length;
}
export { SECRET_HEADERS };
