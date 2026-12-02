import { PREF_REMOVE, type PrefPatch } from './chromePrefs.js';
import type { FingerprintCapabilities } from './capabilities.js';
import type { FullFingerprint } from '../fingerprint/types.js';
import type { FingerprintOverrides } from '../fingerprint/overrides.js';

/**
 * The Chrome preferences this feature owns, derived from the final (IP-matched) fingerprint:
 *  - `enable_do_not_track`: ONLY when the profile has a doNotTrack override (auto leaves the browser's own setting alone).
 *  - `intl.accept_languages`: the effective languages (so Accept-Language and navigator.languages are native from the first request,
 *    also for targets CDP has not attached to yet); removed in 'real' mode so the browser falls back to its default.
 * Nothing is written for engines whose capabilities do not list the matching route (unknown engines).
 */
export function planChromePrefs(fp: Pick<FullFingerprint, 'languages' | 'modes'>, ov: FingerprintOverrides | undefined, caps: FingerprintCapabilities): PrefPatch {
  const out: PrefPatch = {};
  if (ov?.doNotTrack && caps.params.doNotTrack.applied === 'chrome-pref') out['enable_do_not_track'] = ov.doNotTrack.mode === 'on';
  const lc = caps.params.languages.applied;
  if (lc === 'engine-flag' || lc === 'cdp') {
    if (fp.modes?.languages === 'real') out['intl.accept_languages'] = PREF_REMOVE;
    else if (fp.languages?.length) out['intl.accept_languages'] = fp.languages.join(',');
  }
  return out;
}
