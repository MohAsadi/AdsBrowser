import { FONTS } from './data.js';
import type { OS, ScreenEntry } from './data.js';
import type { WebglProfile } from './types.js';

/**
 * Hardware coherence matrix. A preset fixes, TOGETHER, everything that must agree on one real machine:
 * OS + UA/Client-Hints platform, GPU strings (exact ANGLE format real Chrome reports on that OS), WebGL limits,
 * core/memory sets, screens + devicePixelRatio, installed fonts, speech voices, media devices and battery presence.
 * WebGL numbers are approximations of typical real-hardware values (descriptive; the stock engine does not apply them).
 */
export interface HardwarePreset {
  id: string;
  label: string;
  os: OS;
  /** Relative market share used for weighted seeded selection (within an OS, or overall). */
  weight: number;
  formFactor: 'laptop' | 'desktop';
  platform: 'Win32' | 'MacIntel' | 'Linux x86_64';
  /** Client-Hints architecture ('arm' only for Apple Silicon); bitness is always '64', wow64 false, model ''. */
  architecture: 'x86' | 'arm';
  /** Sec-CH-UA-Platform-Version candidates (Win10 = 10.0.0; Win11 = 13+; macOS 13-15; Linux kernel). */
  platformVersions: string[];
  gpu: { vendor: string; renderer: string };
  webgl: WebglProfile;
  /** hardwareConcurrency candidates. */
  cores: number[];
  /** deviceMemory candidates (Chrome reports at most 8). */
  memory: number[];
  screens: ScreenEntry[];
  /** Fonts of this preset's OS that this OS *version* lacks. */
  fontsExclude: string[];
  voices: string[];
  /** [min, max] device counts. */
  media: { audioIn: [number, number]; audioOut: [number, number]; video: [number, number] };
}

const d3d = (v: string, r: string) => ({ vendor: `Google Inc. (${v})`, renderer: `ANGLE (${v}, ${r} Direct3D11 vs_5_0 ps_5_0, D3D11)` });
const metal = (chip: string) => ({ vendor: 'Google Inc. (Apple)', renderer: `ANGLE (Apple, ANGLE Metal Renderer: ${chip}, Unspecified Version)` });

const GL_NVIDIA_D3D: WebglProfile = { maxTextureSize: 16384, maxCubeMapTextureSize: 16384, maxRenderbufferSize: 16384, maxViewportDims: [32767, 32767], maxVertexAttribs: 16, maxVertexUniformVectors: 4095, maxFragmentUniformVectors: 1024, maxVaryingVectors: 30, maxCombinedTextureImageUnits: 32, extensions: { webgl1: 31, webgl2: 33 } };
const GL_AMD_D3D: WebglProfile = { ...GL_NVIDIA_D3D, maxViewportDims: [16384, 16384], extensions: { webgl1: 30, webgl2: 32 } };
const GL_INTEL_D3D: WebglProfile = { ...GL_NVIDIA_D3D, maxViewportDims: [16384, 16384], extensions: { webgl1: 29, webgl2: 32 } };
const GL_APPLE: WebglProfile = { maxTextureSize: 16384, maxCubeMapTextureSize: 16384, maxRenderbufferSize: 16384, maxViewportDims: [16384, 16384], maxVertexAttribs: 16, maxVertexUniformVectors: 1024, maxFragmentUniformVectors: 1024, maxVaryingVectors: 31, maxCombinedTextureImageUnits: 32, extensions: { webgl1: 30, webgl2: 33 } };
const GL_MESA: WebglProfile = { maxTextureSize: 16384, maxCubeMapTextureSize: 16384, maxRenderbufferSize: 16384, maxViewportDims: [16384, 16384], maxVertexAttribs: 16, maxVertexUniformVectors: 1024, maxFragmentUniformVectors: 1024, maxVaryingVectors: 30, maxCombinedTextureImageUnits: 32, extensions: { webgl1: 29, webgl2: 31 } };
const GL_NVIDIA_GL: WebglProfile = { ...GL_MESA, maxViewportDims: [32768, 32768], maxVertexUniformVectors: 4096, maxFragmentUniformVectors: 4096, extensions: { webgl1: 31, webgl2: 33 } };

