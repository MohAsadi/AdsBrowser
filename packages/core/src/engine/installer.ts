import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { dirname, isAbsolute, join, relative } from 'node:path';

/**
 * IN-APP ENGINE INSTALLER (Batch 5). A TypeScript port of scripts/lib/engine-setup.mjs + scripts/setup-engine.mjs with the same guarantees:
 *   - the ONLY source is github.com/adryfish/fingerprint-chromium release ZIPs (https, exact path allow-list, redirects only to github.com /
 *     *.githubusercontent.com); the Windows installer .exe is never used;
 *   - size cap, Content-Length check, streaming SHA-256 against the PINNED table (vetted releases) or, for any other tag, GitHub's own digest
 *     together with an explicit acceptUnpinned + confirmation that echoes the sha256 the user was shown;
 *   - safe extraction with the system tar into a temp dir, tree validation (no links, no escapes, bounded size/files), atomic rename;
 *   - a per-build engine-lock.json; the downloaded binary is NEVER executed here.
 * Nothing in this file runs without an explicit call, and nothing contacts the network except the two calls
 * `available({live:true})` and `install()`. The API base is fixed at construction (tests use a loopback fake server); a request body can never change it.
 */

export const REPO = 'adryfish/fingerprint-chromium';
export const DEFAULT_API_BASE = 'https://api.github.com';
export const ASSET_RE = /^ungoogled-chromium_[0-9][\w.-]*_windows_x64\.zip$/;
export const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024;
export const MAX_TREE_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_TREE_FILES = 20000;
export const MAX_REDIRECTS = 5;

export interface PinnedRelease { published: string; asset: string; size: number; sha256: string }
/** Must equal scripts/lib/engine-setup.mjs PINNED_RELEASES (a test compares both tables). */
export const PINNED_RELEASES: Readonly<Record<string, PinnedRelease>> = Object.freeze({
  '150.0.7871.186': { published: '2026-10-02', asset: 'ungoogled-chromium_150.0.7871.186-1.1_windows_x64.zip', size: 193743241, sha256: '4d549c326e51ebbabf562fd365eb5380d9d4a81200da2c60f075c688d9a77e03' },
  '148.0.7778.215': { published: '2026-06-21', asset: 'ungoogled-chromium_148.0.7778.215-1.1_windows_x64.zip', size: 189767686, sha256: '9ef3f471b7a6641b4224532522b29141ce3746e27d55788d88e2fd951f362579' },
  '144.0.7559.132': { published: '2026-02-27', asset: 'ungoogled-chromium_144.0.7559.132-1.1_windows_x64.zip', size: 176796270, sha256: 'ab409667ca7ec3d67a060f1ffea8bd3a450b71ed54d17b361024986e7edd0996' },
});
export const DEFAULT_TAG = '148.0.7778.215';
export const UNAUDITED_WARNING = 'fingerprint-chromium is unaudited third-party software (an ungoogled-chromium fork patched by a third party). ABX only verifies that the download matches the hash shown here; it cannot vouch for what the binary does. Install it only if you accept that risk.';

export class InstallError extends Error { constructor(msg: string, readonly status = 400, readonly code = 'install_failed') { super(msg); } }

export function parseDigest(d: unknown): string | null {
  const m = /^sha256:([0-9a-fA-F]{64})$/.exec(typeof d === 'string' ? d : '');
  return m ? m[1]!.toLowerCase() : null;
}

export interface Selection { tag: string; published: string; name: string; size: number; sha256: string; url: string }
const matching = (rel: any): any[] => (Array.isArray(rel?.assets) ? rel.assets : []).filter((a: any) => a && ASSET_RE.test(a.name));

export function selectAsset(releases: unknown, tag: string): Selection {
  if (!Array.isArray(releases)) throw new InstallError('releases API returned an unexpected structure (not an array)');
  const candidates = releases.filter((r: any) => r && typeof r.tag_name === 'string' && !r.draft && (tag !== 'latest' || !r.prerelease));
  const rel: any = tag === 'latest' ? candidates.find((r: any) => matching(r).length) : candidates.find((r: any) => r.tag_name === tag);
  if (!rel) throw new InstallError(`release ${tag} not found in the releases API`, 404, 'not_found');
  const found = matching(rel);
  if (found.length !== 1) throw new InstallError(`release ${rel.tag_name}: expected exactly one Windows x64 zip asset, found ${found.length}`);
  const a = found[0];
  const sha256 = parseDigest(a.digest);
  if (!sha256) throw new InstallError(`asset ${a.name} has no usable sha256 digest in the API response`);
  if (!Number.isSafeInteger(a.size) || a.size <= 0) throw new InstallError(`asset ${a.name} has no valid size in the API response`);
  return { tag: rel.tag_name, published: String(rel.published_at ?? ''), name: a.name, size: a.size, sha256, url: String(a.browser_download_url ?? '') };
}

