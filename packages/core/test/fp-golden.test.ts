/**
 * Golden snapshot: a profile WITHOUT fingerprint overrides must resolve to exactly the same fingerprint, launch args and CDP emulation
 * commands as before the fingerprint-editor batch (Batch 1 acceptance: "unchanged profiles keep identical hashes across restarts").
 * The snapshot was captured from the pre-batch code; the "resolve" half runs the new shared resolver and must equal it.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateFingerprint, validateFingerprint } from '../src/fingerprint/index.js';
import type { FullFingerprint } from '../src/fingerprint/index.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { buildEmulationCommands } from '../src/engine/cdpEmulation.js';
import { resolveEffectiveFingerprint } from '../src/fingerprint/overrides.js';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const CASES = [
  { seed: 1, os: 'windows' as const },
  { seed: 424242, os: 'macos' as const },
  { seed: 99, os: 'linux' as const },
  { seed: 7, os: 'windows' as const, preset: 'Win11_Nvidia_RTX3060' },
  { seed: 31337, os: 'windows' as const, userAgent: undefined, languages: ['de-DE', 'de'], timezone: 'Europe/Berlin' },
];

/** The pre-batch launcher logic (generate, then overlay every stored key). */
function legacyResolve(stored: Record<string, unknown> & { seed: number; os: 'windows' | 'macos' | 'linux' }, major?: number): FullFingerprint {
  const fp = { ...generateFingerprint({ seed: stored.seed, os: stored.os, ...(stored['preset'] ? { preset: stored['preset'] as string } : {}), ...(major !== undefined ? { chromeMajor: major } : {}) }) } as FullFingerprint;
  for (const [k, v] of Object.entries(stored)) if (v !== undefined) (fp as unknown as Record<string, unknown>)[k] = v;
  return fp;
}

describe('golden: profiles without overrides are unchanged', () => {
  for (const c of CASES) {
    for (const major of [undefined, 148]) {
      it(`seed ${c.seed} ${c.os} major ${major ?? 'default'}`, () => {
        const legacy = legacyResolve(c, major);
        const r = resolveEffectiveFingerprint({ fingerprint: c as never }, { chromeMajor: major });
        expect(r.fp).toEqual(legacy);
        expect(r.applied).toEqual([]);
        expect(r.notApplied).toEqual([]);
        expect(validateFingerprint(r.fp)).toEqual([]);
        const spec = { profileId: 'p', userDataDir: 'C:\\d', fingerprint: r.fp, remoteDebuggingPort: 1234, startUrls: ['about:blank'] };
        const out = {
          fp: sha(r.fp),
          engineNatural: new FingerprintChromiumAdapter('x.exe').buildLaunchArgs({ ...spec, windowMode: 'natural' }),
          engineEmulated: new FingerprintChromiumAdapter('x.exe').buildLaunchArgs({ ...spec, windowMode: 'emulated', headless: true }),
          stockNatural: new StockChromiumAdapter('x.exe').buildLaunchArgs({ ...spec, windowMode: 'natural' }),
          stockHeadless: new StockChromiumAdapter('x.exe').buildLaunchArgs({ ...spec, windowMode: 'emulated', headless: true }),
          cmds: (['full', 'partial', 'geo'] as const).map((s) => sha(buildEmulationCommands(r.fp, s))),
        };
        expect(out).toMatchSnapshot();
      });
    }
  }
});
