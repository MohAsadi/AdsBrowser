'use strict';
// CLI contract for per-profile shortcuts: `AdsBrowser.exe --launch-profile=<uuid>` (also `--launch-profile <uuid>`).
// Pure (no electron): unit tested from packages/core/test/prof-unit.test.ts.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns the lower-cased profile id, or null when absent/invalid. The LAST valid occurrence wins. */
function parseLaunchProfile(argv) {
  if (!Array.isArray(argv)) return null;
  let found = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== 'string') continue;
    let v = null;
    if (a.startsWith('--launch-profile=')) v = a.slice('--launch-profile='.length);
    else if (a === '--launch-profile' && typeof argv[i + 1] === 'string') v = argv[i + 1];
    if (v !== null && UUID.test(v)) found = v.toLowerCase();
  }
  return found;
}

module.exports = { parseLaunchProfile, UUID };
