/**
 * CDP drivers that perform human-looking input: Input.dispatchMouseEvent (curved paths, hover, click, wheel) and
 * Input.dispatchKeyEvent (typing rhythm). All timing goes through the injected env (rng / sleep / now), so tests are deterministic
 * and instant. Page lookups use PageProbe (isolated world; no observable CDP domain is enabled).
 */
import type { CdpTransport } from '../cdp.js';
import type { Rng } from '../human.js';
import { between, chance, clamp, logNormal } from './rand.js';
import type { Persona } from './persona.js';
import { clickPoint, planMove, type Pt } from './path.js';
import { PageProbe, type Box, type Found } from './probe.js';
import { idleMoment, planScroll, readingDwellMs, thinkMs } from './scroll.js';
import { planKeyPress, planTyping } from './typing.js';

export interface HumanEnv {
  rng: Rng;
  /** Wait `ms`. The runner's version is abort- and pause-aware (rejects when aborted). */
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Called between actions: throws when aborted, waits while paused. */
  check?(): Promise<void>;
}

export type Locator = () => Promise<Found | undefined>;
const inside = (b: Box, p: Pt) => p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;

export class HumanDriver {
  pos?: Pt;
  readonly probe: PageProbe;
  constructor(readonly page: CdpTransport, readonly env: HumanEnv, readonly persona: Persona, probe?: PageProbe) { this.probe = probe ?? new PageProbe(page); }

  private chk(): Promise<void> | undefined { return this.env.check?.(); }
  private async step(ms: number) { await this.env.sleep(Math.max(1, Math.round(ms))); await this.chk(); }

  private async mouse(type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', x: number, y: number, extra: Record<string, unknown> = {}) {
    await this.page.send('Input.dispatchMouseEvent', { type, x, y, button: 'none', buttons: 0, pointerType: 'mouse', ...extra });
  }

  /** Think time before a deliberate action (never 0). */
  async think(scale = 1): Promise<void> { await this.step(thinkMs(this.persona, this.env.rng, scale)); }

  private async ensurePos(): Promise<Pt> {
    if (this.pos) return this.pos;
    const vp = await this.probe.viewport();
    const w = vp?.w || 1200, h = vp?.h || 700;
    const p = { x: Math.round(between(this.env.rng, w * 0.15, w * 0.6)), y: Math.round(between(this.env.rng, h * 0.2, h * 0.55)) };
    await this.mouse('mouseMoved', p.x, p.y);
    return (this.pos = p);
  }

  async moveTo(to: Pt, targetWidth = 40): Promise<void> {
    const from = await this.ensurePos();
    const vp = await this.probe.viewport();
    const plan = planMove(from, to, this.persona, this.env.rng, { targetWidth, ...(vp ? { bounds: { width: vp.w, height: vp.h } } : {}) });
    for (const pt of plan.points) {
      await this.step(pt.dt);
      await this.mouse('mouseMoved', pt.x, pt.y);
      this.pos = { x: pt.x, y: pt.y };
    }
  }

