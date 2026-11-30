import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EVIDENCE, ENGINE_PATH, PROXY, ONLINE } from './env.js';

export type Status = 'pass' | 'fail' | 'skipped';
export interface Rec { criterion: string; name: string; status: Status; reason: string; details?: unknown; ms?: number; at: string }

const recs: Rec[] = [];
const RUN_AT = new Date().toISOString();

export function record(r: Omit<Rec, 'at'>): void {
  const i = recs.findIndex((x) => x.criterion === r.criterion && x.name === r.name);
  const full = { ...r, at: new Date().toISOString() };
  if (i >= 0) recs[i] = full; else recs.push(full);
}

/** Write a JSON (object) or binary (Buffer/string) evidence file under tests/evidence/<criterion>/<file>. Returns the path. */
export function evidence(criterion: string, file: string, data: unknown): string {
  const p = join(EVIDENCE, criterion, file);
  mkdirSync(dirname(p), { recursive: true });
  if (Buffer.isBuffer(data) || typeof data === 'string') writeFileSync(p, data);
  else writeFileSync(p, JSON.stringify(data, null, 2));
  return p;
}
export function evidencePath(criterion: string, file: string): string {
  const p = join(EVIDENCE, criterion, file);
  mkdirSync(dirname(p), { recursive: true });
  return p;
}

/** Merge this run into tests/evidence/report.json (records of other runs for other tests are kept) and print a table. */
export function finalizeReport(env: Record<string, unknown>): void {
  mkdirSync(EVIDENCE, { recursive: true });
  const file = join(EVIDENCE, 'report.json');
  let prev: { results?: Rec[] } = {};
  try { if (existsSync(file)) prev = JSON.parse(readFileSync(file, 'utf8')); } catch { /* corrupt: start fresh */ }
  const merged: Rec[] = [...(prev.results ?? [])];
  for (const r of recs) {
    const i = merged.findIndex((x) => x.criterion === r.criterion && x.name === r.name);
    if (i >= 0) merged[i] = r; else merged.push(r);
  }
  const summary = {
    generatedAt: RUN_AT,
    environment: { engine: ENGINE_PATH ? 'ABX_ENGINE_PATH set' : 'none (stock)', proxy: PROXY ? 'configured (not recorded)' : 'none', online: ONLINE, node: process.version, platform: process.platform, ...env },
    thisRun: { pass: recs.filter((r) => r.status === 'pass').length, fail: recs.filter((r) => r.status === 'fail').length, skipped: recs.filter((r) => r.status === 'skipped').length },
    results: merged,
  };
  writeFileSync(file, JSON.stringify(summary, null, 2));

  const rows = [...recs].sort((a, b) => a.criterion.localeCompare(b.criterion));
  const w = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '~' : s.padEnd(n));
  const lines = ['', '==== ABX acceptance summary (this run; skipped != passed) ====',
    `${w('criterion', 26)} ${w('test', 52)} ${w('status', 8)} reason`];
  for (const r of rows) lines.push(`${w(r.criterion, 26)} ${w(r.name, 52)} ${w(r.status.toUpperCase(), 8)} ${r.reason.replace(/\s+/g, ' ').slice(0, 110)}`);
  lines.push(`pass=${summary.thisRun.pass} fail=${summary.thisRun.fail} skipped=${summary.thisRun.skipped}   report: ${file}`, '');
  console.log(lines.join('\n'));
}
