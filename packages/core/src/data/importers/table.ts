import { clean, resolveColumns, short, tableGetter, type FieldDefs } from './common.js';
import type { ColumnReport, IgnoredField } from './types.js';

/** Collect the record array of a JSON document: [..], {data:[..]}, {data:{list|profiles|data:[..]}}, {list|profiles|data:[..]} or one object. */
export function jsonRecords(value: unknown): Record<string, unknown>[] {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const arr = (v: unknown): Record<string, unknown>[] | undefined => (Array.isArray(v) ? v.filter(isObj) : undefined);
  if (Array.isArray(value)) return arr(value) ?? [];
  if (!isObj(value)) return [];
  for (const k of ['data', 'list', 'profiles', 'items', 'browser_profiles']) {
    const v = value[k];
    const a = arr(v);
    if (a) return a;
    if (isObj(v)) for (const k2 of ['list', 'profiles', 'data', 'items']) { const b = arr(v[k2]); if (b) return b; }
  }
  return [value];
}

export interface TableContext {
  headers: string[];
  idx: Record<string, number>;
  report: ColumnReport[];
  get(cells: string[]): (field: string) => string;
  /** mapped / ignored source columns present in this row (names only, never values). */
  classify(cells: string[]): { mapped: string[]; ignored: IgnoredField[] };
}

export function tableContext(headers: string[], defs: FieldDefs, override?: Record<string, string>): TableContext {
  const { idx, report } = resolveColumns(headers, defs, override);
  const byIdx = new Map<number, { field: string; unused?: string }>();
  for (const [field, i] of Object.entries(idx)) byIdx.set(i, { field, ...(defs[field]?.unused ? { unused: defs[field]!.unused } : {}) });
  return {
    headers, idx, report,
    get: (cells) => tableGetter(idx, cells),
    classify(cells) {
      const mapped: string[] = [], ignored: IgnoredField[] = [];
      headers.forEach((h, i) => {
        if (!clean(cells[i] ?? '')) return;
        const m = byIdx.get(i);
        if (m && !m.unused) mapped.push(short(h, 60));
        else ignored.push({ field: short(h, 60), reason: m?.unused ?? 'column not used' });
      });
      return { mapped, ignored };
    },
  };
}

/** Values of an object found by any of the keys (first non-empty). */
export const pick = (o: Record<string, unknown> | undefined, ...keys: string[]): unknown => {
  if (!o) return undefined;
  for (const k of keys) { const v = o[k]; if (v !== undefined && v !== null && v !== '') return v; }
  return undefined;
};
export const asObj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
