/** Pluggable browser engine. The manager never talks to a specific engine directly. */
export interface FingerprintConfig {
  seed: number;
  os: 'windows' | 'macos' | 'linux';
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
}

/** Launch URLs for a spec (never empty). */
export function startUrlArgs(spec: LaunchSpec): string[] {
  return spec.startUrls?.length ? [...spec.startUrls] : ['about:blank'];
}

/**
 * `--load-extension` args. NOTE: recent branded Chrome (137+) ignores --load-extension unless
 * DisableLoadExtensionCommandLineSwitch is disabled (added below); old headless mode never loaded
 * extensions and --headless=new support varies by build — verify against the vetted engine binary.
 */
export function extensionArgs(spec: LaunchSpec): string[] {
  const dirs = spec.extensionDirs ?? [];
  if (!dirs.length) return [];
  if (dirs.some((d) => d.includes(','))) throw new Error('Extension path must not contain a comma');
  return [`--load-extension=${dirs.join(',')}`, '--disable-features=DisableLoadExtensionCommandLineSwitch'];
}

export interface EngineAdapter {
  readonly id: string;
  /** Absolute path to the engine binary, or null if not installed. */
  locate(): Promise<string | null>;
  version(binary: string): Promise<string>;
  /** Pure function: turn a LaunchSpec into CLI args for this engine. */
  buildLaunchArgs(spec: LaunchSpec): string[];
}
