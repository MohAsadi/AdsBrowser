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
}

export interface EngineAdapter {
  readonly id: string;
  /** Absolute path to the engine binary, or null if not installed. */
  locate(): Promise<string | null>;
  version(binary: string): Promise<string>;
  /** Pure function: turn a LaunchSpec into CLI args for this engine. */
  buildLaunchArgs(spec: LaunchSpec): string[];
}
