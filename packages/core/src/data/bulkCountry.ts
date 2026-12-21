/**
 * "Bulk profiles by country" (docs/BULK-COUNTRY.md): the PURE part (no I/O, no network, no clock except what is injected).
 *  - built-in country table (timezones, languages, Accept-Language, default geolocation)
 *  - name templates ({CC} {cc} {country} {n}) that continue after existing names, optional zero padding
 *  - persona assignment from a list the USER typed (nothing is generated)
 *  - pairing each profile with an UNUSED proxy from the user's own library that is labelled for that country
 *  - static duplicate-endpoint detection (same host:port, same host + credentials)
 *  - classification of an exit-IP lookup (country verified / mismatch / unchecked, IP unique / duplicate)
 * A proxy's real exit country is decided by the provider; only an exit lookup proves it (docs/BULK-COUNTRY.md).
 */
import { COUNTRY_LOCALES } from '../proxy/geo.js';

export class BulkCountryError extends Error { constructor(m: string) { super(m); this.name = 'BulkCountryError'; } }

export interface CountryInfo {
  code: string; name: string;
  /** IANA zones, most populous first. */
  timezones: string[];
  /** navigator.languages order: primary locale, its base language, then the others. */
  languages: string[];
  /** Accept-Language header value derived from `languages`. */
  acceptLanguage: string;
  geolocation: { lat: number; lon: number; accuracy: number };
}

