import type { FullFingerprint } from '../fingerprint/types.js';
import { mobileEmulationCommands, mobileLimitationKeys } from './mobile.js';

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
 *   speech voices, media devices, battery, HEADFUL screen.availWidth/availHeight and the cross-site-iframe screen (headless replaces the
 *   virtual display natively: --screen-info + Emulation.updateScreen, so there both ARE emulated; headful shows the real monitor), TLS/JA3/HTTP2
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
  /** Sent instead when `method` is rejected (e.g. a deprecated command an engine dropped); only its failure is a failure. */
  fallback?: { method: string; params: Record<string, unknown> };
}

const ALL_SESSIONS: EmulationTargetType[] = ['page', 'iframe', 'worker', 'service_worker', 'shared_worker'];
const FRAMES: EmulationTargetType[] = ['page', 'iframe'];

/** Window chrome (tab strip + toolbar, borders) added around the emulated viewport, per OS family. */
const WINDOW_CHROME: Record<string, { w: number; h: number }> = {
  Win32: { w: 16, h: 87 },
  MacIntel: { w: 0, h: 79 },
  'Linux x86_64': { w: 0, h: 74 },
};

/** Default OS "taskbar/menu bar" reserved from the screen when a profile carries no availScreen (matches presets.ts osChrome). */
const DEFAULT_OS_CHROME: Record<string, number> = { Win32: 40, MacIntel: 25, 'Linux x86_64': 28 };

export interface ScreenGeometry {
  /** Emulated screen in CSS px, its DPR, and the available area (screen minus taskbar/menu bar) in CSS px. */
  screen: { width: number; height: number };
  avail: { width: number; height: number };
  dpr: number;
  /** Reserved screen edges in CSS px: Windows taskbar at the bottom, macOS/Linux menu/top bar at the top. */
  insets: { top: number; left: number; bottom: number; right: number };
  /** Outer window bounds (CSS px) and the inner viewport. */
  window: { left: number; top: number; width: number; height: number };
  viewport: { width: number; height: number };
}

/**
 * Pure: everything about the emulated display that has to agree between the launch flags, the headless screen
 * (`Emulation.updateScreen`) and the per-page metrics override: screen, available area (never equal to the screen: a taskbar
 * or menu bar is reserved, as on every real desktop), DPR, outer window bounds (>= viewport, inside the available area where
 * it can be) and viewport. Null when the profile has no screen/viewport.
 */
export function screenGeometryFor(fp: Pick<FullFingerprint, 'screen' | 'viewport' | 'platform'> & Partial<Pick<FullFingerprint, 'availScreen' | 'devicePixelRatio'>>): ScreenGeometry | null {
  if (!fp.screen || !fp.viewport) return null;
  const { screen, viewport } = fp;
  const reserved = DEFAULT_OS_CHROME[fp.platform] ?? 30;
  const availW = Math.min(screen.width, fp.availScreen?.width ?? screen.width);
  let availH = Math.min(screen.height, fp.availScreen?.height ?? screen.height - reserved);
  if (availH >= screen.height && screen.height > reserved * 4) availH = screen.height - reserved; // availScreen == screen would be a tell
  const dh = screen.height - availH, dw = screen.width - availW;
  const insets = fp.platform === 'Win32' ? { top: 0, left: 0, bottom: dh, right: dw } : { top: dh, left: 0, bottom: 0, right: dw };
  const chrome = WINDOW_CHROME[fp.platform] ?? { w: 0, h: 80 };
  const width = Math.max(viewport.width, Math.min(availW, viewport.width + chrome.w));
  const height = Math.max(viewport.height, Math.min(availH, viewport.height + chrome.h));
  const left = Math.max(insets.left, Math.floor((screen.width - width) / 2));
  const top = Math.max(insets.top, Math.floor((screen.height - height) / 3));
  return {
    screen: { width: screen.width, height: screen.height }, avail: { width: availW, height: availH }, dpr: fp.devicePixelRatio ?? 1,
    insets, window: { left, top, width, height }, viewport: { width: viewport.width, height: viewport.height },
  };
}

