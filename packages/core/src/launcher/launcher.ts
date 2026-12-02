import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import http from 'node:http';
import { execFile } from 'node:child_process';
import type { EngineAdapter, ProxyConfig } from '../engine/adapter.js';
import { validateFingerprint, matchToIp, resolveEffectiveFingerprint, reapplyCustomLocale, buildEffectiveReport } from '../fingerprint/index.js';
import type { IpInfo, NotApplied, FingerprintOverrides } from '../fingerprint/index.js';
import { describeFingerprintCapabilities, type FingerprintCapabilities } from '../engine/capabilities.js';
import { applyChromePrefs } from '../engine/chromePrefs.js';
import { planChromePrefs } from '../engine/fingerprintPrefs.js';
import { applyIdentity } from '../engine/identityPrefs.js';
import type { FullFingerprint } from '../fingerprint/index.js';
import { LocalForwarder, probeUpstream, canonicalTimezone, utcOffsetMinutes } from '../proxy/index.js';
import { EnginePinner, binaryBasename, type EngineInfo } from './enginePin.js';
import type { ProfileStore, ProfileData, Profile } from '../store/profileStore.js';
import type { AuditSink } from '../features/audit.js';
import type { ExtensionResolver } from '../features/extensions.js';
import { applyBookmarks } from '../features/bookmarks.js';
import type { Vault } from '../vault/vault.js';
import { CdpClient } from '../automation/cdp.js';
import { applyEmulation, type EmulationHandle } from '../engine/cdpEmulation.js';
import { applyMobileOverlay, mobileProblems } from '../engine/mobile.js';
import { getMobileDevice, type MobileDevice } from '../fingerprint/mobilePresets.js';
import type { EngineManager, EngineEntry } from '../engine/registry.js';
import { knownIssuesFor } from '../engine/registry.js';

export interface LauncherOptions {
  store: ProfileStore;
  adapter: EngineAdapter;
  /** Args placed before the adapter's args (e.g. a script path when the "binary" is node). */
  spawnPrefixArgs?: string[];
  /** Serialize start() calls one at a time. */
  oneByOne?: boolean;
  /** Max time to wait for the CDP endpoint (default 30000). */
  startTimeoutMs?: number;
  /** Time to wait after a graceful kill before forcing (default 5000). */
  gracefulMs?: number;
  /** Optional exit-IP lookup (opt-in: it contacts a third-party service). Enables tz/lang/geo/WebRTC matching. */
  /** Optional audit sink (store/launcher events). */
  audit?: AuditSink;
  /** Resolves profile.extensions ids to verified unpacked dirs (ExtensionManager). Without it, extensions are not loaded. */
  extensions?: ExtensionResolver;
  /**
   * CDP emulation layer (UA/client hints, tz, locale, geo, screen, cores on every target). Applied automatically when the adapter
   * has `capabilities.cdpEmulation === true`; set false to opt out. Consistency only - NOT detection resistance (see engine/cdpEmulation.ts).
   */
  emulation?: boolean;
  /**
   * Exit-IP lookup, run THROUGH the profile's proxy before launch (main.ts wires proxy/geo.ts createGeoLookup unless ABX_GEO_MATCH=0).
   * FAIL CLOSED: for a proxied profile, a throw or undefined result refuses the launch ('geo_lookup_failed') unless geoFailOpen allows it.
   * May return extra fields (utcOffsetMinutes, sources, singleSource, cached) which are reported/audited.
   */
  ipLookup?: (proxy: ProxyConfig, o?: { preferredLanguages?: string[] }) => Promise<(IpInfo & Partial<GeoReport>) | undefined>;
  /** Settings-level 'geoFailOpen' (boolean, or a getter so a runtime setting can be read at each start). Default false. A profile's own geoFailOpen=true also allows it. */
  geoFailOpen?: boolean | (() => boolean);
  /** Engine pinner (hash + version of the located binary). Default: built from `adapter`. Share one with the store's provider. */
  enginePinner?: EnginePinner;
  /** Refuse to launch when the engine binary's SHA-256 differs from the profile's pin. Default: env ABX_ENGINE_STRICT=1. */
  strictEngine?: boolean;
  /**
   * Network kill-switch for proxied profiles. Probes the upstream every `intervalMs` (default 15000); after `threshold` (default 2)
   * consecutive failures the profile is STOPPED (audit 'killswitch.triggered'). `false` disables it. Without `target` the probe is a
   * TCP/TLS (+SOCKS5 greeting) liveness check of the upstream itself; with `target` it is a CONNECT to host:port THROUGH the
   * local forwarder (tests the whole path; contacts that host). `probe` replaces both.
   */
  killSwitch?: false | {
    intervalMs?: number; threshold?: number; probeTimeoutMs?: number;
    target?: { host: string; port: number };
    probe?: (upstream: ProxyConfig, forwarderPort: number) => Promise<void>;
  };
  /** Optional at-rest vault: profile data dirs are decrypted on start and re-sealed on stop. */
  vault?: Vault;
  /** Engine registry (Batch 5): resolves a profile's `engineId` to its own adapter + pinner so several engines run side by side. Without it every profile uses `adapter`. */
  engines?: EngineManager;
}

export interface GeoReport { country: string; timezone: string; utcOffsetMinutes: number; sources?: string[]; singleSource?: boolean; cached?: boolean }

/** Structured, non-fatal launch warning (also written to the audit log where applicable). */
export interface LaunchWarning { code: 'engine_drift' | 'engine_unverified' | 'engine_known_issue' | 'mobile_not_applied' | 'mobile_partial' | 'geo_fail_open' | 'webrtc_forced' | 'prefs_skipped' | 'fingerprint_incoherent'; message: string; [k: string]: unknown }

