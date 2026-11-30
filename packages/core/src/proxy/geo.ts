import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { createHash } from 'node:crypto';
import type { ProxyConfig } from '../engine/adapter.js';
import { openTunnel } from './forwarder.js';

/**
 * Exit-IP geo lookup THROUGH the profile's proxy (HTTPS, size-capped, schema-validated, two providers cross-checked).
 * PRIVACY: this sends the proxy's exit IP to third-party services (ipwho.is, ipapi.co). Opt out with ABX_GEO_MATCH=0.
 * TLS is verified against the system CA store end-to-end through the tunnel, so the proxy can block or delay an answer but cannot forge one.
 */

export class GeoLookupError extends Error {
  readonly code: 'geo_lookup_failed' | 'geo_disagree';
  constructor(msg: string, code: 'geo_lookup_failed' | 'geo_disagree' = 'geo_lookup_failed') { super(msg); this.code = code; }
}

/** Validated provider answer. */
export interface GeoRecord { ip: string; country: string; timezone: string; lat: number; lon: number; asn?: string }
export interface GeoResult extends GeoRecord {
  languages: string[];
  /** Current UTC offset of `timezone` in minutes (DST aware), e.g. 120 for Europe/Berlin in summer. */
  utcOffsetMinutes: number;
  /** Providers that answered and agreed. */
  sources: string[];
  /** Only one provider answered (or ABX_GEO_TRUST_SINGLE skipped the cross-check). */
  singleSource: boolean;
  cached?: boolean;
}

export interface GeoProvider { name: string; url: string; parse(json: unknown): GeoRecord }

// ---- timezone / offset helpers (Intl-validated) ----

/** Canonical IANA id if `id` is a valid time zone for this runtime's Intl, else undefined. */
export function canonicalTimezone(id: unknown): string | undefined {
  if (typeof id !== 'string' || id.length < 1 || id.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(id)) return undefined;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: id }).resolvedOptions().timeZone; } catch { return undefined; }
}

/** UTC offset (minutes, DST aware) of an IANA zone at `at`. */
export function utcOffsetMinutes(timeZone: string, at: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

// ---- country -> locales (primary language tags first; the base language is added by matchToIp) ----

export const COUNTRY_LOCALES: Readonly<Record<string, readonly string[]>> = {
  US: ['en-US'], GB: ['en-GB'], CA: ['en-CA', 'fr-CA'], AU: ['en-AU'], NZ: ['en-NZ'], IE: ['en-IE'], ZA: ['en-ZA'], SG: ['en-SG', 'zh-SG'],
  IN: ['en-IN', 'hi-IN'], PK: ['ur-PK', 'en-PK'], BD: ['bn-BD'], PH: ['en-PH'], NG: ['en-NG'], KE: ['en-KE', 'sw-KE'], EG: ['ar-EG'],
  DE: ['de-DE'], AT: ['de-AT'], CH: ['de-CH', 'fr-CH'], FR: ['fr-FR'], BE: ['nl-BE', 'fr-BE'], NL: ['nl-NL'], LU: ['fr-LU', 'de-LU'],
  ES: ['es-ES'], PT: ['pt-PT'], IT: ['it-IT'], GR: ['el-GR'], PL: ['pl-PL'], CZ: ['cs-CZ'], SK: ['sk-SK'], HU: ['hu-HU'], RO: ['ro-RO'],
  BG: ['bg-BG'], HR: ['hr-HR'], RS: ['sr-RS'], SI: ['sl-SI'], SE: ['sv-SE'], NO: ['nb-NO'], DK: ['da-DK'], FI: ['fi-FI'], IS: ['is-IS'],
  EE: ['et-EE'], LV: ['lv-LV'], LT: ['lt-LT'], UA: ['uk-UA', 'ru-UA'], RU: ['ru-RU'], BY: ['ru-BY', 'be-BY'], KZ: ['ru-KZ', 'kk-KZ'], TR: ['tr-TR'],
  IL: ['he-IL', 'en-IL'], SA: ['ar-SA'], AE: ['ar-AE', 'en-AE'], QA: ['ar-QA'], KW: ['ar-KW'], IR: ['fa-IR'], IQ: ['ar-IQ'], MA: ['ar-MA', 'fr-MA'],
  DZ: ['ar-DZ', 'fr-DZ'], TN: ['ar-TN', 'fr-TN'], JP: ['ja-JP'], KR: ['ko-KR'], CN: ['zh-CN'], TW: ['zh-TW'], HK: ['zh-HK', 'en-HK'],
  TH: ['th-TH'], VN: ['vi-VN'], ID: ['id-ID'], MY: ['ms-MY', 'en-MY'], BR: ['pt-BR'], AR: ['es-AR'], CL: ['es-CL'], CO: ['es-CO'], PE: ['es-PE'],
  MX: ['es-MX'], VE: ['es-VE'], UY: ['es-UY'], EC: ['es-EC'], CR: ['es-CR'], PA: ['es-PA'], DO: ['es-DO'],
};

/**
 * Language list for an exit country, merged with the profile's own preferences (country locales first, then the profile's
 * languages, de-duplicated, max 6). Unknown country: the profile's preferences alone.
 */
export function localesForCountry(country: string, profilePrefs: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const l of [...(COUNTRY_LOCALES[country.toUpperCase()] ?? []), ...profilePrefs]) if (l && !out.includes(l)) out.push(l);
  return out.slice(0, 6);
}

