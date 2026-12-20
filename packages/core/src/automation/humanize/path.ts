/**
 * Mouse movement planning (pure). A move is a minimum-jerk speed profile along a cubic Bezier with randomised control points
 * (never a straight line), plus correlated micro-jitter that fades near the target, an optional small overshoot followed by a
 * correction, and a duration from a Fitts-law style model scaled by the persona. Every point carries the delay (ms) that must pass
 * BEFORE it is sent; a delay is never 0.
 */
import type { Rng } from '../human.js';
import type { Persona } from './persona.js';
import { between, chance, clamp, gauss, logNormal } from './rand.js';

export interface Pt { x: number; y: number }
export interface PathPoint extends Pt { dt: number }
export interface MovePlan { points: PathPoint[]; overshoot: boolean; durationMs: number }
export interface MoveOptions { /** Size of the target (px), for the Fitts model; default 40. */ targetWidth?: number; /** Never go beyond this box (default none). */ bounds?: { width: number; height: number } }

const minJerk = (t: number) => t * t * t * (10 - 15 * t + 6 * t * t);
const MIN_DT = 4;

function bezier(p0: Pt, c1: Pt, c2: Pt, p3: Pt, s: number): Pt {
  const u = 1 - s;
  const a = u * u * u, b = 3 * u * u * s, c = 3 * u * s * s, d = s * s * s;
  return { x: a * p0.x + b * c1.x + c * c2.x + d * p3.x, y: a * p0.y + b * c1.y + c * c2.y + d * p3.y };
}

function segment(from: Pt, to: Pt, durationMs: number, p: Persona, rng: Rng, curvature: number, jitterPx: number, out: Array<Pt & { w: number }>) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const D = Math.hypot(dx, dy);
  if (D < 0.5) { out.push({ ...to, w: 1 }); return; }
  const vx = dx / D, vy = dy / D, nx = -vy, ny = vx;
  // lateral offsets are at least ~2.5% of the distance so the path is visibly curved, but a short hop stays small
  const mag = (k: number) => Math.max(0.025, curvature * between(rng, 0.5, 1.2)) * D * k;
  const sign = chance(rng, 0.5) ? 1 : -1;
  const sShape = chance(rng, 0.25) ? -1 : 1; // sometimes an S-curve
  const c1 = { x: from.x + vx * D * between(rng, 0.2, 0.4) + nx * sign * mag(1), y: from.y + vy * D * between(rng, 0.2, 0.4) + ny * sign * mag(1) };
  const c2 = { x: from.x + vx * D * between(rng, 0.6, 0.85) + nx * sign * sShape * mag(0.9), y: from.y + vy * D * between(rng, 0.6, 0.85) + ny * sign * sShape * mag(0.9) };
  const n = Math.max(6, Math.round(durationMs / between(rng, 12, 18)));
  let jx = 0, jy = 0;
  for (let i = 1; i <= n; i++) {
    const tau = i / n;
    const pt = bezier(from, c1, c2, to, minJerk(tau));
    const amp = jitterPx * (1 - 0.85 * tau * tau * tau);
    jx = 0.6 * jx + gauss(rng) * amp * 0.8; jy = 0.6 * jy + gauss(rng) * amp * 0.8;
    const last = i === n;
    out.push({ x: last ? to.x : pt.x + jx, y: last ? to.y : pt.y + jy, w: between(rng, 0.8, 1.2) });
  }
}

export function planMove(from: Pt, to: Pt, p: Persona, rng: Rng, o: MoveOptions = {}): MovePlan {
  const D = Math.hypot(to.x - from.x, to.y - from.y);
  const W = Math.max(8, o.targetWidth ?? 40);
  const keep = (v: Pt): Pt => ({ x: clamp(v.x, 0, o.bounds?.width ?? Infinity), y: clamp(v.y, 0, o.bounds?.height ?? Infinity) });
  if (D < 1) return { points: [{ x: Math.round(to.x), y: Math.round(to.y), dt: Math.round(between(rng, 8, 18)) }], overshoot: false, durationMs: 12 };
  // Fitts-style: 170 ms + 120 ms * log2(D/W + 1), scaled by the persona, with a log-normal spread; 100 ms .. 2.4 s
  const T = clamp(((170 + 120 * Math.log2(D / W + 1)) / p.mouseSpeed) * logNormal(rng, 1, 0.14), 100, 2400);
  const over = D > 180 && chance(rng, p.overshootProb);
  const raw: Array<Pt & { w: number }> = [];
  const gaps: number[] = []; // extra pause before a given raw index (between overshoot and correction)
  let overshoot = false;
  if (over) {
    overshoot = true;
    const amount = clamp(D * between(rng, 0.02, 0.07), 5, 30);
    const px = -(to.y - from.y) / D, py = (to.x - from.x) / D;
    const past = keep({ x: to.x + ((to.x - from.x) / D) * amount + px * between(rng, -4, 4), y: to.y + ((to.y - from.y) / D) * amount + py * between(rng, -4, 4) });
    segment(from, past, T * 0.88, p, rng, p.curvature, p.mouseJitterPx, raw);
    const corrStart = raw.length;
    segment(past, to, clamp(between(rng, 90, 220) * p.mouseSpeed ** -1, 70, 420), p, rng, p.curvature * 0.4, p.mouseJitterPx * 0.5, raw);
    gaps[corrStart] = between(rng, 25, 90);
  } else {
    segment(from, to, T, p, rng, p.curvature, p.mouseJitterPx, raw);
  }
  // timing: distribute T over the raw points by weights; integer coordinates; drop repeated positions (a mouse sends nothing when it did not move)
  const total = over ? T : T;
  const wsum = raw.reduce((a, r) => a + r.w, 0);
  const points: PathPoint[] = [];
  let carry = 0, last: Pt | undefined;
  raw.forEach((r, i) => {
    carry += (r.w / wsum) * total + (gaps[i] ?? 0);
    const q = keep({ x: Math.round(r.x), y: Math.round(r.y) });
    const isLast = i === raw.length - 1;
    if (!isLast && last && last.x === q.x && last.y === q.y) return; // nothing moved: keep accumulating the delay
    points.push({ x: q.x, y: q.y, dt: Math.max(MIN_DT, Math.round(carry)) });
    carry = 0; last = q;
  });
  return { points, overshoot, durationMs: points.reduce((a, q) => a + q.dt, 0) };
}

/** A click target INSIDE an element box, never the exact centre (gaussian spread around the centre, kept 2 px inside the edges). */
export function clickPoint(box: { x: number; y: number; width: number; height: number }, p: Persona, rng: Rng): Pt {
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const pad = Math.min(2, box.width / 4, box.height / 4);
  const ox = clamp(gauss(rng) * p.offsetSigma * box.width, -box.width / 2 + pad, box.width / 2 - pad);
  const oy = clamp(gauss(rng) * p.offsetSigma * box.height, -box.height / 2 + pad, box.height / 2 - pad);
  let x = Math.round(cx + ox), y = Math.round(cy + oy);
  if (x === Math.round(cx) && y === Math.round(cy) && box.width >= 12 && box.height >= 12) { x += rng() < 0.5 ? -2 : 2; y += rng() < 0.5 ? -1 : 1; }
  return { x, y };
}