  /** Scroll the page by dy with eased wheel events at the pointer position. */
  async scrollBy(dy: number, o: { backScroll?: boolean } = {}): Promise<void> {
    if (!Number.isFinite(dy) || Math.abs(dy) < 1) return;
    const at = await this.ensurePos();
    for (const s of planScroll(dy, this.persona, this.env.rng, o)) {
      await this.step(s.delay);
      await this.page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: s.deltaY, pointerType: 'mouse' });
    }
  }

  /** Bring a box to a comfortable part of the viewport by scrolling (never an instant jump). */
  private async bringIntoView(b: Box): Promise<void> {
    const vp = await this.probe.viewport();
    if (!vp) return;
    const top = 60, bottom = vp.h - 60;
    if (b.y >= top && b.y + b.height <= bottom) return;
    const goal = vp.h * between(this.env.rng, 0.32, 0.62);
    await this.scrollBy(b.y + b.height / 2 - goal);
    await this.step(between(this.env.rng, 120, 380));
  }

  /** Move to an element (found by `locate`), hover, click. Returns the clicked point. Throws when the element is not there. */
  async click(locate: Locator): Promise<Pt> {
    let box = await locate();
    if (!box) throw new Error('Element not found');
    await this.bringIntoView(box);
    box = (await locate()) ?? box;
    let target = clickPoint(box, this.persona, this.env.rng);
    await this.moveTo(target, Math.min(box.width, box.height));
    await this.step(clamp(logNormal(this.env.rng, this.persona.dwellMs, 0.5), 40, 900));
    const again = await locate();
    if (again && !inside(again, target)) { target = clickPoint(again, this.persona, this.env.rng); await this.moveTo(target, Math.min(again.width, again.height)); await this.step(between(this.env.rng, 40, 140)); }
    await this.mouse('mousePressed', target.x, target.y, { button: 'left', buttons: 1, clickCount: 1 });
    await this.step(clamp(logNormal(this.env.rng, this.persona.clickHoldMs, 0.3), 40, 220));
    await this.mouse('mouseReleased', target.x, target.y, { button: 'left', buttons: 0, clickCount: 1 });
    return target;
  }

  /** Hover an element without clicking. */
  async hover(locate: Locator): Promise<void> {
    const box = await locate();
    if (!box) throw new Error('Element not found');
    await this.bringIntoView(box);
    const b = (await locate()) ?? box;
    const target = clickPoint(b, this.persona, this.env.rng);
    await this.moveTo(target, Math.min(b.width, b.height));
    await this.step(clamp(logNormal(this.env.rng, this.persona.dwellMs, 0.5), 40, 900));
  }

  /** Type into the focused element with a human rhythm. */
  async typeText(text: string, o: { typoRate?: number } = {}): Promise<void> {
    for (const a of planTyping(text, this.persona, this.env.rng, o)) {
      await this.step(a.delay);
      await this.page.send(a.method, a.params);
    }
  }

  /** Press one key (Enter, Tab, ...). `deliberate` adds a think-like pause first (Enter after typing). */
  async pressKey(name: string, deliberate = false): Promise<void> {
    const think = deliberate ? clamp(logNormal(this.env.rng, 520, 0.4), 250, 1600) * this.persona.paceFactor : 0;
    for (const a of planKeyPress(name, this.persona, this.env.rng, think)) { await this.step(a.delay); await this.page.send(a.method, a.params); }
  }

  /** Occasionally do something else for a moment. */
  async idle(): Promise<void> {
    const m = idleMoment(this.persona, this.env.rng);
    if (!m) return;
    if (m.kind === 'pause') { await this.step(m.ms); return; }
    if (m.kind === 'drift') { const p = await this.ensurePos(); await this.moveTo({ x: Math.max(2, p.x + m.dx), y: Math.max(2, p.y + m.dy) }, 60); await this.step(m.ms); return; }
    try { await this.page.send('Emulation.setFocusEmulationEnabled', { enabled: false }); } catch { /* best effort */ }
    try { await this.step(m.ms); } finally { try { await this.page.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch { /* best effort */ } }
  }

  /**
   * Read the page like a person skimming: dwell proportional to the visible text, then scroll about one screen, repeat.
   * `totalMs` = how long to read in all (default: 2-5 screens or the end of the page).
   */
  async read(o: { totalMs?: number; scroll?: boolean } = {}): Promise<void> {
    const rng = this.env.rng;
    const scroll = o.scroll !== false;
    const t0 = this.env.now();
    let screens = 0;
    const maxScreens = scroll ? Math.round(between(rng, 2, 5)) : 1;
    for (;;) {
      const elapsed = this.env.now() - t0;
      if (o.totalMs !== undefined && elapsed >= o.totalMs) break;
      if (o.totalMs === undefined && screens >= maxScreens) break;
      let dwell = readingDwellMs(await this.probe.visibleChars(), this.persona, rng);
      if (o.totalMs !== undefined) dwell = Math.min(dwell, Math.max(1, o.totalMs - elapsed));
      // reading is not perfectly still: the pointer sometimes drifts a little
      if (chance(rng, 0.35) && this.pos) { const p = this.pos; await this.moveTo({ x: Math.max(2, p.x + Math.round(between(rng, -40, 40))), y: Math.max(2, p.y + Math.round(between(rng, -25, 25))) }, 60); }
      await this.step(dwell);
      screens++;
      const vp = await this.probe.viewport();
      const atEnd = !vp || vp.sy + vp.h >= vp.sh - 4;
      if (!scroll || atEnd) {
        if (o.totalMs === undefined) break;
        const left = o.totalMs - (this.env.now() - t0);
        if (left <= 0) break;
        await this.step(Math.min(left, 8000)); // nothing more to scroll: stay on the page for the rest of the time
        continue;
      }
      await this.scrollBy(Math.min(vp.h * between(rng, 0.55, 0.9), vp.sh - vp.sy - vp.h));
      await this.idle();
    }
  }
}
