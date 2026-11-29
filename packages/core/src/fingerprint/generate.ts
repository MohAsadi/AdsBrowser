import { FONTS, GPUS, REGIONS, SCREENS, memoryOptionsForCores } from './data.js';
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
  const { seed, os } = opts;
  if (!(os in GPUS)) throw new Error(`unknown os: ${String(os)}`);
  const chromeMajor = opts.chromeMajor ?? DEFAULT_CHROME_MAJOR;
  const rng = new Rng(seed);

  // --- hardware: GPU first, cores follow GPU, memory follows cores ---
  const gpuEntry = rng.pick(GPUS[os]);
  const hardwareConcurrency = rng.pick(gpuEntry.cores);
  const deviceMemory = rng.pick(memoryOptionsForCores(hardwareConcurrency));
  const isAppleSilicon = os === 'macos' && /Apple M\d/.test(gpuEntry.renderer);

  // --- screen / viewport ---
  const scr = rng.pick(SCREENS[os]);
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

  // --- fonts ---
  const fontDb = FONTS[os];
  const fonts = [...fontDb.base, ...rng.subset(fontDb.optional, 0.5)];

  // --- versions ---
  const fullVersion = `${chromeMajor}.0.${rng.int(7000, 7499)}.${rng.int(20, 199)}`;
  const platformVersion = os === 'windows' ? rng.pick(['10.0.0', '15.0.0', '19.0.0']) : os === 'macos' ? rng.pick(['13.6.0', '14.5.0', '15.1.0']) : rng.pick(['5.15.0', '6.5.0', '6.8.0']);

  return {
    seed,
    os,
    userAgent: buildUserAgent(os, chromeMajor),
    screen: { width: scr.width, height: scr.height },
    hardwareConcurrency,
    deviceMemory,
    gpu: { vendor: gpuEntry.vendor, renderer: gpuEntry.renderer },
    timezone,
    languages: languagesFor(locale),
    geolocation,
    webrtc: 'masked',

    chromeMajor,
    platform: platformFor(os),
    clientHints: buildClientHints(os, chromeMajor, fullVersion, isAppleSilicon, platformVersion),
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
      battery: os === 'macos' ? 'masked' : 'real',
    },
    noiseSeeds: { canvas: rng.u32(), webgl: rng.u32(), audio: rng.u32(), clientRects: rng.u32(), speechVoices: rng.u32() },
    mediaDevices: { audioInputs: rng.int(1, 2), audioOutputs: rng.int(1, 3), videoInputs: rng.int(1, 2) },
    portScanProtection: true,
    doNotTrack: rng.chance(0.2),
    battery: os === 'macos' ? { charging: rng.chance(0.5), level: round(rng.float(0.3, 1), 2) } : null,
    tlsFeatures: true,
  };
}

export function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
