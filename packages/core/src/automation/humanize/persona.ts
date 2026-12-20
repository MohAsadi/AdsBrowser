/**
 * A "persona" is the stable personality of one profile: typing speed, mouse speed, reading speed, tendency to scroll back,
 * typo rate... Derived from a per-profile seed so the same profile always behaves like the same person, while two profiles differ.
 * Pure and seedable. Per-run randomness (the individual delays) comes from a separate rng.
 */
import { seededRng } from '../human.js';
import { between, clamp, hashSeed } from './rand.js';

export type Pace = 'slow' | 'normal' | 'fast';
export const PACES: readonly Pace[] = ['slow', 'normal', 'fast'];
const PACE_FACTOR: Record<Pace, number> = { slow: 1.6, normal: 1, fast: 0.6 };

export interface Persona {
  seed: number; pace: Pace;
  /** Multiplier applied to every pause/think time (slow 1.6, normal 1, fast 0.6). */
  paceFactor: number;
  /** Median gap between two keystrokes (ms), log-normal shape sigma, mean burst length (keys), pause after a burst (ms), key hold (ms). */
  keyMedianMs: number; keySigma: number; burstMean: number; burstPauseMs: number; keyHoldMs: number;
  /** Relative pointer speed (1 = typical), micro-jitter (px), path curvature (fraction of distance), chance of an overshoot+correction. */
  mouseSpeed: number; mouseJitterPx: number; curvature: number; overshootProb: number;
  /** Hover dwell before a click (median ms), button hold (median ms), spread of the click point inside the element (fraction of its size). */
  dwellMs: number; clickHoldMs: number; offsetSigma: number;
  /** Skim speed in characters per second and the fraction of the visible text that is actually "read". */
  readCps: number; skim: number;
  /** One wheel notch in px, chance of a small back-scroll after a scroll burst, median pause between bursts (ms). */
  scrollNotchPx: number; scrollBackProb: number; scrollPauseMs: number;
  /** Median think time before a deliberate action (ms), chance of a random idle moment between actions. */
  thinkMs: number; idleProb: number;
  /** Per-letter chance of a typo that is noticed and corrected. */
  typoRate: number;
}

export interface PersonaOptions { pace?: Pace; typoRate?: number }
export const DEFAULT_TYPO_RATE = 0.012;
export const MAX_TYPO_RATE = 0.2;

export function personaFromSeed(seed: string | number, o: PersonaOptions = {}): Persona {
  const pace = o.pace ?? 'normal';
  const f = PACE_FACTOR[pace];
  const r = seededRng(hashSeed(seed) ^ 0x9e3779b9);
  const typo = o.typoRate === undefined ? DEFAULT_TYPO_RATE : clamp(Number.isFinite(o.typoRate) ? o.typoRate : DEFAULT_TYPO_RATE, 0, MAX_TYPO_RATE);
  const cpm = between(r, 190, 420); // characters per minute while typing
  return {
    seed: hashSeed(seed), pace, paceFactor: f,
    keyMedianMs: (60000 / cpm) * (pace === 'fast' ? 0.75 : pace === 'slow' ? 1.35 : 1),
    keySigma: between(r, 0.32, 0.5), burstMean: between(r, 4, 9), burstPauseMs: between(r, 160, 520) * f, keyHoldMs: between(r, 55, 105),
    mouseSpeed: between(r, 0.75, 1.35) / (pace === 'fast' ? 0.8 : pace === 'slow' ? 1.35 : 1),
    mouseJitterPx: between(r, 0.5, 1.4), curvature: between(r, 0.05, 0.2), overshootProb: between(r, 0.12, 0.35),
    dwellMs: between(r, 110, 260) * f, clickHoldMs: between(r, 65, 110), offsetSigma: between(r, 0.14, 0.24),
    readCps: between(r, 18, 32), skim: between(r, 0.25, 0.5),
    scrollNotchPx: r() < 0.7 ? 100 : Math.round(between(r, 40, 70)), scrollBackProb: between(r, 0.06, 0.25), scrollPauseMs: between(r, 320, 760) * f,
    thinkMs: between(r, 650, 1500) * f, idleProb: between(r, 0.04, 0.14),
    typoRate: typo,
  };
}