export interface RunningInfo {
  profileId: string; pid: number; port: number; wsEndpoint: string; startedAt: number;
  /** Present (non-empty) only when something deserves attention: engine drift, geo fail-open, WebRTC forced. */
  warnings?: LaunchWarning[];
  /** Exit geo the profile was matched to (proxied profiles with a lookup). */
  geo?: GeoReport;
  /**
   * Window behaviour this browser was started with: 'natural' (headful default: a normal resizable window on the real monitor; screen size,
   * work area and DPR are the monitor's, listed in emulationLimitations) or 'emulated' (screen/viewport/DPR/window pinned to the preset; always for headless).
   */
  windowMode: 'natural' | 'emulated';
  /** Profile fields the CDP emulation layer could NOT apply on this engine (e.g. deviceMemory, availScreen). Absent without emulation. */
  emulationLimitations?: string[];
  /** Real Chromium major of a patched engine the expected fingerprint was generated for (absent for stock/legacy or when not derivable). */
  engineMajor?: number;
  /** Registry id of the engine this profile ran on (Batch 5; absent without an engine registry). */
  engineId?: string;
  /** Mobile device emulated in this launch (Batch 5), or the reason it was not applied. */
  mobile?: { device: string; family: 'android' | 'ios'; orientation: 'portrait' | 'landscape'; applied: boolean; reason?: string; /** what a patched engine keeps of its own (not overridable over CDP) */ partial?: string[] };
  /** Fingerprint override parameters (non-auto) this engine really applied in this launch. */
  appliedOverrides: string[];
  /** Overrides that are stored but NOT applied by this engine/window mode (the browser shows its real/engine value). */
  notApplied: NotApplied[];
}

export class LauncherError extends Error {
  constructor(readonly code: 'not_found' | 'already_running' | 'trashed' | 'no_engine' | 'start_failed' | 'locked' | 'engine_drift' | 'geo_lookup_failed', msg: string) {
    super(msg);
  }
}

interface Entry {
  /** Set when stop/kill began, so an emulation-session close during our own shutdown is not treated as a loss. */
  stopping?: boolean;
  /** Emulation reported a failure for some target (that target was closed: fail closed). */
  degraded?: boolean;
  forwarder?: LocalForwarder; cdp?: CdpClient; emu?: EmulationHandle; child: ChildProcess; info?: RunningInfo;
  /** Kill-switch monitor timer (proxied profiles). */
  monitor?: ReturnType<typeof setInterval>;
  killTriggered?: boolean;
  exited: boolean; exitWaiters: Array<() => void>;
  /** doStart has begun executing (false while merely queued behind oneByOne). */
  begun?: boolean;
  /** stop() was called while this start was pending; doStart aborts at its next await. */
  cancelled?: boolean;
  /** Settles when the start attempt has fully finished (success or cleaned-up failure). */
  done?: Promise<void>;
}

/**
 * Pick a free loopback port. RESIDUAL RISK (TOCTOU): the port is released before the browser binds it, so a local process
 * could grab it first. Mitigations in doStart: the port must not answer before spawn; our child must be alive when the
 * endpoint answers; on Windows every LISTENING pid on the port must be our child or its descendant (netstat). Not fully
 * closable without an adapter that supports `--remote-debugging-port=0` + DevToolsActivePort (Chrome writes that file only then).
 * Likewise the LocalForwarder (127.0.0.1:random) accepts any local process: Chrome cannot be given proxy credentials via
 * flags, so restricting the forwarder to the browser process is not feasible. Accepted limitation: any same-user local
 * process that learns the port can use the upstream proxy.
 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** PIDs listening on 127.0.0.1/0.0.0.0/[::1]:port (Windows only; [] when unknown). */
function listenerPids(port: number): Promise<number[]> {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve([]);
      const pids = new Set<number>();
      for (const line of out.split(/\r?\n/)) {
        const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
        if (m && Number(m[2]) === port && ['127.0.0.1', '0.0.0.0', '[::1]', '[::]'].includes(m[1]!)) pids.add(Number(m[3]));
      }
      resolve([...pids]);
    });
  });
}

/** True if `pid` has `ancestor` in its parent chain (Windows; queried via PowerShell, only on the rare mismatch path). */
async function isDescendant(pid: number, ancestor: number): Promise<boolean> {
  let cur = pid;
  for (let i = 0; i < 6 && cur > 4; i++) {
    const parent = await new Promise<number>((resolve) => {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${cur}').ParentProcessId`],
        { windowsHide: true, timeout: 8000 }, (err, out) => resolve(err ? 0 : Number(out.trim()) || 0));
    });
    if (parent === ancestor) return true;
    cur = parent;
  }
  return false;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** HTTP CONNECT host:port through the local forwarder (200 = the whole upstream path works). */
function connectViaForwarder(fport: number, target: { host: string; port: number }, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: fport, method: 'CONNECT', path: `${target.host}:${target.port}`, timeout: timeoutMs });
    req.once('connect', (res, sock) => { sock.destroy(); res.statusCode === 200 ? resolve() : reject(new Error(`CONNECT ${res.statusCode}`)); });
    req.once('response', (res) => { res.resume(); reject(new Error(`CONNECT ${res.statusCode}`)); });
    req.once('timeout', () => req.destroy(new Error('probe timeout')));
    req.once('error', reject);
    req.end();
  });
}

export class Launcher {
  private entries = new Map<string, Entry>();
  private chain: Promise<unknown> = Promise.resolve();

  private readonly pinner: EnginePinner;

  constructor(private readonly opts: LauncherOptions) { this.pinner = opts.enginePinner ?? new EnginePinner(opts.adapter); }

  get engineId() { return this.opts.adapter.id; }
  /** The engine registry (Batch 5), when wired. */
  get engineManager(): EngineManager | undefined { return this.opts.engines; }

