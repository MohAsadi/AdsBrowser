import type { FullFingerprint } from '../fingerprint/types.js';

/**
 * CDP EMULATION LAYER for stock Chrome/Edge (opt-in via `EngineAdapter.capabilities.cdpEmulation`).
 *
 * Applies NATIVE DevTools-protocol overrides to every target (pages, same/cross-process iframes, dedicated/shared/service
 * workers) BEFORE page scripts run (Target.setAutoAttach + waitForDebuggerOnStart + runIfWaitingForDebugger):
 *   user agent + client hints (userAgentMetadata) + navigator.platform, Accept-Language/navigator.languages, locale,
 *   timezone, geolocation (+ permission grant), screen/viewport/DPR, navigator.hardwareConcurrency, touch off (desktop), real window bounds (outer = viewport + chrome, plausible screenX/Y).
 * WebRTC IP handling is a browser launch flag (see `webrtcPolicyArgs`), not a CDP command.
 *
 * WHAT THIS IS NOT. This is CONSISTENCY emulation, not detection resistance. It does NOT cover and must not be sold as:
 *   canvas / WebGL / audio / ClientRects noise, WebGL vendor+renderer (UNMASKED_*), installed fonts, deviceMemory,
 *   speech voices, media devices, battery, screen.availWidth/availHeight (screen is not applied to cross-site iframes), TLS/JA3/HTTP2
 *   fingerprints, `navigator.webdriver`-style automation tells, or Chrome's real version (the emulated UA major is
 *   cosmetic: real engine behaviour/feature set still identifies the true build). The CDP connection must stay open for the
 *   browser's lifetime: overrides are per-session and vanish when the session detaches.
 *   Anyone needing those needs a patched engine (fingerprint-chromium etc.), which does not use this layer.
 */

export type EmulationTargetType = 'browser' | 'page' | 'iframe' | 'worker' | 'service_worker' | 'shared_worker';

export interface EmulationCommand {
  method: string;
  params: Record<string, unknown>;
  /** Target types this command is sent to and where failure is a real failure. */
  types: EmulationTargetType[];
}

const ALL_SESSIONS: EmulationTargetType[] = ['page', 'iframe', 'worker', 'service_worker', 'shared_worker'];
const FRAMES: EmulationTargetType[] = ['page', 'iframe'];

/** Window chrome (tab strip + toolbar, borders) added around the emulated viewport, per OS family. */
const WINDOW_CHROME: Record<string, { w: number; h: number }> = {
  Win32: { w: 16, h: 87 },
  MacIntel: { w: 0, h: 79 },
  'Linux x86_64': { w: 0, h: 74 },
};

/**
 * Pure: the real OS-window bounds that make `window.outerWidth/outerHeight/screenX/screenY` coherent with the emulated
 * viewport (outer = viewport + plausible chrome, never above the emulated screen unless the viewport itself needs it, so
 * outer >= inner always holds). Null when the profile has no screen/viewport.
 */
export function windowBoundsFor(fp: Pick<FullFingerprint, 'screen' | 'viewport' | 'platform'>): { left: number; top: number; width: number; height: number } | null {
  if (!fp.screen || !fp.viewport) return null;
  const chrome = WINDOW_CHROME[fp.platform] ?? { w: 0, h: 80 };
  const width = Math.max(fp.viewport.width, Math.min(fp.screen.width, fp.viewport.width + chrome.w));
  const height = Math.max(fp.viewport.height, Math.min(fp.screen.height, fp.viewport.height + chrome.h));
  const left = Math.max(0, Math.floor((fp.screen.width - width) / 2));
  const top = Math.max(0, Math.floor((fp.screen.height - height) / 3));
  return { left, top, width, height };
}

/**
 * Profile fields this layer CANNOT apply natively on a stock engine (no CDP method exists; JS injection is deliberately not used).
 * Verified against the DevTools protocol of Chrome 158 (GET /json/protocol): Emulation has no deviceMemory / availScreen
 * override (setNavigatorOverrides is platform-only and deprecated; addScreen/updateScreen are headless-only and do not
 * feed Emulation.setDeviceMetricsOverride's screen), and setDeviceMetricsOverride must stay page-only (see below).
 */
