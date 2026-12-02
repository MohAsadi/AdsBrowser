import type { EngineAdapter } from './adapter.js';

/**
 * WHAT THE ACTIVE ENGINE REALLY APPLIES, per fingerprint parameter. Single source of truth for the API (`GET /v1/fingerprint/capabilities`),
 * the launcher's `appliedOverrides` / `notApplied` lists and the UI badges. Nothing is classified by hope: every row below was verified
 * against the adapters (engine/fingerprintChromium.ts, stockChromium.ts, cdpEmulation.ts), the fingerprint-chromium README facts recorded in
 * README.md, and live runs (test/fp-live.test.ts) on stock Chrome 158 and fingerprint-chromium 148.
 *
 *   engine-flag  a command-line switch of the (patched) engine, or Chromium's own switch (e.g. --force-webrtc-ip-handling-policy)
 *   cdp          a native DevTools-protocol override applied to every target before page scripts (see cdpEmulation.ts)
 *   chrome-pref  a Chromium preference written into <userDataDir>/Default/Preferences before launch (engine/chromePrefs.ts)
 *   preset-only  the value comes from the hardware preset and is only used for coherence checks / reporting; the browser is NOT changed
 *   not-applied  nothing sets it on this engine; the browser shows its real value (or the engine's own, not controllable here)
 */
export type AppliedVia = 'engine-flag' | 'cdp' | 'chrome-pref' | 'preset-only' | 'not-applied';

export const PARAM_IDS = [
  'userAgent', 'platform', 'screen', 'languages', 'timezone', 'geolocation', 'webrtc', 'hardwareConcurrency', 'deviceMemory', 'gpu',
  'fonts', 'mediaDevices', 'speechVoices', 'battery', 'doNotTrack', 'canvas', 'webgl', 'audio', 'clientRects', 'portScanProtection', 'tls',
] as const;
export type ParamId = (typeof PARAM_IDS)[number];

export interface ParamCapability {
  applied: AppliedVia;
  /** Human-readable explanation (shown as the tooltip). */
  note: string;
  /** Override modes that make sense on this engine (always starts with 'auto'). Only 'auto' means the control cannot change anything. */
  modes: string[];
}
export interface FingerprintCapabilities {
  engine: string;
  kind: 'patched' | 'stock' | 'generic';
  params: Record<ParamId, ParamCapability>;
  /** The per-profile engine noise seed (`--fingerprint=<n>`), separate from the generation seed. */
  noiseSeed: ParamCapability;
}

export interface CapabilityContext {
  /** Headful window mode of the launch/profile. 'natural' (default for headful): screen/DPR are the real monitor's and cannot be applied. */
  windowMode?: 'natural' | 'emulated';
}

const cap = (applied: AppliedVia, note: string, modes: string[] = ['auto']): ParamCapability => ({ applied, note, modes });
const NO_ENGINE = 'This engine does not apply it.';