// ---- providers ----

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (m: string): never => { throw new GeoLookupError(m); };

/** Common validation of a provider's values (never echoes response bytes into errors). */
export function validateRecord(r: { ip: unknown; country: unknown; timezone: unknown; lat: unknown; lon: unknown; asn?: unknown }): GeoRecord {
  if (typeof r.ip !== 'string' || !net.isIP(r.ip)) fail('invalid ip in response');
  if (typeof r.country !== 'string' || !/^[A-Za-z]{2}$/.test(r.country)) fail('invalid country in response');
  const tz = canonicalTimezone(r.timezone);
  if (!tz) fail('invalid timezone in response');
  if (typeof r.lat !== 'number' || !Number.isFinite(r.lat) || r.lat < -90 || r.lat > 90) fail('invalid latitude in response');
  if (typeof r.lon !== 'number' || !Number.isFinite(r.lon) || r.lon < -180 || r.lon > 180) fail('invalid longitude in response');
  return {
    ip: r.ip as string, country: (r.country as string).toUpperCase(), timezone: tz!, lat: r.lat as number, lon: r.lon as number,
    ...(typeof r.asn === 'string' || typeof r.asn === 'number' ? { asn: String(r.asn).slice(0, 80) } : {}),
  };
}

export const IPWHO: GeoProvider = {
  name: 'ipwho.is',
  url: 'https://ipwho.is/',
  parse(j) {
    if (!isObj(j)) return fail('unexpected response');
    if (j.success !== true) return fail('lookup refused by provider');
    const tz = isObj(j.timezone) ? j.timezone.id : undefined;
    const asn = isObj(j.connection) ? j.connection.asn : undefined;
    return validateRecord({ ip: j.ip, country: j.country_code, timezone: tz, lat: j.latitude, lon: j.longitude, asn });
  },
};

export const IPAPI: GeoProvider = {
  name: 'ipapi.co',
  url: 'https://ipapi.co/json/',
  parse(j) {
    if (!isObj(j)) return fail('unexpected response');
    if (j.error) return fail('lookup refused by provider');
    return validateRecord({ ip: j.ip, country: j.country_code ?? j.country, timezone: j.timezone, lat: j.latitude, lon: j.longitude, asn: j.asn });
  },
};

// ---- transport ----

export interface FetchJsonOptions { timeoutMs: number; maxBytes: number }
export type FetchJson = (proxy: ProxyConfig, url: string, o: FetchJsonOptions) => Promise<unknown>;

/** HTTPS GET through the upstream proxy's tunnel (same openTunnel the LocalForwarder uses: there is no direct path). Size-capped. */
export const httpsGetJson: FetchJson = async (proxy, urlStr, o) => {
  const u = new URL(urlStr);
  if (u.protocol !== 'https:') throw new GeoLookupError('geo lookups must use https');
  const deadline = Date.now() + o.timeoutMs;
  const sock = await openTunnel(proxy, u.hostname, Number(u.port || 443), o.timeoutMs);
  const total = setTimeout(() => sock.destroy(new Error('timeout')), Math.max(1, deadline - Date.now()));
  try {
    const body = await new Promise<string>((resolve, reject) => {
      const req = https.request({
        host: u.hostname, servername: u.hostname, path: u.pathname + u.search, method: 'GET', agent: false,
        headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0', 'accept-encoding': 'identity' },
        createConnection: () => tls.connect({ socket: sock, servername: u.hostname }),
      }, (res) => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > o.maxBytes) { req.destroy(new Error('response too large')); return; } chunks.push(c); });
        res.on('end', () => (res.statusCode === 200 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(`HTTP ${res.statusCode}`))));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    try { return JSON.parse(body); } catch { throw new GeoLookupError('invalid response'); } // never echo body bytes
  } finally { clearTimeout(total); sock.destroy(); }
};

