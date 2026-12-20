/**
 * Scroll planning (pure): eased bursts of mouse-wheel deltas (bell-shaped speed inside a burst), pauses between bursts (the
 * reader looks at the page), and an occasional small back-scroll. The NET distance is exactly the requested one.
 */
import type { Rng } from '../human.js';
import type { Persona } from './persona.js';
import { between, chance, clamp, logNormal } from './rand.js';

export interface WheelStep { /** ms before this wheel event (>= 1). */ delay: number; deltaY: number }
export const MAX_WHEEL_EVENTS = 400;

export function planScroll(totalDy: number, p: Persona, rng: Rng, o: { backScroll?: boolean } = {}): WheelStep[] {
  const target = Math.round(totalDy);
  if (target === 0) return [];
  const dir = target > 0 ? 1 : -1;
  let remaining = Math.abs(target); // distance still to cover in `dir`
  // a very long scroll uses bigger notches so it stays within the event cap
  const notch = Math.max(p.scrollNotchPx, Math.ceil(remaining / (MAX_WHEEL_EVENTS * 0.45)));
  const steps: WheelStep[] = [];
  let first = true;
  while (remaining > 0 && steps.length < MAX_WHEEL_EVENTS - 12) {
    const k = Math.max(2, Math.round(between(rng, 3, 8)));
    const want = Math.min(remaining, Math.round(k * notch * between(rng, 0.7, 1.3)));
    // bell-shaped weights inside the burst
    const w = Array.from({ length: k }, (_, j) => Math.sin((Math.PI * (j + 0.5)) / k) + 0.15);
    const ws = w.reduce((a, b) => a + b, 0);
    let given = 0;
    const burst: number[] = w.map((x, j) => { const d = j === k - 1 ? want - given : Math.round((x / ws) * want); given += d; return d; });
    burst.forEach((d, j) => { if (d !== 0) steps.push({ delay: j === 0 ? Math.max(1, Math.round(first ? between(rng, 60, 220) : logNormal(rng, p.scrollPauseMs, 0.6))) : Math.max(8, Math.round(logNormal(rng, 20, 0.35))), deltaY: dir * d }); });
    first = false;
    remaining -= want;
    if (o.backScroll !== false && remaining > notch * 2 && chance(rng, p.scrollBackProb)) {
      const back = Math.min(Math.round(between(rng, 30, 150)), remaining);
      const n = back > 80 ? 2 : 1;
      const lead = Math.max(1, Math.round(logNormal(rng, 260, 0.4)));
      for (let j = 0; j < n; j++) steps.push({ delay: j === 0 ? lead : Math.max(8, Math.round(logNormal(rng, 22, 0.3))), deltaY: -dir * (j === n - 1 ? back - Math.floor(back / n) * (n - 1) : Math.floor(back / n)) });
      remaining += back; // it has to be scrolled forward again
    }
  }
  // fix-up so the net is exact even when the event cap cut the loop
  const net = steps.reduce((a, s) => a + s.deltaY, 0);
  if (net !== target) steps.push({ delay: Math.max(8, Math.round(logNormal(rng, 22, 0.3))), deltaY: target - net });
  return steps;
}

/** Total time of a wheel plan. */
export const scrollDuration = (s: readonly WheelStep[]) => s.reduce((a, x) => a + x.delay, 0);

/** Reading dwell for the currently visible text: proportional to its length (skimmed), with spread, bounded. */
export function readingDwellMs(visibleChars: number, p: Persona, rng: Rng): number {
  const chars = Math.max(0, Math.min(visibleChars, 20000));
  const base = (chars * 1000 / p.readCps) * p.skim;
  return Math.round(clamp(logNormal(rng, base, 0.25) * p.paceFactor, 900 * p.paceFactor, 30000));
}

/** Think time before a deliberate action (typing a URL, clicking): log-normal around the persona's median. */
export function thinkMs(p: Persona, rng: Rng, scale = 1): number {
  return Math.round(clamp(logNormal(rng, p.thinkMs * scale, 0.45), 250 * p.paceFactor, 9000));
}

export type IdleMoment = { kind: 'pause'; ms: number } | { kind: 'drift'; ms: number; dx: number; dy: number } | { kind: 'blur'; ms: number };
/** Occasionally the "user" does something else for a moment. Returns undefined most of the time. */
export function idleMoment(p: Persona, rng: Rng): IdleMoment | undefined {
  if (!chance(rng, p.idleProb)) return undefined;
  const r = rng();
  if (r < 0.5) return { kind: 'pause', ms: Math.round(between(rng, 1200, 6000) * p.paceFactor) };
  if (r < 0.85) return { kind: 'drift', ms: Math.round(between(rng, 600, 2200) * p.paceFactor), dx: Math.round(between(rng, -90, 90)), dy: Math.round(between(rng, -60, 60)) };
  return { kind: 'blur', ms: Math.round(between(rng, 2500, 9000) * p.paceFactor) };
}