export function describeFingerprintCapabilities(adapter: Pick<EngineAdapter, 'id' | 'capabilities'>, ctx: CapabilityContext = {}): FingerprintCapabilities {
  const mode = adapter.capabilities?.cdpEmulation;
  const kind: FingerprintCapabilities['kind'] = mode === 'partial' ? 'patched' : mode === true ? 'stock' : 'generic';
  const natural = ctx.windowMode === 'natural';
  const screenNote = natural
    ? 'Natural window mode: the window shows the real monitor (size, work area, DPR). Switch the profile to "emulated" window mode (or start headless) to apply a custom screen.'
    : 'Applied through CDP device metrics / the headless virtual display (emulated window mode or headless). Cross-site iframes and screen.avail* depend on the mode; see start emulationLimitations.';
  const screen = cap(natural ? 'not-applied' : 'cdp', screenNote, ['auto', 'custom']);

  const common = {
    deviceMemory: cap('not-applied', 'No flag or CDP method sets navigator.deviceMemory (DevTools Emulation has no override). Stock Chrome reports the real value; fingerprint-chromium 148 derives its own value from the seed (observed live) and takes no input for it.'),
    mediaDevices: cap('not-applied', 'Device counts are generated for the preset but no engine/CDP path changes enumerateDevices().'),
    speechVoices: cap('not-applied', 'Voice lists are generated for the preset but no engine/CDP path changes speechSynthesis.getVoices().'),
    battery: cap('not-applied', 'Battery state is generated for the preset but no engine/CDP path changes navigator.getBattery().'),
    portScanProtection: cap('not-applied', 'No engine switch or CDP command implements port-scan protection; not available.'),
    tls: cap('not-applied', 'The TLS/JA3/HTTP2 fingerprint is a property of the browser binary and cannot be changed by a manager.'),
    doNotTrack: cap('chrome-pref', 'Written to Default/Preferences (enable_do_not_track) before launch; Chrome can only send DNT:1 or nothing ("0" does not exist). "auto" leaves the browser setting untouched.', ['auto', 'unset', 'on']),
  };

  if (kind === 'patched') {
    return {
      engine: adapter.id, kind,
      params: {
        userAgent: cap('cdp', 'The engine builds its own UA from its real Chromium version; a custom UA string/platform is applied over CDP and the client-hint version through --fingerprint-brand-version (live-verified). The page can still see the real engine version through feature checks.', ['auto', 'custom']),
        platform: cap('engine-flag', '--fingerprint-platform (+ --fingerprint-platform-version, --fingerprint-brand) from the preset OS. Change it by choosing another preset.'),
        screen,
        languages: cap('engine-flag', '--lang / --accept-lang plus the intl.accept_languages preference.', ['auto', 'real', 'custom']),
        timezone: cap('engine-flag', '--timezone (the engine applies it natively). "real" omits the flag.', ['auto', 'real', 'custom']),
        geolocation: cap('cdp', 'The engine has no geolocation: applied over CDP (override + permission). "blocked" denies the permission.', ['auto', 'real', 'blocked', 'custom']),
        webrtc: cap('engine-flag', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp for disabled/disabled-udp (identical) and always with a proxy; "real" removes it (not allowed with a proxy). Replacing the WebRTC IP is not applied by the engine.', ['auto', 'real', 'disabled-udp', 'disabled']),
        hardwareConcurrency: cap('engine-flag', '--fingerprint-hardware-concurrency. "real" omits the flag.', ['auto', 'real', 'custom']),
        deviceMemory: common.deviceMemory,
        gpu: cap('not-applied', 'The preset GPU is NOT pushed to the engine (no GPU flags since Chromium 144). Observed live on 148: the engine reports its OWN seed-derived UNMASKED_RENDERER, which need not match the preset; "WebGL real" shows the real GPU instead.'),
        fonts: cap('engine-flag', 'Per the engine README it spoofs fonts from the seed; "real" adds --disable-spoofing=font (not live-verified: the text-metrics probe did not react). A custom font list is not supported by the engine.', ['auto', 'real']),
        mediaDevices: common.mediaDevices, speechVoices: common.speechVoices, battery: common.battery,
        doNotTrack: common.doNotTrack,
        canvas: cap('engine-flag', 'Seed-driven canvas noise by the engine; "real" adds --disable-spoofing=canvas.', ['auto', 'real']),
        webgl: cap('engine-flag', 'Engine spoofs the WebGL renderer string by seed (observed live); "real" adds --disable-spoofing=gpu and shows the real GPU. It did NOT remove the WebGL pixel (readPixels) differences between seeds in the live probe.', ['auto', 'real']),
        audio: cap('engine-flag', 'Engine audio noise (coarse and seed-independent in the live probe; uniqueness across seeds is low, see README); "real" adds --disable-spoofing=audio and changes the output (live-verified).', ['auto', 'real']),
        clientRects: cap('engine-flag', 'Per the engine README it adds ClientRects noise; "real" adds --disable-spoofing=clientrects (not live-verified: the probe saw no noise on 148).', ['auto', 'real']),
        portScanProtection: common.portScanProtection, tls: common.tls,
      },
      noiseSeed: cap('engine-flag', 'Passed as --fingerprint=<seed>. One seed drives ALL engine noise (canvas, WebGL, audio, ClientRects, fonts): per-surface seeds do not exist.', ['auto', 'custom']),
    };
  }
  if (kind === 'stock') {
    const cdpOnly = (what: string) => cap('cdp', `Applied over CDP on every target (${what}). Consistency emulation, not detection resistance.`);
    const noNoise = cap('not-applied', 'Stock Chrome has no fingerprint noise: this surface always shows the real value.');
    return {
      engine: adapter.id, kind,
      params: {
        userAgent: cap('cdp', 'Emulation.setUserAgentOverride with client hints and navigator.platform. The real Chrome version still shows through feature checks.', ['auto', 'custom']),
        platform: cdpOnly('navigator.platform + UA/client-hint platform'),
        screen,
        languages: cap('cdp', 'Accept-Language, navigator.languages and locale over CDP, plus the intl.accept_languages preference.', ['auto', 'real', 'custom']),
        timezone: cap('cdp', 'Emulation.setTimezoneOverride on every target. "real" applies nothing.', ['auto', 'real', 'custom']),
        geolocation: cap('cdp', 'Emulation.setGeolocationOverride + permission. "blocked" denies the permission; "real" leaves Chrome\'s own prompt.', ['auto', 'real', 'blocked', 'custom']),
        webrtc: cap('engine-flag', 'Chromium --force-webrtc-ip-handling-policy: disabled/disabled-udp (identical) and always with a proxy; "real" removes it (not allowed with a proxy). Replacing the WebRTC IP is not possible.', ['auto', 'real', 'disabled-udp', 'disabled']),
        hardwareConcurrency: cap('cdp', 'Emulation.setHardwareConcurrencyOverride. "real" applies nothing.', ['auto', 'real', 'custom']),
        deviceMemory: common.deviceMemory,
        gpu: cap('not-applied', 'Stock Chrome shows the real GPU; the preset GPU is only a coherence reference.'),
        fonts: cap('not-applied', 'Stock Chrome shows the real installed fonts.'),
        mediaDevices: common.mediaDevices, speechVoices: common.speechVoices, battery: common.battery,
        doNotTrack: common.doNotTrack,
        canvas: noNoise, webgl: noNoise, audio: noNoise, clientRects: noNoise,
        portScanProtection: common.portScanProtection, tls: common.tls,
      },
      noiseSeed: cap('not-applied', 'Stock Chrome has no noise engine; there is nothing for a seed to drive.'),
    };
  }
  // Unknown adapter (e.g. a test engine): nothing is promised.
  const none = cap('not-applied', `${NO_ENGINE} (unknown engine "${adapter.id}": only the manager-side preset is recorded)`);
  const params = Object.fromEntries(PARAM_IDS.map((p) => [p, none])) as Record<ParamId, ParamCapability>;
  params.screen = cap('not-applied', NO_ENGINE);
  return { engine: adapter.id, kind, params, noiseSeed: none };
}