export function emulationLimitations(fp: Partial<FullFingerprint>, scope: EmulationScope = 'full'): string[] {
  const l: string[] = [];
  if (fp.deviceMemory !== undefined) l.push('deviceMemory');
  if (fp.screen) l.push('availScreen', 'crossSiteIframeScreen');
  // Patched engine (README, fingerprint-chromium): WebGL vendor/renderer spoofing is Linux-only, so on other OS profiles it is NOT applied.
  if (scope === 'partial' && fp.platform !== 'Linux x86_64' && fp.gpu) l.push('webglMetadata');
  return l;
}

/**
 * 'full' (default, stock engines): every override. 'partial' (patched engines): ONLY what such an engine lacks - geolocation (+permission),
 * device metrics (screen/viewport/DPR), window bounds, touch off. UA/client hints/platform/timezone/locale/languages/hardwareConcurrency
 * are NOT touched (the engine applies them; double-spoofing would create inconsistencies).
 */
export type EmulationScope = 'full' | 'partial';

/** Pure: the ordered list of CDP commands that make a stock browser report `fp`. Respects fp.modes === 'real'. */
export function buildEmulationCommands(fp: FullFingerprint, scope: EmulationScope = 'full'): EmulationCommand[] {
  const cmds: EmulationCommand[] = [];
  const full = scope === 'full';
  const langs = fp.languages ?? [];
  if (full) {
    const acceptLanguage = langs.join(',');
    const ch = fp.clientHints;
    const uaParams: Record<string, unknown> = { userAgent: fp.userAgent, platform: fp.platform };
    if (acceptLanguage && fp.modes?.languages !== 'real') uaParams['acceptLanguage'] = acceptLanguage;
    if (ch) {
      uaParams['userAgentMetadata'] = {
        brands: ch.brands.map((b) => ({ brand: b.brand, version: b.version })),
        fullVersionList: ch.fullVersionList.map((b) => ({ brand: b.brand, version: b.version })),
        fullVersion: ch.fullVersion,
        platform: ch.platform,
        platformVersion: ch.platformVersion,
        architecture: ch.architecture,
        model: ch.model,
        mobile: ch.mobile,
        bitness: ch.bitness,
        wow64: ch.wow64 === true,
      };
    }
    cmds.push({ method: 'Emulation.setUserAgentOverride', params: uaParams, types: ALL_SESSIONS });
    cmds.push({ method: 'Network.setUserAgentOverride', params: { ...uaParams }, types: ['worker', 'service_worker', 'shared_worker'] });

    if (fp.modes?.timezone !== 'real' && fp.timezone) {
      cmds.push({ method: 'Emulation.setTimezoneOverride', params: { timezoneId: fp.timezone }, types: ALL_SESSIONS });
    }
    if (fp.modes?.languages !== 'real' && langs[0]) {
      cmds.push({ method: 'Emulation.setLocaleOverride', params: { locale: langs[0] }, types: FRAMES });
    }
  }
  if (fp.modes?.geolocation !== 'real' && fp.geolocation) {
    cmds.push({ method: 'Browser.grantPermissions', params: { permissions: ['geolocation'] }, types: ['browser'] });
    cmds.push({
      method: 'Emulation.setGeolocationOverride',
      params: { latitude: fp.geolocation.lat, longitude: fp.geolocation.lon, accuracy: fp.geolocation.accuracy },
      types: FRAMES,
    });
  }
  if (full && fp.hardwareConcurrency) {
    cmds.push({ method: 'Emulation.setHardwareConcurrencyOverride', params: { hardwareConcurrency: fp.hardwareConcurrency }, types: ALL_SESSIONS });
  }
  // Page-only: on an out-of-process iframe a metrics override would resize the frame.
  if (fp.screen && fp.viewport) {
    cmds.push({
      method: 'Emulation.setDeviceMetricsOverride',
      params: {
        width: fp.viewport.width, height: fp.viewport.height,
        deviceScaleFactor: fp.devicePixelRatio ?? 1, mobile: false,
        screenWidth: fp.screen.width, screenHeight: fp.screen.height,
      },
      types: ['page'],
    });
  }
  if (!fp.clientHints?.mobile) cmds.push({ method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false }, types: ['page'] });
  return cmds;
}