  /** Adapter + pinner for this profile: its registry engine when it pins one, else the default engine. */
  private async engineFor(profile: Profile): Promise<{ adapter: EngineAdapter; pinner: EnginePinner; engineId?: string; entry?: EngineEntry }> {
    const mgr = this.opts.engines;
    if (profile.engineId && mgr && profile.engineId !== mgr.defaultId) {
      const r = await mgr.resolve(profile.engineId);
      if (!r) throw new LauncherError('no_engine', `Engine "${profile.engineId}" is not installed (this profile is pinned to it): pick another engine for the profile or reinstall that engine`);
      return { adapter: r.adapter, pinner: r.pinner, engineId: r.entry.id, entry: r.entry };
    }
    return { adapter: this.opts.adapter, pinner: this.pinner, ...(mgr?.defaultId ? { engineId: mgr.defaultId } : {}) };
  }
  /** Adapter used for previews/capabilities of a profile (falls back to the default engine when its own is missing). */
  async adapterFor(profile: Profile): Promise<EngineAdapter> { try { return (await this.engineFor(profile)).adapter; } catch { return this.opts.adapter; } }

  /** What the active engine really applies per fingerprint parameter (see engine/capabilities.ts). */
  fingerprintCapabilities(windowMode?: 'natural' | 'emulated', adapter: EngineAdapter = this.opts.adapter): FingerprintCapabilities {
    return describeFingerprintCapabilities(adapter, windowMode ? { windowMode } : {});
  }

  /** The effective fingerprint a launch of this profile would use (no network: exit-IP values are reported as such). */
  async previewFingerprint(profile: Profile, windowMode?: 'natural' | 'emulated') {
    const wm = windowMode ?? ((profile.windowMode ?? 'natural') === 'natural' ? 'natural' : 'emulated');
    const adapter = await this.adapterFor(profile);
    const caps = this.fingerprintCapabilities(wm, adapter);
    let chromeMajor: number | undefined;
    if (adapter.capabilities?.cdpEmulation !== true) {
      try { const b = await adapter.locate(); const m = b ? adapter.chromeMajor?.(b) : undefined; if (typeof m === 'number' && m > 0) chromeMajor = m; } catch { /* unknown */ }
    }
    return { caps, chromeMajor, ...buildEffectiveReport(profile as never, caps, chromeMajor !== undefined ? { chromeMajor } : {}) };
  }

