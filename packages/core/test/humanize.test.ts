import { describe, expect, it } from 'vitest';
import { seededRng } from '../src/automation/human.js';
import { applyKeyActions, clickPoint, HumanDriver, idleMoment, personaFromSeed, planKeyPress, planMove, planScroll, planTyping, readingDwellMs, scrollDuration, thinkMs, type HumanEnv } from '../src/automation/humanize/index.js';
import { WorldPage } from './sync-fake.js';

const P = personaFromSeed('profile-a');
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

describe('persona', () => {
  it('is stable per seed and differs between seeds', () => {
    expect(personaFromSeed('x')).toEqual(personaFromSeed('x'));
    expect(personaFromSeed('x').keyMedianMs).not.toBe(personaFromSeed('y').keyMedianMs);
  });
  it('pace scales the think time; typo rate is clamped', () => {
    expect(personaFromSeed('x', { pace: 'slow' }).thinkMs).toBeGreaterThan(personaFromSeed('x', { pace: 'fast' }).thinkMs);
    expect(personaFromSeed('x', { typoRate: 9 }).typoRate).toBeLessThanOrEqual(0.2);
    expect(personaFromSeed('x').typoRate).toBeGreaterThan(0);
  });
});

describe('mouse paths', () => {
  const from = { x: 100, y: 500 }, to = { x: 900, y: 200 };
  it('is deterministic per seed', () => { expect(planMove(from, to, P, seededRng(5))).toEqual(planMove(from, to, P, seededRng(5))); });
  it('ends exactly on the target, never has a zero delay, stays within a sane duration', () => {
    for (let s = 1; s <= 40; s++) {
      const m = planMove(from, to, P, seededRng(s));
      const last = m.points[m.points.length - 1]!;
      expect(last).toMatchObject({ x: 900, y: 200 });
      expect(m.points.every((p) => p.dt >= 4)).toBe(true);
      expect(m.durationMs).toBeGreaterThan(150); expect(m.durationMs).toBeLessThan(3500);
      expect(m.points.length).toBeGreaterThan(8);
    }
  });
  it('is never a straight line (max deviation from the chord) and is smooth (no big jumps)', () => {
    for (let s = 1; s <= 40; s++) {
      const m = planMove(from, to, personaFromSeed('p' + s), seededRng(s));
      const dev = Math.max(...m.points.map((p) => Math.abs((to.x - from.x) * (from.y - p.y) - (from.x - p.x) * (to.y - from.y)) / dist(from, to)));
      expect(dev).toBeGreaterThan(4);
      let prev = from;
      for (const p of m.points) { expect(dist(prev, p)).toBeLessThan(160); prev = p; }
    }
  });
  it('starts and ends slowly (minimum-jerk speed profile)', () => {
    const m = planMove({ x: 0, y: 0 }, { x: 1000, y: 0 }, P, seededRng(3));
    const speeds = m.points.map((p, i) => dist(i ? m.points[i - 1]! : { x: 0, y: 0 }, p) / p.dt);
    const mid = Math.max(...speeds.slice(Math.floor(speeds.length / 3), Math.floor((2 * speeds.length) / 3)));
    expect(speeds[0]!).toBeLessThan(mid); expect(speeds[speeds.length - 1]!).toBeLessThan(mid);
  });
  it('overshoots sometimes and corrects back', () => {
    const p = { ...P, overshootProb: 1 };
    const m = planMove({ x: 0, y: 0 }, { x: 800, y: 0 }, p, seededRng(2));
    expect(m.overshoot).toBe(true);
    expect(Math.max(...m.points.map((q) => q.x))).toBeGreaterThan(800);
    expect(m.points[m.points.length - 1]).toMatchObject({ x: 800, y: 0 });
  });
  it('click points are inside the box and not the exact centre', () => {
    const box = { x: 100, y: 100, width: 200, height: 40 };
    let centre = 0;
    for (let s = 1; s <= 200; s++) {
      const c = clickPoint(box, P, seededRng(s));
      expect(c.x).toBeGreaterThan(100); expect(c.x).toBeLessThan(300); expect(c.y).toBeGreaterThan(100); expect(c.y).toBeLessThan(140);
      if (c.x === 200 && c.y === 120) centre++;
    }
    expect(centre).toBe(0);
  });
  it('a tiny element still gets a valid point', () => { const c = clickPoint({ x: 10, y: 10, width: 4, height: 4 }, P, seededRng(1)); expect(c.x).toBeGreaterThanOrEqual(10); expect(c.x).toBeLessThanOrEqual(14); });
});

