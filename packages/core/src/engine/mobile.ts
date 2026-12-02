import type { FullFingerprint } from '../fingerprint/types.js';
import { MOBILE_LIMITATIONS, getMobileDevice, type MobileDevice } from '../fingerprint/mobilePresets.js';
import type { EmulationCommand } from './cdpEmulation.js';

/**
 * MOBILE EMULATION (Batch 5): an overlay on the resolved desktop fingerprint + the CDP commands that make a page see a phone/tablet.
 * Consistency only (see fingerprint/mobilePresets.ts MOBILE_LIMITATIONS). Applied by the Launcher ONLY in 'emulated' window mode / headless.
 *
 * Mechanism (all native DevTools protocol, before page scripts run):
 *   Emulation.setUserAgentOverride (+ userAgentMetadata: platform Android/iOS, model, mobile:true) and navigator.platform,
 *   Emulation.setDeviceMetricsOverride {mobile:true, viewport, DPR, screen, screenOrientation}, Emulation.setTouchEmulationEnabled
 *   (navigator.maxTouchPoints, pointer:coarse), Emulation.setEmitTouchEventsForMouse (mouse -> touch events).
 * User-agent strings use Chrome's REDUCED format: the Android model is NOT in the UA (it is "K"), it is in the client hints.
 * iOS uses the Chrome-for-iOS ("CriOS") user agent: a Safari UA would claim WebKit, which this engine is not.
 */

export type Orientation = 'portrait' | 'landscape';

export function mobileUserAgent(d: MobileDevice, fullVersion: string): string {
  if (d.family === 'android') return `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${fullVersion.split('.')[0]}.0.0.0 ${d.form === 'phone' ? 'Mobile ' : ''}Safari/537.36`;
  const os = d.osVersion.replace('.', '_');
  const dev = d.navigatorPlatform === 'iPad' ? `iPad; CPU OS ${os}` : `iPhone; CPU iPhone OS ${os}`;
  return `Mozilla/5.0 (${dev} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/${fullVersion} Mobile/15E148 Safari/604.1`;
}

/** The screen/viewport of a device in an orientation (CSS px). */
export function deviceGeometry(d: MobileDevice, orientation: Orientation = 'portrait') {
  const swap = orientation === 'landscape';
  const s = swap ? { width: d.screen.height, height: d.screen.width } : { ...d.screen };
  // landscape: the viewport keeps the browser chrome height: width = screen height, height = screen width minus the same chrome
  const chrome = d.screen.height - d.viewport.height;
  const v = swap ? { width: d.screen.height, height: Math.max(200, d.screen.width - Math.round(chrome / 2)) } : { ...d.viewport };
  return { screen: s, viewport: v, orientationType: swap ? 'landscapePrimary' : 'portraitPrimary', angle: swap ? 90 : 0 };
}

/** Pure: the desktop fingerprint with the device's identity laid over it. Does not mutate `fp`. */
export function applyMobileOverlay(fp: FullFingerprint, d: MobileDevice, orientation: Orientation = 'portrait'): FullFingerprint {
  const g = deviceGeometry(d, orientation);
  const android = d.family === 'android';
  const out: FullFingerprint = structuredClone(fp);
  out.userAgent = mobileUserAgent(d, fp.clientHints.fullVersion);
  out.platform = d.navigatorPlatform as FullFingerprint['platform'];
  out.clientHints = {
    ...fp.clientHints,
    mobile: true,
    platform: android ? 'Android' : 'iOS',
    platformVersion: d.platformVersion,
    architecture: '',
    bitness: '',
    model: d.model,
    wow64: false,
    secChUaMobile: '?1',
    secChUaPlatform: android ? '"Android"' : '"iOS"',
  };
  out.screen = g.screen;
  out.availScreen = { ...g.screen }; // phones have no taskbar: avail == screen
  out.viewport = g.viewport;
  out.devicePixelRatio = d.dpr;
  out.hardwareConcurrency = d.hardwareConcurrency;
  out.colorDepth = 24;
  out.mobile = { device: d.id, family: d.family, orientation, maxTouchPoints: d.maxTouchPoints };
  return out;
}

/** Page-only commands for a mobile fingerprint (metrics must stay page-only: on an out-of-process iframe they would resize the frame). */
export function mobileEmulationCommands(fp: FullFingerprint): EmulationCommand[] {
  const m = fp.mobile;
  if (!m) return [];
  const d = getMobileDevice(m.device);
  const g = d ? deviceGeometry(d, m.orientation) : { orientationType: m.orientation === 'landscape' ? 'landscapePrimary' : 'portraitPrimary', angle: m.orientation === 'landscape' ? 90 : 0 };
  return [
    {
      method: 'Emulation.setDeviceMetricsOverride',
      params: {
        width: fp.viewport.width, height: fp.viewport.height, deviceScaleFactor: fp.devicePixelRatio ?? 1, mobile: true,
        screenWidth: fp.screen.width, screenHeight: fp.screen.height,
        screenOrientation: { type: g.orientationType, angle: g.angle },
      },
      types: ['page'],
    },
    { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true, maxTouchPoints: m.maxTouchPoints }, types: ['page'] },
    { method: 'Emulation.setEmitTouchEventsForMouse', params: { enabled: true, configuration: 'mobile' }, types: ['page'] },
  ];
}

export const mobileLimitationKeys = (): string[] => MOBILE_LIMITATIONS.map((l) => `mobile:${l.key}`);

export interface MobileProblemInput {
  mobile?: { device: string; orientation?: Orientation } | undefined;
  fingerprintOverrides?: Record<string, { mode?: string } | undefined> | undefined;
  windowMode?: 'natural' | 'emulated' | undefined;
}

/**
 * Coherence rules of a mobile profile. Problems refuse the launch (like an incoherent fingerprint); `warnings` do not.
 * The device defines UA, client hints, platform, screen, viewport and DPR, so custom values for those would contradict it.
 */
export function mobileProblems(p: MobileProblemInput, o: { headless?: boolean } = {}): { problems: string[]; warnings: string[] } {
  const problems: string[] = []; const warnings: string[] = [];
  if (!p.mobile) return { problems, warnings };
  if (!getMobileDevice(p.mobile.device)) problems.push(`unknown mobile device "${p.mobile.device}"`);
  const ov = p.fingerprintOverrides ?? {};
  if (ov.screen?.mode === 'custom') problems.push('a custom desktop screen/DPR contradicts the mobile device (the device defines screen, viewport and DPR): reset the Screen override to Auto');
  if (ov.userAgent?.mode === 'custom') problems.push('a custom user agent contradicts the mobile device (UA, client hints and navigator.platform come from the device): reset the User agent override to Auto');
  if (!o.headless && (p.windowMode ?? 'natural') === 'natural') warnings.push('The device is NOT applied in a natural window (it cannot lock the viewport): set the profile window mode to "emulated" or start it headless.');
  return { problems, warnings };
}

export { MOBILE_LIMITATIONS };
