import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Safe writer for Chromium's per-profile `<userDataDir>/Default/Preferences` file (JSON).
 *
 *   applyChromePrefs(userDataDir, { enable_do_not_track: true, 'intl.accept_languages': 'de-DE,de', 'some.pref': PREF_REMOVE })
 *
 * Contract (shared by every batch that needs in-browser preferences: DNT, accept-languages, profile name/theme, downloads, ...):
 *  - MERGE ONLY: just the dotted keys given in the patch are touched; every other key of the file is preserved byte-for-value.
 *  - ATOMIC: the new file is written next to the old one and renamed over it (never a half-written Preferences).
 *  - NEVER WHILE THE BROWSER RUNS: Chrome rewrites the whole file on exit and would drop our edit (or, worse, we could race its writer).
 *    On Windows Chrome holds `<userDataDir>/lockfile` open exclusively while it runs (verified live on Chrome 158 and fingerprint-chromium
 *    148: opening it for writing fails with EBUSY); on POSIX the `SingletonLock` symlink names the owning pid. `opts.isRunning` lets a caller
 *    inject its own knowledge (the Launcher knows which profiles it runs). A running browser makes this throw ChromePrefsError('browser_running').
 *  - MISSING file or Default/ directory: created. CORRUPT file (not JSON / not an object): moved aside to `Preferences.corrupt-<time>` and
 *    rebuilt from the patch alone (reported in `recoveredCorrupt`); the browser then recreates its defaults.
 *  - HASH-PROTECTED ("tracked") preferences are refused: Chrome stores a MAC for them (see TRACKED_PREF_PREFIXES) and RESETS a value whose
 *    MAC does not match on the next start, so writing them is a silent no-op. Pass `{ allowTracked: true }` only if you know better.
 *  Verified live: `enable_do_not_track` and `intl.accept_languages` written this way reach navigator.doNotTrack / navigator.languages /
 *  the DNT + Accept-Language request headers on stock Chrome 158 and fingerprint-chromium 148 (test/fp-live.test.ts).
 */

/** Marker for "delete this key". */
export const PREF_REMOVE = Symbol('abx.pref.remove');
export type PrefValue = string | number | boolean | null | PrefValue[] | { [k: string]: PrefValue } | typeof PREF_REMOVE;
export type PrefPatch = Record<string, PrefValue>;

export type ChromePrefsErrorCode = 'browser_running' | 'invalid_key' | 'tracked_pref' | 'conflict' | 'io';
export class ChromePrefsError extends Error {
  constructor(readonly code: ChromePrefsErrorCode, message: string) { super(message); this.name = 'ChromePrefsError'; }
}

/** Prefs Chrome protects with a MAC (pref_hash_calculator / tracked_preferences): writing them from outside is reset by the browser. */
export const TRACKED_PREF_PREFIXES = [
  'homepage', 'homepage_is_newtabpage', 'browser.show_home_button', 'session.restore_on_startup', 'session.startup_urls',
  'default_search_provider_data', 'search_provider_overrides', 'extensions.settings', 'extensions.ui', 'media.storage_id_salt',
  'google.services', 'safebrowsing.incidents_sent', 'protection', 'sync',
];

export interface ApplyPrefsOptions {
  /** Profile directory inside the user-data-dir (default "Default"). */
  profile?: string;
  /** Override the running check (e.g. the Launcher's own bookkeeping). Defaults to isBrowserRunning(userDataDir). */
  isRunning?: (userDataDir: string) => boolean;
  allowTracked?: boolean;
}
export interface ApplyPrefsResult { path: string; changed: boolean; created: boolean; recoveredCorrupt?: string }

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*$/;
const FORBIDDEN_SEG = new Set(['__proto__', 'constructor', 'prototype']);

function isTracked(key: string): boolean {
  return TRACKED_PREF_PREFIXES.some((p) => key === p || key.startsWith(p + '.'));
}

/** True while a browser owns `userDataDir` (see the module comment for how). Unknown/missing lock = not running. */
export function isBrowserRunning(userDataDir: string): boolean {
  if (process.platform === 'win32') {
    const lock = join(userDataDir, 'lockfile');
    if (!existsSync(lock)) return false;
    try { closeSync(openSync(lock, 'r+')); return false; }
    catch (e) { const c = (e as NodeJS.ErrnoException).code; return c === 'EBUSY' || c === 'EPERM' || c === 'EACCES'; }
  }
  const sl = join(userDataDir, 'SingletonLock');
  try {
    if (!lstatSync(sl).isSymbolicLink()) return true;
    const pid = Number(/-(\d+)$/.exec(readlinkSync(sl))?.[1]);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  } catch { return false; }
}

function isObj(v: unknown): v is Record<string, unknown> { return v !== null && typeof v === 'object' && !Array.isArray(v); }

function setPath(root: Record<string, unknown>, key: string, value: unknown): boolean {
  const segs = key.split('.');
  let cur = root;
  for (const s of segs.slice(0, -1)) {
    const next = cur[s];
    if (next === undefined) { const o: Record<string, unknown> = {}; cur[s] = o; cur = o; }
    else if (isObj(next)) cur = next;
    else throw new ChromePrefsError('conflict', `Preference "${key}": "${s}" is not a dictionary in the existing file`);
  }
  const leaf = segs[segs.length - 1]!;
  if (value === PREF_REMOVE) { if (!(leaf in cur)) return false; delete cur[leaf]; return true; }
  if (JSON.stringify(cur[leaf]) === JSON.stringify(value) && leaf in cur) return false;
  cur[leaf] = value;
  return true;
}

