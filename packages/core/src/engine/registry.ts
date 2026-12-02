import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineAdapter } from './adapter.js';
import { describeFingerprintCapabilities } from './capabilities.js';
import { FingerprintChromiumAdapter, engineVersionFromPath } from './fingerprintChromium.js';
import { StockChromiumAdapter } from './stockChromium.js';
import { EnginePinner } from '../launcher/enginePin.js';
import { EngineInstaller, type InstallerOptions } from './installer.js';

/**
 * ENGINE REGISTRY (Batch 5). Discovers every browser engine this machine can run for ABX, WITHOUT executing any of them
 * (versions come from the install layout, integrity from a SHA-256 of the executable compared with the install lock):
 *   - fingerprint-chromium builds: `<enginesDir>/fingerprint-chromium-<version>/**\/chrome.exe` for every engines dir (the app data dir
 *     `<dataDir>/engines` where the in-app installer writes, ABX_ENGINES_DIR, the repo's `engines/`, `<cwd>/engines`)
 *   - ABX_ENGINE_PATH (the binary the backend was configured with), de-duplicated against the discovered builds by path
 *   - installed stock Chrome / Edge
 * Each entry gets its own adapter + EnginePinner so profiles on different engines run side by side.
 */

export type EngineKind = 'fingerprint-chromium' | 'stock-chrome' | 'stock-edge';
export type HashStatus = 'verified' | 'mismatch' | 'no-lock' | 'not-applicable' | 'unreadable' | 'not-computed';

export interface KnownIssue {
  id: string;
  title: string;
  severity: 'high' | 'medium' | 'info';
  detail: string;
  /** Exact engine versions this issue is known for. */
  versions: string[];
  kinds: EngineKind[];
  /** `--disable-spoofing` items the app turns on automatically for the affected build (unless ABX_ENGINE_KNOWN_ISSUES=0). */
  autoDisableSpoofing?: string[];
  workaround: string;
}

/** Verified live (scripts/engine-canvas-repro.mjs, 2026-11-30). 148.0.7778.215 does not have it. */
export const KNOWN_ISSUES: readonly KnownIssue[] = Object.freeze([
  {
    id: 'fc-150-canvas-hang',
    title: 'Pages freeze on canvas text readback',
    severity: 'high',
    detail: 'fingerprint-chromium 150.0.7871.186 freezes a page forever on canvas fillText + toDataURL/getImageData whenever --fingerprint is set, which hangs any site that draws canvas text.',
    versions: ['150.0.7871.186'],
    kinds: ['fingerprint-chromium'],
    autoDisableSpoofing: ['canvas'],
    workaround: 'Canvas spoofing is switched OFF automatically for this build (the real canvas fingerprint is exposed). Prefer 148.0.7778.215. ABX_ENGINE_KNOWN_ISSUES=0 forces spoofing back on (pages may hang).',
  },
] as KnownIssue[]);

export function knownIssuesFor(kind: EngineKind, version: string): KnownIssue[] {
  return KNOWN_ISSUES.filter((k) => k.kinds.includes(kind) && k.versions.includes(version));
}

export interface EngineLock {
  engine?: string; tag?: string; asset?: string; zipSha256?: string; zipSize?: number;
  chromeExe?: string; chromeExeSha256: string; version?: string; installedAt?: string; pinned?: boolean; source?: unknown;
}

export interface EngineEntry {
  /** Stable registry id: `fc-<version>`, `stock-chrome`, `stock-edge`, `custom-<hash>`. */
  id: string;
  kind: EngineKind;
  /** Adapter id the launcher uses (`fingerprint-chromium` | `stock-chromium`); this is also what profile engine pins record. */
  adapterId: string;
  label: string;
  version: string;
  chromeMajor: number | null;
  path: string;
  /** Where it came from. `installed` = under an engines dir (removable by the app), `env` = ABX_ENGINE_PATH only, `system` = stock browser. */
  source: 'installed' | 'env' | 'system';
  /** Install directory the app may delete (only builds under an engines dir). */
  removable: boolean;
  sha256: string | null;
  hashStatus: HashStatus;
  lock: { file: string; tag?: string; asset?: string; installedAt?: string; zipSha256?: string; chromeExeSha256: string; source?: unknown } | null;
  /** True when the build was installed from a vetted release of the pinned table (lock.pinned). */
  pinned: boolean;
  knownIssues: KnownIssue[];
  /** Spoofing items turned off automatically because of a known issue. */
  autoDisabled: string[];
  capabilities: CapabilitySummary;
  isDefault: boolean;
  /** The default chosen in the UI/config that will apply at the next backend start (null = same as the effective default). */
  pendingDefault: boolean;
  installedAt?: string;
}

