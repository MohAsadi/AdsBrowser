/**
 * MOBILE DEVICE PRESETS (Batch 5). Deliberately NOT part of the desktop hardware-preset `LIST` in presets.ts: `pickPreset(r)` weights that whole
 * list, so adding devices there would change seeded generation of every existing profile. A mobile device is instead an OVERLAY applied on top
 * of the resolved desktop fingerprint (engine/mobile.ts), and only in 'emulated' window mode / headless.
 *
 * CONSISTENCY ONLY. The browser is still desktop Chromium on the user's PC: UA, client hints, navigator.platform, touch, viewport, DPR and
 * orientation are emulated over the DevTools protocol. See MOBILE_LIMITATIONS for what is NOT emulated (sensors, camera, SMS, app store,
 * real WebKit for iOS, GPU/WebGL/canvas which come from the engine).
 */
export type MobileFamily = 'android' | 'ios';
export type MobileForm = 'phone' | 'tablet';

export interface MobileDevice {
  id: string;
  label: string;
  family: MobileFamily;
  form: MobileForm;
  /** Client-hint model (Sec-CH-UA-Model). Android: the marketing/SKU model; iOS: ''. */
  model: string;
  /** Screen in CSS px (portrait). */
  screen: { width: number; height: number };
  /** Layout viewport of the browser with its toolbar visible, CSS px (portrait). */
  viewport: { width: number; height: number };
  dpr: number;
  /** Android 14 / iOS 17.5, shown as OS version. */
  osVersion: string;
  /** Sec-CH-UA-Platform-Version. */
  platformVersion: string;
  /** navigator.platform. */
  navigatorPlatform: string;
  maxTouchPoints: number;
  hardwareConcurrency: number;
  /** Desktop hardware preset that carries the underlying (engine-level) fingerprint: machine-level coherence of the real PC. */
  basePreset: string;
}

const ANDROID_PLATFORM = 'Linux armv81';
const BASE = 'Win11_Intel_IrisXe';

const LIST: MobileDevice[] = [
  { id: 'Android_Pixel_8', label: 'Android · Google Pixel 8', family: 'android', form: 'phone', model: 'Pixel 8', screen: { width: 412, height: 915 }, viewport: { width: 412, height: 780 }, dpr: 2.625, osVersion: '14', platformVersion: '14.0.0', navigatorPlatform: ANDROID_PLATFORM, maxTouchPoints: 5, hardwareConcurrency: 8, basePreset: BASE },
  { id: 'Android_Pixel_7', label: 'Android · Google Pixel 7', family: 'android', form: 'phone', model: 'Pixel 7', screen: { width: 412, height: 915 }, viewport: { width: 412, height: 780 }, dpr: 2.625, osVersion: '13', platformVersion: '13.0.0', navigatorPlatform: ANDROID_PLATFORM, maxTouchPoints: 5, hardwareConcurrency: 8, basePreset: BASE },
  { id: 'Android_Galaxy_S23', label: 'Android · Samsung Galaxy S23', family: 'android', form: 'phone', model: 'SM-S911B', screen: { width: 360, height: 780 }, viewport: { width: 360, height: 645 }, dpr: 3, osVersion: '14', platformVersion: '14.0.0', navigatorPlatform: ANDROID_PLATFORM, maxTouchPoints: 5, hardwareConcurrency: 8, basePreset: BASE },
  { id: 'Android_Galaxy_A54', label: 'Android · Samsung Galaxy A54', family: 'android', form: 'phone', model: 'SM-A546B', screen: { width: 412, height: 892 }, viewport: { width: 412, height: 757 }, dpr: 2.625, osVersion: '14', platformVersion: '14.0.0', navigatorPlatform: ANDROID_PLATFORM, maxTouchPoints: 5, hardwareConcurrency: 8, basePreset: BASE },
  { id: 'iOS_iPhone_15', label: 'iOS · iPhone 15', family: 'ios', form: 'phone', model: '', screen: { width: 393, height: 852 }, viewport: { width: 393, height: 680 }, dpr: 3, osVersion: '17.5', platformVersion: '17.5.0', navigatorPlatform: 'iPhone', maxTouchPoints: 5, hardwareConcurrency: 6, basePreset: BASE },
  { id: 'iOS_iPhone_14', label: 'iOS · iPhone 14', family: 'ios', form: 'phone', model: '', screen: { width: 390, height: 844 }, viewport: { width: 390, height: 672 }, dpr: 3, osVersion: '17.5', platformVersion: '17.5.0', navigatorPlatform: 'iPhone', maxTouchPoints: 5, hardwareConcurrency: 6, basePreset: BASE },
  { id: 'iOS_iPhone_SE', label: 'iOS · iPhone SE (3rd gen)', family: 'ios', form: 'phone', model: '', screen: { width: 375, height: 667 }, viewport: { width: 375, height: 553 }, dpr: 2, osVersion: '17.5', platformVersion: '17.5.0', navigatorPlatform: 'iPhone', maxTouchPoints: 5, hardwareConcurrency: 6, basePreset: BASE },
  { id: 'iOS_iPad_Air', label: 'iOS · iPad Air (5th gen)', family: 'ios', form: 'tablet', model: '', screen: { width: 820, height: 1180 }, viewport: { width: 820, height: 1048 }, dpr: 2, osVersion: '17.5', platformVersion: '17.5.0', navigatorPlatform: 'iPad', maxTouchPoints: 5, hardwareConcurrency: 8, basePreset: BASE },
];