  start(profileId: string, o: { headless?: boolean; password?: string } = {}): Promise<RunningInfo> {
    if (this.entries.has(profileId)) return Promise.reject(new LauncherError('already_running', 'Profile already running'));
    // Reserve synchronously so concurrent starts are rejected even when queued.
    const reservation: Entry = { child: undefined as unknown as ChildProcess, exited: false, exitWaiters: [] };
    let settle!: () => void;
    reservation.done = new Promise<void>((r) => { settle = r; });
    this.entries.set(profileId, reservation);
    const run = async () => {
      try {
        // Cancelled while still queued: stop() already released the reservation; touch nothing (a newer start may own the profile).
        if (reservation.cancelled) throw new LauncherError('start_failed', 'Start cancelled');
        return await this.doStart(profileId, o, reservation);
      } finally {
        if (this.entries.get(profileId) === reservation && !reservation.info) this.entries.delete(profileId);
        settle();
      }
    };
    if (!this.opts.oneByOne) return run();
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private checkCancelled(entry: Entry): void {
    if (entry.cancelled) throw new LauncherError('start_failed', 'Start cancelled');
  }

  /** Runs doStartInner; on ANY failure (throw, cancel) tears down forwarder, child, CDP and seals the vault. */
  private async doStart(profileId: string, o: { headless?: boolean; password?: string }, entry: Entry): Promise<RunningInfo> {
    entry.begun = true;
    let ok = false;
    try {
      const info = await this.doStartInner(profileId, o, entry);
      ok = true;
      return info;
    } finally {
      if (!ok) {
        entry.emu?.dispose();
        await entry.cdp?.close().catch(() => undefined);
        await this.kill(entry).catch(() => undefined);
        await entry.forwarder?.stop().catch(() => undefined);
        // Only the owning entry may seal: if a newer start already took over this profile it may have the vault open.
        const owner = this.entries.get(profileId) === entry;
        if (owner) this.entries.delete(profileId);
        // afterStop is a no-op unless the vault had opened this profile.
        if (owner || !this.entries.has(profileId)) await this.opts.vault?.afterStop(profileId).catch(() => undefined);
      }
    }
  }

  private async doStartInner(profileId: string, o: { headless?: boolean; password?: string }, entry: Entry): Promise<RunningInfo> {
    const profile = this.opts.store.get(profileId);
    if (!profile) throw new LauncherError('not_found', 'No such profile');
    if (profile.deletedAt) throw new LauncherError('trashed', 'Profile is in trash');
    if (profile.passwordProtected && !(await this.opts.store.verifyPasswordAsync(profileId, o.password))) {
      this.opts.audit?.record('launch.locked', { profileId });
      throw new LauncherError('locked', 'Profile is password protected: wrong or missing password');
    }
    const eng = await this.engineFor(profile);
    const adapter = eng.adapter;
    const binary = await adapter.locate();
    this.checkCancelled(entry);
    if (!binary) throw new LauncherError('no_engine', 'Browser engine is not installed');
    const warnings: LaunchWarning[] = [];
    const engine = await this.verifyEngine(profileId, profile, binary, warnings, eng.pinner, eng.engineId);
    this.checkCancelled(entry);
    const port = await freePort();
    this.checkCancelled(entry);
    // The port must be silent before we spawn: anything already answering on it is not our browser.
    if (await this.probe(port)) throw new LauncherError('start_failed', 'Debugging port was taken by another process');
    this.checkCancelled(entry);

    // Fingerprint: expand the stored {seed, os} into a full coherent fingerprint, apply explicit
    // overrides, validate, and (if an IP lookup is configured) match tz/lang/geo/WebRTC to the exit IP.
    // Patched engines report their REAL Chromium major in the UA/client hints: generate the expected fingerprint for that major so what we
    // validate/record/report matches the engine. Stock (full CDP emulation) and engines with an unknown version keep the default major.
    let engineMajor: number | undefined;
    if (adapter.capabilities?.cdpEmulation !== true) {
      try { const m = adapter.chromeMajor?.(binary); if (typeof m === 'number' && Number.isInteger(m) && m > 0) engineMajor = m; } catch { /* unknown version */ }
    }
    // Headful + 'natural' (the default): a normal, freely resizable window on the real monitor. Headless is always emulated.
    const natural = !o.headless && (profile.windowMode ?? 'natural') === 'natural';
    const caps = describeFingerprintCapabilities(adapter, { windowMode: natural ? 'natural' : 'emulated' });
    // ONE resolver (fingerprint/overrides.ts) shared with GET /profiles/:id/fingerprint: generate, overlay stored keys, apply overrides.
    const resolved = resolveEffectiveFingerprint(profile as never, { ...(engineMajor !== undefined ? { chromeMajor: engineMajor } : {}), caps });
    let fp = resolved.fp;
    const forced = profile.fingerprintOverrides?.force === true;
    const problems = validateFingerprint(fp, { skipPresetDpr: resolved.hasCustomDpr });
    if (problems.length) {
      // A forced override set (PATCH {force:true}) downgrades incoherence to a warning; otherwise the launch is refused as before.
      if (!forced) throw new LauncherError('start_failed', 'Incoherent fingerprint: ' + problems.join('; '));
      warnings.push({ code: 'fingerprint_incoherent', message: 'Forced overrides make the fingerprint incoherent: ' + problems.join('; ') });
    }
    // Batch 5: a mobile device defines UA/client hints/platform/screen/viewport/DPR; contradicting overrides refuse the launch (like an incoherent fingerprint).
    let mobileDev: MobileDevice | undefined;
    if (profile.mobile) {
      const mp = mobileProblems({ mobile: profile.mobile, fingerprintOverrides: profile.fingerprintOverrides as never, windowMode: profile.windowMode }, { headless: !!o.headless });
      if (mp.problems.length) {
        if (!forced) throw new LauncherError('start_failed', 'Incoherent mobile profile: ' + mp.problems.join('; '));
        warnings.push({ code: 'fingerprint_incoherent', message: 'Forced overrides contradict the mobile device: ' + mp.problems.join('; ') });
      }
      mobileDev = getMobileDevice(profile.mobile.device);
    }
    for (const k of eng.entry ? knownIssuesFor(eng.entry.kind, eng.entry.version) : []) warnings.push({ code: 'engine_known_issue', message: `${k.title}: ${k.workaround}`, issue: k.id, severity: k.severity });

    // Proxy: credentials never reach the command line; a loopback forwarder holds them.
    let proxy = profile.proxy;
    const upstream = profile.proxy;
    let geo: GeoReport | undefined;
    if (proxy) {
      if (this.opts.ipLookup) {
        let info: (IpInfo & Partial<GeoReport>) | undefined;
        let lookupErr = 'no result';
        try { info = await this.opts.ipLookup(proxy, { preferredLanguages: fp.languages }); }
        catch (e) { lookupErr = String((e as Error)?.message ?? e).slice(0, 300); }
        this.checkCancelled(entry);
        const tz = info ? canonicalTimezone(info.timezone) : undefined;
        if (info && !tz) lookupErr = 'invalid timezone in lookup result';
        if (info && tz) {
          const offset = typeof info.utcOffsetMinutes === 'number' ? info.utcOffsetMinutes : utcOffsetMinutes(tz);
          fp = reapplyCustomLocale(matchToIp({ ...info, timezone: tz }, fp), profile.fingerprintOverrides, resolved.applied);
          geo = { country: info.country, timezone: tz, utcOffsetMinutes: offset, sources: info.sources, singleSource: info.singleSource, cached: info.cached };
          this.opts.audit?.record('geo.matched', { profileId, country: geo.country, timezone: tz, utcOffsetMinutes: offset, sources: info.sources, cached: info.cached });
        } else {
          const open = profile.geoFailOpen === true || (typeof this.opts.geoFailOpen === 'function' ? this.opts.geoFailOpen() : this.opts.geoFailOpen === true);
          if (!open) {
            this.opts.audit?.record('launch.fail', { profileId, error: 'geo_lookup_failed', detail: lookupErr });
            throw new LauncherError('geo_lookup_failed', `Exit-IP geo lookup through the proxy failed: ${lookupErr}`);
          }
          this.opts.audit?.record('geo.fail_open', { profileId, detail: lookupErr });
          warnings.push({ code: 'geo_fail_open', message: 'Geo lookup failed; launched WITHOUT timezone/locale/geolocation matching (geoFailOpen)', detail: lookupErr });
        }
      }
      const fwd = new LocalForwarder(proxy, { onFatal: (err) => { void this.killSwitch(profileId, entry, 'forwarder_failed', err.message); } });
      entry.forwarder = fwd; // registered first so doStart's cleanup stops it even if anything below throws
      const { port: fport } = await fwd.start();
      this.checkCancelled(entry);
      proxy = { type: 'http', host: '127.0.0.1', port: fport };
    }

    let extensionDirs: string[] | undefined;
    if (profile.extensions?.length && this.opts.extensions) {
      try { extensionDirs = this.opts.extensions.resolveForLaunch(profile.extensions); }
      catch (e) { throw new LauncherError('start_failed', (e as Error).message); }
    }

    // Vault: decrypt the sealed data dir (if enabled for this profile) BEFORE anything writes into it.
    const userDataDir = this.opts.vault ? await this.opts.vault.beforeStart(profileId) : this.opts.store.userDataDir(profileId);
    this.checkCancelled(entry);

    // Bookmarks: written into Default/Bookmarks before the browser starts (never fatal).
    try { applyBookmarks(userDataDir, profile.bookmarks); }
    catch (e) { this.opts.audit?.record('launch.bookmarks_failed', { profileId, error: (e as Error).message }); }

    // Chrome preferences (DNT, accept-languages): written into Default/Preferences while the browser is closed (never fatal).
    const prefs = planChromePrefs(fp, profile.fingerprintOverrides, caps);
    if (Object.keys(prefs).length) {
      try { applyChromePrefs(userDataDir, prefs); }
      catch (e) {
        this.opts.audit?.record('launch.prefs_failed', { profileId, error: (e as Error).message });
        warnings.push({ code: 'prefs_skipped', message: 'Chrome preferences (Do Not Track / accept-languages) were not written: ' + (e as Error).message });
        if (profile.fingerprintOverrides?.doNotTrack) resolved.notApplied.push({ param: 'doNotTrack', mode: profile.fingerprintOverrides.doNotTrack.mode, reason: 'Preferences could not be written: ' + (e as Error).message });
        resolved.applied.splice(0, resolved.applied.length, ...resolved.applied.filter((a) => a !== 'doNotTrack'));
      }
    }

    // In-window identity (Batch 4): profile name + colour theme shown by Chrome itself, written while the browser is closed (never fatal).
    try { applyIdentity(userDataDir, { name: profile.name, color: profile.color }); }
    catch (e) {
      this.opts.audit?.record('launch.identity_failed', { profileId, error: (e as Error).message });
      warnings.push({ code: 'prefs_skipped', message: 'The profile name/colour were not written into the browser window: ' + (e as Error).message });
    }

    // CDP extension loading: start on about:blank, load, then open the start pages so content scripts apply.
    const cdpExt = !!extensionDirs?.length && adapter.extensionLoading === 'cdp';
    const emulationCap = adapter.capabilities?.cdpEmulation;
    const emulate = !!emulationCap && this.opts.emulation !== false;
    // Start pages are opened over CDP AFTER emulation/extensions are in place so no page script runs un-emulated.
    // Mobile device (Batch 5): needs the CDP emulation layer AND an emulated window (a natural window cannot lock the viewport).
    let mobileFp: FullFingerprint | undefined; let mobileInfo: RunningInfo['mobile'];
    if (profile.mobile && mobileDev) {
      const orientation = profile.mobile.orientation === 'landscape' ? 'landscape' : 'portrait';
      const why = !emulate ? 'this engine has no CDP emulation layer' : natural ? 'the window mode is natural (set it to "emulated", or start headless)' : undefined;
      if (why) { warnings.push({ code: 'mobile_not_applied', message: `Mobile device ${mobileDev.label} was NOT applied: ${why}`, device: mobileDev.id }); mobileInfo = { device: mobileDev.id, family: mobileDev.family, orientation, applied: false, reason: why }; }
      else {
        mobileFp = applyMobileOverlay(fp as FullFingerprint, mobileDev, orientation);
        // Live-verified (fingerprint-chromium 148): the engine's own --fingerprint-platform wins for navigator.userAgentData.platform and navigator.platform;
        // UA string, mobile flag, model, touch, viewport/DPR/screen are applied over CDP.
        const partial = emulationCap === 'partial' ? ['navigator.platform', 'userAgentData.platform'] : undefined;
        if (partial) warnings.push({ code: 'mobile_partial', message: `Mobile device ${mobileDev.label} is only PARTIALLY applied on this patched engine: ${partial.join(', ')} keep the engine's desktop value.`, device: mobileDev.id });
        mobileInfo = { device: mobileDev.id, family: mobileDev.family, orientation, applied: true, ...(partial ? { partial } : {}) };
      }
    }
    const deferStart = cdpExt || emulate;
    const adapterArgs = adapter.buildLaunchArgs({
        profileId,
        userDataDir,
        fingerprint: resolved.engineSeed !== fp.seed ? { ...fp, seed: resolved.engineSeed } : fp,
        ...(resolved.disableSpoofing.length ? { disableSpoofing: resolved.disableSpoofing } : {}),
        ...(resolved.applied.includes('userAgent') ? { brandVersion: fp.clientHints.fullVersion } : {}),
        proxy,
        headless: o.headless,
        windowMode: natural ? 'natural' : 'emulated',
        remoteDebuggingPort: port,
        startUrls: deferStart ? undefined : profile.startPages,
        extensionDirs,
      });
    // Kill-switch (a): with a proxy WebRTC may never use non-proxied UDP. Force the policy flag whatever the adapter/fingerprint said.
    const webrtcFlag = '--force-webrtc-ip-handling-policy';
    const forceWebrtc = !!proxy && !adapterArgs.some((a) => a.startsWith(webrtcFlag));
    if (forceWebrtc && fp.webrtc === 'real') warnings.push({ code: 'webrtc_forced', message: 'webrtc "real" is not allowed with a proxy: non-proxied UDP disabled' });
    const args = [
      ...(this.opts.spawnPrefixArgs ?? []),
      ...adapterArgs,
      // appended last: Chromium accepts switches after URLs, and node-based test engines pass trailing args to the script
      ...(forceWebrtc ? [`${webrtcFlag}=disable_non_proxied_udp`] : []),
    ];
    const child = spawn(binary, args, { stdio: 'ignore', windowsHide: true });
    entry.child = child;
    let spawnErr: Error | undefined;
    child.once('error', (e) => { spawnErr = e; });
    child.once('exit', () => {
      entry.exited = true;
      if (entry.monitor) clearInterval(entry.monitor);
      void entry.forwarder?.stop();
      if (this.entries.get(profileId) === entry) this.entries.delete(profileId);
      entry.emu?.dispose();
      void entry.cdp?.close();
      this.afterExit(profileId, entry);
      for (const w of entry.exitWaiters.splice(0)) w();
    });
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 30000);
    let ws: string | undefined;
    while (Date.now() < deadline) {
      if (spawnErr || entry.exited || entry.cancelled) break;
      const r = await this.probeFull(port);
      // Only trust an answer while OUR child is still alive (a squatter would answer after our child died on EADDRINUSE).
      if (r && !spawnErr && !entry.exited && !entry.cancelled) { ws = r.ws; break; }
      await sleep(100);
    }
    this.checkCancelled(entry);
    if (!ws) {
      this.opts.audit?.record('launch.fail', { profileId, error: spawnErr?.message ?? 'no debugging endpoint' });
      throw new LauncherError('start_failed', spawnErr ? `Failed to spawn engine: ${spawnErr.message}` : 'Engine did not expose a debugging endpoint');
    }
    if (!(await this.endpointOwned(port, ws, entry))) {
      this.checkCancelled(entry);
      this.opts.audit?.record('launch.fail', { profileId, error: 'debugging endpoint ownership check failed' });
      throw new LauncherError('start_failed', 'Debugging endpoint does not belong to the launched browser');
    }
    if (deferStart) {
      try {
        const c = await CdpClient.connect(ws, { timeoutMs: 15000 });
        entry.cdp = c; // kept open for the browser's lifetime when emulating: overrides vanish with the session
        this.checkCancelled(entry);
        if (emulate) {
          const h = await applyEmulation(c, mobileFp ?? fp, {
            scope: emulationCap === 'partial' ? (natural ? 'geo' : 'partial') : 'full',
            natural,
            uaOverride: emulationCap === 'partial' && (resolved.applied.includes('userAgent') || !!mobileFp),
            onFailure: (err, t) => { entry.degraded = true; this.opts.audit?.record('emulation.degraded', { profileId, error: err.message, target: t.type }); },
          });
          entry.emu = h;
          // If the CDP session that holds the overrides is lost, EVERY target silently reverts to the real values:
          // fail closed by stopping the profile (unless we are already shutting it down).
          h.onClosed(() => {
            if (entry.stopping || entry.exited || entry.cancelled) return;
            this.opts.audit?.record('emulation.session_lost', { profileId });
            void this.stop(profileId).catch(() => undefined);
          });
          if (h.failures.length) throw new Error('emulation failed: ' + h.failures.slice(0, 5).join('; '));
        }
        this.checkCancelled(entry);
        if (cdpExt) for (const path of extensionDirs!) await c.send('Extensions.loadUnpacked', { path });
        await this.openStartPages(c, profile.startPages);
        this.checkCancelled(entry);
        if (!emulate) { await c.close(); entry.cdp = undefined; }
      } catch (e) {
        if (entry.cancelled) throw new LauncherError('start_failed', 'Start cancelled');
        this.opts.audit?.record('launch.fail', { profileId, error: (cdpExt && !emulate ? 'extension load failed: ' : 'cdp setup failed: ') + (e as Error).message });
        const what = cdpExt && !emulate ? 'Could not load extensions: ' : 'Could not prepare browser: ';
        throw new LauncherError('start_failed', what + (e as Error).message);
      }
    }
    this.opts.audit?.record('launch.start', { profileId, pid: child.pid, port, headless: !!o.headless, windowMode: natural ? 'natural' : 'emulated', extensions: extensionDirs?.length ?? 0 });
    entry.info = {
      profileId, pid: child.pid!, port, wsEndpoint: ws, startedAt: Date.now(), windowMode: natural ? 'natural' : 'emulated',
      ...(warnings.length ? { warnings } : {}), ...(geo ? { geo } : {}),
      ...(entry.emu ? { emulationLimitations: [...entry.emu.limitations] } : {}),
      ...(engineMajor !== undefined ? { engineMajor } : {}),
      ...(eng.engineId ? { engineId: eng.engineId } : {}), ...(mobileInfo ? { mobile: mobileInfo } : {}),
      appliedOverrides: [...resolved.applied], notApplied: [...resolved.notApplied],
    };
    // Legacy profiles (no pin) are pinned on their first successful launch.
    if (engine && !profile.engine) this.opts.store.pinEngineIfUnset(profileId, engine, 'lazy', profile.engineId ? eng.engineId : undefined);
    if (upstream && entry.forwarder) this.startMonitor(profileId, entry, upstream, entry.forwarder);
    return entry.info;
  }