export function checkPin(sel: Selection, pins: Readonly<Record<string, PinnedRelease>> = PINNED_RELEASES): { pinned: boolean; problems: string[] } {
  const pin = pins[sel.tag];
  if (!pin) return { pinned: false, problems: [] };
  const problems: string[] = [];
  if (sel.name !== pin.asset) problems.push(`asset name ${sel.name} != pinned ${pin.asset}`);
  if (sel.size !== pin.size) problems.push(`size ${sel.size} != pinned ${pin.size}`);
  if (sel.sha256 !== pin.sha256) problems.push(`sha256 ${sel.sha256} != pinned ${pin.sha256}`);
  return { pinned: true, problems };
}

export function validateApiBase(s: string): string {
  let u: URL; try { u = new URL(s); } catch { throw new InstallError(`invalid api base: ${s}`); }
  if (u.username || u.password) throw new InstallError('api base must not contain credentials');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) throw new InstallError('api base must be https (http is allowed only for http://127.0.0.1)');
  if (u.search || u.hash) throw new InstallError('api base must not have a query or fragment');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

export function validateDownloadUrl(s: string, tag: string, asset: string, testOrigin?: string): URL {
  let u: URL; try { u = new URL(s); } catch { throw new InstallError(`invalid download URL: ${s}`); }
  const expected = `/${REPO}/releases/download/${tag}/${asset}`;
  if (u.username || u.password) throw new InstallError('download URL must not contain credentials');
  const ok = (u.protocol === 'https:' && u.hostname === 'github.com' && u.port === '') || (testOrigin !== undefined && u.origin === testOrigin);
  if (!ok) throw new InstallError(`download URL host not allowed: ${u.protocol}//${u.host}`);
  if (u.pathname !== expected || u.search || u.hash || /[%\\]/.test(s)) throw new InstallError(`download URL path not allowed: ${u.pathname}`);
  return u;
}

export function validateRedirect(s: string, testOrigin?: string): URL {
  let u: URL; try { u = new URL(s); } catch { throw new InstallError(`invalid redirect target: ${s}`); }
  if (u.username || u.password) throw new InstallError('redirect target contains credentials');
  if (testOrigin !== undefined && u.origin === testOrigin) return u;
  const h = u.hostname;
  const hostOk = h === 'github.com' || (h.endsWith('.githubusercontent.com') && h.length > '.githubusercontent.com'.length);
  if (u.protocol !== 'https:' || u.port !== '' || !hostOk) throw new InstallError(`redirect to a disallowed location: ${u.protocol}//${u.host}`);
  return u;
}

/** Walk an extracted tree: no links/reparse points, nothing escaping root, no ':' / '..' names, bounded count and size. */
export function validateTree(root: string, limits: { maxBytes?: number; maxFiles?: number } = {}): { files: number; bytes: number; chromeExe: string | null } {
  const maxBytes = limits.maxBytes ?? MAX_TREE_BYTES, maxFiles = limits.maxFiles ?? MAX_TREE_FILES;
  const rootReal = realpathSync(root);
  let files = 0, bytes = 0, chrome: string | null = null, chromeDepth = Infinity;
  const inside = (p: string) => { const r = relative(rootReal, p); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };
  const walk = (dir: string, depth: number): void => {
    for (const name of readdirSync(dir)) {
      if (name === '..' || name === '.' || name.includes(':')) throw new InstallError(`unsafe name in archive: ${JSON.stringify(name)}`);
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) throw new InstallError(`archive contains a symlink/junction: ${relative(root, p)}`);
      if (!inside(realpathSync(p))) throw new InstallError(`path escapes the extraction directory: ${relative(root, p)}`);
      if (st.isDirectory()) { walk(p, depth + 1); continue; }
      if (!st.isFile()) throw new InstallError(`archive contains a non-regular file: ${relative(root, p)}`);
      if (++files > maxFiles) throw new InstallError(`archive has more than ${maxFiles} files`);
      bytes += st.size;
      if (bytes > maxBytes) throw new InstallError(`archive expands beyond ${maxBytes} bytes`);
      if (name.toLowerCase() === 'chrome.exe' && depth < chromeDepth) { chrome = p; chromeDepth = depth; }
    }
  };
  walk(rootReal, 0);
  return { files, bytes, chromeExe: chrome };
}

