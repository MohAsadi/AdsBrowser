/** Pluggable browser engine. The manager never talks to a specific engine directly. */
export interface FingerprintConfig {
  seed: number;
  os: 'windows' | 'macos' | 'linux';
  /** Named hardware preset (src/fingerprint/presets.ts). Absent on legacy profiles. */
  preset?: string;
  userAgent?: string;
  screen?: { width: number; height: number };
  hardwareConcurrency?: number;
  deviceMemory?: number;
  gpu?: { vendor: string; renderer: string };
  timezone?: string;
  languages?: string[];
  geolocation?: { lat: number; lon: number; accuracy: number };
  webrtc?: 'masked' | 'real' | 'disabled' | 'disabled-udp' | { ip: string };
}

export interface ProxyConfig {
  type: 'http' | 'https' | 'socks4' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface LaunchSpec {
  profileId: string;
  userDataDir: string;
  fingerprint: FingerprintConfig;
  proxy?: ProxyConfig;
  headless?: boolean;
  remoteDebuggingPort?: number; // 0 = pick a free port
  /** URLs to open at launch (validated http/https/about:blank). Empty/undefined = about:blank. */
  startUrls?: string[];
  /** Absolute dirs of unpacked, integrity-checked extensions to load (see features/extensions). */
  extensionDirs?: string[];
  /**
   * Window behaviour of a HEADFUL start (ignored when headless: always emulated). 'natural' (default in the Launcher): do not pin the
   * window/screen to the preset (no --window-size/--window-position/--screen-info/--force-device-scale-factor). 'emulated': pin it.
   */
  windowMode?: 'natural' | 'emulated';
  /** Per-profile `--disable-spoofing` items (canvas, gpu, audio, clientrects, font) of a patched engine; merged with the adapter's own list. */
  disableSpoofing?: string[];
  /** Patched engines: full Chrome version for client hints (`--fingerprint-brand-version`), set when a custom UA changes the version. */
  brandVersion?: string;
}

/** Launch URLs for a spec (never empty). */
export function startUrlArgs(spec: LaunchSpec): string[] {
  return spec.startUrls?.length ? [...spec.startUrls] : ['about:blank'];
}

/**
 * `--load-extension` args (EngineAdapter.extensionLoading === 'flag'). Live-tested on this machine (Chrome 158,
 * Edge 158, headless=new): branded Chrome IGNORES this flag (even with DisableLoadExtensionCommandLineSwitch
 * disabled) -> the stock adapter uses CDP `Extensions.loadUnpacked` instead. Edge honours the flag.
 */
export function extensionArgs(spec: LaunchSpec): string[] {
  const dirs = spec.extensionDirs ?? [];
  if (!dirs.length) return [];
  if (dirs.some((d) => d.includes(','))) throw new Error('Extension path must not contain a comma');
  return [`--load-extension=${dirs.join(',')}`, '--disable-features=DisableLoadExtensionCommandLineSwitch'];
}

export interface EngineAdapter {
  readonly id: string;
  /**
   * How verified extensions get into the browser. 'flag' (default): --load-extension from buildLaunchArgs
   * (Chromium, fingerprint-chromium). 'cdp': the adapter does NOT pass the flag; the Launcher calls
   * `Extensions.loadUnpacked` on the browser websocket right after startup (installed branded Chrome ignores the flag).
   */
  readonly extensionLoading?: 'flag' | 'cdp';
  /**
   * `cdpEmulation: true` -> the Launcher applies the CDP emulation layer (engine/cdpEmulation.ts) after start: UA/client hints,
   * timezone, locale, geolocation, screen, hardwareConcurrency on every target. Patched engines leave this false/undefined.
   * NOT detection resistance (no canvas/WebGL/audio/fonts/TLS) - see cdpEmulation.ts.
   * `cdpEmulation: 'partial'` -> patched engine that already handles UA/client hints/platform/timezone/locale/languages/cores: the Launcher
   * applies ONLY what the engine lacks (geolocation + permission, device metrics/screen/DPR, window bounds, touch off).
   */
  readonly capabilities?: { cdpEmulation?: boolean | 'partial' };
  /** Absolute path to the engine binary, or null if not installed. */
  locate(): Promise<string | null>;
  version(binary: string): Promise<string>;
  /** Real Chromium major of the engine build (derived without executing it), when known. Used to generate the fingerprint the engine will really report. */
  chromeMajor?(binary: string): number | undefined;
  /** Pure function: turn a LaunchSpec into CLI args for this engine. */
  buildLaunchArgs(spec: LaunchSpec): string[];
}
