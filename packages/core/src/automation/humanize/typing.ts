/**
 * Typing planning (pure). Produces the exact Input.dispatchKeyEvent / Input.insertText calls with the delay (ms) before each:
 * log-normal inter-key intervals, burst/pause rhythm, keyDown/keyUp pairs with real key/code/virtual-key values, Shift around
 * capitals, and rare typos that are noticed after a moment, deleted with Backspace and retyped. The text typed in the end is
 * always exactly the requested text. Characters without a US-keyboard key (accents, CJK, emoji) are inserted as text
 * (the same fallback Puppeteer uses): they get a realistic delay but no keydown/keyup pair.
 */
import type { Rng } from '../human.js';
import type { Persona } from './persona.js';
import { between, chance, clamp, logNormal, pick } from './rand.js';

export interface KeyAction {
  /** ms to wait BEFORE this action (always >= 1). */
  delay: number;
  method: 'Input.dispatchKeyEvent' | 'Input.insertText';
  params: Record<string, unknown>;
  /** Informational: what this action is part of. */
  tag?: 'key' | 'shift' | 'typo' | 'backspace' | 'insert';
}

interface KeyInfo { key: string; code: string; vk: number; shift: boolean }

const PUNCT: Record<string, { code: string; vk: number; shift?: boolean; base?: string }> = {
  ' ': { code: 'Space', vk: 32 }, '.': { code: 'Period', vk: 190 }, ',': { code: 'Comma', vk: 188 }, '-': { code: 'Minus', vk: 189 },
  '/': { code: 'Slash', vk: 191 }, "'": { code: 'Quote', vk: 222 }, ';': { code: 'Semicolon', vk: 186 }, '=': { code: 'Equal', vk: 187 },
  '[': { code: 'BracketLeft', vk: 219 }, ']': { code: 'BracketRight', vk: 221 }, '\\': { code: 'Backslash', vk: 220 }, '`': { code: 'Backquote', vk: 192 },
  '_': { code: 'Minus', vk: 189, shift: true }, '+': { code: 'Equal', vk: 187, shift: true }, '?': { code: 'Slash', vk: 191, shift: true },
  ':': { code: 'Semicolon', vk: 186, shift: true }, '"': { code: 'Quote', vk: 222, shift: true }, '<': { code: 'Comma', vk: 188, shift: true },
  '>': { code: 'Period', vk: 190, shift: true }, '{': { code: 'BracketLeft', vk: 219, shift: true }, '}': { code: 'BracketRight', vk: 221, shift: true },
  '|': { code: 'Backslash', vk: 220, shift: true }, '~': { code: 'Backquote', vk: 192, shift: true },
};
const SHIFT_DIGITS = ')!@#$%^&*(';

export function keyInfo(ch: string): KeyInfo | undefined {
  if (/^[a-z]$/.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, vk: ch.toUpperCase().charCodeAt(0), shift: false };
  if (/^[A-Z]$/.test(ch)) return { key: ch, code: `Key${ch}`, vk: ch.charCodeAt(0), shift: true };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0), shift: false };
  const si = SHIFT_DIGITS.indexOf(ch);
  if (si >= 0 && ch.length === 1) { const d = String(si); return { key: ch, code: `Digit${d}`, vk: d.charCodeAt(0), shift: true }; }
  const p = PUNCT[ch];
  if (p) return { key: ch, code: p.code, vk: p.vk, shift: p.shift === true };
  return undefined;
}

const SHIFT = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16 };
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
/** Letters next to a key on a QWERTY keyboard (typos hit a neighbour). */
export function neighbours(ch: string): string[] {
  const l = ch.toLowerCase();
  for (let r = 0; r < ROWS.length; r++) {
    const i = ROWS[r]!.indexOf(l);
    if (i < 0) continue;
    const out: string[] = [];
    if (ROWS[r]![i - 1]) out.push(ROWS[r]![i - 1]!);
    if (ROWS[r]![i + 1]) out.push(ROWS[r]![i + 1]!);
    if (ROWS[r - 1]?.[i]) out.push(ROWS[r - 1]![i]!);
    if (ROWS[r + 1]?.[i]) out.push(ROWS[r + 1]![i]!);
    return out;
  }
  return [];
}

