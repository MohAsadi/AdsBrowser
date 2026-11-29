import type { Profile } from '../store/profileStore.js';

/** Profile plus the optional manager-level status label (e.g. "active", "banned"). */
export type OrganizedProfile = Profile & { status?: string };

export interface ProfileFilter {
  /** Exact group; null = ungrouped only. */
  group?: string | null;
  /** Must have ALL these tags (case-insensitive). */
  tags?: string[];
  /** Must have AT LEAST ONE of these tags. */
  anyTag?: string[];
  status?: string | null;
  /** Substring match on name and notes (case-insensitive). */
  search?: string;
  /** Include trashed profiles (default false). */
  includeTrashed?: boolean;
}

export type SortKey = 'name' | 'createdAt' | 'group' | 'status';

const lc = (s: string) => s.toLowerCase();

export function normalizeTags(tags: Iterable<string>): string[] {
  const seen = new Set<string>(), out: string[] = [];
  for (const t of tags) {
    const v = t.trim();
    if (v && !seen.has(lc(v))) { seen.add(lc(v)); out.push(v); }
  }
  return out;
}

export function filterProfiles<T extends OrganizedProfile>(profiles: T[], f: ProfileFilter = {}): T[] {
  const all = (f.tags ?? []).map(lc), any = (f.anyTag ?? []).map(lc), q = f.search ? lc(f.search) : '';
  return profiles.filter((p) => {
    if (!f.includeTrashed && p.deletedAt) return false;
    if (f.group !== undefined && (p.group ?? null) !== f.group) return false;
    if (f.status !== undefined && (p.status ?? null) !== f.status) return false;
    const tags = new Set(p.tags.map(lc));
    if (!all.every((t) => tags.has(t))) return false;
    if (any.length && !any.some((t) => tags.has(t))) return false;
    if (q && !lc(p.name).includes(q) && !lc(p.notes ?? '').includes(q)) return false;
    return true;
  });
}

/** Stable, non-mutating sort. Natural numeric ordering for names ("p2" < "p10"); empty group/status sort last. */
export function sortProfiles<T extends OrganizedProfile>(profiles: T[], key: SortKey, dir: 'asc' | 'desc' = 'asc'): T[] {
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const sign = dir === 'asc' ? 1 : -1;
  const str = (a?: string, b?: string) => {
    if (!a && !b) return 0;
    if (!a) return 1; // empties last regardless of direction
    if (!b) return -1;
    return sign * coll.compare(a, b);
  };
  return profiles
    .map((p, i) => ({ p, i }))
    .sort((x, y) => {
      let c = 0;
      if (key === 'createdAt') c = sign * (x.p.createdAt - y.p.createdAt);
      else if (key === 'name') c = sign * coll.compare(x.p.name, y.p.name);
      else if (key === 'group') c = str(x.p.group, y.p.group);
      else c = str(x.p.status, y.p.status);
      return c || x.i - y.i;
    })
    .map((e) => e.p);
}

function mapIds<T extends OrganizedProfile>(profiles: T[], ids: Iterable<string>, fn: (p: T) => T): T[] {
  const set = new Set(ids);
  return profiles.map((p) => (set.has(p.id) ? fn(p) : p));
}

/** Bulk helpers are pure: they return a new array; touched profiles are copies, the rest are shared. */
export const bulkAddTags = <T extends OrganizedProfile>(profiles: T[], ids: Iterable<string>, tags: string[]): T[] =>
  mapIds(profiles, ids, (p) => ({ ...p, tags: normalizeTags([...p.tags, ...tags]) }));

export const bulkRemoveTags = <T extends OrganizedProfile>(profiles: T[], ids: Iterable<string>, tags: string[]): T[] => {
  const rm = new Set(tags.map((t) => lc(t.trim())));
  return mapIds(profiles, ids, (p) => ({ ...p, tags: p.tags.filter((t) => !rm.has(lc(t))) }));
};

export const bulkSetTags = <T extends OrganizedProfile>(profiles: T[], ids: Iterable<string>, tags: string[]): T[] =>
  mapIds(profiles, ids, (p) => ({ ...p, tags: normalizeTags(tags) }));

/** group = undefined/'' clears the group. */
export const bulkSetGroup = <T extends OrganizedProfile>(profiles: T[], ids: Iterable<string>, group?: string): T[] =>
  mapIds(profiles, ids, (p) => { const { group: _g, ...rest } = p; const g = group?.trim(); return (g ? { ...rest, group: g } : rest) as T; });

export const bulkSetStatus = <T extends OrganizedProfile>(profiles: T[], ids: Iterable<string>, status?: string): T[] =>
  mapIds(profiles, ids, (p) => { const { status: _s, ...rest } = p; const s = status?.trim(); return (s ? { ...rest, status: s } : rest) as T; });

export function listGroups(profiles: OrganizedProfile[]): { group: string | null; count: number }[] {
  const m = new Map<string | null, number>();
  for (const p of profiles) if (!p.deletedAt) m.set(p.group ?? null, (m.get(p.group ?? null) ?? 0) + 1);
  return [...m].map(([group, count]) => ({ group, count })).sort((a, b) => (a.group === null ? 1 : b.group === null ? -1 : a.group.localeCompare(b.group)));
}

export function listTags(profiles: OrganizedProfile[]): { tag: string; count: number }[] {
  const m = new Map<string, { tag: string; count: number }>();
  for (const p of profiles) {
    if (p.deletedAt) continue;
    for (const t of normalizeTags(p.tags)) {
      const e = m.get(lc(t)); if (e) e.count++; else m.set(lc(t), { tag: t, count: 1 });
    }
  }
  return [...m.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