const WIN_DESKTOP_SCREENS: ScreenEntry[] = [
  { width: 1920, height: 1080, dpr: 1, osChrome: 40 },
  { width: 2560, height: 1440, dpr: 1, osChrome: 40 },
  { width: 1920, height: 1080, dpr: 1.25, osChrome: 40 },
  { width: 2560, height: 1440, dpr: 1.25, osChrome: 40 },
  { width: 2560, height: 1440, dpr: 1.5, osChrome: 40 },
  { width: 1920, height: 1200, dpr: 1, osChrome: 40 },
  { width: 1536, height: 864, dpr: 1.25, osChrome: 40 },
  { width: 1280, height: 720, dpr: 1.5, osChrome: 40 },
];
const WIN_LAPTOP_SCREENS: ScreenEntry[] = [
  { width: 1920, height: 1080, dpr: 1, osChrome: 40 },
  { width: 1536, height: 864, dpr: 1.25, osChrome: 40 },
  { width: 1366, height: 768, dpr: 1, osChrome: 40 },
  { width: 1280, height: 720, dpr: 1.5, osChrome: 40 },
  { width: 1707, height: 960, dpr: 1.5, osChrome: 40 },
  { width: 1600, height: 900, dpr: 1, osChrome: 40 },
  { width: 1920, height: 1080, dpr: 1.25, osChrome: 40 },
  { width: 2560, height: 1440, dpr: 1, osChrome: 40 },
];
const MAC_SCREENS: ScreenEntry[] = [
  { width: 1440, height: 900, dpr: 2, osChrome: 25 },
  { width: 1470, height: 956, dpr: 2, osChrome: 37 },
  { width: 1512, height: 982, dpr: 2, osChrome: 37 },
  { width: 1728, height: 1117, dpr: 2, osChrome: 37 },
  { width: 1680, height: 1050, dpr: 2, osChrome: 25 },
  { width: 2560, height: 1440, dpr: 2, osChrome: 25 },
  { width: 1920, height: 1080, dpr: 2, osChrome: 25 },
];
const LINUX_SCREENS: ScreenEntry[] = [
  { width: 1920, height: 1080, dpr: 1, osChrome: 28 },
  { width: 1366, height: 768, dpr: 1, osChrome: 28 },
  { width: 2560, height: 1440, dpr: 1, osChrome: 28 },
  { width: 1600, height: 900, dpr: 1, osChrome: 28 },
  { width: 1920, height: 1080, dpr: 1.25, osChrome: 28 },
  { width: 2560, height: 1440, dpr: 1.5, osChrome: 28 },
  { width: 1680, height: 1050, dpr: 1, osChrome: 28 },
  { width: 1440, height: 900, dpr: 1, osChrome: 28 },
];

const WIN_VOICES = ['Microsoft David - English (United States)', 'Microsoft Zira - English (United States)', 'Microsoft Mark - English (United States)', 'Google US English', 'Google UK English Female'];
const MAC_VOICES = ['Alex', 'Samantha', 'Victoria', 'Daniel', 'Karen', 'Fred', 'Google US English', 'Google UK English Female'];
const LINUX_VOICES = ['Google US English', 'Google UK English Female', 'Google UK English Male', 'Google Deutsch', 'Google français'];

const MEDIA_LAPTOP: HardwarePreset['media'] = { audioIn: [1, 2], audioOut: [1, 3], video: [1, 1] };
const MEDIA_DESKTOP: HardwarePreset['media'] = { audioIn: [1, 2], audioOut: [1, 3], video: [0, 1] };

