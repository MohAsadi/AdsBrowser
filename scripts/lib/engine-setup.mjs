// Pure, unit-testable helpers for scripts/setup-engine.mjs. No network, no process execution here.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';

export const REPO = 'adryfish/fingerprint-chromium';
export const DEFAULT_API_BASE = 'https://api.github.com';
export const ASSET_RE = /^ungoogled-chromium_[0-9][\w.-]*_windows_x64\.zip$/;
export const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024;
export const MAX_TREE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_TREE_FILES = 20000;
export const MAX_REDIRECTS = 5;

/** Pinned (vetted) releases. For these the API size and digest MUST equal the table or setup aborts. */
export const PINNED_RELEASES = {
  '150.0.7871.186': {
    published: '2026-10-02',
    asset: 'ungoogled-chromium_150.0.7871.186-1.1_windows_x64.zip',
    size: 193743241,
    sha256: '4d549c326e51ebbabf562fd365eb5380d9d4a81200da2c60f075c688d9a77e03',
  },
  // Older releases: pinned from the live GitHub release metadata (digests re-checked via --dry-run on 2026-11-30).
  '148.0.7778.215': {
    published: '2026-06-21',
    asset: 'ungoogled-chromium_148.0.7778.215-1.1_windows_x64.zip',
    size: 189767686,
    sha256: '9ef3f471b7a6641b4224532522b29141ce3746e27d55788d88e2fd951f362579',
  },
  '144.0.7559.132': {
    published: '2026-02-27',
    asset: 'ungoogled-chromium_144.0.7559.132-1.1_windows_x64.zip',
    size: 176796270,
    sha256: 'ab409667ca7ec3d67a060f1ffea8bd3a450b71ed54d17b361024986e7edd0996',
  },
};
export const DEFAULT_TAG = '148.0.7778.215'; // 150.0.7871.186 hangs pages on canvas text readback with --fingerprint (see README)

export class SetupError extends Error {}

/** 'sha256:<64 hex>' -> lowercase hex, or null. */
export function parseDigest(d) {
  const m = /^sha256:([0-9a-fA-F]{64})$/.exec(typeof d === 'string' ? d : '');
  return m ? m[1].toLowerCase() : null;
}

function matching(rel) { return (Array.isArray(rel.assets) ? rel.assets : []).filter((a) => a && ASSET_RE.test(a.name)); }

/**
 * Pick the Windows x64 ZIP from a releases-API array. tag = a tag name or 'latest' (newest non-draft, non-prerelease
 * release that has a matching asset). Never matches installers (.exe) - ASSET_RE only accepts the .zip.
 */
export function selectAsset(releases, tag) {
  if (!Array.isArray(releases)) throw new SetupError('releases API returned an unexpected structure (not an array)');
  const candidates = releases.filter((r) => r && typeof r.tag_name === 'string' && !r.draft && (tag !== 'latest' || !r.prerelease));
  const rel = tag === 'latest' ? candidates.find((r) => matching(r).length) : candidates.find((r) => r.tag_name === tag);
  if (!rel) throw new SetupError(`release ${tag} not found in the releases API`);
  const found = matching(rel);
  if (found.length !== 1) throw new SetupError(`release ${rel.tag_name}: expected exactly one Windows x64 zip asset, found ${found.length}`);
  const a = found[0];
  const sha256 = parseDigest(a.digest);
  if (!sha256) throw new SetupError(`asset ${a.name} has no usable sha256 digest in the API response`);
  if (!Number.isSafeInteger(a.size) || a.size <= 0) throw new SetupError(`asset ${a.name} has no valid size in the API response`);
  return { tag: rel.tag_name, published: String(rel.published_at ?? ''), name: a.name, size: a.size, sha256, url: a.browser_download_url };
}

