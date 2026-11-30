import http from 'node:http';
import type { ProxyConfig } from '../engine/adapter.js';
import { LocalForwarder } from './forwarder.js';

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

/** Default: GET http://ip-api.com/json through the proxy via a LocalForwarder. */
export function defaultFetchIpInfo(timeoutMs = 15000): FetchIpInfo {
  return async (proxy) => {
    const fwd = new LocalForwarder(proxy, { connectTimeoutMs: timeoutMs });
    const { port } = await fwd.start();
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, method: 'GET',
          path: 'http://ip-api.com/json/?fields=status,message,country,timezone,lat,lon,as,query',
          headers: { host: 'ip-api.com' },
        }, (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => { size += c.length; if (size > 64 * 1024) { req.destroy(new Error('response too large')); return; } chunks.push(c); });
          res.on('end', () => (res.statusCode === 200 ? resolve(Buffer.concat(chunks).toString()) : reject(new Error(`HTTP ${res.statusCode}`))));
          res.on('error', reject);
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
      });
      let j: Record<string, unknown>;
      try { j = JSON.parse(body) as Record<string, unknown>; } catch { throw new Error('invalid response'); } // never echo body bytes
      if (j.status && j.status !== 'success') throw new Error(String(j.message ?? 'ip-api failure'));
      return {
        ip: String(j.query), country: j.country as string | undefined, timezone: j.timezone as string | undefined,
        lat: j.lat as number | undefined, lon: j.lon as number | undefined, asn: j.as as string | undefined,
      };
    } finally {
      await fwd.stop();
    }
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
