export { generateFingerprint, DEFAULT_CHROME_MAJOR, buildUserAgent, buildClientHints } from './generate.js';
export { validateFingerprint } from './validate.js';
export { PRESETS, getPreset, presetIds, pickPreset, describePresets, defaultPresetFor, DEFAULT_PRESET_ID, DEFAULT_PRESET_IDS, gpuMarketingName } from './presets.js';
export type { HardwarePreset, PresetInfo, PresetFamily } from './presets.js';
export { matchToIp } from './match.js';
export { GPUS, SCREENS, FONTS, REGIONS } from './data.js';
export type { GpuEntry, ScreenEntry, RegionInfo } from './data.js';
export type {
  Mode,
  FingerprintModes,
  ClientHints,
  FullFingerprint,
  GenerateOptions,
  IpInfo,
  MediaDevicesSpec,
  WebglProfile,
  NoiseSeeds,
} from './types.js';
export { resolveEffectiveFingerprint, checkCoherence, parseOverridePatch, parseStoredOverrides, mergeOverrides, buildEffectiveReport, rerollPatch, reapplyCustomLocale, OverrideError, OVERRIDE_KEYS, REROLL_SURFACES } from './overrides.js';
export type { FingerprintOverrides, NotApplied, Problem, CoherenceReport, RerollSurface, EffectiveParam } from './overrides.js';
