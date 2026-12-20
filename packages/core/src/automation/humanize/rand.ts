/** Small distribution helpers on top of an injected rng (Rng = () => [0,1)). Pure; deterministic for a seeded rng. */
import type { Rng } from '../human.js';

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
export const between = (rng: Rng, lo: number, hi: number) => lo + rng() * Math.max(0, hi - lo);
export const chance = (rng: Rng, p: number) => rng() < p;
export const pick = <T>(rng: Rng, items: readonly T[]): T => items[Math.min(items.length - 1, Math.floor(rng() * items.length))]!;

/** Standard normal (Box-Muller). */
export function gauss(rng: Rng): number {
  let u = 0;
  while (u === 0) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Log-normal with the given MEDIAN and shape sigma (right-skewed: human inter-event times look like this). */
export function logNormal(rng: Rng, median: number, sigma: number): number {
  return median * Math.exp(sigma * gauss(rng));
}

/** FNV-1a 32 bit: turns a profile id / string into a stable numeric seed. */
export function hashSeed(s: string | number): number {
  if (typeof s === 'number') return s >>> 0;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
