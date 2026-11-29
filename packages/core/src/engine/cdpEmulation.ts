import type { FullFingerprint } from '../fingerprint/types.js';

/**
 * CDP EMULATION LAYER for stock Chrome/Edge (opt-in via `EngineAdapter.capabilities.cdpEmulation`).
 *
 * Applies NATIVE DevTools-protocol overrides to every target (pages, same/cross-process iframes, dedicated/shared/service
 * workers) BEFORE page scripts run (Target.setAutoAttach + waitForDebuggerOnStart + runIfWaitingForDebugger):
 *   user agent + client hints (userAgentMetadata) + navigator.platform, Accept-Language/navigator.languages, locale,
 *   timezone, geolocation (+ permission grant), screen/viewport/DPR, navigator.hardwareConcurrency, touch off (desktop).
 * WebRTC IP handling is a browser launch flag (see `webrtcPolicyArgs`), not a CDP command.
 *
 * WHAT THIS IS NOT. This is CONSISTENCY emulation, not detection resistance. It does NOT cover and must not be sold as:
 *   canvas / WebGL / audio / ClientRects noise, WebGL vendor+renderer (UNMASKED_*), installed fonts, deviceMemory,
 *   speech voices, media devices, battery, screen.availWidth/availHeight, window.outerWidth/Height, TLS/JA3/HTTP2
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

/** Pure: the ordered list of CDP commands that make a stock browser report `fp`. Respects fp.modes === 'real'. */
export function buildEmulationCommands(fp: FullFingerprint): EmulationCommand[] {
  const cmds: EmulationCommand[] = [];
  const langs = fp.languages ?? [];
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
      wow64: false,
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
  if (fp.modes?.geolocation !== 'real' && fp.geolocation) {
    cmds.push({ method: 'Browser.grantPermissions', params: { permissions: ['geolocation'] }, types: ['browser'] });
    cmds.push({
      method: 'Emulation.setGeolocationOverride',
      params: { latitude: fp.geolocation.lat, longitude: fp.geolocation.lon, accuracy: fp.geolocation.accuracy },
      types: FRAMES,
    });
  }
  if (fp.hardwareConcurrency) {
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
  if (!ch?.mobile) cmds.push({ method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false }, types: ['page'] });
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
}

export interface EmulationHandle {
  /** Commands that failed on a target type where they must work (empty on success). */
  failures: string[];
  /** Number of targets configured so far. */
  readonly targetsConfigured: number;
  dispose(): void;
}

const SESSION_TYPES = new Set<string>(['page', 'iframe', 'worker', 'service_worker', 'shared_worker']);
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

/**
 * Apply the emulation to the browser behind `client` and to every future target. Keep the client connected: closing it
 * drops the overrides. Resolves once all targets that existed at call time are configured.
 */
export async function applyEmulation(client: EmulationClient, fp: FullFingerprint): Promise<EmulationHandle> {
  const cmds = buildEmulationCommands(fp);
  const failures: string[] = [];
  const inflight = new Set<Promise<void>>();
  let configured = 0;
  let disposed = false;

  const configure = async (sessionId: string, type: string, waiting: boolean, targetInfo?: { url?: string; openerId?: string }) => {
    try {
      if (SESSION_TYPES.has(type)) {
        for (const c of cmds) {
          if (!c.types.includes(type as EmulationTargetType)) continue;
          try { await client.send(c.method, c.params, sessionId); }
          catch (e) { failures.push(`${type}:${c.method}: ${(e as Error).message}`); }
        }
        if (type === 'page' || type === 'iframe' || type === 'worker' || type === 'shared_worker') {
          // nested targets (OOPIFs, dedicated workers) of this session must be configured before they run too
          await client.send('Target.setAutoAttach', AUTO_ATTACH, sessionId).catch((e: Error) => failures.push(`${type}:Target.setAutoAttach: ${e.message}`));
        }
        // LIVE-FOUND CHROMIUM QUIRK: the timezone override is not yet effective for the FIRST document of a target born with a URL
        // (Target.createTarget{url}) - parse-time scripts saw the real tz; every later navigation was correct. So a freshly created,
        // still-paused top-level page (no opener) is re-navigated to its own URL before it is resumed (GET; side effect: one extra
        // request for such tabs). Popups (opener set) share the opener's already-configured process and are left alone.
        const ti = targetInfo;
        if (type === 'page' && waiting && !ti?.openerId && /^https?:/i.test(ti?.url ?? '') && cmds.some((c) => c.method === 'Emulation.setTimezoneOverride')) {
          // not awaited: the reply can be withheld until the target is resumed (observed: 30s stall); commands on a session are processed in order
          // via about:blank so the second navigation is not de-duplicated against the pending identical one
          void client.send('Page.navigate', { url: 'about:blank' }, sessionId).catch(() => undefined);
          void client.send('Page.navigate', { url: ti!.url }, sessionId).catch(() => undefined);
        }
        configured++;
      }
    } finally {
      // never leave a target paused, even when configuring failed (failures are reported separately)
      if (waiting) await client.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
    }
  };

  const off = client.on('Target.attachedToTarget', (p: any, parentSession?: string) => {
    if (disposed) return;
    void parentSession;
    const run = configure(p.sessionId, p.targetInfo?.type, !!p.waitingForDebugger, p.targetInfo).catch((e) => { failures.push(`attach: ${(e as Error).message}`); });
    inflight.add(run);
    void run.finally(() => inflight.delete(run));
  });

  for (const c of cmds) {
    if (!c.types.includes('browser')) continue;
    try { await client.send(c.method, c.params); } catch (e) { failures.push(`browser:${c.method}: ${(e as Error).message}`); }
  }
  await client.send('Target.setAutoAttach', AUTO_ATTACH);
  // Existing targets are announced as events right after the call; give them a tick, then drain.
  await new Promise((r) => setTimeout(r, 50));
  while (inflight.size) await Promise.all([...inflight]);

  return {
    failures,
    get targetsConfigured() { return configured; },
    dispose() { disposed = true; off(); },
  };
}
