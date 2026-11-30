import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync, mkdtempSync, renameSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { AuditSink } from './audit.js';
import { extractZip, readZipEntries, safeEntryPath, ZipError } from './zip.js';

/**
 * Extension manager. By design it ONLY installs from a local .zip or a local unpacked directory:
 * no Chrome Web Store fetching, no re-hosted store, no auto-update (a new version is a new install
 * with a new id/hash, and a same-named extension with different content yields a warning).
 */

export type WarningSeverity = 'info' | 'warning' | 'danger';
export interface ExtensionWarning { code: string; severity: WarningSeverity; message: string }

export interface ExtensionMeta {
  id: string;
  name: string;
  version: string;
  manifestVersion: number;
  source: 'zip' | 'dir';
  /** SHA-256 of the original .zip file (zip installs only). Pinned. */
  archiveSha256?: string;
  /** SHA-256 over the sorted (path, file-hash) list of the unpacked tree. Pinned. */
  treeSha256: string;
  installedAt: number;
  permissions: string[];
  warnings: ExtensionWarning[];
}

export interface InstallResult { meta: ExtensionMeta; warnings: ExtensionWarning[]; replacedOrSimilar?: string }
export interface VerifyResult { ok: boolean; problems: string[] }

export class ExtensionError extends Error {
  constructor(readonly code: 'invalid_source' | 'invalid_manifest' | 'not_found' | 'tampered' | 'unsafe', msg: string) { super(msg); }
}

const MAX_TREE_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 5000;
/** installFromZip refuses archives larger than this (the whole file is read into memory). */
export const MAX_ZIP_BYTES = 64 * 1024 * 1024;

/**
 * Refuse anything but plain files/dirs: symlinks, NTFS junctions (reported as symlinks by lstat), sockets/devices,
 * and names containing ':' (NTFS alternate-data-stream syntax). Residual: pre-existing ADS on a plain file in a source
 * directory is not enumerable through readdir; zip installs reject ':' names so they cannot create ADS.
 */
function assertPlain(f: string, name: string, st: import('node:fs').Stats, dir: string): void {
  if (st.isSymbolicLink()) throw new ExtensionError('unsafe', `Symlink not allowed in extension: ${relative(dir, f)}`);
  if (name.includes(':')) throw new ExtensionError('unsafe', `Unsafe file name (alternate data stream?): ${relative(dir, f)}`);
  if (!st.isFile() && !st.isDirectory()) throw new ExtensionError('unsafe', `Special file not allowed in extension: ${relative(dir, f)}`);
}

export const WALLET_WARNING =
  'Extensions that touch crypto wallets or seed phrases are a theft risk: a malicious or compromised extension can drain funds. Only install extensions you have audited, and never keep wallet extensions in profiles used for untrusted browsing.';

const BROAD_HOSTS = new Set(['<all_urls>', '*://*/*', 'http://*/*', 'https://*/*', 'file:///*', '*://*/', 'http://*/', 'https://*/']);
const DANGEROUS: Record<string, string> = {
  nativeMessaging: 'can talk to native programs on this machine',
  debugger: 'can attach to and control any tab (read/modify all page data)',
  webRequestBlocking: 'can intercept and modify all network requests',
  webRequest: 'can observe all network requests',
  proxy: 'can reroute your traffic through another proxy',
  cookies: 'can read and write cookies for sites it has host access to',
  management: 'can inspect, disable or uninstall other extensions',
  history: 'can read your browsing history',
  privacy: 'can change browser privacy settings',
  clipboardRead: 'can read your clipboard',
  desktopCapture: 'can capture your screen',
  tabCapture: 'can capture tab contents',
  declarativeNetRequest: 'can block or redirect requests',
  downloads: 'can start and inspect downloads',
};
const WALLET_RE = /wallet|metamask|phantom|seed phrase|mnemonic|ledger|trezor|keplr|coinbase|crypto/i;

function isBroadHost(p: string): boolean {
  return BROAD_HOSTS.has(p) || /^(\*|https?|file):\/\/\*\/\*$/.test(p);
}