// code, zones, lat, lon (a major city of the first zone)
const RAW: Array<[string, string[], number, number]> = [
  ['US', ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'], 40.71, -74.01],
  ['CA', ['America/Toronto', 'America/Vancouver', 'America/Edmonton', 'America/Halifax'], 43.65, -79.38],
  ['GB', ['Europe/London'], 51.51, -0.13],
  ['IE', ['Europe/Dublin'], 53.35, -6.26],
  ['AU', ['Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Perth'], -33.87, 151.21],
  ['NZ', ['Pacific/Auckland'], -36.85, 174.76],
  ['DE', ['Europe/Berlin'], 52.52, 13.4],
  ['FR', ['Europe/Paris'], 48.86, 2.35],
  ['ES', ['Europe/Madrid'], 40.42, -3.7],
  ['IT', ['Europe/Rome'], 41.9, 12.5],
  ['NL', ['Europe/Amsterdam'], 52.37, 4.9],
  ['BE', ['Europe/Brussels'], 50.85, 4.35],
  ['CH', ['Europe/Zurich'], 47.38, 8.54],
  ['AT', ['Europe/Vienna'], 48.21, 16.37],
  ['SE', ['Europe/Stockholm'], 59.33, 18.07],
  ['NO', ['Europe/Oslo'], 59.91, 10.75],
  ['DK', ['Europe/Copenhagen'], 55.68, 12.57],
  ['FI', ['Europe/Helsinki'], 60.17, 24.94],
  ['PL', ['Europe/Warsaw'], 52.23, 21.01],
  ['PT', ['Europe/Lisbon'], 38.72, -9.14],
  ['CZ', ['Europe/Prague'], 50.08, 14.44],
  ['RO', ['Europe/Bucharest'], 44.43, 26.1],
  ['GR', ['Europe/Athens'], 37.98, 23.73],
  ['HU', ['Europe/Budapest'], 47.5, 19.04],
  ['UA', ['Europe/Kyiv'], 50.45, 30.52],
  ['RU', ['Europe/Moscow', 'Asia/Yekaterinburg', 'Asia/Novosibirsk', 'Asia/Vladivostok'], 55.76, 37.62],
  ['TR', ['Europe/Istanbul'], 41.01, 28.98],
  ['IL', ['Asia/Jerusalem'], 31.77, 35.22],
  ['AE', ['Asia/Dubai'], 25.2, 55.27],
  ['SA', ['Asia/Riyadh'], 24.71, 46.68],
  ['EG', ['Africa/Cairo'], 30.04, 31.24],
  ['IN', ['Asia/Kolkata'], 28.61, 77.21],
  ['PK', ['Asia/Karachi'], 24.86, 67.01],
  ['ID', ['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura'], -6.21, 106.85],
  ['MY', ['Asia/Kuala_Lumpur'], 3.14, 101.69],
  ['SG', ['Asia/Singapore'], 1.35, 103.82],
  ['TH', ['Asia/Bangkok'], 13.76, 100.5],
  ['VN', ['Asia/Ho_Chi_Minh'], 10.82, 106.63],
  ['PH', ['Asia/Manila'], 14.6, 120.98],
  ['JP', ['Asia/Tokyo'], 35.68, 139.69],
  ['KR', ['Asia/Seoul'], 37.57, 126.98],
  ['CN', ['Asia/Shanghai'], 31.23, 121.47],
  ['HK', ['Asia/Hong_Kong'], 22.32, 114.17],
  ['TW', ['Asia/Taipei'], 25.03, 121.57],
  ['BR', ['America/Sao_Paulo', 'America/Manaus', 'America/Fortaleza'], -23.55, -46.63],
  ['MX', ['America/Mexico_City', 'America/Tijuana', 'America/Cancun'], 19.43, -99.13],
  ['AR', ['America/Argentina/Buenos_Aires'], -34.6, -58.38],
  ['CL', ['America/Santiago'], -33.45, -70.67],
  ['CO', ['America/Bogota'], 4.71, -74.07],
  ['PE', ['America/Lima'], -12.05, -77.04],
  ['ZA', ['Africa/Johannesburg'], -26.2, 28.05],
  ['NG', ['Africa/Lagos'], 6.52, 3.38],
  ['KE', ['Africa/Nairobi'], -1.29, 36.82],
];

const regionNames = (() => { try { return new Intl.DisplayNames(['en'], { type: 'region' }); } catch { return undefined; } })();
const FALLBACK_NAME: Record<string, string> = { HK: 'Hong Kong', TW: 'Taiwan', GB: 'United Kingdom', US: 'United States' };
export const countryName = (code: string): string => {
  const c = code.toUpperCase();
  try { return regionNames?.of(c) && regionNames.of(c) !== c ? regionNames.of(c)! : FALLBACK_NAME[c] ?? c; } catch { return FALLBACK_NAME[c] ?? c; }
};

function languagesFor(code: string): string[] {
  const locs = COUNTRY_LOCALES[code] ?? [];
  const out: string[] = [];
  const add = (l: string | undefined) => { if (l && !out.includes(l)) out.push(l); };
  const first = locs[0];
  add(first); add(first?.split('-')[0]);
  for (const l of locs.slice(1)) add(l);
  for (const l of locs.slice(1)) add(l.split('-')[0]);
  return out.slice(0, 6);
}
function acceptLanguage(langs: string[]): string {
  return langs.map((l, i) => (i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i * 0.1).toFixed(1)}`)).join(',');
}

export const COUNTRIES: readonly CountryInfo[] = RAW.map(([code, timezones, lat, lon]) => {
  const languages = languagesFor(code);
  return { code, name: countryName(code), timezones, languages, acceptLanguage: acceptLanguage(languages), geolocation: { lat, lon, accuracy: 100 } };
});
const BY_CODE = new Map(COUNTRIES.map((c) => [c.code, c]));
export const getCountry = (code: string): CountryInfo | undefined => BY_CODE.get(code.toUpperCase());

// ---------- country labels on library entries ----------

const ALIASES: Record<string, string> = { UK: 'GB', USA: 'US', 'U.S.': 'US', 'U.S.A.': 'US', 'GREAT BRITAIN': 'GB', ENGLAND: 'GB', 'UNITED STATES OF AMERICA': 'US', 'SOUTH KOREA': 'KR', 'KOREA': 'KR', 'RUSSIAN FEDERATION': 'RU', 'UAE': 'AE', 'CZECH REPUBLIC': 'CZ', 'TURKEY': 'TR', 'VIETNAM': 'VN', 'TÜRKIYE': 'TR', 'HOLLAND': 'NL', 'THE NETHERLANDS': 'NL' };
let nameToCode: Map<string, string> | undefined;
function nameIndex(): Map<string, string> {
  if (nameToCode) return nameToCode;
  nameToCode = new Map();
  for (const c of COUNTRIES) nameToCode.set(c.name.toLowerCase(), c.code);
  return nameToCode;
}
/** "US", "us", "United States", "UK", "country:de", "cc=fr" -> ISO-2, else undefined. Only the supported table countries match by name. */
export function toCountryCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let s = raw.trim();
  if (!s || s.length > 60) return undefined;
  const m = /^(?:country|cc|geo|loc)\s*[:=_]\s*(.+)$/i.exec(s);
  if (m) s = m[1]!.trim();
  const up = s.toUpperCase();
  if (ALIASES[up]) return ALIASES[up];
  if (/^[A-Z]{2}$/.test(up)) return up;
  return nameIndex().get(s.toLowerCase());
}

// ---------- library matching ----------

/** What the planner needs to know about a library entry (never the password). */
export interface LibEntry {
  id: string; name: string; type: string; host: string; port: number; username?: string;
  tags: string[]; country?: string;
  /** What the last library proxy check saw (informational only: never used to match). */
  checkedCountry?: string; checkedOk?: boolean;
}
/** ISO code(s) an entry is labelled for: the `country` field wins; otherwise country-looking tags. */
export function entryCountries(e: LibEntry): string[] {
  const c = toCountryCode(e.country);
  if (c) return [c];
  const out: string[] = [];
  for (const t of e.tags) { const k = toCountryCode(t); if (k && !out.includes(k)) out.push(k); }
  return out;
}

export interface ProxyIdent { type: string; host: string; port: number; username?: string }
const hostOf = (h: string) => h.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
export const identKey = (p: ProxyIdent) => `${p.type}|${hostOf(p.host)}|${p.port}|${p.username ?? ''}`;
/** Static "could be the same exit" keys: same endpoint (host:port) or same host + login. */
export function conflictKeys(p: ProxyIdent): string[] {
  const keys = [`hp:${hostOf(p.host)}:${p.port}`];
  if (p.username) keys.push(`hu:${hostOf(p.host)}|${p.username}`);
  return keys;
}

// ---------- names ----------

export const NAME_TOKENS = ['{CC}', '{cc}', '{country}', '{n}'] as const;
export const DEFAULT_NAME_TEMPLATE = '{CC}_pc{n}';
const CTRL = /[\u0000-\u001f\u007f-\u009f]/; // eslint-disable-line no-control-regex
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function validateNameTemplate(t: string): void {
  if (!t || t.length > 120) throw new BulkCountryError('nameTemplate must be 1-120 characters');
  if (CTRL.test(t)) throw new BulkCountryError('nameTemplate contains control characters');
  if (!t.includes('{n}')) throw new BulkCountryError('nameTemplate must contain {n} (the running number)');
  if (t.split('{n}').length > 2) throw new BulkCountryError('nameTemplate may contain {n} only once');
  for (const m of t.matchAll(/\{[^}]*\}/g)) if (!(NAME_TOKENS as readonly string[]).includes(m[0])) throw new BulkCountryError(`Unknown token ${m[0]} in nameTemplate (use {CC} {cc} {country} {n})`);
}
const expandFixed = (t: string, c: CountryInfo) => t.replace(/\{CC\}/g, c.code).replace(/\{cc\}/g, c.code.toLowerCase()).replace(/\{country\}/g, c.name);
const withNumber = (fixed: string, n: number, pad: number) => fixed.replace('{n}', pad > 0 ? String(n).padStart(pad, '0') : String(n));

/** Highest number already used by names that match the template for this country (0 when none). */
export function maxExistingNumber(template: string, c: CountryInfo, names: Iterable<string>): number {
  const fixed = expandFixed(template, c);
  const [a, b] = fixed.split('{n}');
  const re = new RegExp(`^${esc(a ?? '')}(\\d{1,9})${esc(b ?? '')}$`, 'i');
  let max = 0;
  for (const n of names) { const m = re.exec(n.trim()); if (m) max = Math.max(max, Number(m[1])); }
  return max;
}

// ---------- plan ----------

export interface PlanInput {
  countries: Array<{ code: string; count: number }>;
  nameTemplate?: string;
  /** Zero padding width of {n} (0 = none). */
  pad?: number;
  /** First number to use (names continue after existing ones, never below this). */
  startAt?: number;
  /** Persona names typed by the user, assigned in order to the profiles that will be created. */
  personas?: string[];
  /** DEFAULT OFF. Lets profiles share one proxy/endpoint (breaks IP isolation). */
  shareProxies?: boolean;
  /** DEFAULT OFF. A profile with no proxy available is created WITHOUT a proxy (marked) instead of being refused. */
  allowNoProxy?: boolean;
  /** Rotate through the country's time zones instead of always using the first. */
  spreadTimezones?: boolean;
  folders?: boolean; folderParent?: string;
  existingNames: Iterable<string>;
  library: LibEntry[];
  /** Proxies (type/host/port/username) already on existing profiles, trashed ones included. */
  taken: ProxyIdent[];
}

export interface PlanRow {
  index: number; country: string; countryName: string; name: string; persona?: string;
  proxy?: { libraryId: string; label: string; host: string; port: number; shared?: true };
  status: 'ready' | 'no_proxy' | 'refused';
  reason?: string;
  locale: { timezone: string; languages: string[]; acceptLanguage: string; geolocation: CountryInfo['geolocation'] };
  folder?: string;
}
export interface PlanWarning { code: string; message: string; [k: string]: unknown }
export interface CountryPlan { code: string; name: string; requested: number; /** library entries labelled for this country */ matched: number; /** of those, not used by an existing profile */ available: number; assigned: number; shortfall: number; withoutProxy: number }
export interface Plan {
  rows: PlanRow[]; countries: CountryPlan[]; warnings: PlanWarning[];
  summary: { total: number; ready: number; noProxy: number; refused: number; shared: number };
  options: { nameTemplate: string; pad: number; shareProxies: boolean; allowNoProxy: boolean };
}

export const MAX_BULK_PROFILES = 200;
export const MAX_PERSONAS = 1000;

export function normalizePersonas(list: unknown): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_PERSONAS) throw new BulkCountryError(`personas must be a list of at most ${MAX_PERSONAS} names`);
  const out: string[] = [];
  for (const p of list) {
    if (typeof p !== 'string' || CTRL.test(p) || p.length > 100) throw new BulkCountryError('Each persona must be text of at most 100 characters without control characters');
    const t = p.trim().replace(/\s+/g, ' ');
    if (t) out.push(t);
  }
  return out;
}

export function planBulkCountry(inp: PlanInput): Plan {
  const template = inp.nameTemplate ?? DEFAULT_NAME_TEMPLATE;
  validateNameTemplate(template);
  const pad = inp.pad ?? 0;
  if (!Number.isInteger(pad) || pad < 0 || pad > 6) throw new BulkCountryError('pad must be 0-6');
  const startAt = inp.startAt ?? 1;
  if (!Number.isInteger(startAt) || startAt < 0 || startAt > 1_000_000) throw new BulkCountryError('startAt must be 0-1000000');
  const share = inp.shareProxies === true, allowNone = inp.allowNoProxy === true;
  if (!inp.countries.length) throw new BulkCountryError('Choose at least one country');
  const seen = new Set<string>();
  let total = 0;
  for (const c of inp.countries) {
    const code = c.code.toUpperCase();
    if (!getCountry(code)) throw new BulkCountryError(`Unsupported country ${JSON.stringify(c.code).slice(0, 12)}`);
    if (seen.has(code)) throw new BulkCountryError(`Country ${code} is listed twice`);
    seen.add(code);
    if (!Number.isInteger(c.count) || c.count < 1 || c.count > MAX_BULK_PROFILES) throw new BulkCountryError(`Count for ${code} must be 1-${MAX_BULK_PROFILES}`);
    total += c.count;
  }
  if (total > MAX_BULK_PROFILES) throw new BulkCountryError(`At most ${MAX_BULK_PROFILES} profiles per request (asked for ${total})`);

  const warnings: PlanWarning[] = [];
  const used = new Set<string>();
  const existing = [...inp.existingNames];
  for (const n of existing) used.add(n.trim().toLowerCase());
  const nextNumber = new Map<string, number>();

  // taken = existing profiles' proxies (identity + conflict keys), then proxies chosen in this plan
  const takenIdent = new Set<string>(inp.taken.map(identKey));
  const takenConf = new Map<string, string>(); // conflict key -> who holds it
  for (const t of inp.taken) for (const k of conflictKeys(t)) if (!takenConf.has(k)) takenConf.set(k, 'an existing profile');
  const chosenById = new Map<string, number>(); // library id -> times used in this plan

  const entries = inp.library.map((e) => ({ e, cc: entryCountries(e) }));
  for (const { e, cc } of entries) {
    if (cc.length && e.checkedOk && e.checkedCountry) {
      const seenC = toCountryCode(e.checkedCountry) ?? e.checkedCountry.toUpperCase();
      if (!cc.includes(seenC)) warnings.push({ code: 'label_mismatch', message: `Library entry "${e.name}" is labelled ${cc.join('/')} but its last check saw ${seenC}. The label is yours; only the exit lookup after creation proves the country.`, entry: e.name, labelled: cc, seen: seenC });
    }
  }

  const rows: PlanRow[] = [];
  const countries: CountryPlan[] = [];
  const conflictsSeen = new Set<string>();
  const personaQueue = normalizePersonas(inp.personas);

  for (const req of inp.countries) {
    const c = getCountry(req.code)!;
    const pool = entries.filter(({ cc }) => cc.includes(c.code)).map(({ e }) => e).sort((a, b) => Number(b.checkedOk !== false) - Number(a.checkedOk !== false));
    const cp: CountryPlan = { code: c.code, name: c.name, requested: req.count, matched: pool.length, available: pool.filter((e) => !takenIdent.has(identKey(e))).length, assigned: 0, shortfall: 0, withoutProxy: 0 };
    const key = expandFixed(template, c);
    let n = nextNumber.get(key) ?? Math.max(startAt, maxExistingNumber(template, c, existing) + 1);
    for (let i = 0; i < req.count; i++) {
      let name = withNumber(key, n, pad);
      while (used.has(name.toLowerCase())) { n++; name = withNumber(key, n, pad); }
      if (name.length > 200) throw new BulkCountryError('A generated name is longer than 200 characters');
      used.add(name.toLowerCase()); n++;

      // ---- pick a proxy ----
      let pick: LibEntry | undefined; let shared = false; let reason: string | undefined;
      const free = pool.filter((e) => !chosenById.has(e.id) && !takenIdent.has(identKey(e)));
      for (const e of free) {
        const clash = conflictKeys(e).find((k) => takenConf.has(k));
        if (!clash) { pick = e; break; }
        const sig = `${e.id}|${clash}`;
        if (!conflictsSeen.has(sig)) {
          conflictsSeen.add(sig);
          const other = takenConf.get(clash)!;
          warnings.push({ code: 'endpoint_conflict', kind: clash.startsWith('hp:') ? 'host_port' : 'host_credentials', entry: e.name, with: other, message: `"${e.name}" shares ${clash.startsWith('hp:') ? 'the same host:port' : 'the same host and login'} with ${other}: it would not give an independent IP, so it is ${share ? 'only used as a shared fallback (you allowed sharing)' : 'not used (turn on "share proxies" only if you accept sharing an IP)'}.` });
        }
      }
      if (!pick && share && pool.length) {
        // explicit opt-in: reuse the least-used matching entry
        pick = [...pool].sort((a, b) => (chosenById.get(a.id) ?? 0) - (chosenById.get(b.id) ?? 0))[0];
        shared = true;
      }
      if (pick) {
        // endpoint conflicts the chosen entry itself creates are only reachable with share on; record them
        if (!shared) for (const k of conflictKeys(pick)) takenConf.set(k, `"${pick.name}"`);
        chosenById.set(pick.id, (chosenById.get(pick.id) ?? 0) + 1);
        takenIdent.add(identKey(pick));
      }
      if (shared) {
        warnings.push({ code: 'shared_proxy', message: `${name} shares proxy "${pick!.name}" with another profile: they will have the SAME exit IP (IP isolation is broken by your choice).`, profile: name });
      }
      let status: PlanRow['status'] = 'ready';
      if (!pick) {
        reason = pool.length ? 'no_unused_proxy' : 'no_proxy_for_country';
        status = allowNone ? 'no_proxy' : 'refused';
        cp.shortfall++;
        if (allowNone) cp.withoutProxy++;
      } else cp.assigned++;

      const tzs = c.timezones;
      const row: PlanRow = {
        index: rows.length, country: c.code, countryName: c.name, name, status,
        ...(reason ? { reason } : {}),
        ...(pick ? { proxy: { libraryId: pick.id, label: pick.name, host: pick.host, port: pick.port, ...(shared ? { shared: true as const } : {}) } } : {}),
        locale: { timezone: inp.spreadTimezones ? tzs[i % tzs.length]! : tzs[0]!, languages: [...c.languages], acceptLanguage: c.acceptLanguage, geolocation: { ...c.geolocation } },
        ...(inp.folders ? { folder: inp.folderParent ? `${inp.folderParent}/${c.code}` : c.code } : {}),
      };
      if (status !== 'refused' && personaQueue.length) row.persona = personaQueue.shift()!;
      rows.push(row);
    }
    nextNumber.set(key, n);
    countries.push(cp);
    if (cp.shortfall) warnings.push({ code: 'shortfall', country: c.code, requested: cp.requested, available: cp.assigned, shortfall: cp.shortfall, message: `${c.code}: ${cp.requested} profiles requested but only ${cp.assigned} unused ${c.code} prox${cp.assigned === 1 ? 'y is' : 'ies are'} available in your library (short by ${cp.shortfall}).` });
  }
  const creatable = rows.filter((r) => r.status !== 'refused').length;
  const wanted = normalizePersonas(inp.personas).length;
  if (wanted && wanted > creatable) warnings.push({ code: 'personas_unused', message: `${wanted - creatable} persona name(s) are not used: fewer profiles will be created than names listed.`, unused: wanted - creatable });
  if (wanted && wanted < creatable) warnings.push({ code: 'personas_short', message: `Only ${wanted} persona name(s) for ${creatable} profiles: the last ${creatable - wanted} get no persona.`, missing: creatable - wanted });
  return {
    rows, countries, warnings,
    summary: { total: rows.length, ready: rows.filter((r) => r.status === 'ready').length, noProxy: rows.filter((r) => r.status === 'no_proxy').length, refused: rows.filter((r) => r.status === 'refused').length, shared: rows.filter((r) => r.proxy?.shared).length },
    options: { nameTemplate: template, pad, shareProxies: share, allowNoProxy: allowNone },
  };
}

// ---------- exit verification (pure classification) ----------

export type CountryStatus = 'verified' | 'mismatch' | 'unchecked';
export type IpStatus = 'unique' | 'duplicate' | 'unchecked';
export interface VerifyRecord {
  at: number; countryStatus: CountryStatus; ipStatus: IpStatus;
  exitIp?: string; exitCountry?: string; sharedWith?: string[]; error?: string;
}

/** Comparable form of an IP (lower case, IPv4-mapped IPv6 unwrapped, zone id dropped). */
export function normalizeIp(ip: string): string {
  let s = ip.trim().toLowerCase().replace(/%.*$/, '');
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) s = m[1]!;
  return s;
}

export function classifyCountry(intended: string | undefined, exit: string | undefined): CountryStatus {
  if (!intended || !exit) return 'unchecked';
  return intended.toUpperCase() === exit.toUpperCase() ? 'verified' : 'mismatch';
}

export interface IpHolder { id: string; name: string; ip: string }
/** id -> names of the OTHER holders that have the same exit IP. Holders without a shared IP are absent. */
export function findDuplicateIps(holders: IpHolder[]): Map<string, string[]> {
  const by = new Map<string, IpHolder[]>();
  for (const h of holders) { const k = normalizeIp(h.ip); const l = by.get(k); if (l) l.push(h); else by.set(k, [h]); }
  const out = new Map<string, string[]>();
  for (const g of by.values()) if (g.length > 1) for (const h of g) out.set(h.id, g.filter((x) => x.id !== h.id).map((x) => x.name));
  return out;
}