export const MOBILE_PRESETS: Readonly<Record<string, MobileDevice>> = Object.freeze(Object.fromEntries(LIST.map((d) => [d.id, Object.freeze(d)])));

export function getMobileDevice(id: unknown): MobileDevice | undefined {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(MOBILE_PRESETS, id) ? MOBILE_PRESETS[id] : undefined;
}
export const isMobilePresetId = (id: unknown): boolean => getMobileDevice(id) !== undefined;
export const mobilePresetIds = (family?: MobileFamily): string[] => LIST.filter((d) => !family || d.family === family).map((d) => d.id);

/** What mobile emulation does NOT do. Shown in the UI and appended to the start response's emulationLimitations (as `mobile:<key>`). */
export const MOBILE_LIMITATIONS: ReadonlyArray<{ key: string; text: string }> = Object.freeze([
  { key: 'consistency-only', text: 'Consistency emulation, not detection resistance: UA, client hints, platform, touch, viewport, DPR and orientation are emulated; the browser is still desktop Chromium on your PC.' },
  { key: 'no-sensors', text: 'No real sensors: accelerometer, gyroscope, magnetometer, GPS hardware and battery are not those of a phone.' },
  { key: 'no-camera-sms-appstore', text: 'No real camera or microphone of a phone, no SMS/phone number, and no Play Store / App Store or installed-app ecosystem.' },
  { key: 'ios-emulation-only', text: 'iOS profiles are emulation only: there is no WebKit. They use a Chrome-on-iOS (CriOS) user agent; the page can still see a Chromium engine, client hints (real CriOS sends none) and Chromium-only APIs.' },
  { key: 'engine-gpu-canvas', text: 'WebGL, canvas, audio, fonts and the TLS fingerprint come from the desktop engine (a desktop GPU string next to a phone UA is a detectable mismatch).' },
  { key: 'emulated-window-only', text: 'Applies only in "emulated" window mode (or headless): a natural window cannot lock the viewport, so the device is not applied there.' },
  { key: 'platform-per-session', text: 'navigator.platform is set per DevTools session: a document created while another CDP client (e.g. your own automation) is attached to the profile can show the desktop platform. UA, client hints, touch and viewport are not affected.' },
  { key: 'patched-engine-partial', text: 'On a patched engine (fingerprint-chromium) the engine’s own platform wins for navigator.platform and userAgentData.platform (live-verified on 148); UA string, mobile flag, model, touch, viewport, DPR and screen are applied. The launch reports such a profile as partial.' },
  { key: 'viewport-meta', text: 'Like a real phone, pages without <meta name="viewport"> get a 980 px layout width; cross-site iframes keep the desktop screen values.' },
]);

export interface MobilePresetInfo {
  id: string; label: string; os: MobileFamily; family: MobileFamily; mobile: true; form: MobileForm; gpu: string;
  screen: { width: number; height: number }; viewport: { width: number; height: number }; dpr: number; cores: number; memoryGb: number; laptop: false; default: false;
  model: string; osVersion: string; touch: number;
}

export function describeMobilePresets(family?: MobileFamily): MobilePresetInfo[] {
  return LIST.filter((d) => !family || d.family === family).map((d) => ({
    id: d.id, label: d.label, os: d.family, family: d.family, mobile: true as const, form: d.form, gpu: 'From the engine (desktop GPU)',
    screen: { ...d.screen }, viewport: { ...d.viewport }, dpr: d.dpr, cores: d.hardwareConcurrency, memoryGb: 8, laptop: false as const, default: false as const,
    model: d.model, osVersion: d.osVersion, touch: d.maxTouchPoints,
  }));
}
