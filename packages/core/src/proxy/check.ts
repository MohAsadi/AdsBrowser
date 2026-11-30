import type { ProxyConfig } from '../engine/adapter.js';
import { createGeoLookup } from './geo.js';

export interface IpInfo {
  ip: string;
  country?: string;
  timezone?: string;
  lat?: number;
  lon?: number;
  asn?: string;
}

export interface ProxyCheckResult {
  ok: boolean;
  latencyMs: number;
  exitIp?: string;
  country?: string;
  timezone?: string;
  lat?: number;
  lon?: number;
  asn?: string;
  error?: string;
}

export type FetchIpInfo = (proxy: ProxyConfig) => Promise<IpInfo>;

export interface CheckOptions {
  fetchIpInfo?: FetchIpInfo;
  timeoutMs?: number;
}

/**
 * Default: HTTPS lookups (ipwho.is + ipapi.co, cross-checked) THROUGH the proxy (see proxy/geo.ts). Replaces the old plain-HTTP
 * ip-api.com call, which a hostile proxy could read and forge. Not cached: a check must reflect the proxy right now.
 */
export function defaultFetchIpInfo(timeoutMs = 15000): FetchIpInfo {
  const lookup = createGeoLookup({ timeoutMs, cacheTtlMs: 0 });
  return async (proxy) => {
    const g = await lookup(proxy);
    return { ip: g.ip, country: g.country, timezone: g.timezone, lat: g.lat, lon: g.lon, asn: g.asn };
  };
}

export async function checkProxy(proxy: ProxyConfig, opts: CheckOptions = {}): Promise<ProxyCheckResult> {
  const fetchIpInfo = opts.fetchIpInfo ?? defaultFetchIpInfo(opts.timeoutMs);
  const t0 = Date.now();
  try {
    const info = await fetchIpInfo(proxy);
    return {
      ok: true, latencyMs: Date.now() - t0, exitIp: info.ip, country: info.country,
      timezone: info.timezone, lat: info.lat, lon: info.lon, asn: info.asn,
    };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: (e as Error).message };
  }
}

/** Check many proxies with a concurrency limit; results keep input order. */
export async function checkProxies(proxies: ProxyConfig[], opts: CheckOptions & { concurrency?: number } = {}): Promise<ProxyCheckResult[]> {
  const limit = Math.max(1, opts.concurrency ?? 5);
  const results = new Array<ProxyCheckResult>(proxies.length);
  let next = 0;
  const worker = async () => {
    while (next < proxies.length) {
      const i = next++;
      results[i] = await checkProxy(proxies[i]!, opts);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, proxies.length) }, worker));
  return results;
}