export function analyzeManifest(m: Record<string, any>): { permissions: string[]; warnings: ExtensionWarning[] } {
  const perms: string[] = [
    ...(Array.isArray(m.permissions) ? m.permissions : []),
    ...(Array.isArray(m.optional_permissions) ? m.optional_permissions : []),
    ...(Array.isArray(m.host_permissions) ? m.host_permissions : []),
  ].filter((x) => typeof x === 'string');
  const cs: string[] = Array.isArray(m.content_scripts)
    ? m.content_scripts.flatMap((c: any) => (Array.isArray(c?.matches) ? c.matches : [])).filter((x: unknown) => typeof x === 'string')
    : [];
  const warnings: ExtensionWarning[] = [];
  const seen = new Set<string>();
  for (const p of perms) {
    if (isBroadHost(p) && !seen.has('all_hosts')) {
      seen.add('all_hosts');
      warnings.push({ code: 'all_hosts', severity: 'danger', message: `Permission "${p}": can read and change data on every website you visit` });
    } else if (DANGEROUS[p] && !seen.has(p)) {
      seen.add(p);
      warnings.push({ code: `permission:${p}`, severity: p === 'nativeMessaging' || p === 'debugger' ? 'danger' : 'warning', message: `Permission "${p}": ${DANGEROUS[p]}` });
    }
  }
  if (cs.some(isBroadHost) && !seen.has('all_hosts')) {
    warnings.push({ code: 'content_script_all_hosts', severity: 'danger', message: 'Content scripts run on every website' });
  }
  const blob = [m.name, m.description, ...perms].filter((x) => typeof x === 'string').join(' ');
  if (WALLET_RE.test(blob)) warnings.push({ code: 'wallet_related', severity: 'danger', message: 'This extension appears to be wallet/crypto related. ' + WALLET_WARNING });
  warnings.push({ code: 'wallet_theft_risk', severity: 'info', message: WALLET_WARNING });
  return { permissions: perms, warnings };
}

function parseManifest(raw: Buffer): Record<string, any> {
  let j: any;
  try { j = JSON.parse(raw.toString('utf8').replace(/^﻿/, '')); } catch { throw new ExtensionError('invalid_manifest', 'manifest.json is not valid JSON'); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new ExtensionError('invalid_manifest', 'manifest.json must be an object');
  if (j.manifest_version !== 2 && j.manifest_version !== 3) throw new ExtensionError('invalid_manifest', 'manifest_version must be 2 or 3');
  if (typeof j.name !== 'string' || !j.name || typeof j.version !== 'string' || !j.version) throw new ExtensionError('invalid_manifest', 'manifest needs a name and version');
  return j;
}

/** Deterministic hash of a directory tree. Throws on symlinks / too many files / too large. */
export function hashTree(dir: string): string {
  const files: string[] = [];
  let bytes = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const f = join(d, name);
      const st = lstatSync(f);
      assertPlain(f, name, st, dir);
      if (st.isDirectory()) walk(f);
      else if (st.isFile()) { files.push(f); bytes += st.size; if (files.length > MAX_FILES || bytes > MAX_TREE_BYTES) throw new ExtensionError('unsafe', 'Extension is too large'); }
    }
  };
  walk(dir);
  const h = createHash('sha256');
  for (const f of files.map((x) => relative(dir, x).replace(/\\/g, '/')).sort()) {
    h.update(f + '\0' + createHash('sha256').update(readFileSync(join(dir, f))).digest('hex') + '\n');
  }
  return h.digest('hex');
}