/** Read the profile's Preferences (undefined when absent/corrupt). */
export function readChromePrefs(userDataDir: string, profile = 'Default'): Record<string, unknown> | undefined {
  try { const v = JSON.parse(readFileSync(join(userDataDir, profile, 'Preferences'), 'utf8')) as unknown; return isObj(v) ? v : undefined; } catch { return undefined; }
}

export function applyChromePrefs(userDataDir: string, patch: PrefPatch, opts: ApplyPrefsOptions = {}): ApplyPrefsResult {
  const profile = opts.profile ?? 'Default';
  if (!/^[A-Za-z0-9 _-]{1,64}$/.test(profile)) throw new ChromePrefsError('invalid_key', 'invalid profile directory name');
  for (const k of Object.keys(patch)) {
    if (!KEY_RE.test(k) || k.split('.').some((s) => FORBIDDEN_SEG.has(s))) throw new ChromePrefsError('invalid_key', `invalid preference key "${k}"`);
    if (!opts.allowTracked && isTracked(k)) throw new ChromePrefsError('tracked_pref', `"${k}" is hash-protected by Chrome and would be reset on the next start`);
  }
  if ((opts.isRunning ?? isBrowserRunning)(userDataDir)) throw new ChromePrefsError('browser_running', 'The browser is running: preferences are only written while it is closed');

  const dir = join(userDataDir, profile);
  const file = join(dir, 'Preferences');
  let root: Record<string, unknown> = {};
  let created = false;
  let recoveredCorrupt: string | undefined;
  try {
    mkdirSync(dir, { recursive: true });
    if (existsSync(file)) {
      let parsed: unknown;
      try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { parsed = undefined; }
      if (isObj(parsed)) root = parsed;
      else {
        recoveredCorrupt = `${file}.corrupt-${Date.now()}`;
        renameSync(file, recoveredCorrupt);
        created = true;
      }
    } else created = true;

    let changed = false;
    for (const [k, v] of Object.entries(patch)) if (setPath(root, k, v)) changed = true;
    if (!changed && !created) return { path: file, changed: false, created: false };
    const tmp = `${file}.abx-${process.pid}-${Date.now()}.tmp`;
    try { writeFileSync(tmp, JSON.stringify(root), 'utf8'); renameSync(tmp, file); }
    catch (e) { try { unlinkSync(tmp); } catch { /* not created */ } throw e; }
    return { path: file, changed: true, created, ...(recoveredCorrupt ? { recoveredCorrupt } : {}) };
  } catch (e) {
    if (e instanceof ChromePrefsError) throw e;
    throw new ChromePrefsError('io', `Could not write ${file}: ${(e as Error).message}`);
  }
}

export interface PatchLocalStateOptions {
  isRunning?: (userDataDir: string) => boolean;
  /** Dotted path of a dictionary that must already exist (e.g. "profile.info_cache.Default"); otherwise nothing is written. */
  requireDict?: string;
}
export interface PatchLocalStateResult { path: string; changed: boolean; skipped?: 'missing' | 'corrupt' | 'no_entry' }

/**
 * Merge-only, atomic patch of `<userDataDir>/Local State` (Chrome's browser-wide JSON: profile info cache, os_crypt key, ...).
 * Same guarantees as applyChromePrefs (dotted keys, nothing else touched, tmp + rename, refuses while the browser runs) with ONE
 * difference: the file is NEVER created or rebuilt - it holds `os_crypt.encrypted_key` and the profile registry, so a missing, corrupt or
 * entry-less file is skipped (`skipped` says why) and Chrome keeps its own state. A fresh data dir needs no Local State write: Chrome
 * seeds its profile registry from Default/Preferences on first start (verified live, see engine/identityPrefs.ts).
 */
export function patchLocalState(userDataDir: string, patch: PrefPatch, opts: PatchLocalStateOptions = {}): PatchLocalStateResult {
  for (const k of Object.keys(patch)) {
    if (!KEY_RE.test(k) || k.split('.').some((s) => FORBIDDEN_SEG.has(s))) throw new ChromePrefsError('invalid_key', `invalid preference key "${k}"`);
  }
  if ((opts.isRunning ?? isBrowserRunning)(userDataDir)) throw new ChromePrefsError('browser_running', 'The browser is running: Local State is only written while it is closed');
  const file = join(userDataDir, 'Local State');
  if (!existsSync(file)) return { path: file, changed: false, skipped: 'missing' };
  let root: unknown;
  try { root = JSON.parse(readFileSync(file, 'utf8')); } catch { return { path: file, changed: false, skipped: 'corrupt' }; }
  if (!isObj(root)) return { path: file, changed: false, skipped: 'corrupt' };
  if (opts.requireDict) {
    let cur: unknown = root;
    for (const s of opts.requireDict.split('.')) cur = isObj(cur) ? cur[s] : undefined;
    if (!isObj(cur)) return { path: file, changed: false, skipped: 'no_entry' };
  }
  let changed = false;
  for (const [k, v] of Object.entries(patch)) if (setPath(root, k, v)) changed = true;
  if (!changed) return { path: file, changed: false };
  const tmp = `${file}.abx-${process.pid}-${Date.now()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(root), 'utf8'); renameSync(tmp, file); }
  catch (e) {
    try { unlinkSync(tmp); } catch { /* not created */ }
    throw new ChromePrefsError('io', `Could not write ${file}: ${(e as Error).message}`);
  }
  return { path: file, changed: true };
}
