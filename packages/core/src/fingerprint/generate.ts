import { GPUS, REGIONS, memoryOptionsForCores } from './data.js';
import { getPreset, pickPreset, presetFonts } from './presets.js';
import type { HardwarePreset } from './presets.js';
import type { OS } from './data.js';
import { Rng } from './prng.js';
import type { ClientHints, FullFingerprint, GenerateOptions } from './types.js';

export const DEFAULT_CHROME_MAJOR = 157;

export function platformFor(os: OS): FullFingerprint['platform'] {
  return os === 'windows' ? 'Win32' : os === 'macos' ? 'MacIntel' : 'Linux x86_64';
}

export function uaOsToken(os: OS): string {
  return os === 'windows' ? 'Windows NT 10.0; Win64; x64' : os === 'macos' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
}

export function buildUserAgent(os: OS, chromeMajor: number): string {
  return `Mozilla/5.0 (${uaOsToken(os)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`;
}

export function buildClientHints(os: OS, chromeMajor: number, fullVersion: string, arm: boolean, platformVersion: string): ClientHints {
  // GREASE brand varies deterministically with the major version, like Chrome.
  const greaseChars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const greaseVersions = ['8', '99', '24'];
  const g = `Not${greaseChars[chromeMajor % 11]}A${greaseChars[(chromeMajor + 1) % 11]}Brand`;
  const gv = greaseVersions[chromeMajor % 3]!;
  const brands = [
    { brand: g, version: gv },
    { brand: 'Chromium', version: String(chromeMajor) },
    { brand: 'Google Chrome', version: String(chromeMajor) },
  ];
  const fullVersionList = [
    { brand: g, version: `${gv}.0.0.0` },
    { brand: 'Chromium', version: fullVersion },
    { brand: 'Google Chrome', version: fullVersion },
  ];
  const platform = os === 'windows' ? 'Windows' : os === 'macos' ? 'macOS' : 'Linux';
  return {
    brands,
    fullVersionList,
    fullVersion,
    mobile: false,
    platform,
    platformVersion,
    architecture: arm ? 'arm' : 'x86',
    bitness: '64',
    model: '',
    wow64: false,
    secChUa: brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', '),
    secChUaMobile: '?0',
    secChUaPlatform: `"${platform}"`,
  };
}

function languagesFor(locale: string): string[] {
  const base = locale.split('-')[0]!;
  const out = [locale];
  if (base !== locale) out.push(base);
  if (base !== 'en') out.push('en-US', 'en');
  return [...new Set(out)];
}

export function generateFingerprint(opts: GenerateOptions): FullFingerprint {
  if (opts.os !== undefined && !(opts.os in GPUS)) throw new Error(`unknown os: ${String(opts.os)}`);
  const chromeMajor = opts.chromeMajor ?? DEFAULT_CHROME_MAJOR;
  const rng = new Rng(opts.seed);
  const seed = opts.seed;

  // --- hardware preset: one coherent machine (os, UA/CH platform, GPU/WebGL, cores, screens, fonts, voices, battery) ---
  let preset: HardwarePreset;
  if (opts.preset !== undefined) {
    const p = getPreset(opts.preset);
    if (!p) throw new Error(`unknown preset: ${String(opts.preset)}`);
    if (opts.os !== undefined && p.os !== opts.os) throw new Error(`preset ${p.id} is for ${p.os}, not ${opts.os}`);
    preset = p;
    rng.next(); // keep the random stream aligned with the seed-selected path
  } else {
    preset = pickPreset(rng.next(), opts.os);
  }
  const os: OS = preset.os;
  const hardwareConcurrency = rng.pick(preset.cores);
  const memChoices = preset.memory.filter((m) => memoryOptionsForCores(hardwareConcurrency).includes(m));
  const deviceMemory = rng.pick(memChoices.length ? memChoices : preset.memory);

  // --- screen / viewport ---
  const scr = rng.pick(preset.screens);
  const availH = scr.height - scr.osChrome;
  const viewport = {
    width: scr.width - (rng.chance(0.6) ? 0 : rng.int(0, 8) * 10),
    height: availH - rng.int(85, 140), // browser toolbar/tab strip
  };

  // --- locale / region ---
  const regionCode = (opts.region ?? 'US').toUpperCase();
  const region = REGIONS[regionCode] ?? REGIONS.US!;
  const locale = opts.locale ?? region.locale;
  const timezone = rng.pick(region.timezones);
  const geolocation = {
    lat: round(region.lat + rng.float(-0.05, 0.05), 5),
    lon: round(region.lon + rng.float(-0.05, 0.05), 5),
    accuracy: rng.int(20, 120),
  };

  // --- fonts / voices (OS- and OS-version-specific) ---
  const fontDb = presetFonts(preset);
  const fonts = [...fontDb.base, ...rng.subset(fontDb.optional, 0.5)];
  const speechVoices = [...preset.voices.slice(0, 3), ...rng.subset(preset.voices.slice(3), 0.6)];

  // --- versions ---
  const fullVersion = `${chromeMajor}.0.${rng.int(7000, 7499)}.${rng.int(20, 199)}`;
  const platformVersion = rng.pick(preset.platformVersions);

  const noiseSeeds = { canvas: rng.u32(), webgl: rng.u32(), audio: rng.u32(), clientRects: rng.u32(), speechVoices: rng.u32() };
  const mediaDevices = {
    audioInputs: rng.int(...preset.media.audioIn),
    audioOutputs: rng.int(...preset.media.audioOut),
    videoInputs: rng.int(...preset.media.video),
  };
  const doNotTrack = rng.chance(0.2);
  // Laptops report a discharging/charging battery; desktops report the no-battery default (charging, level 1).
  const battery = preset.formFactor === 'laptop' ? { charging: rng.chance(0.5), level: round(rng.float(0.3, 1), 2) } : { charging: true, level: 1 };

  return {
    seed,
    os,
    preset: preset.id,
    userAgent: buildUserAgent(os, chromeMajor),
    screen: { width: scr.width, height: scr.height },
    hardwareConcurrency,
    deviceMemory,
    gpu: { vendor: preset.gpu.vendor, renderer: preset.gpu.renderer },
    timezone,
    languages: languagesFor(locale),
    geolocation,
    webrtc: 'masked',

    chromeMajor,
    platform: preset.platform,
    clientHints: buildClientHints(os, chromeMajor, fullVersion, preset.architecture === 'arm', platformVersion),
    viewport,
    availScreen: { width: scr.width, height: availH },
    colorDepth: 24,
    devicePixelRatio: scr.dpr,
    fonts,
    modes: {
      canvas: 'noise',
      webgl: 'noise',
      webglMetadata: 'masked',
      audio: 'noise',
      clientRects: 'noise',
      speechVoices: 'masked',
      mediaDevices: 'masked',
      webrtc: 'masked',
      timezone: 'masked',
      geolocation: 'masked',
      languages: 'masked',
      battery: 'masked',
    },
    noiseSeeds,
    mediaDevices,
    portScanProtection: true,
    doNotTrack,
    battery,
    tlsFeatures: true,
    webgl: structuredClone(preset.webgl),
    speechVoices,
  };
}

export function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