/**
 * Chrome `--force-webrtc-ip-handling-policy` args. Only applied when a proxy is in use (or the mode asks for no UDP):
 * `disable_non_proxied_udp` stops WebRTC from sending UDP outside the proxy, i.e. no real-IP leak via STUN.
 * 'real' -> nothing. Without a proxy, 'masked' / {ip} add nothing (we cannot hide the real IP, only a proxy can).
 */
export function webrtcPolicyArgs(webrtc: FullFingerprint['webrtc'] | undefined, hasProxy: boolean): string[] {
  const policy = 'disable_non_proxied_udp';
  if (webrtc === 'real') return [];
  if (webrtc === 'disabled' || webrtc === 'disabled-udp') return [`--force-webrtc-ip-handling-policy=${policy}`];
  return hasProxy ? [`--force-webrtc-ip-handling-policy=${policy}`] : [];
}

/** Minimal client surface (CdpClient satisfies it); session-scoped send via the 3rd arg. */
export interface EmulationClient {
  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<T>;
  on(event: string, handler: (params: any, sessionId?: string) => void): () => void;
  /** CdpClient: invoked once the WebSocket is gone (overrides vanish with the session). */
  onceClosed?(handler: () => void): void;
}

export interface EmulationTargetInfo { targetId?: string; type: string; url?: string; openerId?: string }

export interface EmulationOptions {
  /** 'full' (default) or 'partial' (patched engines; see EmulationScope). */
  scope?: EmulationScope;
  /**
   * Called for every target (or the browser) whose emulation could not be applied. The target has already been closed/detached
   * (fail closed) by the time this runs. Use it to mark the profile degraded or stop it.
   */
  onFailure?(error: Error, target: EmulationTargetInfo): void;
  /** Grace period before a still-paused target is resumed anyway when command replies are withheld (ms, default 1500). */
  graceMs?: number;
}

export interface EmulationHandle {
  /** Commands that failed on a target type where they must work (empty on success). */
  failures: string[];
  /** Number of targets configured successfully so far. */
  readonly targetsConfigured: number;
  /** Number of targets/commands that failed (and were closed/detached) so far, including during startup. */
  readonly failureCount: number;
  /** Profile fields that cannot be applied natively on this engine (e.g. 'deviceMemory', 'availScreen'); see `emulationLimitations`. */
  readonly limitations: string[];
  /** Non-fatal problems setting the real window bounds (outerWidth/screenX coherence); the target is NOT closed for these. */
  windowFailures: string[];
  /** True once the CDP connection dropped: emulation is gone for every target of this browser. */
  readonly isClosed: boolean;
  /** Resolves when the CDP connection drops (never rejects; never resolves if the client cannot report closure). */
  readonly closed: Promise<void>;
  /** Run `cb` when the connection drops (immediately if it already has). Returns an unsubscribe function. */
  onClosed(cb: () => void): () => void;
  dispose(): void;
}

const SESSION_TYPES = new Set<string>(['page', 'iframe', 'worker', 'service_worker', 'shared_worker']);
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
/**
 * LIVE-FOUND: the locale override is per renderer PROCESS, not per target. A second target in a process that already has one
 * (every popup / same-site tab of this profile) gets "Another locale override is already in effect". All targets of a profile
 * want the same locale, so the override that is in effect IS the wanted one: not a failure. RESIDUAL GAP: if the target that
 * owns it closes first, the remaining targets of that process may lose the locale override (Intl locale, not the UA/languages).
 */
/** The target vanished while being configured (not an emulation failure). */
const BENIGN_LOCALE = /another locale override is already in effect/i;
const GONE = /session with given id not found|no session with given id|target closed|no target with given id|connection closed|inspected target navigated or closed/i;