/** For a pinned tag the API answer must match the embedded pin exactly; returns {pinned, problems}. */
export function checkPin(sel, pins = PINNED_RELEASES) {
  const pin = pins[sel.tag];
  if (!pin) return { pinned: false, problems: [] };
  const problems = [];
  if (sel.name !== pin.asset) problems.push(`asset name ${sel.name} != pinned ${pin.asset}`);
  if (sel.size !== pin.size) problems.push(`size ${sel.size} != pinned ${pin.size}`);
  if (sel.sha256 !== pin.sha256) problems.push(`sha256 ${sel.sha256} != pinned ${pin.sha256}`);
  return { pinned: true, problems };
}

/** --api-base must be https; http only for 127.0.0.1 (tests). Returns origin+path without trailing slash. */
export function validateApiBase(s) {
  let u; try { u = new URL(s); } catch { throw new SetupError(`invalid --api-base: ${s}`); }
  if (u.username || u.password) throw new SetupError('--api-base must not contain credentials');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) throw new SetupError('--api-base must be https (http is allowed only for http://127.0.0.1)');
  if (u.search || u.hash) throw new SetupError('--api-base must not have a query or fragment');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

/**
 * Download URL allow-list: exactly https://github.com/adryfish/fingerprint-chromium/releases/download/<tag>/<asset>.
 * testOrigin (only set when --api-base is loopback http) additionally allows that exact origin with the same path.
 */
export function validateDownloadUrl(s, tag, asset, testOrigin) {
  let u; try { u = new URL(s); } catch { throw new SetupError(`invalid download URL: ${s}`); }
  const expected = `/${REPO}/releases/download/${tag}/${asset}`;
  if (u.username || u.password) throw new SetupError('download URL must not contain credentials');
  const ok = (u.protocol === 'https:' && u.hostname === 'github.com' && u.port === '') || (testOrigin && u.origin === testOrigin);
  if (!ok) throw new SetupError(`download URL host not allowed: ${u.protocol}//${u.host}`);
  if (u.pathname !== expected || u.search || u.hash || /[%\\]/.test(s)) throw new SetupError(`download URL path not allowed: ${u.pathname}`);
  return u;
}

/** Redirect targets: https on github.com / *.githubusercontent.com, no userinfo (or the test origin). */
export function validateRedirect(s, testOrigin) {
  let u; try { u = new URL(s); } catch { throw new SetupError(`invalid redirect target: ${s}`); }
  if (u.username || u.password) throw new SetupError('redirect target contains credentials');
  if (testOrigin && u.origin === testOrigin) return u;
  const h = u.hostname;
  const hostOk = h === 'github.com' || (h.endsWith('.githubusercontent.com') && h.length > '.githubusercontent.com'.length);
  if (u.protocol !== 'https:' || u.port !== '' || !hostOk) throw new SetupError(`redirect to a disallowed location: ${u.protocol}//${u.host}`);
  return u;
}

/** Version directory next to chrome.exe, e.g. '150.0.7871.186' (highest if several). */
export function versionFromDir(names) {
  const num = (s) => s.split('.').map(Number);
  const v = names.filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n)).sort((a, b) => {
    const x = num(a), y = num(b);
    for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return y[i] - x[i];
    return 0;
  });
  return v[0] ?? null;
}

// ---- .env -------------------------------------------------------------------------------------------------------------