function versionFromDir(names: string[]): string | null {
  const num = (s: string) => s.split('.').map(Number);
  const v = names.filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n)).sort((a, b) => { const x = num(a), y = num(b); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return y[i]! - x[i]!; return 0; });
  return v[0] ?? null;
}

const sha256File = (p: string): Promise<string> => new Promise((res, rej) => {
  const h = createHash('sha256'); const s = createReadStream(p);
  s.on('data', (c) => h.update(c)); s.once('error', rej); s.once('end', () => res(h.digest('hex')));
});
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function rmRetry(p: string): Promise<boolean> {
  for (let i = 0; i < 12; i++) { try { rmSync(p, { recursive: true, force: true }); return true; } catch { if (i === 11) return false; await sleep(500); } }
  return false;
}
function tarExe(): string {
  const sys = process.env.SystemRoot && join(process.env.SystemRoot, 'System32', 'tar.exe');
  return process.platform === 'win32' && sys && existsSync(sys) ? sys : 'tar';
}

export interface InstallerOptions {
  installDir: string;
  /** Releases API base. Fixed at construction: https (api.github.com) or, for tests, http://127.0.0.1:<port>. */
  apiBase?: string;
  /** Pinned table override (tests). */
  pins?: Readonly<Record<string, PinnedRelease>>;
  /** Extra timeouts (tests). stallTimeoutMs: max time without any body bytes; headerTimeoutMs: max time until the response headers arrive. */
  stallTimeoutMs?: number;
  headerTimeoutMs?: number;
}

export type InstallState = 'idle' | 'planning' | 'downloading' | 'extracting' | 'validating' | 'finalizing' | 'done' | 'error' | 'aborted';
export interface InstallStatus {
  state: InstallState;
  tag?: string;
  asset?: string;
  bytes: number;
  total: number;
  startedAt?: number;
  finishedAt?: number;
  message?: string;
  error?: string;
  result?: { folder: string; version: string; chromeExeSha256: string; pinned: boolean };
}

export interface InstallPlan { tag: string; published: string; asset: string; size: number; sha256: string; url: string; pinned: boolean; source: 'pinned-table' | 'github-digest'; target: string; warning: string; alreadyInstalled: boolean }
export interface AvailableRelease { tag: string; published: string; asset: string; size: number; sha256: string; url: string; pinned: boolean; source: 'pinned-table' | 'github-digest'; pinProblems: string[]; latest?: boolean; knownIssue?: boolean }

export class EngineInstaller {
  private readonly apiBase: string;
  private readonly testOrigin: string | undefined;
  private readonly pins: Readonly<Record<string, PinnedRelease>>;
  private readonly installDir: string;
  private readonly stallMs: number;
  private readonly headerMs: number;
  private status: InstallStatus = { state: 'idle', bytes: 0, total: 0 };
  private job: { ctl: AbortController; tar?: ChildProcess; done: Promise<void> } | undefined;
  private lastLive: { at: number; releases: AvailableRelease[] } | undefined;

  constructor(o: InstallerOptions) {
    this.apiBase = validateApiBase(o.apiBase ?? DEFAULT_API_BASE);
    this.testOrigin = this.apiBase.startsWith('http://') ? new URL(this.apiBase).origin : undefined;
    this.pins = o.pins ?? PINNED_RELEASES;
    this.installDir = o.installDir;
    this.stallMs = o.stallTimeoutMs ?? 30000;
    this.headerMs = o.headerTimeoutMs ?? 60000;
  }

  get busy(): boolean { return !!this.job; }
  getStatus(): InstallStatus { return { ...this.status }; }
  /** Folder names of builds that exist, to flag `installed` in listings. */
  private installedTags(): Set<string> {
    try { return new Set(readdirSync(this.installDir).filter((n) => n.startsWith('fingerprint-chromium-')).map((n) => n.slice('fingerprint-chromium-'.length))); } catch { return new Set(); }
  }