/**
 * Pure: the real OS-window bounds that make `window.outerWidth/outerHeight/screenX/screenY` coherent with the emulated
 * viewport (outer = viewport + plausible chrome, never above the emulated available area unless the viewport itself needs it, so
 * outer >= inner always holds). Null when the profile has no screen/viewport.
 */
export function windowBoundsFor(fp: Pick<FullFingerprint, 'screen' | 'viewport' | 'platform'> & Partial<Pick<FullFingerprint, 'availScreen' | 'devicePixelRatio'>>): { left: number; top: number; width: number; height: number } | null {
  return screenGeometryFor(fp)?.window ?? null;
}

/**
 * Fixed non-client area of a headless=new window (CSS px): outer window size minus the page's layout viewport. Engine dependent
 * (measured: fingerprint-chromium/Chromium 150: 18x130, stock Chrome 158: 18x96), so it is only the launch-time GUESS; the emulation
 * layer measures the real value on the first page and corrects the window (see applyEmulation).
 */
export const HEADLESS_CHROME_GUESS = { w: 18, h: 130 };

/**
 * Pure: window bounds for a headless profile whose virtual display is native. Here the window is sized so that the page's NATURAL
 * layout viewport equals the profile viewport (outer = viewport + the window's non-client area): every target (new tab, popup, iframe)
 * is born with the right media-query/innerWidth values, no size command racing the first paint. The outer window may therefore
 * exceed the screen by the non-client width (a maximised real Windows Chrome does too: outerWidth = screen + 16).
 */
export function nativeWindowBounds(g: ScreenGeometry, chrome: { w: number; h: number } = HEADLESS_CHROME_GUESS): { left: number; top: number; width: number; height: number } {
  const width = g.viewport.width + chrome.w, height = g.viewport.height + chrome.h;
  return {
    left: Math.max(0, Math.floor((g.screen.width - width) / 2)),
    top: Math.max(g.insets.top, Math.min(Math.floor((g.screen.height - height) / 3), g.screen.height - height)),
    width, height,
  };
}

/**
 * Chrome launch flags that make the REAL browser geometry match the profile from the very first frame, so nothing depends on
 * post-launch CDP timing:
 *  - headless: `--screen-info={WxH devicePixelRatio=D colorDepth=C workAreaLeft/Top/Right/Bottom=N}` - the virtual display
 *    (W,H and the work-area insets are PHYSICAL px = css * DPR; verified live on Chrome 150 and 158 headless=new). window.screen
 *    (incl. availWidth/availHeight, so a taskbar exists), device-width/height media queries and EVERY frame (cross-site iframes
 *    included) report it. Do NOT combine it with `--force-device-scale-factor` (the screen is then divided by the DPR twice).
 *    `--window-size/--window-position`: viewport + the window's non-client area (see nativeWindowBounds).
 *  - headful: `--window-size/--window-position` (outer bounds, clamped to the screen) and `--force-device-scale-factor=D`; the real
 *    display cannot be replaced, the CDP layer emulates the screen on page targets only.
 * Empty when the profile has no screen/viewport, and for a headful window in 'natural' mode (see below).
 */
export function geometryLaunchArgs(fp: Partial<Pick<FullFingerprint, 'screen' | 'viewport' | 'platform' | 'availScreen' | 'devicePixelRatio' | 'colorDepth'>>, headless: boolean | undefined, windowMode?: 'natural' | 'emulated'): string[] {
  // HEADFUL + 'natural': a normal resizable window on the real monitor (real size, DPR and work area). No --window-size/--window-position/
  // --force-device-scale-factor: they would clip or rescale the window to the preset. Headless is always emulated.
  if (!headless && windowMode === 'natural') return [];
  if (!fp.screen || !fp.viewport || !fp.platform) return [];
  const g = screenGeometryFor(fp as Pick<FullFingerprint, 'screen' | 'viewport' | 'platform'>);
  if (!g) return [];
  if (headless) {
    const w = nativeWindowBounds(g);
    const phys = (css: number) => Math.round(css * g.dpr);
    const insets = (['Left', 'Top', 'Right', 'Bottom'] as const).filter((k) => g.insets[k.toLowerCase() as 'left']).map((k) => ` workArea${k}=${phys(g.insets[k.toLowerCase() as 'left'])}`).join('');
    return [
      `--window-size=${w.width},${w.height}`, `--window-position=${w.left},${w.top}`,
      `--screen-info={${phys(g.screen.width)}x${phys(g.screen.height)} devicePixelRatio=${g.dpr}${fp.colorDepth ? ` colorDepth=${fp.colorDepth}` : ''}${insets}}`,
    ];
  }
  const args = [`--window-size=${g.window.width},${g.window.height}`, `--window-position=${g.window.left},${g.window.top}`];
  args.push(`--force-device-scale-factor=${g.dpr}`); // also for 1: the real display may be scaled (e.g. 125%)
  return args;
}

