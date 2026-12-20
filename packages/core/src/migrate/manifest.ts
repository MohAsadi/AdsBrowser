/** manifest.json of a move file (first entry of the archive). Holds NO personal data (no OS user name, no machine paths). */
import { MoveError } from './format.js';

export const MANIFEST_FORMAT = 'abx-move';
export interface ManifestProfile {
  id: string; name: string; trashed: boolean; vaulted: boolean;
  engineId?: string; engineVersion?: string;
  files: number; bytes: number;
  /** null = no secrets were exported for this profile */
  secrets: { cookies: number; passwords: number; skippedCookies: number; skippedPasswords: number } | null;
  accounts: number;
  warnings: string[];
}
export interface Manifest {
  format: typeof MANIFEST_FORMAT;
  formatVersion: 1;
  appVersion: string;
  createdAt: string;
  platform: { os: string; arch: string };
  options: { includeSecrets: boolean; includeTrash: boolean; includeState: boolean; includeAudit: boolean; allProfiles: boolean };
  counts: { profiles: number; trashed: number; accounts: number; templates: number; workflows: number; schedules: number; proxyLibrary: number; extensions: number; cookies: number; passwords: number };
  engines: Array<{ id: string; version?: string; kind?: string }>;
  profiles: ManifestProfile[];
  secrets: { included: boolean; cookies: boolean; passwords: boolean; warnings: string[] };
  /** true: data/ holds the store of the source (restore mode possible) */
  hasStore: boolean;
  warnings: string[];
}

const isStr = (v: unknown, max = 500): v is string => typeof v === 'string' && v.length <= max;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export function parseManifest(buf: Buffer): Manifest {
  const bad = (): never => { throw new MoveError('bad-format', 'The move file has an invalid manifest.'); };
  let m: any;
  try { m = JSON.parse(buf.toString('utf8')); } catch { return bad(); }
  if (!m || m.format !== MANIFEST_FORMAT || m.formatVersion !== 1 || !isStr(m.appVersion, 64) || !isStr(m.createdAt, 64)) bad();
  if (!m.options || !m.counts || !Array.isArray(m.profiles) || m.profiles.length > 5000 || !m.secrets) bad();
  const seen = new Set<string>();
  for (const p of m.profiles) {
    if (!p || !isStr(p.id, 100) || !/^[A-Za-z0-9_-]{1,64}$/.test(p.id) || !isStr(p.name, 300) || seen.has(p.id) || !isNum(p.files) || !isNum(p.bytes)) bad();
    seen.add(p.id);
    p.warnings = Array.isArray(p.warnings) ? p.warnings.filter((w: unknown) => isStr(w, 400)).slice(0, 50) : [];
    p.trashed = p.trashed === true; p.vaulted = p.vaulted === true;
  }
  m.warnings = Array.isArray(m.warnings) ? m.warnings.filter((w: unknown) => isStr(w, 400)).slice(0, 100) : [];
  m.engines = Array.isArray(m.engines) ? m.engines.filter((e: any) => e && isStr(e.id, 100)).slice(0, 50) : [];
  m.secrets.warnings = Array.isArray(m.secrets.warnings) ? m.secrets.warnings.filter((w: unknown) => isStr(w, 400)).slice(0, 100) : [];
  m.hasStore = m.hasStore === true;
  return m as Manifest;
}

/** Summary shown by inspect (no secrets values, just names/counts/flags). */
export function summarize(m: Manifest) {
  return {
    formatVersion: m.formatVersion, appVersion: m.appVersion, createdAt: m.createdAt, platform: m.platform,
    options: m.options, counts: m.counts, engines: m.engines, hasStore: m.hasStore,
    secrets: m.secrets, warnings: m.warnings,
    profiles: m.profiles.map((p) => ({ id: p.id, name: p.name, trashed: p.trashed, vaulted: p.vaulted, files: p.files, bytes: p.bytes, accounts: p.accounts, secrets: p.secrets, engineId: p.engineId, warnings: p.warnings })),
    totalBytes: m.profiles.reduce((a, p) => a + p.bytes, 0),
  };
}
