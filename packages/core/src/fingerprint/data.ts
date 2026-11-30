import type { FingerprintConfig } from '../engine/adapter.js';

export type OS = FingerprintConfig['os'];

export interface GpuEntry {
  vendor: string;
  renderer: string;
  /** hardwareConcurrency values plausible with this GPU. */
  cores: number[];
}

const win = (v: string, r: string, cores: number[]): GpuEntry => ({
  vendor: `Google Inc. (${v})`,
  renderer: `ANGLE (${v}, ${r} Direct3D11 vs_5_0 ps_5_0, D3D11)`,
  cores,
});

export const GPUS: Record<OS, GpuEntry[]> = {
  windows: [
    win('NVIDIA', 'NVIDIA GeForce GTX 1050 Ti (0x00001C82)', [4, 6, 8]),
    win('NVIDIA', 'NVIDIA GeForce GTX 1060 (0x00001C03)', [4, 6, 8, 12]),
    win('NVIDIA', 'NVIDIA GeForce GTX 1660 SUPER (0x000021C4)', [6, 8, 12]),
    win('NVIDIA', 'NVIDIA GeForce RTX 2060 (0x00001F08)', [6, 8, 12]),
    win('NVIDIA', 'NVIDIA GeForce RTX 3060 (0x00002504)', [8, 12, 16]),
    win('NVIDIA', 'NVIDIA GeForce RTX 3070 (0x00002484)', [8, 12, 16]),
    win('NVIDIA', 'NVIDIA GeForce RTX 4060 (0x00002882)', [8, 12, 16]),
    win('AMD', 'AMD Radeon RX 580 (0x000067DF)', [4, 6, 8, 12]),
    win('AMD', 'AMD Radeon RX 6600 (0x000073FF)', [6, 8, 12, 16]),
    win('AMD', 'AMD Radeon(TM) Graphics (0x00001638)', [4, 8, 12]),
    win('Intel', 'Intel(R) UHD Graphics 620 (0x00005917)', [2, 4, 8]),
    win('Intel', 'Intel(R) UHD Graphics 630 (0x00003E92)', [4, 6, 8, 12]),
    win('Intel', 'Intel(R) Iris(R) Xe Graphics (0x00009A49)', [4, 8, 12, 16]),
  ],
  macos: [
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', cores: [8] },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)', cores: [8, 10] },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', cores: [8] },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)', cores: [10, 12] },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)', cores: [8] },
    { vendor: 'Google Inc. (Intel Inc.)', renderer: 'ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics 645, OpenGL 4.1)', cores: [4, 8] },
    { vendor: 'Google Inc. (Intel Inc.)', renderer: 'ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics 655, OpenGL 4.1)', cores: [4, 8, 12] },
  ],
  linux: [
    { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)', cores: [4, 8] },
    { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)', cores: [4, 6, 8, 12] },
    { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) Xe Graphics (TGL GT2), OpenGL 4.6)', cores: [4, 8, 12, 16] },
    { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 580 Series (polaris10, LLVM 15.0.7, DRM 3.49), OpenGL 4.6)', cores: [6, 8, 12] },
    { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon Graphics (radeonsi, renoir, LLVM 15.0.7, DRM 3.49), OpenGL 4.6)', cores: [8, 12, 16] },
    { vendor: 'Google Inc. (NVIDIA Corporation)', renderer: 'ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1060/PCIe/SSE2, OpenGL 4.5.0)', cores: [6, 8, 12] },
    { vendor: 'Google Inc. (NVIDIA Corporation)', renderer: 'ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 3060/PCIe/SSE2, OpenGL 4.5.0)', cores: [8, 12, 16] },
  ],
};

/** Allowed deviceMemory (GB, reported max 8) per core count; Dolphin-style linkage. */
export function memoryOptionsForCores(cores: number): number[] {
  if (cores <= 2) return [2, 4, 8];
  if (cores <= 4) return [4, 8];
  return [8];
}
export const VALID_DEVICE_MEMORY = [0.25, 0.5, 1, 2, 4, 8];