/** CDP params for `Emulation.updateScreen` (headless only; PHYSICAL px) that set the primary virtual display to the profile's, work area included. */
export function updateScreenParams(g: ScreenGeometry, screenId: string): Record<string, unknown> {
  const p = (css: number) => Math.round(css * g.dpr);
  return {
    screenId, left: 0, top: 0, width: p(g.screen.width), height: p(g.screen.height), devicePixelRatio: g.dpr,
    workAreaInsets: { top: p(g.insets.top), left: p(g.insets.left), bottom: p(g.insets.bottom), right: p(g.insets.right) },
  };
}

/**
 * Profile fields this layer CANNOT apply natively on a stock engine (no CDP method exists; JS injection is deliberately not used).
 * Verified against the DevTools protocol of Chrome 158 (GET /json/protocol): Emulation has no deviceMemory / availScreen
 * override (setNavigatorOverrides is platform-only and deprecated; addScreen/updateScreen are headless-only and do not
 * feed Emulation.setDeviceMetricsOverride's screen), and setDeviceMetricsOverride must stay page-only (see below).
 */
export function emulationLimitations(fp: Partial<FullFingerprint>, scope: EmulationScope = 'full', o: { nativeScreen?: boolean; natural?: boolean } = {}): string[] {
  const l: string[] = [];
  if (fp.deviceMemory !== undefined) l.push('deviceMemory');
  // Natural window mode: nothing about the display is emulated; screen size, work area and DPR are the real monitor's.
  if (o.natural) l.push('screen', 'availScreen', 'devicePixelRatio');
  else
  // availScreen / cross-site iframe screen are only unreachable when the virtual display could not be replaced (headful: the real monitor shows through)
  if (fp.screen && !o.nativeScreen) l.push('availScreen', 'crossSiteIframeScreen');
  // Patched engine (README, fingerprint-chromium): WebGL vendor/renderer spoofing is Linux-only, so on other OS profiles it is NOT applied.
  if ((scope === 'partial' || scope === 'geo') && fp.platform !== 'Linux x86_64' && fp.gpu) l.push('webglMetadata');
  return l;
}

/**
 * 'full' (default, stock engines): every override. 'partial' (patched engines): ONLY what such an engine lacks - geolocation (+permission),
 * device metrics (screen/viewport/DPR), window bounds, touch off. UA/client hints/platform/timezone/locale/languages/hardwareConcurrency
 * are NOT touched (the engine applies them; double-spoofing would create inconsistencies).
 */
export type EmulationScope = 'full' | 'partial' | 'geo';
/**
 * 'geo' = 'partial' minus everything geometric: ONLY geolocation (+permission). Used by patched engines in a headful 'natural' window,
 * where the viewport/window must stay free (a metrics override would lock the viewport and break resizing).
 * With `natural: true` the 'full' scope (stock engines) likewise skips device metrics, window bounds and the virtual display.
 */