/** KEY=VALUE lines (ignore blanks/comments, optional 'export ', strip one pair of matching quotes). */
export function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0])) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const fmtEnvValue = (v) => (/[\s#"'=]/.test(v) ? `"${v}"` : v);

/**
 * Set vars in .env text, preserving every other line and the EOL style. Existing keys whose value differs are reported in
 * `conflicts`; they are only replaced when listed in `overwrite` (a Set of keys).
 */
export function mergeEnv(text, vars, overwrite = new Set()) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const current = parseEnv(text);
  const conflicts = [];
  for (const [k, v] of Object.entries(vars)) {
    const re = new RegExp(`^\\s*(?:export\\s+)?${k}\\s*=`);
    const idx = lines.findIndex((l) => re.test(l));
    if (idx < 0) { lines.push(`${k}=${fmtEnvValue(v)}`); continue; }
    if (current[k] === v) continue;
    conflicts.push(k);
    if (overwrite.has(k)) lines[idx] = `${k}=${fmtEnvValue(v)}`;
  }
  return { text: lines.join(eol) + eol, conflicts };
}

// ---- listener parsing ---------------------------------------------------------------------------------------------------

function splitHostPort(s) {
  const i = s.lastIndexOf(':');
  if (i < 0) return null;
  let host = s.slice(0, i); const port = Number(s.slice(i + 1));
  if (!Number.isInteger(port)) return null;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return { host: host.replace(/%.*$/, ''), port };
}
/** `netstat -ano` -> [{host, port, pid}] for TCP LISTENING sockets. */
export function parseNetstat(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5 || f[0].toUpperCase() !== 'TCP' || !/^LISTENING$/i.test(f[3])) continue;
    const hp = splitHostPort(f[1]); const pid = Number(f[4]);
    if (hp && Number.isInteger(pid)) out.push({ ...hp, pid, line: line.trim() });
  }
  return out;
}
/** `ss -ltnp` -> [{host, port, pid}] (pid null when not visible). */
export function parseSs(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5 || f[0] !== 'LISTEN') continue;
    const hp = splitHostPort(f[3]); if (!hp) continue;
    const m = /pid=(\d+)/.exec(line);
    out.push({ ...hp, pid: m ? Number(m[1]) : null, line: line.trim() });
  }
  return out;
}
export const isLoopbackHost = (h) => h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
export const isWildcardHost = (h) => h === '0.0.0.0' || h === '::' || h === '*' || h === '';

/** Assert the debug port listens only on loopback and is owned by one of `pids`. */
export function assessListeners(listeners, port, pids) {
  const on = listeners.filter((l) => l.port === port);
  const reasons = [];
  if (!on.length) reasons.push(`nothing listening on port ${port}`);
  for (const l of on) {
    if (!isLoopbackHost(l.host)) reasons.push(`port ${port} is bound to non-loopback address ${l.host}`);
    if (l.pid !== null && !pids.has(l.pid)) reasons.push(`port ${port} is owned by pid ${l.pid}, not our process tree`);
  }
  return { ok: reasons.length === 0, reasons, mine: on };
}

// ---- extracted tree validation ------------------------------------------------------------------------------------------

/**
 * Walk an extracted tree: no symlinks/junctions/reparse points, every resolved path inside root, no ':' in names or '..'
 * names, bounded file count and total size. Returns {files, bytes, chromeExe (absolute, shallowest chrome.exe) | null}.
 */
export function validateTree(root, limits = {}) {
  const maxBytes = limits.maxBytes ?? MAX_TREE_BYTES, maxFiles = limits.maxFiles ?? MAX_TREE_FILES;
  const rootReal = realpathSync(root);
  let files = 0, bytes = 0, chrome = null, chromeDepth = Infinity;
  const inside = (p) => { const r = relative(rootReal, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
  const walk = (dir, depth) => {
    for (const name of readdirSync(dir)) {
      if (name === '..' || name === '.' || name.includes(':')) throw new SetupError(`unsafe name in archive: ${JSON.stringify(name)}`);
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) throw new SetupError(`archive contains a symlink/junction: ${relative(root, p)}`);
      if (!inside(realpathSync(p))) throw new SetupError(`path escapes the extraction directory: ${relative(root, p)}`);
      if (st.isDirectory()) { walk(p, depth + 1); continue; }
      if (!st.isFile()) throw new SetupError(`archive contains a non-regular file: ${relative(root, p)}`);
      if (++files > maxFiles) throw new SetupError(`archive has more than ${maxFiles} files`);
      bytes += st.size;
      if (bytes > maxBytes) throw new SetupError(`archive expands beyond ${maxBytes} bytes`);
      if (name.toLowerCase() === 'chrome.exe' && depth < chromeDepth) { chrome = p; chromeDepth = depth; }
    }
  };
  walk(rootReal, 0);
  return { files, bytes, chromeExe: chrome };
}