export interface CapabilitySummary {
  kind: 'patched' | 'stock' | 'generic';
  /** Number of fingerprint parameters per mechanism. */
  counts: Record<string, number>;
  /** Parameters the engine does NOT apply (the real value shows through). */
  notApplied: string[];
  mobileEmulation: 'cdp';
}

const sha256File = (p: string): Promise<string> => new Promise((res, rej) => {
  const h = createHash('sha256'); const s = createReadStream(p);
  s.on('data', (c) => h.update(c)); s.once('error', rej); s.once('end', () => res(h.digest('hex')));
});
const norm = (p: string) => resolve(p).toLowerCase();
const HEX64 = /^[0-9a-f]{64}$/;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function versionDirOf(binary: string): string | undefined {
  try {
    const vs = readdirSync(dirname(binary)).filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n));
    vs.sort((a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return 0; });
    return vs.at(-1);
  } catch { return undefined; }
}

function readLock(file: string): EngineLock | null {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as EngineLock;
    return j && typeof j.chromeExeSha256 === 'string' && HEX64.test(j.chromeExeSha256) ? j : null;
  } catch { return null; }
}

/** Shallowest chrome.exe under `dir` (depth <= 2), or null. */
function findChromeExe(dir: string): string | null {
  const direct = join(dir, 'chrome.exe');
  if (existsSync(direct)) return direct;
  try {
    for (const n of readdirSync(dir)) {
      const sub = join(dir, n);
      try { if (!lstatSync(sub).isDirectory()) continue; } catch { continue; }
      const c = join(sub, 'chrome.exe');
      if (existsSync(c)) return c;
    }
  } catch { /* unreadable */ }
  return null;
}

/** Installed branded Chrome / Edge (same roots as findStockBrowser, but both are reported). */
export function findStockBrowsers(env: NodeJS.ProcessEnv = process.env): { chrome?: string; edge?: string } {
  const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(Boolean) as string[];
  const out: { chrome?: string; edge?: string } = {};
  for (const r of roots) {
    const c = `${r}\\Google\\Chrome\\Application\\chrome.exe`; if (!out.chrome && existsSync(c)) out.chrome = c;
    const e = `${r}\\Microsoft\\Edge\\Application\\msedge.exe`; if (!out.edge && existsSync(e)) out.edge = e;
  }
  return out;
}

export interface EngineManagerOptions {
  dataDir: string;
  /** Directories scanned for `fingerprint-chromium-*` builds. Default: [installDir, repo engines/, <cwd>/engines]. */
  enginesDirs?: string[];
  /** Where the in-app installer writes (default ABX_ENGINES_DIR or <dataDir>/engines). */
  installDir?: string;
  env?: NodeJS.ProcessEnv;
  /** false (tests): do not report the machine's installed Chrome/Edge. */
  includeStock?: boolean;
  /** Installer options (tests point it at a local fake release server; production uses GitHub). */
  installer?: Omit<InstallerOptions, 'installDir'>;
}

export interface ResolvedEngine { entry: EngineEntry; adapter: EngineAdapter; pinner: EnginePinner }

interface Config { defaultEngine?: string; updatedAt?: string }

export class EngineManager {
  readonly dataDir: string;
  readonly installDir: string;
  readonly enginesDirs: string[];
  readonly installer: EngineInstaller;
  private readonly env: NodeJS.ProcessEnv;
  private readonly includeStock: boolean;
  private readonly adapters = new Map<string, EngineAdapter>();
  private readonly pinners = new WeakMap<EngineAdapter, EnginePinner>();
  /** Effective default (set by startup()). */
  private defaultEntryId: string | undefined;
  private defaultBinary: string | undefined;
  private defaultAdapterId: string | undefined;