/** Pure: the ordered list of CDP commands that make a stock browser report `fp`. Respects fp.modes === 'real'. */
export function buildEmulationCommands(fp: FullFingerprint, scope: EmulationScope = 'full', o: { nativeScreen?: boolean; natural?: boolean; uaOverride?: boolean } = {}): EmulationCommand[] {
  const cmds: EmulationCommand[] = [];
  const full = scope === 'full';
  const langs = fp.languages ?? [];
  if (full || o.uaOverride) {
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
  }
  if (full) {
    if (fp.modes?.timezone !== 'real' && fp.timezone) {
      cmds.push({ method: 'Emulation.setTimezoneOverride', params: { timezoneId: fp.timezone }, types: ALL_SESSIONS });
    }
    if (fp.modes?.languages !== 'real' && langs[0]) {
      cmds.push({ method: 'Emulation.setLocaleOverride', params: { locale: langs[0] }, types: FRAMES });
    }
  }
  if (fp.modes?.geolocation === 'blocked') {
    // Native CDP: the page gets PERMISSION_DENIED (verified live on stock Chrome 158 and fingerprint-chromium 148).
    cmds.push({ method: 'Browser.setPermission', params: { permission: { name: 'geolocation' }, setting: 'denied' }, types: ['browser'] });
  } else if (fp.modes?.geolocation !== 'real' && fp.geolocation) {
    cmds.push({ method: 'Browser.grantPermissions', params: { permissions: ['geolocation'] }, types: ['browser'] });
    cmds.push({
      method: 'Emulation.setGeolocationOverride',
      params: { latitude: fp.geolocation.lat, longitude: fp.geolocation.lon, accuracy: fp.geolocation.accuracy },
      types: FRAMES,
    });
  }
  if (full && fp.hardwareConcurrency && fp.modes?.hardwareConcurrency !== 'real') {
    cmds.push({ method: 'Emulation.setHardwareConcurrencyOverride', params: { hardwareConcurrency: fp.hardwareConcurrency }, types: ALL_SESSIONS });
  }
  if (scope === 'geo' || o.natural) return cmds; // natural window: no metrics override, no touch override (the real display/input stay)
  // Batch 5 mobile device overlay: always the full-metrics override (mobile:true), never the headless setVisibleSize corrector.
  if (fp.mobile) { cmds.push(...mobileEmulationCommands(fp)); return cmds; }
  // Page-only: on an out-of-process iframe a metrics override would resize the frame.
  if (fp.screen && fp.viewport) {
    const metrics = { width: fp.viewport.width, height: fp.viewport.height, deviceScaleFactor: fp.devicePixelRatio ?? 1, mobile: false };
    if (o.nativeScreen) {
      // The virtual display (screen, DPR, work area) is already the profile's and the window is sized (launch flags + calibration) so the natural
      // layout viewport equals the profile viewport (exact at whole-pixel DPRs: new tabs/popups are born right). Only a CORRECTOR remains for the
      // +-2 css px the window rounds to at fractional DPR: setDeviceMetricsOverride would reset availWidth/availHeight to the screen size (a missing
      // taskbar is a CreepJS "lower entropy" tell), so the VISIBLE SIZE is set instead (verified live: avail kept; applied after the resize).
      cmds.push({ method: 'Emulation.setVisibleSize', params: { width: metrics.width, height: metrics.height }, types: ['page'], fallback: { method: 'Emulation.setDeviceMetricsOverride', params: metrics } });
    } else {
      cmds.push({ method: 'Emulation.setDeviceMetricsOverride', params: { ...metrics, screenWidth: fp.screen.width, screenHeight: fp.screen.height }, types: ['page'] });
    }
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
  /** 'full' (default), 'partial' (patched engines) or 'geo' (patched engine, natural window); see EmulationScope. */
  scope?: EmulationScope;
  /** Headful natural window: never replace the virtual display, never set device metrics or window bounds (the user may resize freely). */
  natural?: boolean;
  /**
   * Called for every target (or the browser) whose emulation could not be applied. The target has already been closed/detached
   * (fail closed) by the time this runs. Use it to mark the profile degraded or stop it.
   */
  onFailure?(error: Error, target: EmulationTargetInfo): void;
  /** Grace period before a still-paused target is resumed anyway when command replies are withheld (ms, default 1500). */
  graceMs?: number;
  /** Patched engines: ALSO apply the user agent / client hints / navigator.platform override (a custom UA on a profile). */
  uaOverride?: boolean;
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
  /** True when the (headless) virtual display itself was replaced: screen/avail/DPR are right in every frame, cross-site iframes included. */
  readonly nativeScreen: boolean;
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
  const natural = opts.natural === true || scope === 'geo';
  const geo = natural || fp.mobile ? null : screenGeometryFor(fp); // a mobile device is emulated by metrics only (no window/virtual-display resize)
  const winBounds = geo?.window ?? null;
  // Headless: replace the virtual display itself (screen, DPR, work area) BEFORE any page paints, for every frame incl. cross-site iframes.
  let nativeScreen = false;
  if (geo) {
    try {
      const infos = await client.send<{ screenInfos?: Array<{ id: string; isPrimary?: boolean }> }>('Emulation.getScreenInfos');
      const primary = infos.screenInfos?.find((x) => x.isPrimary) ?? infos.screenInfos?.[0];
      if (primary) { await client.send('Emulation.updateScreen', updateScreenParams(geo, primary.id)); nativeScreen = true; }
    } catch { /* headful (or an engine without the headless screen API): CDP metrics override on page targets only */ }
  }
  const cmds = buildEmulationCommands(fp, scope, { nativeScreen, natural, uaOverride: opts.uaOverride === true });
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

  /** Measured non-client area of this engine's headless window (outer - layout viewport), from the first (unpaused) page. */
  let chromeDelta: { w: number; h: number } | undefined;
  const calibrate = async (sessionId: string, targetId: string) => {
    try {
      const w = await client.send<{ bounds: { width: number; height: number } }>('Browser.getWindowForTarget', { targetId });
      const m = await client.send<{ cssLayoutViewport?: { clientWidth: number; clientHeight: number } }>('Page.getLayoutMetrics', {}, sessionId);
      const v = m.cssLayoutViewport;
      if (w?.bounds && v && v.clientWidth > 0 && v.clientHeight > 0) {
        const d = { w: Math.round(w.bounds.width - v.clientWidth), h: Math.round(w.bounds.height - v.clientHeight) };
        if (d.w >= 0 && d.w < 200 && d.h >= 0 && d.h < 400) chromeDelta = d;
      }
    } catch { /* keep the guess */ }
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
      // The real window is resized first: a window resize resets the page's visible-size override, so the override must come after it.
      const winP: Promise<unknown> = type === 'page' && winBounds && ti?.targetId
        ? (async () => {
          if (nativeScreen && geo && !chromeDelta && !waiting) await calibrate(sessionId, ti.targetId!);
          await setWindow(ti.targetId!, nativeScreen && geo ? nativeWindowBounds(geo, chromeDelta ?? HEADLESS_CHROME_GUESS) : winBounds);
        })().then(() => null, () => null)
        : Promise.resolve();
      for (const c of cmds) {
        if (!c.types.includes(type as EmulationTargetType)) continue;
        const fb = c.fallback;
        const send = () => (fb ? client.send(c.method, c.params, sessionId).catch(() => client.send(fb.method, fb.params, sessionId)) : client.send(c.method, c.params, sessionId));
        job(`${type}:${c.method}`, c.method === 'Emulation.setVisibleSize' ? winP.then(send) : send());
      }
      if (type === 'page' || type === 'iframe' || type === 'worker' || type === 'shared_worker') {
        // nested targets (OOPIFs, dedicated workers) of this session must be configured before they run too
        job(`${type}:Target.setAutoAttach`, client.send('Target.setAutoAttach', AUTO_ATTACH, sessionId));
      }
      jobs.push(winP.then(() => null));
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
    limitations: [...emulationLimitations(fp, scope, { nativeScreen, natural }), ...(fp.mobile ? mobileLimitationKeys() : [])],
    nativeScreen,
    windowFailures,
    get targetsConfigured() { return configured; },
    get failureCount() { return failureCount; },
    get isClosed() { return closedFlag; },
    closed,
    onClosed(cb) { if (closedFlag) { cb(); return () => undefined; } closeCbs.add(cb); return () => { closeCbs.delete(cb); }; },
    dispose() { disposed = true; off(); },
  };
}
