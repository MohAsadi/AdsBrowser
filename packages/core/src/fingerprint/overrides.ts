import { randomInt } from 'node:crypto';
import { VALID_DEVICE_MEMORY, memoryOptionsForCores } from './data.js';
import type { OS } from './data.js';
import { buildClientHints, generateFingerprint } from './generate.js';
import { getPreset, pickPreset } from './presets.js';
import { validateFingerprint } from './validate.js';
import type { FullFingerprint } from './types.js';
import type { AppliedVia, FingerprintCapabilities, ParamId } from '../engine/capabilities.js';

/**
 * PER-PROFILE FINGERPRINT OVERRIDES (persisted as `ProfileData.fingerprintOverrides`, separate from `ProfileData.fingerprint`).
 *
 * Only NON-auto parameters are stored; a missing key means mode 'auto' (value comes from the preset/seed, or from the exit IP for
 * timezone/languages/geolocation of proxied profiles). Schema (every entry is `{ mode, ...fields }`):
 *
 *   userAgent            { mode:'custom', value }                       Chrome UA, OS token must match the profile OS
 *   screen               { mode:'custom', width, height, dpr? }         viewport/avail screen are derived
 *   languages            { mode:'real' } | { mode:'custom', value:[] }
 *   timezone             { mode:'real' } | { mode:'custom', value }     IANA id
 *   geolocation          { mode:'real'|'blocked' } | { mode:'custom', lat, lon, accuracy? }
 *   webrtc               { mode:'real'|'disabled'|'disabled-udp' }
 *   hardwareConcurrency  { mode:'real' } | { mode:'custom', value }
 *   deviceMemory         { mode:'custom', value }                       NOT applied by any engine (needs force)
 *   fonts                { mode:'real' } | { mode:'custom', value:[] }  custom list not applied by any engine
 *   mediaDevices         { mode:'custom', audioInputs, audioOutputs, videoInputs }   not applied
 *   speechVoices         { mode:'none' }                                not applied
 *   battery              { mode:'present'|'absent' }                    not applied
 *   doNotTrack           { mode:'unset'|'on' }                          Chrome preference; 'auto' leaves the browser setting alone
 *   canvas|webgl|audio|clientRects  { mode:'real' }                     patched engine only: spoofing switched off
 *   noiseSeed            number                                         engine noise seed (--fingerprint=), independent of the generation seed
 *   force                true                                           accept incoherent/not-applicable values; problems become launch warnings
 *
 * Which of these the ACTIVE engine really applies is decided by engine/capabilities.ts; the resolver reports the split in
 * `applied` / `notApplied` (also exposed on RunningInfo).
 */
export interface FingerprintOverrides {
  userAgent?: { mode: 'custom'; value: string };
  screen?: { mode: 'custom'; width: number; height: number; dpr?: number };
  languages?: { mode: 'real' | 'custom'; value?: string[] };
  timezone?: { mode: 'real' | 'custom'; value?: string };
  geolocation?: { mode: 'real' | 'blocked' | 'custom'; lat?: number; lon?: number; accuracy?: number };
  webrtc?: { mode: 'real' | 'disabled' | 'disabled-udp' };
  hardwareConcurrency?: { mode: 'real' | 'custom'; value?: number };
  deviceMemory?: { mode: 'custom'; value: number };
  fonts?: { mode: 'real' | 'custom'; value?: string[] };
  mediaDevices?: { mode: 'custom'; audioInputs: number; audioOutputs: number; videoInputs: number };
  speechVoices?: { mode: 'none' };
  battery?: { mode: 'present' | 'absent' };
  doNotTrack?: { mode: 'unset' | 'on' };
  canvas?: { mode: 'real' };
  webgl?: { mode: 'real' };
  audio?: { mode: 'real' };
  clientRects?: { mode: 'real' };
  noiseSeed?: number;
  force?: boolean;
}
export type OverrideKey = Exclude<keyof FingerprintOverrides, 'force'>;
export const OVERRIDE_KEYS: OverrideKey[] = ['userAgent', 'screen', 'languages', 'timezone', 'geolocation', 'webrtc', 'hardwareConcurrency', 'deviceMemory', 'fonts', 'mediaDevices', 'speechVoices', 'battery', 'doNotTrack', 'canvas', 'webgl', 'audio', 'clientRects', 'noiseSeed'];

