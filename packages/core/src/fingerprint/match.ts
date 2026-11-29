import { Rng, hashString } from './prng.js';
import { round } from './generate.js';
import type { FullFingerprint, IpInfo } from './types.js';

/**
 * Returns a copy of `fp` whose timezone, languages, geolocation and WebRTC
 * public IP match the proxy's exit IP. Geolocation gets a small deterministic
 * offset (seeded by fingerprint seed + IP, ~1-3 km) so it is not the raw GeoIP centroid.
 */
export function matchToIp(info: IpInfo, fp: FullFingerprint): FullFingerprint {
  const rng = new Rng((fp.seed ^ hashString(info.ip)) >>> 0);
  const langs: string[] = [];
  for (const l of info.languages) {
    if (!l) continue;
    langs.push(l);
    const base = l.split('-')[0]!;
    if (base !== l) langs.push(base);
  }
  const languages = [...new Set(langs)];
  if (languages.length === 0) languages.push(...fp.languages);

  const angle = rng.float(0, Math.PI * 2);
  const dist = rng.float(0.008, 0.03); // degrees, roughly 1-3 km
  const lat = Math.max(-90, Math.min(90, info.lat + Math.sin(angle) * dist));
  const lon = info.lon + (Math.cos(angle) * dist) / Math.max(0.1, Math.cos((info.lat * Math.PI) / 180));

  return {
    ...structuredClone(fp),
    timezone: info.timezone,
    languages,
    geolocation: { lat: round(lat, 5), lon: round(lon, 5), accuracy: rng.int(20, 120) },
    webrtc: { ip: info.ip },
    modes: { ...fp.modes, timezone: 'masked', languages: 'masked', geolocation: 'masked', webrtc: 'masked' },
  };
}