const WIN10_PV = ['10.0.0'];
const WIN11_PV = ['13.0.0', '15.0.0', '19.0.0'];
const MAC_PV = ['13.6.0', '14.5.0', '15.1.0'];
const LINUX_PV = ['5.15.0', '6.5.0', '6.8.0'];

type Spec = Pick<HardwarePreset, 'id' | 'label' | 'os' | 'weight' | 'formFactor' | 'architecture' | 'platformVersions' | 'gpu' | 'webgl' | 'cores'> & Partial<HardwarePreset>;

function mk(p: Spec): HardwarePreset {
  const os = p.os;
  const laptop = p.formFactor === 'laptop';
  return {
    platform: os === 'windows' ? 'Win32' : os === 'macos' ? 'MacIntel' : 'Linux x86_64',
    // Windows 10 lacks the Windows 11 UI font.
    fontsExclude: os === 'windows' && p.platformVersions[0] === '10.0.0' ? ['Segoe UI Variable'] : [],
    voices: os === 'windows' ? WIN_VOICES : os === 'macos' ? MAC_VOICES : LINUX_VOICES,
    media: laptop ? MEDIA_LAPTOP : MEDIA_DESKTOP,
    screens: os === 'windows' ? (laptop ? WIN_LAPTOP_SCREENS : WIN_DESKTOP_SCREENS) : os === 'macos' ? MAC_SCREENS : LINUX_SCREENS,
    memory: [8],
    ...p,
  };
}