describe('typing', () => {
  const text = 'best running shoes for flat feet';
  it('always ends with exactly the requested text, even with many typos', () => {
    for (let s = 1; s <= 60; s++) expect(applyKeyActions(planTyping(text, P, seededRng(s), { typoRate: 0.3 }))).toBe(text);
    expect(applyKeyActions(planTyping('Hello, World! 42 ?', P, seededRng(1), { typoRate: 0.2 }))).toBe('Hello, World! 42 ?');
  });
  it('interval distribution: bounded, right-skewed, never zero, median near the persona', () => {
    const d = planTyping('the quick brown fox jumps over the lazy dog '.repeat(8), P, seededRng(9), { typoRate: 0 }).filter((a) => a.tag === 'key' && (a.params as any).type === 'keyDown').map((a) => a.delay).sort((a, b) => a - b);
    expect(d.every((x) => x >= 25 && x <= 1800)).toBe(true);
    const med = d[Math.floor(d.length / 2)]!, mean = d.reduce((a, b) => a + b, 0) / d.length;
    expect(mean).toBeGreaterThan(med);
    expect(med).toBeGreaterThan(P.keyMedianMs * 0.6); expect(med).toBeLessThan(P.keyMedianMs * 1.6);
    expect(new Set(d).size).toBeGreaterThan(d.length / 3);
  });
  it('emits keyDown/keyUp pairs with real key codes and Shift around capitals', () => {
    const a = planTyping('Ab', P, seededRng(4), { typoRate: 0 }).map((x) => x.params as any);
    expect(a.map((x) => x.type)).toEqual(['rawKeyDown', 'keyDown', 'keyUp', 'keyUp', 'keyDown', 'keyUp']);
    expect(a[1]).toMatchObject({ key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 8, text: 'A' });
    expect(a[4]).toMatchObject({ key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66 });
  });
  it('typos are rare by default and use backspace', () => {
    let withTypo = 0;
    for (let s = 1; s <= 100; s++) if (planTyping(text, P, seededRng(s)).some((a) => a.tag === 'backspace')) withTypo++;
    expect(withTypo).toBeLessThan(60);
    expect(planTyping(text, P, seededRng(1), { typoRate: 0 }).some((a) => a.tag === 'backspace')).toBe(false);
  });
  it('non-ASCII text is inserted per character with a delay', () => {
    const a = planTyping('кроссовки', P, seededRng(1), { typoRate: 0 });
    expect(a.every((x) => x.method === 'Input.insertText' && x.delay >= 25)).toBe(true);
    expect(applyKeyActions(a)).toBe('кроссовки');
  });
  it('Enter is a deliberate press: keyDown with text, keyUp, think delay', () => {
    const a = planKeyPress('Enter', P, seededRng(1), 600);
    expect(a[0]!.delay).toBe(600); expect(a[0]!.params).toMatchObject({ type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    expect(a[1]!.params).toMatchObject({ type: 'keyUp' }); expect(a[1]!.delay).toBeGreaterThan(0);
  });
});

describe('scrolling and reading', () => {
  it('net distance is exact, deltas are eased bursts with pauses, and delays are never zero', () => {
    for (let s = 1; s <= 30; s++) {
      const steps = planScroll(1500, personaFromSeed('s' + s), seededRng(s));
      expect(steps.reduce((a, x) => a + x.deltaY, 0)).toBe(1500);
      expect(steps.every((x) => x.delay >= 1 && Number.isInteger(x.deltaY))).toBe(true);
      expect(steps.length).toBeGreaterThan(8);
      expect(Math.max(...steps.map((x) => x.delay))).toBeGreaterThan(100);
    }
    expect(planScroll(-900, P, seededRng(1)).reduce((a, x) => a + x.deltaY, 0)).toBe(-900);
  });
  it('sometimes scrolls back a little', () => {
    const p = { ...P, scrollBackProb: 1 };
    expect(planScroll(2000, p, seededRng(1)).some((x) => x.deltaY < 0)).toBe(true);
    expect(planScroll(2000, p, seededRng(1), { backScroll: false }).some((x) => x.deltaY < 0)).toBe(false);
  });
  it('very long scrolls stay within the event cap and the time is bounded', () => {
    const s = planScroll(200000, P, seededRng(1));
    expect(s.length).toBeLessThanOrEqual(400); expect(s.reduce((a, x) => a + x.deltaY, 0)).toBe(200000);
    expect(scrollDuration(planScroll(800, P, seededRng(2)))).toBeLessThan(20000);
  });
  it('reading dwell grows with the visible text and has spread', () => {
    const avg = (n: number) => { let t = 0; for (let s = 1; s <= 200; s++) t += readingDwellMs(n, P, seededRng(s)); return t / 200; };
    expect(avg(3000)).toBeGreaterThan(avg(300)); expect(avg(0)).toBeGreaterThan(0);
    expect(new Set([1, 2, 3, 4, 5].map((s) => readingDwellMs(1500, P, seededRng(s)))).size).toBeGreaterThan(1);
    expect(readingDwellMs(1e9, P, seededRng(1))).toBeLessThanOrEqual(30000 * 2);
  });
  it('think time is bounded and positive; idle moments are occasional', () => {
    for (let s = 1; s <= 50; s++) { const t = thinkMs(P, seededRng(s)); expect(t).toBeGreaterThanOrEqual(250); expect(t).toBeLessThanOrEqual(9000); }
    let n = 0; for (let s = 1; s <= 400; s++) if (idleMoment(P, seededRng(s))) n++;
    expect(n).toBeGreaterThan(5); expect(n).toBeLessThan(120);
  });
});

/** Fake page that answers the probe and records input events with virtual timestamps. */
class FakePage extends WorldPage {
  t = 0; events: Array<{ at: number; method: string; params: any }> = [];
  box = { x: 400, y: 300, width: 120, height: 30 };
  async send(method: string, params: any = {}): Promise<any> {
    if (method.startsWith('Input.')) { this.events.push({ at: this.t, method, params }); return {}; }
    if (method === 'Runtime.evaluate' && typeof params.contextId === 'number') {
      const e: string = params.expression;
      if (e.includes('innerWidth, h: innerHeight')) return { result: { value: { w: 1280, h: 720, sy: 0, sh: 3000 } } };
      if (e.includes('createTreeWalker')) return { result: { value: 900 } };
    }
    return super.send(method, params);
  }
}
function envFor(seed: number, page: FakePage): HumanEnv & { slept: number[] } {
  const slept: number[] = [];
  return { rng: seededRng(seed), slept, now: () => page.t, sleep: async (ms) => { slept.push(ms); page.t += ms; } };
}

describe('HumanDriver (fake CDP page, virtual clock)', () => {
  it('click: curved moves, hover before the press, offset inside the box, press/release pair with a hold time', async () => {
    const page = new FakePage(); const env = envFor(1, page);
    const d = new HumanDriver(page, env, P);
    const at = await d.click(async () => page.box);
    const ev = page.events.filter((e) => e.method === 'Input.dispatchMouseEvent').map((e) => ({ at: e.at, ...e.params }));
    const moves = ev.filter((e) => e.type === 'mouseMoved'), press = ev.find((e) => e.type === 'mousePressed')!, rel = ev.find((e) => e.type === 'mouseReleased')!;
    expect(moves.length).toBeGreaterThan(8);
    expect(press).toMatchObject({ x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 });
    expect(at.x).toBeGreaterThan(400); expect(at.x).toBeLessThan(520); expect(at.y).toBeGreaterThan(300); expect(at.y).toBeLessThan(330);
    expect(press.at - moves[moves.length - 1]!.at).toBeGreaterThan(30); // hover dwell
    expect(rel.at - press.at).toBeGreaterThan(30); // hold
    expect(env.slept.every((x) => x >= 1)).toBe(true);
  });
  it('typeText sends key events with positive, varying delays; abort-check hook is honoured', async () => {
    const page = new FakePage(); const env = envFor(2, page);
    let checks = 0; env.check = async () => { if (++checks > 40) throw new Error('aborted'); };
    const d = new HumanDriver(page, env, P);
    await expect(d.typeText('a'.repeat(200))).rejects.toThrow('aborted');
    const page2 = new FakePage(); const env2 = envFor(2, page2);
    await new HumanDriver(page2, env2, P).typeText('shoes', { typoRate: 0 });
    expect(page2.events.filter((e) => e.params.type === 'keyDown')).toHaveLength(5);
    expect(new Set(env2.slept).size).toBeGreaterThan(3);
  });
  it('read() spends time in proportion to the page and scrolls with wheel events', async () => {
    const page = new FakePage(); const env = envFor(3, page);
    await new HumanDriver(page, env, P).read({ totalMs: 20000 });
    expect(page.t).toBeGreaterThanOrEqual(20000);
    expect(page.events.some((e) => e.params.type === 'mouseWheel')).toBe(true);
  });
  it('never uses forbidden CDP domains', async () => {
    const page = new FakePage(); const env = envFor(4, page); const d = new HumanDriver(page, env, P);
    await d.click(async () => page.box); await d.typeText('ab'); await d.read({ totalMs: 3000 });
    const bad = ['Runtime', 'Console', 'Debugger', 'Log', 'DOM', 'Accessibility'].map((x) => x + '.enable');
    for (const b of bad) expect(page.calls(b)).toHaveLength(0);
  });
  it('total time of a click+type+read sequence is bounded', async () => {
    const page = new FakePage(); const env = envFor(5, page); const d = new HumanDriver(page, env, P);
    await d.click(async () => page.box); await d.typeText('best running shoes'); await d.read({ totalMs: 10000 });
    expect(page.t).toBeLessThan(60000);
  });
});