  /** Download URL of a pinned tag without any API call (path allow-listed, same host rules). */
  private pinnedUrl(tag: string, asset: string): string {
    const base = this.testOrigin ?? 'https://github.com';
    return `${base}/${REPO}/releases/download/${tag}/${asset}`;
  }

  /** OFFLINE list: the pinned table only. */
  pinnedList(): AvailableRelease[] {
    return Object.entries(this.pins).map(([tag, p]) => ({
      tag, published: p.published, asset: p.asset, size: p.size, sha256: p.sha256, url: this.pinnedUrl(tag, p.asset), pinned: true, source: 'pinned-table' as const, pinProblems: [],
    })).sort((a, b) => b.tag.localeCompare(a.tag, undefined, { numeric: true }));
  }

  /** User-initiated live lookup (the only listing call that touches the network). Pinned releases are cross-checked against the table. */
  async lookupLive(signal?: AbortSignal): Promise<AvailableRelease[]> {
    const url = `${this.apiBase}/repos/${REPO}/releases?per_page=100`;
    const res = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000), headers: { accept: 'application/vnd.github+json', 'user-agent': 'abx-engine-manager' } });
    if (!res.ok) throw new InstallError(`releases API answered HTTP ${res.status}`, 502, 'upstream');
    const text = await res.text();
    if (text.length > 20 * 1024 * 1024) throw new InstallError('releases API response is implausibly large', 502, 'upstream');
    let json: unknown; try { json = JSON.parse(text); } catch { throw new InstallError('releases API did not return JSON', 502, 'upstream'); }
    if (!Array.isArray(json)) throw new InstallError('releases API returned an unexpected structure', 502, 'upstream');
    const out: AvailableRelease[] = [];
    let latest: string | undefined;
    try { latest = selectAsset(json, 'latest').tag; } catch { /* none */ }
    for (const r of json as any[]) {
      if (!r || typeof r.tag_name !== 'string' || r.draft) continue;
      let sel: Selection; try { sel = selectAsset(json, r.tag_name); } catch { continue; }
      const pin = checkPin(sel, this.pins);
      out.push({ tag: sel.tag, published: sel.published.slice(0, 10), asset: sel.name, size: sel.size, sha256: sel.sha256, url: sel.url, pinned: pin.pinned, source: pin.pinned ? 'pinned-table' : 'github-digest', pinProblems: pin.problems, ...(sel.tag === latest ? { latest: true } : {}), ...(r.prerelease ? { prerelease: true } : {}) } as AvailableRelease);
    }
    this.lastLive = { at: Date.now(), releases: out };
    return out;
  }

  /** Resolve a tag to a verified plan. Pinned tags need no network (the pinned table is the trust anchor); others need a live lookup. */
  async plan(tag: string, o: { live?: boolean } = {}): Promise<InstallPlan> {
    if (!/^[0-9][\w.-]{0,40}$/.test(tag)) throw new InstallError('invalid release tag');
    const pin = this.pins[tag];
    let sel: Selection; let pinned = false; let source: InstallPlan['source'];
    if (pin) {
      sel = { tag, published: pin.published, name: pin.asset, size: pin.size, sha256: pin.sha256, url: this.pinnedUrl(tag, pin.asset) };
      pinned = true; source = 'pinned-table';
    } else {
      const rels = o.live === false && this.lastLive ? this.lastLive.releases : await this.lookupLive();
      const r = rels.find((x) => x.tag === tag);
      if (!r) throw new InstallError(`release ${tag} not found`, 404, 'not_found');
      if (r.pinProblems.length) throw new InstallError(`release ${tag} does not match the embedded pin - possible tampering: ${r.pinProblems.join('; ')}`, 409, 'pin_mismatch');
      sel = { tag, published: r.published, name: r.asset, size: r.size, sha256: r.sha256, url: r.url };
      source = 'github-digest';
    }
    if (sel.size > MAX_DOWNLOAD_BYTES) throw new InstallError(`asset is ${sel.size} bytes, above the ${MAX_DOWNLOAD_BYTES} byte cap`);
    const u = validateDownloadUrl(sel.url, sel.tag, sel.name, this.testOrigin).href;
    const target = join(this.installDir, `fingerprint-chromium-${tag}`);
    return { tag, published: sel.published, asset: sel.name, size: sel.size, sha256: sel.sha256, url: u, pinned, source, target, warning: UNAUDITED_WARNING, alreadyInstalled: existsSync(target) };
  }

  /**
   * Start an install in the background (poll getStatus()). The caller (the API route) has already checked the user's confirmation:
   * `expectSha256` must equal the plan's sha256 (what the dialog showed) and unpinned releases need `acceptUnpinned`.
   */
  async start(o: { tag: string; expectSha256: string; acceptUnpinned?: boolean }): Promise<InstallPlan> {
    if (this.job) throw new InstallError('another install is already running', 409, 'busy');
    const ctl = new AbortController();
    const job: NonNullable<EngineInstaller['job']> = { ctl, done: Promise.resolve() };
    this.job = job; // reserved synchronously: a second start() during planning is refused
    this.status = { state: 'planning', tag: o.tag, bytes: 0, total: 0, startedAt: Date.now() };
    let plan: InstallPlan;
    try {
      plan = await this.plan(o.tag);
      if (plan.sha256 !== o.expectSha256.toLowerCase()) throw new InstallError('The release metadata differs from what you confirmed (sha256 changed). Re-open the install dialog.', 409, 'sha_changed');
      if (!plan.pinned && o.acceptUnpinned !== true) throw new InstallError(`${plan.tag} is not a pinned release: confirm that you accept trusting GitHub's digest alone`, 400, 'unpinned');
      if (plan.alreadyInstalled) throw new InstallError(`${plan.target} already exists; remove it first to reinstall`, 409, 'exists');
    } catch (e) {
      this.job = undefined;
      this.status = { state: 'error', tag: o.tag, bytes: 0, total: 0, error: (e as Error).message, finishedAt: Date.now() };
      throw e;
    }
    this.status = { state: 'downloading', tag: plan.tag, asset: plan.asset, bytes: 0, total: plan.size, startedAt: this.status.startedAt, message: 'Downloading' };
    job.done = this.run(plan, job).catch((e) => {
      const aborted = ctl.signal.aborted;
      this.status = { ...this.status, state: aborted ? 'aborted' : 'error', error: aborted ? undefined : (e as Error).message, message: aborted ? 'Aborted by the user' : undefined, finishedAt: Date.now() };
    }).finally(() => { this.job = undefined; });
    return plan;
  }

  /** Abort the running install: cancels the fetch and kills ONLY the tar process this installer spawned. */
  abort(): boolean {
    if (!this.job) return false;
    this.job.ctl.abort();
    try { this.job.tar?.kill(); } catch { /* gone */ }
    return true;
  }
  /** Resolves when the current install (if any) has finished (tests). */
  async idle(): Promise<void> { while (this.job) await this.job.done; }

  private async download(plan: InstallPlan, dest: string, ctl: AbortController): Promise<string> {
    let url = validateDownloadUrl(plan.url, plan.tag, plan.asset, this.testOrigin);
    let res: Response;
    for (let hops = 0; ; hops++) {
      // The header timeout must NOT stay attached to the request: a fetch signal also aborts the streaming body, which would kill any download slower than it.
      const hc = new AbortController();
      const ht = setTimeout(() => hc.abort(), this.headerMs);
      try { res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': 'abx-engine-manager' }, signal: AbortSignal.any([ctl.signal, hc.signal]) }); }
      finally { clearTimeout(ht); }
      if (res.status >= 300 && res.status < 400) {
        if (hops >= MAX_REDIRECTS) throw new InstallError(`more than ${MAX_REDIRECTS} redirects`);
        const loc = res.headers.get('location'); if (!loc) throw new InstallError('redirect without Location');
        await res.body?.cancel();
        url = validateRedirect(new URL(loc, url).href, this.testOrigin);
        continue;
      }
      break;
    }
    if (!res.ok || !res.body) throw new InstallError(`download answered HTTP ${res.status}`, 502, 'upstream');
    const cl = res.headers.get('content-length');
    if (cl !== null && Number(cl) !== plan.size) throw new InstallError(`Content-Length ${cl} != expected size ${plan.size}`);
    const part = `${dest}.part`;
    const out = createWriteStream(part);
    const hash = createHash('sha256');
    let got = 0;
    const cleanup = () => { out.destroy(); rmSync(part, { force: true }); };
    try {
      const it = (res.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
      for (;;) {
        // a stalled connection (no bytes for stallMs) fails instead of hanging forever
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stall = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new InstallError('download stalled (no data received)')), this.stallMs); });
        const r = await Promise.race([it.next(), stall]).finally(() => clearTimeout(timer));
        if (r.done) break;
        if (ctl.signal.aborted) throw new InstallError('aborted');
        const chunk = r.value;
        got += chunk.length;
        if (got > plan.size || got > MAX_DOWNLOAD_BYTES) throw new InstallError(`download exceeds the expected size (${plan.size} bytes)`);
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise<void>((r2) => out.once('drain', () => r2()));
        this.status = { ...this.status, bytes: got };
      }
      await new Promise<void>((r, j) => { out.once('error', j); out.end(() => r()); });
    } catch (e) { try { await res.body.cancel(); } catch { /* ignore */ } cleanup(); throw e; }
    if (got !== plan.size) { cleanup(); throw new InstallError(`size mismatch: got ${got}, expected ${plan.size}`); }
    const digest = hash.digest('hex');
    if (digest !== plan.sha256) { cleanup(); throw new InstallError(`SHA-256 mismatch: got ${digest}, expected ${plan.sha256}. The download was deleted.`, 502, 'sha_mismatch'); }
    renameSync(part, dest);
    return digest;
  }

  private extract(zip: string, into: string, job: { tar?: ChildProcess; ctl: AbortController }): Promise<void> {
    return new Promise((resolve, reject) => {
      let err = '';
      const child = spawn(tarExe(), ['-xf', zip, '-C', into], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], shell: false });
      job.tar = child;
      child.stderr?.on('data', (d) => { if (err.length < 2000) err += String(d); });
      child.once('error', (e) => reject(new InstallError(`could not run tar (bsdtar ships with Windows 10+): ${e.message}`)));
      child.once('exit', (code) => {
        job.tar = undefined;
        if (job.ctl.signal.aborted) reject(new InstallError('aborted'));
        else if (code !== 0) reject(new InstallError(`tar failed (exit ${code}): ${err.slice(0, 500)}`));
        else resolve();
      });
    });
  }

  private async run(plan: InstallPlan, job: { ctl: AbortController; tar?: ChildProcess }): Promise<void> {
    mkdirSync(this.installDir, { recursive: true });
    const zip = join(this.installDir, plan.asset);
    const tmp = join(this.installDir, `${plan.asset}.extracting-${randomBytes(4).toString('hex')}`);
    try {
      const zipSha = await this.download(plan, zip, job.ctl);
      this.status = { ...this.status, state: 'extracting', message: 'Extracting' };
      mkdirSync(tmp);
      await this.extract(zip, tmp, job);
      this.status = { ...this.status, state: 'validating', message: 'Validating the extracted files' };
      const tree = validateTree(tmp);
      if (!tree.chromeExe) throw new InstallError('chrome.exe not found in the archive');
      this.status = { ...this.status, state: 'finalizing', message: 'Writing the install lock' };
      if (job.ctl.signal.aborted) throw new InstallError('aborted');
      if (existsSync(plan.target)) throw new InstallError(`${plan.target} already exists`);
      renameSync(tmp, plan.target);
      const exe = validateTree(plan.target).chromeExe!;
      const exeRel = relative(plan.target, exe).replace(/\\/g, '/');
      const version = versionFromDir(readdirSync(dirname(exe))) ?? plan.tag;
      const chromeExeSha256 = await sha256File(exe);
      writeFileSync(join(plan.target, 'engine-lock.json'), JSON.stringify({
        engine: 'fingerprint-chromium', tag: plan.tag, asset: plan.asset, zipSha256: zipSha, zipSize: plan.size, chromeExe: exeRel, chromeExeSha256, version,
        source: { releases: `${this.apiBase}/repos/${REPO}/releases`, download: plan.url }, installedAt: new Date().toISOString(), pinned: plan.pinned, installedBy: 'abx-app',
      }, null, 2) + '\n');
      this.status = { ...this.status, state: 'done', message: 'Installed. The binary was not executed.', finishedAt: Date.now(), result: { folder: `fingerprint-chromium-${plan.tag}`, version, chromeExeSha256, pinned: plan.pinned } };
    } finally {
      rmSync(zip, { force: true });
      rmSync(`${zip}.part`, { force: true });
      if (existsSync(tmp)) await rmRetry(tmp);
    }
  }
}
