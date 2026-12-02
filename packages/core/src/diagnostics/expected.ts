import type { FingerprintCapabilities } from '../engine/capabilities.js';
import { resolveEffectiveFingerprint } from '../fingerprint/index.js';
import type { Profile } from '../store/profileStore.js';
import type { Expected } from './evaluate.js';

type Status = {
  windowMode?: 'natural' | 'emulated';
  geo?: { country: string; timezone: string };
  engineMajor?: number;
  emulationLimitations?: string[];
  notApplied?: { param: string }[];
};

/** What this profile is configured to look like (the same resolver the launcher uses), plus the launch-time facts about its proxy exit. */
export function buildExpected(profile: Profile, caps: FingerprintCapabilities, st: Status, exit?: { ip?: string; country?: string; timezone?: string; source: string }): Expected {
  const ov = (profile.fingerprintOverrides ?? {}) as Record<string, { mode?: string; value?: unknown } | undefined>;
  const r = resolveEffectiveFingerprint(profile as never, { ...(st.engineMajor ? { chromeMajor: st.engineMajor } : {}), caps });
  const fp = r.fp;
  const hasProxy = !!profile.proxy;
  const exitInfo = exit ?? (st.geo ? { country: st.geo.country, timezone: st.geo.timezone, source: 'launch-time geo match' } : profile.proxyCheck?.ok ? { ...(profile.proxyCheck.exitIp ? { ip: profile.proxyCheck.exitIp } : {}), ...(profile.proxyCheck.country ? { country: profile.proxyCheck.country } : {}), source: 'last proxy check' } : undefined);

  let timezone: Expected['timezone'];
  if (ov.timezone?.mode === 'real') timezone = undefined;
  else if (ov.timezone?.mode === 'custom' && typeof ov.timezone.value === 'string') timezone = { value: ov.timezone.value, source: 'override' };
  else if (hasProxy) timezone = st.geo ? { value: st.geo.timezone, source: 'geo' } : undefined;
  else timezone = { value: fp.timezone, source: 'preset' };

  let languages: string[] | undefined;
  if (ov.languages?.mode === 'real') languages = undefined;
  else if (ov.languages?.mode === 'custom' && Array.isArray(ov.languages.value)) languages = ov.languages.value as string[];
  else if (!hasProxy) languages = fp.languages;

  const ua = ov.userAgent?.mode === 'custom';
  // A patched engine builds its own UA from its real version: only compare the version when it is known or pinned by an override.
  const chromeMajor = caps.kind === 'patched' && !st.engineMajor && !ua ? undefined : fp.chromeMajor;
  return {
    os: fp.os, ...(fp.preset ? { presetId: fp.preset } : profile.fingerprint.preset ? { presetId: profile.fingerprint.preset } : {}),
    platform: fp.platform, chPlatform: fp.clientHints.platform, userAgent: fp.userAgent, ...(chromeMajor ? { chromeMajor } : {}),
    screen: { width: fp.screen.width, height: fp.screen.height, dpr: fp.devicePixelRatio },
    windowMode: st.windowMode ?? 'natural',
    ...(timezone ? { timezone } : {}), ...(languages ? { languages } : {}),
    ...(ov.hardwareConcurrency?.mode === 'real' ? {} : { hardwareConcurrency: fp.hardwareConcurrency }),
    deviceMemory: fp.deviceMemory, gpu: fp.gpu,
    webrtcMode: ov.webrtc?.mode ?? (typeof fp.webrtc === 'string' ? fp.webrtc : 'masked'),
    hasProxy, ...(hasProxy && exitInfo ? { exit: exitInfo } : {}),
    ...(st.engineMajor ? { engineMajor: st.engineMajor } : {}),
    notApplied: (st.notApplied ?? r.notApplied).map((n) => n.param),
    ...(st.emulationLimitations?.length ? { emulationLimitations: st.emulationLimitations } : {}),
  };
}