  constructor(o: EngineManagerOptions) {
    this.dataDir = resolve(o.dataDir);
    this.env = o.env ?? process.env;
    this.includeStock = o.includeStock !== false;
    this.installDir = resolve(o.installDir ?? this.env.ABX_ENGINES_DIR ?? join(this.dataDir, 'engines'));
    const repoEngines = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'engines');
    const dirs = o.enginesDirs ?? [this.installDir, ...(this.env.ABX_ENGINES_DIR ? [resolve(this.env.ABX_ENGINES_DIR)] : []), repoEngines, resolve('engines')];
    this.enginesDirs = [...new Map(dirs.map((d) => [norm(d), resolve(d)])).values()];
    this.installer = new EngineInstaller({ ...(o.installer ?? {}), installDir: this.installDir });
  }

  get defaultId(): string | undefined { return this.defaultEntryId; }

  // ---- config (default engine chosen in the UI; applied at the next backend start) ----------------------------------------
  private get configFile() { return join(this.dataDir, 'engine-config.json'); }
  readConfig(): Config {
    try { const j = JSON.parse(readFileSync(this.configFile, 'utf8')) as Config; return j && typeof j === 'object' ? j : {}; } catch { return {}; }
  }
  /** Persist the default engine id (null clears it: back to ABX_ENGINE / ABX_ENGINE_PATH). Takes effect at the next backend start. */
  setDefault(id: string | null): void {
    const cur = this.readConfig();
    const next: Config = { ...cur, updatedAt: new Date().toISOString() };
    if (id) next.defaultEngine = id; else delete next.defaultEngine;
    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.configFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    renameSync(tmp, this.configFile);
  }

  // ---- discovery ---------------------------------------------------------------------------------------------------------
  private lockFor(dir: string, exe: string): { lock: EngineLock; file: string } | null {
    const own = join(dir, 'engine-lock.json');
    const a = readLock(own);
    if (a) return { lock: a, file: own };
    // The setup script writes ONE lock in the engines root; it belongs to the build whose chromeExe it names.
    const rootFile = join(dirname(dir), 'engine-lock.json');
    const b = readLock(rootFile);
    if (b?.chromeExe && norm(join(dirname(dir), b.chromeExe)) === norm(exe)) return { lock: b, file: rootFile };
    return null;
  }

  private summarize(adapter: EngineAdapter): CapabilitySummary {
    const c = describeFingerprintCapabilities(adapter);
    const counts: Record<string, number> = {};
    const notApplied: string[] = [];
    for (const [k, v] of Object.entries(c.params)) { counts[v.applied] = (counts[v.applied] ?? 0) + 1; if (v.applied === 'not-applied') notApplied.push(k); }
    return { kind: c.kind, counts, notApplied, mobileEmulation: 'cdp' };
  }

  private knownIssueSpoof(kind: EngineKind, version: string): string[] {
    if (this.env.ABX_ENGINE_KNOWN_ISSUES === '0') return [];
    return [...new Set(knownIssuesFor(kind, version).flatMap((k) => k.autoDisableSpoofing ?? []))];
  }

  /** Builds the (cached) adapter for an entry, with the per-build known-issue workarounds applied. */
  adapterFor(e: EngineEntry, extraDisable: string[] = []): EngineAdapter {
    const key = `${e.id}|${norm(e.path)}|${extraDisable.join(',')}`;
    let a = this.adapters.get(key);
    if (!a) {
      a = e.kind === 'fingerprint-chromium'
        ? new FingerprintChromiumAdapter(e.path, { disableSpoofing: [...new Set([...e.autoDisabled, ...extraDisable])] })
        : new StockChromiumAdapter(e.path);
      this.adapters.set(key, a);
    }
    return a;
  }
  pinnerFor(e: EngineEntry, adapter = this.adapterFor(e)): EnginePinner {
    let p = this.pinners.get(adapter);
    if (!p) { p = new EnginePinner(adapter); this.pinners.set(adapter, p); }
    return p;
  }

  private async base(): Promise<Array<Omit<EngineEntry, 'sha256' | 'hashStatus' | 'isDefault' | 'pendingDefault'>>> {
    const out: Array<Omit<EngineEntry, 'sha256' | 'hashStatus' | 'isDefault' | 'pendingDefault'>> = [];
    const usedIds = new Set<string>();
    const uniq = (id: string) => { let n = id, i = 2; while (usedIds.has(n)) n = `${id}-${i++}`; usedIds.add(n); return n; };
    const mk = (id: string, kind: EngineKind, label: string, path: string, source: EngineEntry['source'], removable: boolean, version: string, lock: { lock: EngineLock; file: string } | null): void => {
      const adapterId = kind === 'fingerprint-chromium' ? 'fingerprint-chromium' : 'stock-chromium';
      const issues = knownIssuesFor(kind, version);
      const major = Number(version.split('.')[0]);
      const probe = { id: adapterId, capabilities: kind === 'fingerprint-chromium' ? { cdpEmulation: 'partial' as const } : { cdpEmulation: true } };
      out.push({
        id: uniq(id), kind, adapterId, label, version, chromeMajor: Number.isInteger(major) && major > 0 ? major : null, path, source, removable,
        lock: lock ? { file: lock.file, tag: lock.lock.tag, asset: lock.lock.asset, installedAt: lock.lock.installedAt, zipSha256: lock.lock.zipSha256, chromeExeSha256: lock.lock.chromeExeSha256, source: lock.lock.source } : null,
        pinned: lock?.lock.pinned === true, knownIssues: issues, autoDisabled: this.knownIssueSpoof(kind, version),
        capabilities: this.summarize(probe as EngineAdapter), ...(lock?.lock.installedAt ? { installedAt: lock.lock.installedAt } : {}),
      });
    };
    // 1) installed fingerprint-chromium builds
    for (const root of this.enginesDirs) {
      let names: string[] = [];
      try { names = readdirSync(root).filter((n) => /^fingerprint-chromium-[\w.-]+$/.test(n)).sort(); } catch { continue; }
      for (const n of names) {
        const dir = join(root, n);
        try { const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink()) continue; } catch { continue; }
        const exe = findChromeExe(dir);
        if (!exe) continue;
        if (out.some((x) => norm(x.path) === norm(exe))) continue; // same build seen through two dirs
        const version = engineVersionFromPath(exe) ?? n.slice('fingerprint-chromium-'.length);
        mk(`fc-${version}`, 'fingerprint-chromium', `fingerprint-chromium ${version}`, exe, 'installed', true, version, this.lockFor(dir, exe));
      }
    }
    // 2) ABX_ENGINE_PATH when it is not one of the above (or when it is used by the stock adapter)
    const envPath = this.env.ABX_ENGINE_PATH;
    if (envPath && existsSync(envPath)) {
      const stockMode = this.env.ABX_ENGINE === 'stock';
      const kind: EngineKind = stockMode ? (/msedge/i.test(basename(envPath)) ? 'stock-edge' : 'stock-chrome') : 'fingerprint-chromium';
      const dup = out.find((x) => norm(x.path) === norm(envPath) && x.kind === kind);
      if (!dup) {
        const version = engineVersionFromPath(envPath) ?? versionDirOf(envPath) ?? 'unknown';
        const h = createHash('sha1').update(norm(envPath)).digest('hex').slice(0, 8);
        mk(`custom-${h}`, kind, `${stockMode ? 'Stock adapter on' : 'Custom'} ${basename(dirname(envPath))}/${basename(envPath)} (ABX_ENGINE_PATH)`, envPath, 'env', false, version, null);
      }
    }
    // 3) stock browsers
    if (this.includeStock) {
      const s = findStockBrowsers(); // machine locations (the injected env only carries ABX_* settings)
      if (s.chrome && !out.some((x) => x.id === 'stock-chrome')) mk('stock-chrome', 'stock-chrome', 'Google Chrome (installed)', s.chrome, 'system', false, versionDirOf(s.chrome) ?? 'unknown', null);
      if (s.edge && !out.some((x) => x.id === 'stock-edge')) mk('stock-edge', 'stock-edge', 'Microsoft Edge (installed)', s.edge, 'system', false, versionDirOf(s.edge) ?? 'unknown', null);
    }
    return out;
  }

  /** Installed engines. Never executes any binary. Hashes are cached by path+mtime+size, so repeated calls are cheap. */
  async list(o: { hash?: boolean } = {}): Promise<EngineEntry[]> {
    const base = await this.base();
    const cfg = this.readConfig().defaultEngine;
    const out: EngineEntry[] = [];
    for (const b of base) {
      let sha256: string | null = null; let hashStatus: HashStatus = 'not-computed';
      if (o.hash !== false) {
        try { sha256 = await this.hashOf(b.path); } catch { hashStatus = 'unreadable'; }
        if (sha256) hashStatus = b.kind !== 'fingerprint-chromium' ? 'not-applicable' : !b.lock ? 'no-lock' : sha256 === b.lock.chromeExeSha256 ? 'verified' : 'mismatch';
      } else if (b.kind !== 'fingerprint-chromium') hashStatus = 'not-applicable';
      const isDefault = this.defaultEntryId !== undefined ? b.id === this.defaultEntryId : (this.defaultBinary !== undefined && norm(b.path) === norm(this.defaultBinary) && b.adapterId === this.defaultAdapterId);
      out.push({ ...b, sha256, hashStatus, isDefault, pendingDefault: !!cfg && cfg === b.id && !isDefault });
    }
    return out;
  }

  private hashCache = new Map<string, { m: number; s: number; h: string }>();
  private async hashOf(path: string): Promise<string> {
    const { statSync } = await import('node:fs');
    const st = statSync(path);
    const c = this.hashCache.get(path);
    if (c && c.m === st.mtimeMs && c.s === st.size) return c.h;
    const h = await sha256File(path);
    this.hashCache.set(path, { m: st.mtimeMs, s: st.size, h });
    return h;
  }

  async get(id: string, o: { hash?: boolean } = {}): Promise<EngineEntry | undefined> {
    return (await this.list(o)).find((e) => e.id === id);
  }

  /** Adapter + pinner for a registry id, or undefined when that engine is not installed. */
  async resolve(id: string): Promise<ResolvedEngine | undefined> {
    const e = await this.get(id, { hash: false });
    if (!e) return undefined;
    const adapter = this.adapterFor(e);
    return { entry: e, adapter, pinner: this.pinnerFor(e, adapter) };
  }

  /**
   * Startup selection (main.ts). Order: the default chosen in the UI (engine-config.json, if that engine still exists), else the
   * legacy env behaviour: ABX_ENGINE=stock -> the stock adapter (on ABX_ENGINE_PATH when given), otherwise fingerprint-chromium on
   * ABX_ENGINE_PATH. The adapter is returned even when the binary is missing (profiles can then be managed but not started).
   */
  async startup(o: { disableSpoofing?: string[] } = {}): Promise<{ adapter: EngineAdapter; entry: EngineEntry | undefined; source: 'config' | 'env'; stock: boolean; autoDisabled: string[] }> {
    const diag = o.disableSpoofing ?? [];
    const cfg = this.readConfig().defaultEngine;
    const list = await this.list({ hash: false });
    let entry = cfg ? list.find((e) => e.id === cfg) : undefined;
    let source: 'config' | 'env' = entry ? 'config' : 'env';
    let adapter: EngineAdapter;
    if (entry) adapter = this.adapterFor(entry, diag);
    else {
      const envPath = this.env.ABX_ENGINE_PATH ?? '';
      const stock = (this.env.ABX_ENGINE ?? (envPath ? 'fingerprint-chromium' : 'stock')) === 'stock';
      if (stock) {
        adapter = new StockChromiumAdapter(envPath || undefined);
        entry = envPath ? list.find((e) => norm(e.path) === norm(envPath) && e.adapterId === 'stock-chromium') : list.find((e) => e.id === 'stock-chrome') ?? list.find((e) => e.id === 'stock-edge');
      } else {
        entry = list.find((e) => norm(e.path) === norm(envPath) && e.adapterId === 'fingerprint-chromium');
        const version = entry?.version ?? (envPath ? engineVersionFromPath(envPath) : undefined) ?? 'unknown';
        const auto = this.knownIssueSpoof('fingerprint-chromium', version).filter((x) => !diag.includes(x));
        adapter = new FingerprintChromiumAdapter(envPath, { disableSpoofing: [...diag, ...auto] });
      }
      source = 'env';
    }
    this.defaultEntryId = entry?.id;
    const bin = await adapter.locate();
    this.defaultBinary = bin ?? undefined;
    this.defaultAdapterId = adapter.id;
    const stock = adapter.id === 'stock-chromium';
    const autoDisabled = entry && entry.kind === 'fingerprint-chromium' ? this.knownIssueSpoof(entry.kind, entry.version) : [];
    return { adapter, entry, source, stock, autoDisabled };
  }

  // ---- verify / remove ---------------------------------------------------------------------------------------------------
  /** Re-hash the executable (bypassing every cache) and compare it with the install lock. Never executes it. */
  async verify(id: string): Promise<{ id: string; status: HashStatus; sha256: string | null; expected: string | null; lockFile: string | null; file: string; at: string; note: string } | undefined> {
    const e = await this.get(id, { hash: false });
    if (!e) return undefined;
    let sha256: string | null = null; let status: HashStatus;
    try { sha256 = await sha256File(e.path); this.hashCache.delete(e.path); } catch { status = 'unreadable'; return { id, status, sha256: null, expected: e.lock?.chromeExeSha256 ?? null, lockFile: e.lock?.file ?? null, file: basename(e.path), at: new Date().toISOString(), note: 'The executable could not be read.' }; }
    const expected = e.lock?.chromeExeSha256 ?? null;
    let note: string;
    if (e.kind !== 'fingerprint-chromium') { status = 'not-applicable'; note = 'Branded Chrome/Edge is updated by its vendor; there is no install lock to compare with. The hash is shown for reference.'; }
    else if (!expected) { status = 'no-lock'; note = 'No install lock exists for this build, so it cannot be verified: the hash is shown for reference only. Install it from the Engines dialog (or run scripts/setup-engine.mjs) to get a lock.'; }
    else if (sha256 === expected) { status = 'verified'; note = 'The executable matches the SHA-256 recorded when it was installed. (The lock is a local file: this detects a changed executable, not a tampered lock.)'; }
    else { status = 'mismatch'; note = 'The executable differs from the SHA-256 recorded at install time. Do not launch profiles with it until you know why.'; }
    return { id, status, sha256, expected, lockFile: e.lock?.file ?? null, file: basename(e.path), at: new Date().toISOString(), note };
  }

  /** Delete an installed build's folder. Only a direct child `fingerprint-chromium-*` of an engines dir, not a link, realpath-checked. */
  async remove(id: string): Promise<{ removed: string }> {
    const e = await this.get(id, { hash: false });
    if (!e) throw new EngineError(404, 'No such engine');
    if (!e.removable) throw new EngineError(400, 'Only engines installed under an engines folder can be removed (not stock Chrome/Edge or ABX_ENGINE_PATH)');
    const root = this.enginesDirs.find((r) => norm(e.path).startsWith(norm(r) + sep.toLowerCase()));
    if (!root) throw new EngineError(400, 'Engine is not inside a known engines folder');
    const rel = e.path.slice(resolve(root).length + 1).split(/[\\/]/)[0]!;
    if (!/^fingerprint-chromium-[\w.-]+$/.test(rel)) throw new EngineError(400, 'Unexpected install folder name');
    const dir = join(resolve(root), rel);
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new EngineError(400, 'Install folder is not a plain directory');
    const realRoot = realpathSync(root), realDir = realpathSync(dir);
    if (dirname(realDir).toLowerCase() !== realRoot.toLowerCase()) throw new EngineError(400, 'Install folder resolves outside the engines folder');
    for (let i = 0; ; i++) {
      try { rmSync(dir, { recursive: true, force: true }); break; }
      catch (err) { if (i >= 11) throw new EngineError(500, `Could not delete the folder (a file may be in use): ${(err as Error).message}`); await sleep(500); }
    }
    this.adapters.clear();
    return { removed: rel };
  }
}

export class EngineError extends Error { constructor(readonly status: number, msg: string, readonly extra?: Record<string, unknown>) { super(msg); } }