const LIST: HardwarePreset[] = [
  mk({ id: 'Win11_Nvidia_RTX3060', label: 'Windows 11, NVIDIA GeForce RTX 3060 desktop', os: 'windows', weight: 12, formFactor: 'desktop', architecture: 'x86', platformVersions: WIN11_PV, gpu: d3d('NVIDIA', 'NVIDIA GeForce RTX 3060 (0x00002504)'), webgl: GL_NVIDIA_D3D, cores: [8, 12, 16] }),
  mk({ id: 'Win11_Nvidia_RTX4060', label: 'Windows 11, NVIDIA GeForce RTX 4060 desktop', os: 'windows', weight: 8, formFactor: 'desktop', architecture: 'x86', platformVersions: WIN11_PV, gpu: d3d('NVIDIA', 'NVIDIA GeForce RTX 4060 (0x00002882)'), webgl: GL_NVIDIA_D3D, cores: [8, 12, 16] }),
  mk({ id: 'Win11_Nvidia_RTX3070', label: 'Windows 11, NVIDIA GeForce RTX 3070 desktop', os: 'windows', weight: 4, formFactor: 'desktop', architecture: 'x86', platformVersions: WIN11_PV, gpu: d3d('NVIDIA', 'NVIDIA GeForce RTX 3070 (0x00002484)'), webgl: GL_NVIDIA_D3D, cores: [8, 12, 16] }),
  mk({ id: 'Win10_Nvidia_GTX1660', label: 'Windows 10, NVIDIA GeForce GTX 1660 SUPER desktop', os: 'windows', weight: 6, formFactor: 'desktop', architecture: 'x86', platformVersions: WIN10_PV, gpu: d3d('NVIDIA', 'NVIDIA GeForce GTX 1660 SUPER (0x000021C4)'), webgl: GL_NVIDIA_D3D, cores: [6, 8, 12] }),
  mk({ id: 'Win10_Nvidia_GTX1060', label: 'Windows 10, NVIDIA GeForce GTX 1060 desktop', os: 'windows', weight: 4, formFactor: 'desktop', architecture: 'x86', platformVersions: WIN10_PV, gpu: d3d('NVIDIA', 'NVIDIA GeForce GTX 1060 (0x00001C03)'), webgl: GL_NVIDIA_D3D, cores: [4, 6, 8, 12] }),
  mk({ id: 'Win10_Intel_UHD630', label: 'Windows 10, Intel UHD Graphics 630 (i5/i7)', os: 'windows', weight: 10, formFactor: 'laptop', architecture: 'x86', platformVersions: WIN10_PV, gpu: d3d('Intel', 'Intel(R) UHD Graphics 630 (0x00003E92)'), webgl: GL_INTEL_D3D, cores: [6, 8, 12] }),
  mk({ id: 'Win11_Intel_IrisXe', label: 'Windows 11, Intel Iris Xe laptop', os: 'windows', weight: 12, formFactor: 'laptop', architecture: 'x86', platformVersions: WIN11_PV, gpu: d3d('Intel', 'Intel(R) Iris(R) Xe Graphics (0x00009A49)'), webgl: GL_INTEL_D3D, cores: [8, 12, 16] }),
  mk({ id: 'Win10_AMD_RX6600', label: 'Windows 10, AMD Radeon RX 6600 (Ryzen desktop)', os: 'windows', weight: 3, formFactor: 'desktop', architecture: 'x86', platformVersions: WIN10_PV, gpu: d3d('AMD', 'AMD Radeon RX 6600 (0x000073FF)'), webgl: GL_AMD_D3D, cores: [12, 16] }),
  mk({ id: 'Win11_AMD_RadeonGraphics', label: 'Windows 11, AMD Radeon(TM) Graphics (Ryzen laptop)', os: 'windows', weight: 5, formFactor: 'laptop', architecture: 'x86', platformVersions: WIN11_PV, gpu: d3d('AMD', 'AMD Radeon(TM) Graphics (0x00001638)'), webgl: GL_AMD_D3D, cores: [8, 12, 16] }),

  mk({ id: 'MacOS_M1_AppleGPU', label: 'macOS, Apple M1', os: 'macos', weight: 6, formFactor: 'laptop', architecture: 'arm', platformVersions: MAC_PV, gpu: metal('Apple M1'), webgl: GL_APPLE, cores: [8] }),
  mk({ id: 'MacOS_M2_AppleGPU', label: 'macOS, Apple M2', os: 'macos', weight: 5, formFactor: 'laptop', architecture: 'arm', platformVersions: MAC_PV, gpu: metal('Apple M2'), webgl: GL_APPLE, cores: [8] }),
  mk({ id: 'MacOS_M3_AppleGPU', label: 'macOS, Apple M3', os: 'macos', weight: 3, formFactor: 'laptop', architecture: 'arm', platformVersions: ['14.5.0', '15.1.0'], gpu: metal('Apple M3'), webgl: GL_APPLE, cores: [8] }),
  mk({ id: 'MacOS_M1Pro_AppleGPU', label: 'macOS, Apple M1 Pro', os: 'macos', weight: 2, formFactor: 'laptop', architecture: 'arm', platformVersions: MAC_PV, gpu: metal('Apple M1 Pro'), webgl: GL_APPLE, cores: [8, 10] }),
  mk({ id: 'MacOS_M2Pro_AppleGPU', label: 'macOS, Apple M2 Pro', os: 'macos', weight: 2, formFactor: 'laptop', architecture: 'arm', platformVersions: MAC_PV, gpu: metal('Apple M2 Pro'), webgl: GL_APPLE, cores: [10, 12] }),
  mk({ id: 'MacOS_M3Pro_AppleGPU', label: 'macOS, Apple M3 Pro', os: 'macos', weight: 1, formFactor: 'laptop', architecture: 'arm', platformVersions: ['14.5.0', '15.1.0'], gpu: metal('Apple M3 Pro'), webgl: GL_APPLE, cores: [11, 12] }),

  mk({ id: 'Linux_Intel_Mesa', label: 'Linux, Intel UHD 630 (Mesa)', os: 'linux', weight: 4, formFactor: 'desktop', architecture: 'x86', platformVersions: LINUX_PV, gpu: { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6 (Core Profile) Mesa 23.2.1)' }, webgl: GL_MESA, cores: [4, 6, 8, 12] }),
  mk({ id: 'Linux_IntelXe_Mesa', label: 'Linux, Intel Xe Graphics (Mesa laptop)', os: 'linux', weight: 2, formFactor: 'laptop', architecture: 'x86', platformVersions: LINUX_PV, gpu: { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) Xe Graphics (TGL GT2), OpenGL 4.6 (Core Profile) Mesa 23.2.1)' }, webgl: GL_MESA, cores: [8, 12, 16] }),
  mk({ id: 'Linux_AMD_Mesa', label: 'Linux, AMD Radeon (Mesa radeonsi)', os: 'linux', weight: 2, formFactor: 'desktop', architecture: 'x86', platformVersions: LINUX_PV, gpu: { vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon Graphics (radeonsi, renoir, LLVM 15.0.7, DRM 3.49), OpenGL 4.6 (Core Profile) Mesa 23.2.1)' }, webgl: GL_MESA, cores: [8, 12, 16] }),
  mk({ id: 'Linux_Nvidia', label: 'Linux, NVIDIA proprietary driver', os: 'linux', weight: 1, formFactor: 'desktop', architecture: 'x86', platformVersions: LINUX_PV, gpu: { vendor: 'Google Inc. (NVIDIA Corporation)', renderer: 'ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 3060/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.129.03)' }, webgl: GL_NVIDIA_GL, cores: [8, 12, 16] }),
  mk({ id: 'Linux_Intel_UHD620_Mesa', label: 'Linux, Intel UHD 620 (Mesa laptop)', os: 'linux', weight: 2, formFactor: 'laptop', architecture: 'x86', platformVersions: LINUX_PV, gpu: { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6 (Core Profile) Mesa 23.2.1)' }, webgl: GL_MESA, cores: [4, 8] }),
  mk({ id: 'Linux_Nvidia_GTX1060', label: 'Linux, NVIDIA GTX 1060 proprietary driver', os: 'linux', weight: 1, formFactor: 'desktop', architecture: 'x86', platformVersions: LINUX_PV, gpu: { vendor: 'Google Inc. (NVIDIA Corporation)', renderer: 'ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1060/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.129.03)' }, webgl: GL_NVIDIA_GL, cores: [6, 8, 12] }),
];

export const PRESETS: Readonly<Record<string, HardwarePreset>> = Object.freeze(Object.fromEntries(LIST.map((p) => [p.id, Object.freeze(p)])));

export function getPreset(id: string): HardwarePreset | undefined {
  return Object.prototype.hasOwnProperty.call(PRESETS, id) ? PRESETS[id] : undefined;
}

export function presetIds(os?: OS): string[] {
  return LIST.filter((p) => !os || p.os === os).map((p) => p.id);
}

/** Weighted pick from a uniform r in [0,1), optionally constrained to an OS. Deterministic. */
export function pickPreset(r: number, os?: OS): HardwarePreset {
  const pool = LIST.filter((p) => !os || p.os === os);
  if (!pool.length) throw new Error(`no presets for os ${String(os)}`);
  const total = pool.reduce((a, p) => a + p.weight, 0);
  let x = r * total;
  for (const p of pool) { if ((x -= p.weight) < 0) return p; }
  return pool[pool.length - 1]!;
}

/** Fonts a preset's machine may have: `base` always, `optional` in any subset. */
export function presetFonts(p: HardwarePreset): { base: string[]; optional: string[] } {
  const db = FONTS[p.os];
  const ex = new Set(p.fontsExclude);
  return { base: db.base.filter((f) => !ex.has(f)), optional: db.optional.filter((f) => !ex.has(f)) };
}

export function presetDprs(p: HardwarePreset): number[] {
  return [...new Set(p.screens.map((s) => s.dpr))];
}

// ---------- public catalogue (GET /v1/presets, `abx presets`, MCP list_presets) ----------

export type PresetFamily = 'windows' | 'macos' | 'linux';

/** One default preset per OS family; the Windows one is the global default (a cohesive Windows 11 + NVIDIA desktop). */
export const DEFAULT_PRESET_IDS: Readonly<Record<PresetFamily, string>> = Object.freeze({
  windows: 'Win11_Nvidia_RTX3060',
  macos: 'MacOS_M1_AppleGPU',
  linux: 'Linux_Intel_Mesa',
});
export const DEFAULT_PRESET_ID = DEFAULT_PRESET_IDS.windows;

export function defaultPresetFor(os: OS): HardwarePreset { return PRESETS[DEFAULT_PRESET_IDS[os]]!; }

/** Marketing GPU name from the ANGLE renderer string (e.g. "NVIDIA GeForce RTX 3060"), without ids, driver or API details. */
export function gpuMarketingName(renderer: string): string {
  return (renderer.split(/, OpenGL| Direct3D11|, Unspecified/)[0] ?? renderer)
    .replace(/^ANGLE \((?:[^,]*), /, '')
    .replace(/^ANGLE Metal Renderer: /, '')
    .replace(/^Mesa /, '')
    .replace(/\((?:R|TM)\)/g, '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\/PCIe\/SSE2/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface PresetInfo {
  id: string; label: string; os: OS; family: PresetFamily; gpu: string;
  screen: { width: number; height: number }; dpr: number; cores: number; memoryGb: number; laptop: boolean; default: boolean;
}

/** Human label such as "Windows 11 · NVIDIA RTX 3060" (the GPU without the "GeForce" brand line, as people write it). */
export function presetLabel(p: HardwarePreset): string {
  const os = p.os === 'windows' ? (p.platformVersions[0] === '10.0.0' ? 'Windows 10' : 'Windows 11') : p.os === 'macos' ? 'macOS' : 'Linux';
  return `${os} · ${gpuMarketingName(p.gpu.renderer).replace(' GeForce ', ' ')}`;
}

/** Display catalogue: the typical (first) screen of each preset and the median core count; the generator still varies these per seed. */
export function describePresets(): PresetInfo[] {
  return LIST.map((p) => {
    const s = p.screens[0]!;
    return {
      id: p.id, label: presetLabel(p), os: p.os, family: p.os, gpu: gpuMarketingName(p.gpu.renderer),
      screen: { width: s.width, height: s.height }, dpr: s.dpr, cores: p.cores[Math.floor(p.cores.length / 2)]!, memoryGb: p.memory[0] ?? 8,
      laptop: p.formFactor === 'laptop', default: DEFAULT_PRESET_IDS[p.os] === p.id,
    };
  });
}

// ---------- mobile devices (Batch 5, additive): NOT in LIST, so seeded desktop generation and the goldens are unchanged ----------
import { describeMobilePresets as describeMobile, type MobileFamily as MobFamily, type MobilePresetInfo as MobInfo } from './mobilePresets.js';
export { MOBILE_PRESETS, getMobileDevice, isMobilePresetId, mobilePresetIds, describeMobilePresets, MOBILE_LIMITATIONS } from './mobilePresets.js';
export type { MobileDevice, MobileFamily, MobilePresetInfo } from './mobilePresets.js';

/** Desktop + mobile catalogue; mobile entries carry `mobile: true` and family 'android' | 'ios'. `describePresets()` itself stays desktop-only. */
export function describeAllPresets(o: { family?: PresetFamily | MobFamily } = {}): Array<PresetInfo | MobInfo> {
  const f = o.family;
  const desktop: Array<PresetInfo | MobInfo> = !f || f === 'windows' || f === 'macos' || f === 'linux' ? describePresets().filter((p) => !f || p.family === f) : [];
  const mobile: Array<PresetInfo | MobInfo> = !f || f === 'android' || f === 'ios' ? describeMobile(f as MobFamily | undefined) : [];
  return [...desktop, ...mobile];
}
