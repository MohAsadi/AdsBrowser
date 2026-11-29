/** Shared helpers: injectable rng/sleep, human-ish typing. */
import type { CdpTransport } from './cdp.js';

export type Rng = () => number;
export type Sleep = (ms: number) => Promise<void>;

export const defaultSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function randBetween(rng: Rng, min: number, max: number): number {
  return min + rng() * Math.max(0, max - min);
}

/** Seeded deterministic rng (mulberry32) for tests and reproducible runs. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** In-place-safe Fisher-Yates using the injected rng. */
export function shuffled<T>(items: readonly T[], rng: Rng): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export interface HumanTypingOptions {
  rng?: Rng;
  sleep?: Sleep;
  /** Per-key delay range (default 60..180ms). */
  minMs?: number;
  maxMs?: number;
  /** Chance of a longer "thinking" pause after a key (default 0.05). */
  pauseChance?: number;
  pauseMs?: number;
}

/** Per-key delays (ms) before each character. Spaces/punctuation slow slightly. */
export function humanTypingDelays(text: string, o: HumanTypingOptions = {}): number[] {
  const rng = o.rng ?? Math.random;
  const min = o.minMs ?? 60, max = o.maxMs ?? 180;
  const chars = [...text];
  return chars.map((ch, i) => {
    let d = randBetween(rng, min, max);
    if (i > 0 && /[\s.,;:!?]/.test(chars[i - 1])) d *= 1.5;
    if (rng() < (o.pauseChance ?? 0.05)) d += o.pauseMs ?? 350;
    return Math.round(d);
  });
}

/** Types text one character at a time with random delays (Input.insertText per char). */
export async function typeHuman(page: CdpTransport, text: string, o: HumanTypingOptions & { signal?: AbortSignal } = {}): Promise<void> {
  const sleep = o.sleep ?? defaultSleep;
  const delays = humanTypingDelays(text, o);
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    if (o.signal?.aborted) throw new Error('aborted');
    await sleep(delays[i]);
    await page.send('Input.insertText', { text: chars[i] });
  }
}