export class OverrideError extends Error {
  constructor(readonly param: string, message: string, readonly hint?: string) { super(`${param}: ${message}`); }
}

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (p: string, m: string, h?: string): never => { throw new OverrideError(p, m, h); };

function onlyKeys(p: string, o: Raw, allowed: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(p, `unknown field "${k}"`, `allowed: ${allowed.join(', ')}`);
}
function modeOf(p: string, o: Raw, allowed: string[]): string {
  if (typeof o.mode !== 'string' || ![...allowed, 'auto'].includes(o.mode)) bad(p, `mode must be one of ${['auto', ...allowed].join(', ')}`);
  return o.mode as string;
}
function intIn(p: string, v: unknown, lo: number, hi: number, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) bad(p, `${what} must be an integer ${lo}..${hi}`);
  return v as number;
}
function numIn(p: string, v: unknown, lo: number, hi: number, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) bad(p, `${what} must be a number ${lo}..${hi}`);
  return v as number;
}
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const CTRL_RE = /[\u0000-\u001f\u007f]/;

export function isValidTimezone(tz: string): boolean {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Parse ONE entry. Returns null for mode 'auto' (= remove the override). Throws OverrideError with a fix hint. */
export function parseOverrideEntry(key: string, raw: unknown): unknown | null {
  if (raw === null) return null;
  if (key === 'noiseSeed') return intIn(key, raw, 0, 4294967295, 'noiseSeed');
  if (!isObj(raw)) return bad(key, 'must be an object {mode, ...} or null');
  const o = raw;
  switch (key) {
    case 'userAgent': {
      onlyKeys(key, o, ['mode', 'value']);
      if (modeOf(key, o, ['custom']) === 'auto') return null;
      if (typeof o.value !== 'string' || o.value.length < 20 || o.value.length > 500 || CTRL_RE.test(o.value)) bad(key, 'value must be a user-agent string (20..500 chars, no control characters)');
      return { mode: 'custom', value: o.value };
    }
    case 'screen': {
      onlyKeys(key, o, ['mode', 'width', 'height', 'dpr']);
      if (modeOf(key, o, ['custom']) === 'auto') return null;
      const r: Raw = { mode: 'custom', width: intIn(key, o.width, 800, 7680, 'width'), height: intIn(key, o.height, 600, 4320, 'height') };
      if (o.dpr !== undefined) r.dpr = numIn(key, o.dpr, 1, 4, 'dpr');
      return r;
    }
    case 'languages': {
      onlyKeys(key, o, ['mode', 'value']);
      const m = modeOf(key, o, ['real', 'custom']);
      if (m === 'auto') return null;
      if (m === 'real') return { mode: 'real' };
      const v = o.value;
      if (!Array.isArray(v) || v.length < 1 || v.length > 10 || v.some((x) => typeof x !== 'string' || !LANG_RE.test(x))) bad(key, 'value must be 1..10 language tags like "de-DE"');
      if (new Set(v as string[]).size !== (v as string[]).length) bad(key, 'duplicate language');
      return { mode: 'custom', value: [...(v as string[])] };
    }
    case 'timezone': {
      onlyKeys(key, o, ['mode', 'value']);
      const m = modeOf(key, o, ['real', 'custom']);
      if (m === 'auto') return null;
      if (m === 'real') return { mode: 'real' };
      if (typeof o.value !== 'string' || !isValidTimezone(o.value)) bad(key, 'value must be an IANA timezone id such as "Europe/Berlin"');
      return { mode: 'custom', value: o.value };
    }
    case 'geolocation': {
      onlyKeys(key, o, ['mode', 'lat', 'lon', 'accuracy']);
      const m = modeOf(key, o, ['real', 'blocked', 'custom']);
      if (m === 'auto') return null;
      if (m !== 'custom') return { mode: m };
      return { mode: 'custom', lat: numIn(key, o.lat, -90, 90, 'lat'), lon: numIn(key, o.lon, -180, 180, 'lon'), accuracy: o.accuracy === undefined ? 50 : numIn(key, o.accuracy, 1, 100000, 'accuracy') };
    }
    case 'webrtc': {
      onlyKeys(key, o, ['mode']);
      const m = modeOf(key, o, ['real', 'disabled', 'disabled-udp']);
      return m === 'auto' ? null : { mode: m };
    }
    case 'hardwareConcurrency': {
      onlyKeys(key, o, ['mode', 'value']);
      const m = modeOf(key, o, ['real', 'custom']);
      if (m === 'auto') return null;
      if (m === 'real') return { mode: 'real' };
      return { mode: 'custom', value: intIn(key, o.value, 1, 32, 'value') };
    }
    case 'deviceMemory': {
      onlyKeys(key, o, ['mode', 'value']);
      if (modeOf(key, o, ['custom']) === 'auto') return null;
      if (typeof o.value !== 'number' || !VALID_DEVICE_MEMORY.includes(o.value)) bad(key, `value must be one of ${VALID_DEVICE_MEMORY.join(', ')}`);
      return { mode: 'custom', value: o.value };
    }
    case 'fonts': {
      onlyKeys(key, o, ['mode', 'value']);
      const m = modeOf(key, o, ['real', 'custom']);
      if (m === 'auto') return null;
      if (m === 'real') return { mode: 'real' };
      const v = o.value;
      if (!Array.isArray(v) || v.length < 5 || v.length > 300 || v.some((x) => typeof x !== 'string' || !x || x.length > 100 || CTRL_RE.test(x))) bad(key, 'value must be 5..300 font names');
      return { mode: 'custom', value: [...new Set(v as string[])] };
    }
    case 'mediaDevices': {
      onlyKeys(key, o, ['mode', 'audioInputs', 'audioOutputs', 'videoInputs']);
      if (modeOf(key, o, ['custom']) === 'auto') return null;
      return { mode: 'custom', audioInputs: intIn(key, o.audioInputs, 0, 8, 'audioInputs'), audioOutputs: intIn(key, o.audioOutputs, 0, 8, 'audioOutputs'), videoInputs: intIn(key, o.videoInputs, 0, 4, 'videoInputs') };
    }
    case 'speechVoices': { onlyKeys(key, o, ['mode']); return modeOf(key, o, ['none']) === 'auto' ? null : { mode: 'none' }; }
    case 'battery': { onlyKeys(key, o, ['mode']); const m = modeOf(key, o, ['present', 'absent']); return m === 'auto' ? null : { mode: m }; }
    case 'doNotTrack': { onlyKeys(key, o, ['mode']); const m = modeOf(key, o, ['unset', 'on']); return m === 'auto' ? null : { mode: m }; }
    case 'canvas': case 'webgl': case 'audio': case 'clientRects': { onlyKeys(key, o, ['mode']); return modeOf(key, o, ['real']) === 'auto' ? null : { mode: 'real' }; }
    default: return bad(key, 'unknown fingerprint parameter');
  }
}

/** Parse a PATCH body fragment: `{ userAgent: {...}|null, ... }`. Entries that parse to null clear the override. */
export function parseOverridePatch(input: unknown): Record<string, unknown | null> {
  if (!isObj(input)) bad('overrides', 'must be an object');
  const out: Record<string, unknown | null> = {};
  for (const [k, v] of Object.entries(input as Raw)) {
    if (k === 'force') { if (v !== null && typeof v !== 'boolean') bad('force', 'must be a boolean'); out.force = v ? true : null; continue; }
    if (!(OVERRIDE_KEYS as string[]).includes(k)) bad(k, 'unknown fingerprint parameter', `known: ${OVERRIDE_KEYS.join(', ')}`);
    out[k] = parseOverrideEntry(k, v);
  }
  return out;
}

/** Normalised stored overrides from untrusted input (used for create / profile PATCH). */
export function parseStoredOverrides(input: unknown): FingerprintOverrides {
  const patch = parseOverridePatch(input);
  const out: Raw = {};
  for (const [k, v] of Object.entries(patch)) if (v !== null) out[k] = v;
  if (JSON.stringify(out).length > 16384) bad('overrides', 'too large');
  return out as FingerprintOverrides;
}

export function mergeOverrides(cur: FingerprintOverrides | undefined, patch: Record<string, unknown | null>): FingerprintOverrides {
  const out: Raw = { ...(cur ?? {}) };
  for (const [k, v] of Object.entries(patch)) { if (v === null) delete out[k]; else out[k] = v; }
  return out as FingerprintOverrides;
}

// ---------- user agent ----------
export function parseUserAgent(ua: string): { os: OS | null; major: number | null; canonical: boolean } {
  const os: OS | null = /Windows NT/.test(ua) ? 'windows' : /Macintosh|Mac OS X/.test(ua) ? 'macos' : /Linux|X11/.test(ua) ? 'linux' : null;
  const m = /Chrome\/(\d+)\./.exec(ua);
  const canonical = /^Mozilla\/5\.0 \([^)]+\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/.test(ua);
  return { os, major: m ? Number(m[1]) : null, canonical };
}

// ---------- resolver ----------
export interface NotApplied { param: string; mode: string; reason: string }
export interface ResolveCtx {
  /** Real Chromium major of a patched engine (default: generator default). */
  chromeMajor?: number;
  /** Engine capabilities. Without them every override is applied to the fingerprint (used by pure validation). */
  caps?: FingerprintCapabilities;
}
export interface ResolveResult {
  fp: FullFingerprint;
  /** Override parameters the engine applies. */
  applied: string[];
  /** Override parameters stored but NOT applied by this engine (the browser keeps its real/engine value). */
  notApplied: NotApplied[];
  /** `--fingerprint=` seed for the engine (noiseSeed override, else the generation seed). */
  engineSeed: number;
  /** Extra --disable-spoofing items for a patched engine (real-mode surfaces). */
  disableSpoofing: string[];
  hasCustomDpr: boolean;
}

const OS_CHROME: Record<string, number> = { Win32: 40, MacIntel: 25, 'Linux x86_64': 28 };

/**
 * THE one place that turns a stored profile into the fingerprint a launch uses: generate from {seed, os, preset}, overlay the legacy
 * `fingerprint.*` keys (exactly as the launcher always did), then apply `fingerprintOverrides`. Pure and deterministic; the launcher,
 * `GET /profiles/:id/fingerprint` and the validator all call it, so they cannot drift.
 */
export function resolveEffectiveFingerprint(profile: { fingerprint: { seed: number; os: OS; preset?: string } & Raw; fingerprintOverrides?: FingerprintOverrides }, ctx: ResolveCtx = {}): ResolveResult {
  const stored = profile.fingerprint as Raw;
  const base = profile.fingerprint;
  const fp = { ...generateFingerprint({ seed: base.seed, os: base.os, ...(base.preset ? { preset: base.preset } : {}), ...(ctx.chromeMajor !== undefined ? { chromeMajor: ctx.chromeMajor } : {}) }) } as FullFingerprint;
  for (const [k, v] of Object.entries(stored)) if (v !== undefined) (fp as unknown as Raw)[k] = v;
  const ov = profile.fingerprintOverrides ?? {};
  const applied: string[] = [];
  const notApplied: NotApplied[] = [];
  const disableSpoofing: string[] = [];
  let engineSeed = fp.seed;
  let hasCustomDpr = false;
  fp.modes = { ...fp.modes };

  for (const key of OVERRIDE_KEYS) {
    const e = (ov as Raw)[key];
    if (e === undefined) continue;
    const mode = key === 'noiseSeed' ? 'custom' : (e as Raw).mode as string;
    const cap = key === 'noiseSeed' ? ctx.caps?.noiseSeed : ctx.caps?.params[key as ParamId];
    if (ctx.caps && cap && (cap.applied === 'not-applied' || !cap.modes.includes(mode))) {
      notApplied.push({ param: key, mode, reason: cap.applied === 'not-applied' ? cap.note : `Mode "${mode}" is not supported by this engine for ${key}. ${cap.note}` });
      continue;
    }
    applied.push(key);
    const r = e as Raw;
    switch (key) {
      case 'userAgent': {
        const ua = r.value as string;
        const p = parseUserAgent(ua);
        fp.userAgent = ua;
        if (p.major && p.os === fp.os) {
          fp.chromeMajor = p.major;
          const build = fp.clientHints.fullVersion.split('.').slice(1).join('.') || '0.0.0';
          fp.clientHints = buildClientHints(fp.os, p.major, `${p.major}.${build}`, fp.clientHints.architecture === 'arm', fp.clientHints.platformVersion);
        }
        break;
      }
      case 'screen': {
        const w = r.width as number, h = r.height as number;
        const chrome = OS_CHROME[fp.platform] ?? 30;
        fp.screen = { width: w, height: h };
        fp.availScreen = { width: w, height: h - chrome };
        fp.viewport = { width: w, height: Math.max(300, h - chrome - 100) };
        if (typeof r.dpr === 'number') { fp.devicePixelRatio = r.dpr; hasCustomDpr = true; }
        break;
      }
      case 'languages': if (mode === 'real') fp.modes.languages = 'real'; else { fp.languages = [...(r.value as string[])]; fp.modes.languages = 'custom'; } break;
      case 'timezone': if (mode === 'real') fp.modes.timezone = 'real'; else { fp.timezone = r.value as string; fp.modes.timezone = 'custom'; } break;
      case 'geolocation':
        if (mode === 'real') fp.modes.geolocation = 'real';
        else if (mode === 'blocked') fp.modes.geolocation = 'blocked';
        else { fp.geolocation = { lat: r.lat as number, lon: r.lon as number, accuracy: (r.accuracy as number) ?? 50 }; fp.modes.geolocation = 'custom'; }
        break;
      case 'webrtc': fp.webrtc = mode as FullFingerprint['webrtc']; fp.modes.webrtc = mode === 'real' ? 'real' : 'masked'; break;
      case 'hardwareConcurrency':
        if (mode === 'real') fp.modes.hardwareConcurrency = 'real';
        else {
          fp.hardwareConcurrency = r.value as number;
          const opts = memoryOptionsForCores(fp.hardwareConcurrency);
          if (!opts.includes(fp.deviceMemory)) {
            const pr = typeof fp.preset === 'string' ? getPreset(fp.preset) : undefined;
            fp.deviceMemory = opts.find((m) => pr?.memory.includes(m)) ?? opts[0]!;
          }
        }
        break;
      case 'deviceMemory': fp.deviceMemory = r.value as number; break;
      case 'fonts': if (mode === 'real') { fp.modes.fonts = 'real'; disableSpoofing.push('font'); } else fp.fonts = [...(r.value as string[])]; break;
      case 'mediaDevices': fp.mediaDevices = { audioInputs: r.audioInputs as number, audioOutputs: r.audioOutputs as number, videoInputs: r.videoInputs as number }; fp.modes.mediaDevices = 'custom'; break;
      case 'speechVoices': fp.speechVoices = []; fp.modes.speechVoices = 'custom'; break;
      case 'battery': fp.battery = mode === 'absent' ? null : { charging: true, level: 1 }; fp.modes.battery = mode === 'absent' ? 'real' : 'custom'; break;
      case 'doNotTrack': fp.doNotTrack = mode === 'on'; break;
      case 'canvas': fp.modes.canvas = 'real'; disableSpoofing.push('canvas'); break;
      case 'webgl': fp.modes.webgl = 'real'; disableSpoofing.push('gpu'); break;
      case 'audio': fp.modes.audio = 'real'; disableSpoofing.push('audio'); break;
      case 'clientRects': fp.modes.clientRects = 'real'; disableSpoofing.push('clientrects'); break;
      case 'noiseSeed': engineSeed = e as number; break;
    }
  }
  return { fp, applied, notApplied, engineSeed, disableSpoofing: [...new Set(disableSpoofing)], hasCustomDpr };
}

/**
 * Re-apply the explicit locale overrides after exit-IP matching: matchToIp overwrites timezone/languages/geolocation/webrtc AND resets their
 * modes to 'masked'. Custom values are restored, and so are the 'real' / 'blocked' modes (the adapters then omit the flag / CDP override or deny the
 * permission). 'auto' keeps the IP-derived value.
 */
export function reapplyCustomLocale(fp: FullFingerprint, ov: FingerprintOverrides | undefined, applied: string[]): FullFingerprint {
  if (!ov) return fp;
  const out = { ...fp, modes: { ...fp.modes } };
  if (applied.includes('timezone') && ov.timezone) { out.modes.timezone = ov.timezone.mode; if (ov.timezone.mode === 'custom') out.timezone = ov.timezone.value!; else out.timezone = fp.timezone; }
  if (applied.includes('languages') && ov.languages) { out.modes.languages = ov.languages.mode; if (ov.languages.mode === 'custom') out.languages = [...ov.languages.value!]; }
  if (applied.includes('geolocation') && ov.geolocation) { out.modes.geolocation = ov.geolocation.mode; if (ov.geolocation.mode === 'custom') out.geolocation = { lat: ov.geolocation.lat!, lon: ov.geolocation.lon!, accuracy: ov.geolocation.accuracy ?? 50 }; }
  if (applied.includes('webrtc') && ov.webrtc) { out.webrtc = ov.webrtc.mode; out.modes.webrtc = ov.webrtc.mode === 'real' ? 'real' : 'masked'; }
  return out;
}

// ---------- coherence ----------
export interface Problem { param: string; message: string; hint?: string }
export interface CoherenceReport { ok: boolean; problems: Problem[]; warnings: Problem[] }

function paramOf(msg: string): string {
  if (/UA|user-agent|client-hint|Sec-CH/i.test(msg)) return 'userAgent';
  if (/devicePixelRatio|screen|viewport|availScreen/i.test(msg)) return 'screen';
  if (/hardwareConcurrency|cores/i.test(msg)) return 'hardwareConcurrency';
  if (/memory/i.test(msg)) return 'deviceMemory';
  if (/timezone/i.test(msg)) return 'timezone';
  if (/language/i.test(msg)) return 'languages';
  if (/geolocation/i.test(msg)) return 'geolocation';
  if (/font/i.test(msg)) return 'fonts';
  if (/media device/i.test(msg)) return 'mediaDevices';
  if (/battery/i.test(msg)) return 'battery';
  if (/gpu|webgl/i.test(msg)) return 'gpu';
  return 'general';
}
const HINTS: Record<string, string> = {
  userAgent: 'Use a Chrome user agent of the SAME OS as the profile preset (or switch the preset/OS in the Identity tab first), in the canonical form "Mozilla/5.0 (...) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/<major>.0.0.0 Safari/537.36".',
  screen: 'Pick a screen of at least 800x600 that suits the OS (macOS needs DPR >= 2, Linux <= 2) or clear the screen override.',
  hardwareConcurrency: 'Use 1..32 cores; with more than 4 cores the preset memory is 8 GB.',
  deviceMemory: 'Chrome reports one of 0.25, 0.5, 1, 2, 4, 8 GB, and 8 GB is the only value for more than 4 cores.',
  timezone: 'Use an IANA id such as "Europe/Berlin".',
  languages: 'Provide at least one language tag such as "en-US".',
  geolocation: 'Latitude -90..90, longitude -180..180.',
  fonts: 'Remove fonts of other operating systems and keep the preset\'s base fonts.',
  mediaDevices: 'Use counts inside the preset\'s range.',
  battery: 'Desktop presets report no battery (charging, level 1); pick a laptop preset for a custom battery.',
  gpu: 'The GPU comes from the preset; choose another preset in the Identity tab.',
  general: 'Choose another preset or clear the overrides.',
};

/** Coherence of a profile WITH its overrides: UA vs OS vs client hints vs preset family, ranges, derived screen. Pure. */
export function checkCoherence(profile: { fingerprint: { seed: number; os: OS; preset?: string } & Raw; fingerprintOverrides?: FingerprintOverrides }, opts: { chromeMajor?: number; caps?: FingerprintCapabilities } = {}): CoherenceReport {
  const problems: Problem[] = [];
  const warnings: Problem[] = [];
  const ov = profile.fingerprintOverrides;
  const os = profile.fingerprint.os;
  const uaApplies = !opts.caps || opts.caps.params.userAgent.applied !== 'not-applied';
  if (ov?.userAgent && uaApplies) {
    const p = parseUserAgent(ov.userAgent.value);
    const presetId = profile.fingerprint.preset ?? 'auto-picked preset';
    if (p.os && p.os !== os) problems.push({ param: 'userAgent', message: `The user agent says ${p.os} but the profile is ${os} (${presetId}).`, hint: HINTS.userAgent });
    else if (!p.os) problems.push({ param: 'userAgent', message: 'The user agent has no recognisable OS token (Windows NT / Macintosh / X11; Linux).', hint: HINTS.userAgent });
    if (p.major === null) problems.push({ param: 'userAgent', message: 'The user agent has no Chrome/<major> version.', hint: HINTS.userAgent });
    else {
      if (p.major < 100 || p.major > 200) problems.push({ param: 'userAgent', message: `Chrome ${p.major} is not a plausible version.`, hint: HINTS.userAgent });
      if (opts.chromeMajor && p.major !== opts.chromeMajor) warnings.push({ param: 'userAgent', message: `The UA claims Chrome ${p.major} but the engine is really ${opts.chromeMajor}; feature checks on the page can reveal the difference.` });
    }
    if (p.os === os && p.major !== null && !p.canonical) problems.push({ param: 'userAgent', message: 'The user agent is not in the canonical reduced Chrome format.', hint: HINTS.userAgent });
  }
  const r = resolveEffectiveFingerprint(profile, { ...(opts.chromeMajor !== undefined ? { chromeMajor: opts.chromeMajor } : {}), ...(opts.caps ? { caps: opts.caps } : {}) });
  const seen = new Set(problems.map((p) => p.message));
  for (const m of validateFingerprint(r.fp, { skipPresetDpr: r.hasCustomDpr })) {
    const param = paramOf(m);
    if (param === 'userAgent' && ov?.userAgent && uaApplies && problems.some((p) => p.param === 'userAgent')) continue; // already explained precisely above
    if (!seen.has(m)) problems.push({ param, message: m, hint: HINTS[param] });
  }
  return { ok: problems.length === 0, problems, warnings };
}

// ---------- re-roll ----------
export type RerollSurface = 'noise' | 'canvas' | 'webgl' | 'audio' | 'clientRects' | 'fonts' | 'preset' | 'seed' | 'all';
export const REROLL_SURFACES: RerollSurface[] = ['noise', 'canvas', 'webgl', 'audio', 'clientRects', 'fonts', 'preset', 'seed', 'all'];

/** New random values for the requested surfaces. The engine has ONE noise seed, so every noise surface maps to `noiseSeed`. */
export function rerollPatch(cur: { fingerprint: { seed: number; os: OS; preset?: string } }, surfaces: RerollSurface[], rnd: (n: number) => number = (n) => randomInt(0, n)): { fingerprint?: { seed?: number; preset?: string }; noiseSeed?: number; changed: string[] } {
  const set = new Set(surfaces);
  const all = set.has('all');
  const out: { fingerprint?: { seed?: number; preset?: string }; noiseSeed?: number; changed: string[] } = { changed: [] };
  if (all || ['noise', 'canvas', 'webgl', 'audio', 'clientRects', 'fonts'].some((s) => set.has(s as RerollSurface))) {
    out.noiseSeed = rnd(2 ** 31); out.changed.push('canvas', 'webgl', 'audio', 'clientRects', 'fonts');
  }
  if (all || set.has('preset')) {
    const p = pickPreset(rnd(1_000_000) / 1_000_000, cur.fingerprint.os);
    out.fingerprint = { ...(out.fingerprint ?? {}), preset: p.id }; out.changed.push('preset');
  }
  if (all || set.has('seed')) { out.fingerprint = { ...(out.fingerprint ?? {}), seed: rnd(2 ** 31) }; out.changed.push('seed'); }
  return out;
}

// ---------- effective report ----------
/** Legacy stored `fingerprint.*` keys that are custom values the launcher has always overlaid. */
const LEGACY_KEYS: Partial<Record<string, string>> = { userAgent: 'userAgent', screen: 'screen', languages: 'languages', timezone: 'timezone', geolocation: 'geolocation', hardwareConcurrency: 'hardwareConcurrency', deviceMemory: 'deviceMemory', gpu: 'gpu', webrtc: 'webrtc' };
export type Source = 'auto' | 'custom' | 'engine' | 'not-applied';
export interface EffectiveParam { param: ParamId | 'noiseSeed'; mode: string; value: unknown; source: Source; applied: AppliedVia; note: string }

/** What the launcher would use, flagged by source and by what the engine really does with it. Pure (no network: IP-derived values say so). */
export function buildEffectiveReport(profile: { fingerprint: { seed: number; os: OS; preset?: string } & Raw; fingerprintOverrides?: FingerprintOverrides; proxy?: unknown }, caps: FingerprintCapabilities, opts: { chromeMajor?: number } = {}): { params: EffectiveParam[]; applied: string[]; notApplied: NotApplied[] } {
  const r = resolveEffectiveFingerprint(profile, { ...(opts.chromeMajor !== undefined ? { chromeMajor: opts.chromeMajor } : {}), caps });
  const fp = r.fp;
  const ov = (profile.fingerprintOverrides ?? {}) as Raw;
  const hasProxy = !!profile.proxy;
  const na = new Map(r.notApplied.map((n) => [n.param, n]));
  const out: EffectiveParam[] = [];
  const add = (param: EffectiveParam['param'], value: unknown, auto: Source, autoApplied?: AppliedVia) => {
    const c = param === 'noiseSeed' ? caps.noiseSeed : caps.params[param];
    const o = ov[param] as Raw | number | undefined;
    const legacyKey = LEGACY_KEYS[param];
    const legacy = o === undefined && legacyKey !== undefined && (profile.fingerprint as Raw)[legacyKey] !== undefined;
    const mode = legacy ? 'custom (fingerprint.*)' : o === undefined ? 'auto' : typeof o === 'number' ? 'custom' : String(o.mode);
    let source: Source = auto, applied: AppliedVia = autoApplied ?? c.applied, note = c.note;
    if (o !== undefined) {
      const n = na.get(param);
      if (n) { source = 'not-applied'; applied = 'not-applied'; note = n.reason; }
      else source = mode === 'real' || mode === 'unset' || mode === 'blocked' ? 'engine' : 'custom';
    } else if (c.applied === 'not-applied') source = 'not-applied';
    else if (legacy) source = 'custom';
    out.push({ param, mode, value, source, applied, note });
  };
  const patched = caps.kind === 'patched';
  add('userAgent', fp.userAgent, 'auto', patched && !ov.userAgent ? 'engine-flag' : undefined);
  add('platform', fp.platform, 'auto');
  add('screen', { width: fp.screen.width, height: fp.screen.height, dpr: fp.devicePixelRatio }, 'auto');
  add('languages', ov.languages && (ov.languages as Raw).mode === 'real' ? 'real (browser default)' : hasProxy && !ov.languages ? 'from exit IP at launch' : fp.languages, 'auto');
  add('timezone', ov.timezone && (ov.timezone as Raw).mode === 'real' ? 'real (system)' : hasProxy && !ov.timezone ? 'from exit IP at launch' : fp.timezone, 'auto');
  add('geolocation', (ov.geolocation as Raw | undefined)?.mode === 'real' ? 'real (browser prompt)' : (ov.geolocation as Raw | undefined)?.mode === 'blocked' ? 'blocked' : hasProxy && !ov.geolocation ? 'from exit IP at launch' : fp.geolocation, 'auto');
  add('webrtc', typeof fp.webrtc === 'string' ? fp.webrtc : 'masked', 'auto');
  add('hardwareConcurrency', (ov.hardwareConcurrency as Raw | undefined)?.mode === 'real' ? 'real' : fp.hardwareConcurrency, 'auto');
  add('deviceMemory', fp.deviceMemory, 'auto');
  add('gpu', fp.gpu, 'auto');
  add('fonts', (ov.fonts as Raw | undefined)?.mode === 'real' ? 'real' : `${fp.fonts.length} fonts`, patched ? 'engine' : 'auto');
  add('mediaDevices', fp.mediaDevices, 'auto');
  add('speechVoices', `${fp.speechVoices?.length ?? 0} voices`, 'auto');
  add('battery', fp.battery, 'auto');
  add('doNotTrack', ov.doNotTrack ? ((ov.doNotTrack as Raw).mode === 'on' ? 'on (DNT: 1)' : 'unset') : 'browser setting (unchanged)', 'engine');
  for (const s of ['canvas', 'webgl', 'audio', 'clientRects'] as const) add(s, (ov[s] as Raw | undefined)?.mode === 'real' || !patched ? 'real' : `noise (seed ${r.engineSeed})`, patched ? 'engine' : 'not-applied');
  add('portScanProtection', 'n/a', 'not-applied');
  add('tls', 'n/a', 'not-applied');
  add('noiseSeed', r.engineSeed, 'auto');
  return { params: out, applied: r.applied, notApplied: r.notApplied };
}