  /** Compare the located binary with the profile's pin. Returns the measured engine (undefined if it could not be hashed). */
  private async verifyEngine(profileId: string, profile: Profile, binary: string, warnings: LaunchWarning[], pinner: EnginePinner = this.pinner, engineRef?: string): Promise<EngineInfo | undefined> {
    const strict = this.opts.strictEngine ?? process.env.ABX_ENGINE_STRICT === '1';
    let actual: EngineInfo | undefined;
    let err = '';
    try { actual = await pinner.infoFor(binary); } catch (e) { err = String((e as Error)?.message ?? e).slice(0, 200); }
    const pin = profile.engine;
    // Batch 5: a pin taken for ANOTHER registry engine than the one the profile now selects (e.g. a duplicated profile, or an engine chosen at
    // create time) is not drift: it is re-pinned once to the selected engine. Drift of the SAME engine is still detected below.
    if (pin && actual && profile.engineId && engineRef && pin.engineRef !== engineRef) {
      await this.opts.store.repinEngine(profileId, { info: actual, engineRef }).catch(() => undefined);
      return actual;
    }
    if (!pin) {
      if (!actual && strict) throw new LauncherError('engine_drift', `Cannot verify the engine binary: ${err}`);
      return actual;
    }
    if (!actual) {
      const w: LaunchWarning = { code: 'engine_unverified', message: `Could not hash the engine binary: ${err}`, binary: binaryBasename(binary), expectedSha256: pin.sha256 };
      this.opts.audit?.record('engine.unverified', { profileId, binary: w.binary, error: err });
      console.warn(JSON.stringify({ level: 'warn', event: 'engine.unverified', profileId, binary: w.binary, error: err }));
      if (strict) throw new LauncherError('engine_drift', `Cannot verify the engine binary: ${err}`);
      warnings.push(w);
      return undefined;
    }
    if (actual.sha256 !== pin.sha256) {
      const d = {
        profileId, expectedSha256: pin.sha256, actualSha256: actual.sha256, expectedVersion: pin.version, actualVersion: actual.version,
        binary: binaryBasename(binary),
      };
      this.opts.audit?.record('engine.drift', { ...d, strict });
      console.warn(JSON.stringify({ level: 'warn', event: 'engine.drift', ...d, strict }));
      if (strict) throw new LauncherError('engine_drift', `Engine binary changed since the profile was pinned (expected ${pin.sha256.slice(0, 12)}, found ${actual.sha256.slice(0, 12)}); re-pin the profile to accept it`);
      warnings.push({ code: 'engine_drift', message: 'Engine binary differs from the one this profile was pinned to', ...d });
    }
    return actual;
  }

