import type { FingerprintConfig } from '../engine/adapter.js';

/** Per-parameter handling: real value, seeded noise, masked/spoofed value, or user-supplied. */
export type Mode = 'real' | 'noise' | 'masked' | 'custom' | 'blocked';

export interface FingerprintModes {
  canvas: Mode;
  webgl: Mode;
  webglMetadata: Mode;
  audio: Mode;
  clientRects: Mode;
  speechVoices: Mode;
  mediaDevices: Mode;
  webrtc: Mode;
  timezone: Mode;
  geolocation: Mode;
  languages: Mode;
  battery: Mode;
  /** Only present when a profile override sets it ('real' = the adapter omits the flag / CDP command). */
  hardwareConcurrency?: Mode;
  /** 'real' = the patched engine's font spoofing is disabled (--disable-spoofing=font). */
  fonts?: Mode;
}

export interface ClientHints {
  brands: { brand: string; version: string }[];
  fullVersionList: { brand: string; version: string }[];
  fullVersion: string;
  mobile: boolean;
  platform: 'Windows' | 'macOS' | 'Linux' | 'Android' | 'iOS';
  platformVersion: string;
  architecture: 'x86' | 'arm' | '';
  bitness: '64' | '';
  model: string;
  /** Always false on 64-bit Chrome; present for completeness (Sec-CH-UA-WoW64). */
  wow64?: boolean;
  /** Ready-to-send header values. */
  secChUa: string;
  secChUaMobile: '?0' | '?1';
  secChUaPlatform: string;
}

export interface MediaDevicesSpec {
  audioInputs: number;
  audioOutputs: number;
  videoInputs: number;
}

export interface NoiseSeeds {
  canvas: number;
  webgl: number;
  audio: number;
  clientRects: number;
  speechVoices: number;
}

/** Descriptive WebGL capability profile (approximate real-hardware values; not applied by the stock engine). */
export interface WebglProfile {
  maxTextureSize: number;
  maxCubeMapTextureSize: number;
  maxRenderbufferSize: number;
  maxViewportDims: [number, number];
  maxVertexAttribs: number;
  maxVertexUniformVectors: number;
  maxFragmentUniformVectors: number;
  maxVaryingVectors: number;
  maxCombinedTextureImageUnits: number;
  /** Supported extension counts (WebGL1 / WebGL2). */
  extensions: { webgl1: number; webgl2: number };
}

export interface FullFingerprint extends FingerprintConfig {
  userAgent: string;
  screen: { width: number; height: number };
  hardwareConcurrency: number;
  deviceMemory: number;
  gpu: { vendor: string; renderer: string };
  timezone: string;
  languages: string[];
  geolocation: { lat: number; lon: number; accuracy: number };
  webrtc: NonNullable<FingerprintConfig['webrtc']>;

  chromeMajor: number;
  platform: 'Win32' | 'MacIntel' | 'Linux x86_64' | 'Linux armv81' | 'iPhone' | 'iPad';
  clientHints: ClientHints;
  /** Window inner size; must fit inside screen. */
  viewport: { width: number; height: number };
  availScreen: { width: number; height: number };
  colorDepth: 24 | 30;
  devicePixelRatio: number;
  fonts: string[];
  modes: FingerprintModes;
  noiseSeeds: NoiseSeeds;
  mediaDevices: MediaDevicesSpec;
  portScanProtection: boolean;
  doNotTrack: boolean;
  /** Spoofed battery (null when mode is 'real'). */
  battery: { charging: boolean; level: number } | null;
  /** WebGL capability descriptor of the preset (absent on legacy fingerprints). */
  webgl?: WebglProfile;
  /** speechSynthesis voice names of the preset's OS (absent on legacy fingerprints). */
  speechVoices?: string[];
  /** When false, TLS ClientHello feature randomisation/spoofing is off. */
  tlsFeatures: boolean;
  /** Set ONLY by engine/mobile.ts applyMobileOverlay (Batch 5): this fingerprint emulates a mobile device on top of the desktop one. */
  mobile?: { device: string; family: 'android' | 'ios'; orientation: 'portrait' | 'landscape'; maxTouchPoints: number };
}

export interface GenerateOptions {
  seed: number;
  /** Constrains the preset choice when `preset` is not given. Required unless `preset` is given. */
  os?: FingerprintConfig['os'];
  /** Named hardware preset id (see presets.ts); overrides os selection. */
  preset?: string;
  /** ISO country code, e.g. "DE". Drives default timezone/locale/geolocation. */
  region?: string;
  /** BCP-47 locale, e.g. "de-DE". Overrides the region's default locale. */
  locale?: string;
  /** Chrome major version to emulate (default 157). */
  chromeMajor?: number;
}

export interface IpInfo {
  ip: string;
  timezone: string;
  country: string;
  lat: number;
  lon: number;
  languages: string[];
}