export interface ScreenEntry {
  width: number;
  height: number;
  dpr: number;
  /** Vertical space taken by OS chrome (taskbar / menu bar / dock). */
  osChrome: number;
}

export const SCREENS: Record<OS, ScreenEntry[]> = {
  windows: [
    { width: 1920, height: 1080, dpr: 1, osChrome: 40 },
    { width: 1366, height: 768, dpr: 1, osChrome: 40 },
    { width: 1536, height: 864, dpr: 1.25, osChrome: 40 },
    { width: 1440, height: 900, dpr: 1, osChrome: 40 },
    { width: 1600, height: 900, dpr: 1, osChrome: 40 },
    { width: 2560, height: 1440, dpr: 1, osChrome: 40 },
    { width: 1920, height: 1200, dpr: 1, osChrome: 40 },
    { width: 1280, height: 720, dpr: 1.5, osChrome: 40 },
    { width: 2560, height: 1080, dpr: 1, osChrome: 40 },
  ],
  macos: [
    { width: 1440, height: 900, dpr: 2, osChrome: 25 },
    { width: 1512, height: 982, dpr: 2, osChrome: 37 },
    { width: 1470, height: 956, dpr: 2, osChrome: 37 },
    { width: 1728, height: 1117, dpr: 2, osChrome: 37 },
    { width: 1680, height: 1050, dpr: 2, osChrome: 25 },
    { width: 2560, height: 1440, dpr: 2, osChrome: 25 },
    { width: 1920, height: 1080, dpr: 2, osChrome: 25 },
  ],
  linux: [
    { width: 1920, height: 1080, dpr: 1, osChrome: 28 },
    { width: 1366, height: 768, dpr: 1, osChrome: 28 },
    { width: 2560, height: 1440, dpr: 1, osChrome: 28 },
    { width: 1600, height: 900, dpr: 1, osChrome: 28 },
    { width: 1680, height: 1050, dpr: 1, osChrome: 28 },
    { width: 3840, height: 2160, dpr: 1.5, osChrome: 28 },
  ],
};

export const FONTS: Record<OS, { base: string[]; optional: string[] }> = {
  windows: {
    base: ['Segoe UI', 'Calibri', 'Consolas', 'Cambria', 'Tahoma', 'Arial', 'Courier New', 'Times New Roman', 'Verdana', 'Georgia', 'Trebuchet MS', 'Segoe UI Emoji', 'Lucida Console'],
    optional: ['Candara', 'Corbel', 'Constantia', 'Franklin Gothic Medium', 'Palatino Linotype', 'Segoe Print', 'Segoe Script', 'Sylfaen', 'Microsoft Sans Serif', 'Comic Sans MS', 'Impact', 'Gabriola', 'Ebrima', 'MS Gothic', 'Malgun Gothic', 'Bahnschrift', 'Microsoft YaHei', 'Segoe UI Variable'],
  },
  macos: {
    base: ['Helvetica Neue', 'Menlo', 'Monaco', 'Apple Color Emoji', 'Lucida Grande', 'Helvetica', 'Geneva', 'Arial', 'Courier New', 'Times New Roman', 'Verdana', 'Georgia'],
    optional: ['Avenir', 'Avenir Next', 'Futura', 'Gill Sans', 'Optima', 'Palatino', 'Hoefler Text', 'Baskerville', 'American Typewriter', 'Didot', 'Copperplate', 'Papyrus', 'Marker Felt', 'Trebuchet MS', 'Comic Sans MS', 'Impact', 'Apple Symbols', 'PingFang SC', 'SF Pro Text', 'SF Pro Display', 'SF Mono'],
  },
  linux: {
    base: ['DejaVu Sans', 'DejaVu Sans Mono', 'DejaVu Serif', 'Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Noto Sans', 'Noto Serif', 'Ubuntu', 'Cantarell'],
    optional: ['Noto Color Emoji', 'Noto Sans Mono', 'FreeSans', 'FreeSerif', 'FreeMono', 'Droid Sans', 'Droid Sans Mono', 'Ubuntu Mono', 'Ubuntu Condensed', 'Nimbus Sans', 'Open Sans', 'Roboto', 'Lato', 'Source Code Pro'],
  },
};

