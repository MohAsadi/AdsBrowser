import type { IncomingMessage, ServerResponse } from 'node:http';
import { lookup as dnsLookupDefault } from 'node:dns';
import { isIP } from 'node:net';
import type { Profile } from '../../store/profileStore.js';
import type { ProxyConfig } from '../../engine/adapter.js';
import { isPrivateAddress, privateName } from '../../proxy/rotation.js';
import type { MetaStore } from '../../data/profileMeta.js';
import { HttpError } from '../http.js';
import type { ExtCtx } from '../ext.js';
import { bad, maskProxy, obj, strArr, type O } from '../validate.js';

/** Everything a profile-management route module needs. */
export interface PCtx extends ExtCtx {
  meta: MetaStore;
  needBody(req: IncomingMessage, max?: number): Promise<O>;
  maskP(p: Profile): Profile;
  guardProxy(p: ProxyConfig): Promise<ProxyConfig | undefined>;
  /** History record (renamed/tags_changed/...); never throws. */
  record(action: string, id: string, extra?: { before?: unknown; after?: unknown; details?: Record<string, unknown> }): void;
}
export type Route = (ctx: PCtx, req: IncomingMessage, res: ServerResponse, url: URL, parts: string[], method: string) => Promise<boolean>;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const COLOR = /^#[0-9a-fA-F]{6}$/;
export const methodNotAllowed = (): never => { throw new HttpError(405, 'Method not allowed'); };
export const notFound = (what = 'Not found'): never => { throw new HttpError(404, what); };

export function maskProfile(p: Profile): Profile {
  return p.proxy?.password ? { ...p, proxy: maskProxy(p.proxy) } : p;
}

export function idList(b: O, key: string, max: number): string[] {
  const ids = strArr(b, key, { max, itemMax: 100, min: 1 })!;
  if (new Set(ids).size !== ids.length) bad(`${key} contains duplicates`);
  return ids;
}

export function colorOrNull(v: unknown, what = 'color'): string | undefined {
  if (v === null) return undefined;
  if (typeof v !== 'string' || !COLOR.test(v)) bad(`${what} must be a #rrggbb string or null`);
  return (v as string).toLowerCase();
}

export function bodyObj(v: unknown, what: string): O { return obj(v, what); }

/** Stable identity of a proxy for usage counting and de-duplication (never includes the password). */
export const proxyKey = (p: Pick<ProxyConfig, 'type' | 'host' | 'port' | 'username'>) => `${p.type}|${p.host.toLowerCase()}|${p.port}|${p.username ?? ''}`;

/**
 * Same SSRF guard as the built-in proxy checks (features.ts guardProxy, which is not exported): private/loopback/link-local proxy
 * hosts are refused unless the OPERATOR allows them; a hostname is resolved once and the validated address is pinned.
 */
export function makeProxyGuard(opts: ExtCtx['opts']): (p: ProxyConfig) => Promise<ProxyConfig | undefined> {
  const dns = (opts.changeIp?.dnsLookup ?? dnsLookupDefault) as unknown as (h: string, o: { all: true }, cb: (e: Error | null, a?: Array<{ address: string }>) => void) => void;
  return async (p) => {
    if (opts.allowPrivateProxyCheck === true) return p;
    const host = p.host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    if (isIP(host)) return isPrivateAddress(host) ? undefined : p;
    if (privateName(host)) return undefined;
    const addrs = await new Promise<Array<{ address: string }> | undefined>((r) => dns(host, { all: true }, (e, a) => r(e || !a?.length ? undefined : a)));
    if (!addrs || addrs.some((a) => isPrivateAddress(a.address))) return undefined;
    return { ...p, host: addrs[0]!.address };
  };
}

export const CHECK_FAILED = 'Proxy check failed';
export const CHECK_BLOCKED = 'Proxy host is not allowed (private/loopback address)';