export const NAMED: Record<string, { key: string; code: string; vk: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' }, Tab: { key: 'Tab', code: 'Tab', vk: 9 }, Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 }, Delete: { key: 'Delete', code: 'Delete', vk: 46 }, Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 }, ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 }, ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 }, Home: { key: 'Home', code: 'Home', vk: 36 }, End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 }, PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};

function charEvents(ch: string, hold: number, delayBefore: number, hasShift: boolean, tag: KeyAction['tag']): KeyAction[] {
  const info = keyInfo(ch);
  if (!info) return [{ delay: Math.max(1, Math.round(delayBefore)), method: 'Input.insertText', params: { text: ch }, tag: 'insert' }];
  const base = { key: info.key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
  const mod = info.shift ? { modifiers: 8 } : {};
  const out: KeyAction[] = [];
  let d = Math.max(1, Math.round(delayBefore));
  if (info.shift && !hasShift) { out.push({ delay: d, method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', ...SHIFT, modifiers: 8 }, tag: 'shift' }); d = Math.max(1, Math.round(hold * 0.6)); }
  out.push({ delay: d, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', ...base, ...mod, text: ch, unmodifiedText: info.shift ? ch.toLowerCase() : ch }, tag });
  out.push({ delay: Math.max(1, Math.round(hold)), method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...base, ...mod }, tag });
  if (info.shift && !hasShift) out.push({ delay: Math.max(1, Math.round(hold * 0.4)), method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...SHIFT }, tag: 'shift' });
  return out;
}

export interface TypingOptions { typoRate?: number }

export function planTyping(text: string, p: Persona, rng: Rng, o: TypingOptions = {}): KeyAction[] {
  const chars = [...text];
  const typoRate = clamp(o.typoRate ?? p.typoRate, 0, 0.5);
  const maxTypos = Math.max(1, Math.floor(chars.length / 10));
  const out: KeyAction[] = [];
  let typos = 0, sinceBurst = 0, burstLen = Math.max(2, Math.round(logNormal(rng, p.burstMean, 0.4)));
  const interval = (i: number): number => {
    let d = logNormal(rng, p.keyMedianMs * p.paceFactor, p.keySigma);
    const prev = chars[i - 1];
    if (i === 0) d = d * 1.4 + between(rng, 80, 260) * p.paceFactor; // the first key follows a moment of "getting ready"
    else if (prev === ' ') d *= 1.15;
    else if (prev && /[.,;:!?]/.test(prev)) d *= 1.4;
    if (++sinceBurst >= burstLen) { d += logNormal(rng, p.burstPauseMs, 0.45); sinceBurst = 0; burstLen = Math.max(2, Math.round(logNormal(rng, p.burstMean, 0.4))); }
    return clamp(d, 25, 1800);
  };
  const hold = () => clamp(logNormal(rng, p.keyHoldMs, 0.3), 30, 220);
  const backspace = (delay: number) => {
    const b = NAMED.Backspace!;
    const base = { key: b.key, code: b.code, windowsVirtualKeyCode: b.vk, nativeVirtualKeyCode: b.vk };
    out.push({ delay: Math.max(1, Math.round(delay)), method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', ...base }, tag: 'backspace' });
    out.push({ delay: Math.max(1, Math.round(hold())), method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...base }, tag: 'backspace' });
  };
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const typo = typoRate > 0 && typos < maxTypos && /^[A-Za-z]$/.test(ch) && chance(rng, typoRate);
    if (typo) {
      typos++;
      const wrong = pick(rng, neighbours(ch).length ? neighbours(ch) : ['e']);
      const w = ch === ch.toUpperCase() ? wrong.toUpperCase() : wrong;
      out.push(...charEvents(w, hold(), interval(i), false, 'typo'));
      let extra = 0;
      const next = chars[i + 1];
      if (next !== undefined && chance(rng, 0.3) && keyInfo(next)) { out.push(...charEvents(next, hold(), interval(i + 1), false, 'typo')); extra = 1; }
      const notice = clamp(logNormal(rng, 260, 0.4), 120, 900) * p.paceFactor;
      for (let k = 0; k < 1 + extra; k++) backspace(k === 0 ? notice : between(rng, 70, 170));
      out.push(...charEvents(ch, hold(), between(rng, 90, 220), false, 'key'));
      continue;
    }
    out.push(...charEvents(ch, hold(), interval(i), false, 'key'));
  }
  return out;
}

/** One key press (pressKey step): keyDown, a realistic hold, keyUp. `thinkMs` is the pause before it (Enter after typing is a deliberate act). */
export function planKeyPress(name: string, p: Persona, rng: Rng, thinkMs = 0): KeyAction[] {
  const n = NAMED[name];
  const info = n ?? (name.length === 1 ? keyInfo(name) : undefined);
  if (!info) throw new Error(`Unsupported key: ${name.slice(0, 20)}`);
  const base = { key: info.key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk };
  const text = n ? n.text : name;
  const hold = clamp(logNormal(rng, p.keyHoldMs, 0.3), 30, 220);
  return [
    { delay: Math.max(1, Math.round(thinkMs || between(rng, 40, 120))), method: 'Input.dispatchKeyEvent', params: { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) }, tag: 'key' },
    { delay: Math.max(1, Math.round(hold)), method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...base }, tag: 'key' },
  ];
}

/** Test helper: apply the plan to a string the way a text field would. */
export function applyKeyActions(actions: readonly KeyAction[]): string {
  let s = '';
  for (const a of actions) {
    const q = a.params as { type?: string; key?: string; text?: string };
    if (a.method === 'Input.insertText') s += q.text ?? '';
    else if (q.type === 'keyDown' && typeof q.text === 'string') s += q.text;
    else if ((q.type === 'rawKeyDown' || q.type === 'keyDown') && q.key === 'Backspace') s = [...s].slice(0, -1).join('');
  }
  return s;
}