/** Fonts that exist only on one OS (used for cross-OS leak detection). */
export const OS_EXCLUSIVE_FONTS: Record<OS, string[]> = {
  windows: ['Segoe UI', 'Calibri', 'Consolas', 'Cambria', 'Segoe UI Emoji', 'Lucida Console', 'Candara', 'Corbel', 'Constantia', 'Segoe Print', 'Segoe Script', 'Bahnschrift', 'Microsoft Sans Serif', 'Palatino Linotype', 'Franklin Gothic Medium', 'Microsoft YaHei', 'Segoe UI Variable'],
  macos: ['Helvetica Neue', 'Menlo', 'Monaco', 'Apple Color Emoji', 'Lucida Grande', 'Avenir', 'Avenir Next', 'Futura', 'Gill Sans', 'Optima', 'Hoefler Text', 'Apple Symbols', 'PingFang SC', 'Marker Felt', 'SF Pro Text', 'SF Pro Display', 'SF Mono'],
  linux: ['DejaVu Sans', 'DejaVu Sans Mono', 'DejaVu Serif', 'Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Ubuntu', 'Cantarell', 'Noto Color Emoji', 'FreeSans', 'FreeSerif', 'FreeMono'],
};

export interface RegionInfo {
  locale: string;
  timezones: string[];
  lat: number;
  lon: number;
}

export const REGIONS: Record<string, RegionInfo> = {
  US: { locale: 'en-US', timezones: ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'], lat: 40.7128, lon: -74.006 },
  GB: { locale: 'en-GB', timezones: ['Europe/London'], lat: 51.5074, lon: -0.1278 },
  DE: { locale: 'de-DE', timezones: ['Europe/Berlin'], lat: 52.52, lon: 13.405 },
  FR: { locale: 'fr-FR', timezones: ['Europe/Paris'], lat: 48.8566, lon: 2.3522 },
  ES: { locale: 'es-ES', timezones: ['Europe/Madrid'], lat: 40.4168, lon: -3.7038 },
  IT: { locale: 'it-IT', timezones: ['Europe/Rome'], lat: 41.9028, lon: 12.4964 },
  NL: { locale: 'nl-NL', timezones: ['Europe/Amsterdam'], lat: 52.3676, lon: 4.9041 },
  PL: { locale: 'pl-PL', timezones: ['Europe/Warsaw'], lat: 52.2297, lon: 21.0122 },
  UA: { locale: 'uk-UA', timezones: ['Europe/Kyiv'], lat: 50.4501, lon: 30.5234 },
  RU: { locale: 'ru-RU', timezones: ['Europe/Moscow'], lat: 55.7558, lon: 37.6173 },
  TR: { locale: 'tr-TR', timezones: ['Europe/Istanbul'], lat: 41.0082, lon: 28.9784 },
  BR: { locale: 'pt-BR', timezones: ['America/Sao_Paulo'], lat: -23.5505, lon: -46.6333 },
  MX: { locale: 'es-MX', timezones: ['America/Mexico_City'], lat: 19.4326, lon: -99.1332 },
  CA: { locale: 'en-CA', timezones: ['America/Toronto', 'America/Vancouver'], lat: 43.6532, lon: -79.3832 },
  IN: { locale: 'en-IN', timezones: ['Asia/Kolkata'], lat: 28.6139, lon: 77.209 },
  JP: { locale: 'ja-JP', timezones: ['Asia/Tokyo'], lat: 35.6762, lon: 139.6503 },
  AU: { locale: 'en-AU', timezones: ['Australia/Sydney', 'Australia/Melbourne'], lat: -33.8688, lon: 151.2093 },
};