// ---- orchestration ----

export interface GeoOptions {
  providers?: GeoProvider[];
  /** Transport (tests inject fake geo endpoints here). Default: httpsGetJson through the proxy. */
  fetchJson?: FetchJson;
  timeoutMs?: number;
  maxBytes?: number;
  /** Accept a single provider's answer even if the other disagrees (default: env ABX_GEO_TRUST_SINGLE=1). */
  trustSingle?: boolean;
  /** Cache lifetime per proxy (default 10 minutes; 0 disables). */
  cacheTtlMs?: number;
  now?: () => number;
  /** Profile's own language preferences merged behind the country locales. */
  preferredLanguages?: string[];
}

export interface GeoLookup {
  (proxy: ProxyConfig, o?: { preferredLanguages?: string[] }): Promise<GeoResult>;
  invalidate(proxy: ProxyConfig): void;
  clear(): void;
}

const cacheKey = (p: ProxyConfig) => `${p.type}://${p.host}:${p.port}#${p.username ? createHash('sha256').update(p.username).digest('hex').slice(0, 12) : ''}`;

/**
 * Build a lookup: queries providers in order through the proxy; when two answer, country AND timezone must agree
 * (else GeoLookupError 'geo_disagree', unless trustSingle). One answer is accepted (singleSource) so an outage of one service
 * does not block launches; none -> GeoLookupError. Cached 10 min per proxy (type+host+port+username hash: sticky-session
 * gateways share host:port but not exits). Failures are never cached.
 */
export function createGeoLookup(opts: GeoOptions = {}): GeoLookup {
  const providers = opts.providers ?? [IPWHO, IPAPI];
  const fetchJson = opts.fetchJson ?? httpsGetJson;
  const ttl = opts.cacheTtlMs ?? 600_000;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const maxBytes = opts.maxBytes ?? 64 * 1024;
  type Answer = { rec: GeoRecord; sources: string[]; single: boolean };
  const cache = new Map<string, { at: number } & Answer>();
  const pending = new Map<string, Promise<Answer>>();

  const query = async (proxy: ProxyConfig): Promise<Answer> => {
    const settled = await Promise.allSettled(providers.map(async (p) => ({ name: p.name, rec: p.parse(await fetchJson(proxy, p.url, { timeoutMs, maxBytes })) })));
    const ok = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
    if (!ok.length) {
      const why = settled.map((s, i) => `${providers[i]!.name}: ${s.status === 'rejected' ? (s.reason as Error)?.message ?? 'failed' : ''}`).join('; ');
      throw new GeoLookupError(`geo lookup failed (${why})`);
    }
    const trust = opts.trustSingle ?? process.env.ABX_GEO_TRUST_SINGLE === '1';
    const first = ok[0]!;
    if (ok.length >= 2 && !trust) {
      for (const o of ok.slice(1)) {
        if (o.rec.country !== first.rec.country || o.rec.timezone !== first.rec.timezone) {
          throw new GeoLookupError(`geo providers disagree (${first.name}: ${first.rec.country}/${first.rec.timezone}, ${o.name}: ${o.rec.country}/${o.rec.timezone}); refusing to trust the answer`, 'geo_disagree');
        }
      }
    }
    const used = trust ? [first] : ok;
    return { rec: first.rec, sources: used.map((o) => o.name), single: used.length < 2 };
  };

  const fn = (async (proxy: ProxyConfig, o: { preferredLanguages?: string[] } = {}): Promise<GeoResult> => {
    const key = cacheKey(proxy);
    const hit = ttl > 0 ? cache.get(key) : undefined;
    let r: Answer; let cached = false;
    if (hit && now() - hit.at < ttl) { r = hit; cached = true; }
    else {
      let p = pending.get(key);
      if (!p) { p = query(proxy).finally(() => pending.delete(key)); pending.set(key, p); }
      r = await p;
      if (ttl > 0) cache.set(key, { at: now(), ...r });
    }
    return {
      ...r.rec, languages: localesForCountry(r.rec.country, o.preferredLanguages ?? opts.preferredLanguages ?? []),
      utcOffsetMinutes: utcOffsetMinutes(r.rec.timezone, new Date(now())), sources: r.sources, singleSource: r.single, cached,
    };
  }) as GeoLookup;
  fn.invalidate = (p) => { cache.delete(cacheKey(p)); };
  fn.clear = () => { cache.clear(); };
  return fn;
}
