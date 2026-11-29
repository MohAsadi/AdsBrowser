import type { ProxyConfig } from '../engine/adapter.js';

export type ProxyStatus = 'working' | 'dead' | 'unknown';
export interface ProxyEntry { proxy: ProxyConfig; status?: ProxyStatus }

export interface AssignOptions {
  mode: 'manual' | 'random' | 'everyN';
  /** Only use proxies whose status is 'working'. */
  onlyWorking?: boolean;
  /** manual: profileId -> index into the proxies array. */
  manual?: Record<string, number>;
  /** everyN: number of consecutive profiles sharing one proxy (default 1). */
  n?: number;
  /** random: injectable RNG returning [0,1). */
  rng?: () => number;
}

export interface Assignment { profileId: string; proxy: ProxyConfig; proxyIndex: number }
export interface AssignResult { assignments: Assignment[]; unassigned: string[] }

export function assignProxies(profileIds: string[], proxies: ProxyEntry[], opts: AssignOptions): AssignResult {
  const usable = proxies.map((e, i) => ({ e, i })).filter(({ e }) => !opts.onlyWorking || e.status === 'working');
  const assignments: Assignment[] = [];
  const unassigned: string[] = [];
  const put = (profileId: string, u: { e: ProxyEntry; i: number } | undefined) => {
    if (u) assignments.push({ profileId, proxy: u.e.proxy, proxyIndex: u.i });
    else unassigned.push(profileId);
  };
  const rng = opts.rng ?? Math.random;
  const n = Math.max(1, Math.floor(opts.n ?? 1));
  profileIds.forEach((id, idx) => {
    if (opts.mode === 'manual') {
      put(id, usable.find((u) => u.i === opts.manual?.[id]));
    } else if (opts.mode === 'random') {
      put(id, usable.length ? usable[Math.min(usable.length - 1, Math.floor(rng() * usable.length))] : undefined);
    } else {
      put(id, usable[Math.floor(idx / n)]); // runs out -> unassigned
    }
  });
  return { assignments, unassigned };
}