const idFromHash = (hex: string) => [...hex.slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

function copyTree(src: string, dst: string) {
  let n = 0, bytes = 0;
  const walk = (s: string, d: string) => {
    mkdirSync(d, { recursive: true });
    for (const name of readdirSync(s)) {
      const sf = join(s, name), st = lstatSync(sf);
      assertPlain(sf, name, st, src);
      if (st.isDirectory()) walk(sf, join(d, name));
      else if (st.isFile()) {
        if (++n > MAX_FILES || (bytes += st.size) > MAX_TREE_BYTES) throw new ExtensionError('unsafe', 'Extension is too large');
        copyFileSync(sf, join(d, name));
      }
    }
  };
  walk(src, dst);
}

export class ExtensionManager {
  private readonly base: string;
  constructor(root: string, private readonly audit?: AuditSink) {
    this.base = join(root, 'extensions');
    mkdirSync(this.base, { recursive: true });
  }

  private idDir(id: string) {
    if (!/^[a-p]{32}$/.test(id)) throw new ExtensionError('not_found', 'Invalid extension id');
    return join(this.base, id);
  }
  /** Absolute path of the unpacked extension (what --load-extension gets). */
  packageDir(id: string) { return resolve(this.idDir(id), 'package'); }

  installFromZip(zipPath: string): InstallResult {
    if (!/\.zip$/i.test(zipPath)) throw new ExtensionError('invalid_source', 'Only local .zip files are accepted');
    if (!existsSync(zipPath) || !lstatSync(zipPath).isFile()) throw new ExtensionError('invalid_source', 'Zip file not found');
    if (lstatSync(zipPath).size > MAX_ZIP_BYTES) throw new ExtensionError('invalid_source', `Zip file is larger than ${MAX_ZIP_BYTES / 1024 / 1024} MB`);
    const buf = readFileSync(zipPath);
    const archiveSha256 = createHash('sha256').update(buf).digest('hex');
    const tmp = mkdtempSync(join(this.base, '.tmp-'));
    try {
      let prefix: string | undefined;
      try {
        const names = readZipEntries(buf).filter((e) => !e.isDir).map((e) => safeEntryPath(e.name));
        if (!names.includes('manifest.json')) {
          const tops = new Set(names.map((n) => n.split('/')[0]));
          if (tops.size === 1 && names.includes([...tops][0] + '/manifest.json')) prefix = [...tops][0] + '/';
          else throw new ExtensionError('invalid_manifest', 'manifest.json not found at the archive root');
        }
        extractZip(buf, join(tmp, 'package'), { stripPrefix: prefix });
      } catch (e) {
        if (e instanceof ZipError) throw new ExtensionError('unsafe', e.message);
        throw e;
      }
      return this.finish(tmp, 'zip', archiveSha256, buf);
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  installFromDir(dir: string): InstallResult {
    const d = resolve(dir);
    if (!existsSync(d) || !lstatSync(d).isDirectory()) throw new ExtensionError('invalid_source', 'Directory not found');
    const tmp = mkdtempSync(join(this.base, '.tmp-'));
    try {
      copyTree(d, join(tmp, 'package'));
      return this.finish(tmp, 'dir');
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
  }

  private finish(tmp: string, source: 'zip' | 'dir', archiveSha256?: string, archive?: Buffer): InstallResult {
    const pkg = join(tmp, 'package');
    const mf = join(pkg, 'manifest.json');
    if (!existsSync(mf)) throw new ExtensionError('invalid_manifest', 'manifest.json not found');
    const manifest = parseManifest(readFileSync(mf));
    const { permissions, warnings } = analyzeManifest(manifest);
    const treeSha256 = hashTree(pkg);
    const id = idFromHash(treeSha256);
    const similar = this.list().find((m) => m.name === manifest.name && m.id !== id);
    if (similar) warnings.unshift({ code: 'content_changed', severity: 'warning', message: `An extension named "${manifest.name}" is already installed (v${similar.version}) with different content; this is installed separately and nothing is auto-updated. Review before enabling.` });
    const meta: ExtensionMeta = { id, name: manifest.name, version: manifest.version, manifestVersion: manifest.manifest_version, source, archiveSha256, treeSha256, installedAt: Date.now(), permissions, warnings };
    if (archive) writeFileSync(join(tmp, 'source.zip'), archive);
    writeFileSync(join(tmp, 'meta.json'), JSON.stringify(meta, null, 2));
    const dest = this.idDir(id);
    if (existsSync(dest)) rmSync(tmp, { recursive: true, force: true }); // identical content already installed
    else renameSync(tmp, dest);
    this.audit?.record('extension.install', { extensionId: id, name: meta.name, version: meta.version, source, sha256: archiveSha256 ?? treeSha256, warnings: warnings.map((w) => w.code) });
    return { meta: this.get(id)!, warnings: warnings, replacedOrSimilar: similar?.id };
  }

  get(id: string): ExtensionMeta | undefined {
    const f = join(this.idDir(id), 'meta.json');
    if (!existsSync(f)) return undefined;
    try { return JSON.parse(readFileSync(f, 'utf8')) as ExtensionMeta; } catch { return undefined; }
  }

  list(): ExtensionMeta[] {
    return readdirSync(this.base).filter((n) => /^[a-p]{32}$/.test(n)).flatMap((n) => { const m = this.get(n); return m ? [m] : []; });
  }

  /** Re-hash the stored archive and unpacked tree against the pinned values. */
  verify(id: string): VerifyResult {
    const meta = this.get(id);
    if (!meta) return { ok: false, problems: ['not installed or metadata unreadable'] };
    const problems: string[] = [];
    try {
      if (hashTree(this.packageDir(id)) !== meta.treeSha256) problems.push('unpacked files differ from the pinned hash (modified, added or removed)');
    } catch (e) { problems.push(`cannot hash unpacked files: ${(e as Error).message}`); }
    if (meta.archiveSha256) {
      const z = join(this.idDir(id), 'source.zip');
      if (!existsSync(z)) problems.push('pinned source archive is missing');
      else if (createHash('sha256').update(readFileSync(z)).digest('hex') !== meta.archiveSha256) problems.push('source archive differs from the pinned SHA-256');
    }
    if (problems.length) this.audit?.record('extension.verify_failed', { extensionId: id, problems });
    return { ok: problems.length === 0, problems };
  }

  remove(id: string): boolean {
    const d = this.idDir(id);
    if (!existsSync(d)) return false;
    rmSync(d, { recursive: true, force: true });
    this.audit?.record('extension.remove', { extensionId: id });
    return true;
  }

  /** Verified absolute dirs for `--load-extension`. Throws ExtensionError('tampered'|'not_found'). */
  resolveForLaunch(ids: string[]): string[] {
    return ids.map((id) => {
      if (!this.get(id)) throw new ExtensionError('not_found', `Extension ${id} is not installed`);
      const v = this.verify(id);
      if (!v.ok) throw new ExtensionError('tampered', `Extension ${id} failed its integrity check: ${v.problems.join('; ')}`);
      return this.packageDir(id);
    });
  }
}

/** Minimal interface the Launcher needs (ExtensionManager satisfies it). */
export interface ExtensionResolver { resolveForLaunch(ids: string[]): string[] }