  private startMonitor(profileId: string, entry: Entry, upstream: ProxyConfig, fwd: LocalForwarder): void {
    const ks = this.opts.killSwitch;
    if (ks === false) return;
    const intervalMs = Math.max(50, ks?.intervalMs ?? 15000);
    const threshold = Math.max(1, ks?.threshold ?? 2);
    const timeoutMs = ks?.probeTimeoutMs ?? Math.min(5000, intervalMs);
    const probe = ks?.probe ?? (async (up: ProxyConfig, fport: number) => {
      if (!fwd.listening) throw new Error('local forwarder is not listening');
      if (ks?.target) await connectViaForwarder(fport, ks.target, timeoutMs);
      else await probeUpstream(up, timeoutMs);
    });
    let fails = 0; let busy = false;
    const tick = async () => {
      if (busy || entry.stopping || entry.exited || entry.killTriggered) return;
      busy = true;
      try {
        await Promise.race([probe(upstream, fwd.port), sleep(timeoutMs + 1000).then(() => { throw new Error('probe timeout'); })]);
        fails = 0;
      } catch (e) {
        fails++;
        if (fails >= threshold) await this.killSwitch(profileId, entry, 'upstream_unreachable', String((e as Error)?.message ?? e).slice(0, 200), { consecutiveFailures: fails, intervalMs });
      } finally { busy = false; }
    };
    entry.monitor = setInterval(() => { void tick(); }, intervalMs);
    entry.monitor.unref?.();
  }