/**
 * Apply the emulation to the browser behind `client` and to every future target. Keep the client connected: closing it
 * drops the overrides (observe via `handle.closed` / `handle.onClosed`). Resolves once all targets that existed at call time
 * are configured.
 *
 * FAIL CLOSED: a target whose emulation fails is closed (Target.closeTarget; detached when it cannot be closed, e.g. an
 * iframe - REMAINING GAP: such a detached iframe/worker then runs un-emulated) and reported through `opts.onFailure`,
 * `handle.failures` and `handle.failureCount`.
 *
 * KNOWN CHROMIUM QUIRK: for some new targets (observed: window.open(url, '_blank', 'noopener') popups) the replies to the
 * emulation commands are withheld until the target is resumed. Awaiting them one by one deadlocks the popup for the full CDP
 * timeout. The commands are therefore pipelined and, if the replies have not arrived after `graceMs`, the target is resumed
 * anyway (commands on a session are processed in order, so they still apply first) and their outcome is judged afterwards.
 */
export async function applyEmulation(client: EmulationClient, fp: FullFingerprint, opts: EmulationOptions = {}): Promise<EmulationHandle> {
  const scope = opts.scope ?? 'full';
  const cmds = buildEmulationCommands(fp, scope);
  const winBounds = windowBoundsFor(fp);
  const windowFailures: string[] = [];
  const failures: string[] = [];
  const inflight = new Set<Promise<void>>();
  const graceMs = opts.graceMs ?? 1500;
  let configured = 0, failureCount = 0;
  let disposed = false, closedFlag = false;
  const closeCbs = new Set<() => void>();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => { resolveClosed = r; });
  if (typeof client.onceClosed === 'function') {
    client.onceClosed(() => {
      closedFlag = true; resolveClosed();
      for (const cb of [...closeCbs]) { try { cb(); } catch { /* ignore */ } }
      closeCbs.clear();
    });
  }
  const report = (what: string[], target: EmulationTargetInfo) => {
    failureCount++;
    for (const w of what) failures.push(w);
    try { opts.onFailure?.(new Error(`emulation failed on ${target.type}: ${what.join('; ')}`), target); } catch { /* callback errors must not break emulation */ }
  };

  /** Fail closed: never leave a target running un-emulated if we can avoid it. */
  const failClosed = async (sessionId: string, target: EmulationTargetInfo) => {
    let done = false;
    if (target.targetId) { try { await client.send('Target.closeTarget', { targetId: target.targetId }); done = true; } catch { /* e.g. iframe */ } }
    if (!done) await client.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  };

  /** Real window geometry (browser-level commands; non-fatal: cosmetic coherence, not a privacy property). */
  const setWindow = async (targetId: string, b: { left: number; top: number; width: number; height: number }) => {
    try {
      const w = await client.send<{ windowId?: number }>('Browser.getWindowForTarget', { targetId });
      if (typeof w?.windowId !== 'number') return;
      await client.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } }).catch(() => undefined);
      await client.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: b });
    } catch (e) {
      const m = String((e as Error)?.message);
      if (!GONE.test(m)) windowFailures.push(`window:${m}`);
    }
  };

  /** Targets already configured through an auto-attached session. Later sessions on the same target (e.g. our own explicit attach)
   *  are skipped: they are not paused, would conflict ("Another locale override is already in effect") and must never fail the target. */
  const seen = new Set<string>();
  const configure = async (sessionId: string, type: string, waiting: boolean, ti?: { targetId?: string; url?: string; openerId?: string }) => {
    if (ti?.targetId) {
      if (seen.has(ti.targetId)) { if (waiting) await client.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined); return; }
      seen.add(ti.targetId);
    }
    const target: EmulationTargetInfo = { targetId: ti?.targetId, type, url: ti?.url, openerId: ti?.openerId };
    let resumed = false, failed = false;
    const resume = async () => { resumed = true; await client.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined); };
    try {
      if (!SESSION_TYPES.has(type)) return;
      const jobs: Array<Promise<string | null>> = [];
      const job = (label: string, p: Promise<unknown>) => jobs.push(p.then(() => null, (e: Error) => (GONE.test(String(e?.message)) || (label.endsWith('Emulation.setLocaleOverride') && BENIGN_LOCALE.test(String(e?.message))) ? null : `${label}: ${e?.message}`)));
      for (const c of cmds) {
        if (!c.types.includes(type as EmulationTargetType)) continue;
        job(`${type}:${c.method}`, client.send(c.method, c.params, sessionId));
      }
      if (type === 'page' || type === 'iframe' || type === 'worker' || type === 'shared_worker') {
        // nested targets (OOPIFs, dedicated workers) of this session must be configured before they run too
        job(`${type}:Target.setAutoAttach`, client.send('Target.setAutoAttach', AUTO_ATTACH, sessionId));
      }
      if (type === 'page' && winBounds && ti?.targetId) jobs.push(setWindow(ti.targetId, winBounds).then(() => null, () => null));
      const all = Promise.all(jobs);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([all.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), graceMs); })]);
      if (timer) clearTimeout(timer);
      if (!settled && waiting) await resume(); // replies withheld until resume (see KNOWN CHROMIUM QUIRK)
      const errs = (await all).filter((x): x is string => !!x);
      if (errs.length) { failed = true; report(errs, target); await failClosed(sessionId, target); return; }
      // LIVE-FOUND CHROMIUM QUIRK: the timezone override is not yet effective for the FIRST document of a target born with a URL
      // (Target.createTarget{url}) - parse-time scripts saw the real tz; every later navigation was correct. So a freshly created,
      // still-paused top-level page (no opener) is re-navigated to its own URL before it is resumed (GET; side effect: one extra
      // request for such tabs). Popups (opener set) were verified LIVE (test/live-emulation2.test.ts) to see the emulated timezone at
      // parse time already, incl. noopener popups, blob:/srcdoc iframes and dedicated/service workers: they are left alone.
      if (type === 'page' && waiting && !resumed && !ti?.openerId && /^https?:/i.test(ti?.url ?? '') && cmds.some((c) => c.method === 'Emulation.setTimezoneOverride')) {
        // not awaited: the reply can be withheld until the target is resumed (observed: 30s stall); commands on a session are processed in order
        // via about:blank so the second navigation is not de-duplicated against the pending identical one
        void client.send('Page.navigate', { url: 'about:blank' }, sessionId).catch(() => undefined);
        void client.send('Page.navigate', { url: ti!.url }, sessionId).catch(() => undefined);
      }
      configured++;
    } finally {
      // never leave a healthy target paused; a target that failed emulation is closed instead (fail closed)
      if (waiting && !resumed && !failed) await resume();
    }
  };

  const off = client.on('Target.attachedToTarget', (p: any, parentSession?: string) => {
    if (disposed) return;
    void parentSession;
    const run = configure(p.sessionId, p.targetInfo?.type, !!p.waitingForDebugger, p.targetInfo)
      .catch((e) => { report([`attach: ${(e as Error).message}`], { targetId: p.targetInfo?.targetId, type: String(p.targetInfo?.type), url: p.targetInfo?.url, openerId: p.targetInfo?.openerId }); });
    inflight.add(run);
    void run.finally(() => inflight.delete(run));
  });

  for (const c of cmds) {
    if (!c.types.includes('browser')) continue;
    try { await client.send(c.method, c.params); } catch (e) { report([`browser:${c.method}: ${(e as Error).message}`], { type: 'browser' }); }
  }
  await client.send('Target.setAutoAttach', AUTO_ATTACH);
  // Existing targets are announced as events right after the call; give them a tick, then drain.
  await new Promise((r) => setTimeout(r, 50));
  while (inflight.size) await Promise.all([...inflight]);

  return {
    failures,
    limitations: emulationLimitations(fp, scope),
    windowFailures,
    get targetsConfigured() { return configured; },
    get failureCount() { return failureCount; },
    get isClosed() { return closedFlag; },
    closed,
    onClosed(cb) { if (closedFlag) { cb(); return () => undefined; } closeCbs.add(cb); return () => { closeCbs.delete(cb); }; },
    dispose() { disposed = true; off(); },
  };
}