  /** Fail closed: cut the forwarder, audit, stop the profile. Idempotent per start. */
  private async killSwitch(profileId: string, entry: Entry, reason: string, error: string, extra: Record<string, unknown> = {}): Promise<void> {
    if (entry.killTriggered || entry.stopping || entry.exited) return;
    entry.killTriggered = true;
    if (entry.monitor) clearInterval(entry.monitor);
    this.opts.audit?.record('killswitch.triggered', { profileId, reason, error, ...extra });
    console.warn(JSON.stringify({ level: 'warn', event: 'killswitch.triggered', profileId, reason, error, ...extra }));
    await entry.forwarder?.stop().catch(() => undefined); // no traffic can flow while the browser is being closed
    if (this.entries.get(profileId) === entry) await this.stop(profileId).catch(() => undefined);
  }

  /**
   * Endpoint ownership: the ws url must be on our loopback port and, on Windows, every process LISTENING on that port must be
   * our child (or a descendant of it). Chrome does not write DevToolsActivePort when given an explicit port, so the listener
   * PID (netstat) is the only available proof. Elsewhere, or if netstat is unavailable/unparseable, only the ws/port/child-alive
   * checks apply (documented residual risk).
   */
  private async endpointOwned(port: number, ws: string, entry: Entry): Promise<boolean> {
    let u: URL;
    try { u = new URL(ws); } catch { return false; }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || Number(u.port) !== port) return false;
    if (entry.exited || entry.cancelled) return false;
    const owners = await listenerPids(port);
    if (!owners.length) return true; // unknown platform / parse failure
    const mine = entry.child.pid;
    if (mine === undefined) return false;
    for (const pid of owners) {
      if (pid === mine) continue;
      if (!(await isDescendant(pid, mine))) return false;
    }
    return true;
  }

  /** Open the profile's start pages (replacing the initial about:blank) so content scripts / emulation apply to them. */
  private async openStartPages(c: CdpClient, startPages: string[] | undefined): Promise<void> {
    const urls = (startPages ?? []).filter((u) => u && u !== 'about:blank');
    if (!urls.length) return;
    const blanks = (await c.getTargets()).filter((t) => t.type === 'page' && t.url === 'about:blank');
    for (const u of urls) await c.send('Target.createTarget', { url: u });
    for (const t of blanks) await c.send('Target.closeTarget', { targetId: t.targetId }).catch(() => undefined);
  }

  private async probe(port: number): Promise<string | undefined> { return (await this.probeFull(port))?.ws; }

  private async probeFull(port: number): Promise<{ ws: string; browser: string } | undefined> {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (!r.ok) return undefined;
      const j = (await r.json()) as { webSocketDebuggerUrl?: string; Browser?: string };
      return typeof j.webSocketDebuggerUrl === 'string' ? { ws: j.webSocketDebuggerUrl, browser: typeof j.Browser === 'string' ? j.Browser : '' } : undefined;
    } catch { return undefined; }
  }

  /** Graceful tree kill, then forced. Resolves when the process has exited. */
  private async kill(entry: Entry): Promise<void> {
    entry.stopping = true;
    if (entry.monitor) clearInterval(entry.monitor);
    entry.emu?.dispose();
    void entry.cdp?.close();
    const child = entry.child;
    if (!child || entry.exited || child.pid === undefined) return;
    const pid = child.pid;
    const waitExit = (ms: number) => new Promise<boolean>((resolve) => {
      if (entry.exited) return resolve(true);
      const t = setTimeout(() => resolve(false), ms);
      entry.exitWaiters.push(() => { clearTimeout(t); resolve(true); });
    });
    const win = process.platform === 'win32';
    const taskkill = (force: boolean) => new Promise<void>((resolve) => {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { stdio: 'ignore', windowsHide: true });
      k.once('error', () => resolve());
      k.once('exit', () => resolve());
    });
    // 1) Ask the browser to close itself over CDP: this flushes the cookie DB / localStorage / sessions to disk.
    //    (A bare taskkill without /F does not make headless Chrome flush; the cookies set in the last seconds were lost.)
    const ws = entry.info?.wsEndpoint;
    if (ws) {
      try {
        const c = await CdpClient.connect(ws, { connectTimeoutMs: 2000, timeoutMs: 3000 });
        await c.send('Browser.close').catch(() => undefined);
        await c.close().catch(() => undefined);
      } catch { /* browser already gone or CDP unreachable: fall through to the process kill */ }
      if (await waitExit(this.opts.gracefulMs ?? 5000)) return;
    }
    // 2) Process-tree kill (graceful first, then forced).
    if (win) await taskkill(false); else { try { child.kill('SIGTERM'); } catch { /* gone */ } }
    if (await waitExit(this.opts.gracefulMs ?? 5000)) return;
    if (win) await taskkill(true); else { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    if (!(await waitExit(3000))) { try { child.kill('SIGKILL'); } catch { /* gone */ } await waitExit(2000); }
  }

  /**
   * Stop a running profile, or cancel one that is still starting (queued, reserved or waiting for its CDP endpoint).
   * Resolves true if something was running or starting. For a started-but-unready browser it resolves only after the
   * start attempt has been fully cleaned up (child killed, forwarder stopped, vault sealed).
   */
  async stop(profileId: string): Promise<boolean> {
    const e = this.entries.get(profileId);
    if (!e) return false;
    if (!e.info) {
      e.cancelled = true;
      if (!e.begun) { this.entries.delete(profileId); this.opts.audit?.record('launch.stop', { profileId, cancelled: true }); return true; }
      if (e.child) await this.kill(e);
      await e.done;
      this.opts.audit?.record('launch.stop', { profileId, cancelled: true });
      return true;
    }
    await this.kill(e);
    if (this.entries.get(profileId) === e) this.entries.delete(profileId); // never drop a newer start's entry
    this.opts.audit?.record('launch.stop', { profileId });
    this.afterExit(profileId, e);
    return true;
  }

  /** Quick/disposable profile (not started). Wiped and purged when it stops. */
  createQuick(data: Partial<ProfileData> = {}): Profile { return this.opts.store.createQuick(data); }

  /** Create a quick profile and start it. */
  async startQuick(data: Partial<ProfileData> = {}, o: { headless?: boolean } = {}): Promise<{ profile: Profile; info: RunningInfo }> {
    const profile = this.createQuick(data);
    try { return { profile, info: await this.start(profile.id, o) }; }
    catch (e) { this.opts.store.purge(profile.id); throw e; }
  }

  /** Keep a quick profile permanently (works while it is running). */
  saveAsRegular(profileId: string, name?: string): Profile { return this.opts.store.saveAsRegular(profileId, name); }

  /** Purge leftover quick profiles (e.g. after a crash) except currently running ones. */
  purgeStaleQuick(): string[] { return this.opts.store.purgeEphemeral(this.list().map((r) => r.profileId)); }

  /** Called once a profile's browser has exited: wipe ephemeral profiles. */
  private afterExit(profileId: string, entry: Entry) {
    // A newer start now owns this profile (an old child exiting late must not seal/purge a live profile's data).
    const cur = this.entries.get(profileId);
    if (cur && cur !== entry) return;
    // Seal first (quick/ephemeral profiles are never vaulted, so this is a no-op for them).
    void this.opts.vault?.afterStop(profileId).catch((e) => this.opts.audit?.record('vault.seal_failed', { profileId, error: (e as Error).message }));
    try {
      const p = this.opts.store.get(profileId);
      if (p?.ephemeral) this.opts.store.purge(profileId);
    } catch { /* store closed or dir busy; purgeStaleQuick() will catch it */ }
  }

  /** `starting: true` while a start is queued/reserved/waiting for the endpoint (running is false until it is ready). */
  status(profileId: string): { running: boolean; starting?: boolean } & Partial<RunningInfo> {
    const e = this.entries.get(profileId);
    if (!e) return { running: false };
    return e.info ? { running: true, ...e.info } : { running: false, starting: true };
  }

  /** True if the profile is running OR starting. Use this (not status().running) to guard delete/trash/purge/vault operations. */
  busy(profileId: string): boolean { return this.entries.has(profileId); }

  list(): RunningInfo[] {
    return [...this.entries.values()].flatMap((e) => (e.info ? [e.info] : []));
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }
}
