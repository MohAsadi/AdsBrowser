/** Synchronizer: mirror a master page's input onto follower pages over CDP, plus window tiling. */
import type { CdpClient, CdpTransport } from './cdp.js';
import { defaultSleep, typeHuman, type Rng, type Sleep } from './human.js';

// ---- tiling ----

export interface Rect { x: number; y: number; width: number; height: number }
export type TileMode = 'grid' | 'overlap';

/** Compute window rectangles for `count` windows on `screen`. */
export function tileLayout(count: number, screen: { width: number; height: number; x?: number; y?: number }, mode: TileMode = 'grid'): Rect[] {
  if (!Number.isInteger(count) || count < 0) throw new RangeError('count must be a non-negative integer');
  if (!(screen.width > 0 && screen.height > 0)) throw new RangeError('screen must have positive size');
  const ox = screen.x ?? 0, oy = screen.y ?? 0;
  if (count === 0) return [];
  if (mode === 'overlap') {
    const width = Math.round(screen.width * 0.7), height = Math.round(screen.height * 0.7);
    const step = count > 1 ? Math.min(40, Math.floor(Math.min(screen.width - width, screen.height - height) / (count - 1))) : 0;
    return Array.from({ length: count }, (_, i) => ({ x: ox + i * step, y: oy + i * step, width, height }));
  }
  // grid: near-square arrangement (columns >= rows)
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const cw = Math.floor(screen.width / cols), ch = Math.floor(screen.height / rows);
  return Array.from({ length: count }, (_, i) => ({ x: ox + (i % cols) * cw, y: oy + Math.floor(i / cols) * ch, width: cw, height: ch }));
}

/** Apply rectangles to browser windows (one per target, in order) via Browser.setWindowBounds. */
export async function applyLayout(client: CdpClient, targetIds: string[], rects: Rect[]): Promise<void> {
  for (let i = 0; i < Math.min(targetIds.length, rects.length); i++) {
    const { windowId } = await client.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId: targetIds[i] });
    const r = rects[i];
    await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', left: r.x, top: r.y, width: r.width, height: r.height } });
  }
}

// ---- synchronizer ----

export interface SyncMember { id: string; page: CdpTransport; /** Designated text for this window. */ text?: string }

export type SyncEvent =
  | { t: 'click'; x: number; y: number; button?: number; vw?: number; vh?: number }
  | { t: 'text'; text: string }
  | { t: 'key'; key: string; code?: string }
  | { t: 'scroll'; x: number; y: number }
  | { t: 'navigate'; url: string };

export interface SynchronizerOptions {
  master: SyncMember;
  followers: SyncMember[];
  bindingName?: string; // default __abxSync
  onError?: (memberId: string, err: Error, ev?: SyncEvent) => void;
  onEvent?: (ev: SyncEvent) => void;
  rng?: Rng;
  sleep?: Sleep;
  /** Type designated text with human delays (default true). */
  humanize?: boolean;
}

const KEY_CODES: Record<string, number> = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

export function captureScript(binding: string): string {
  return `(() => {
  if (window.__abxSyncInstalled) return; window.__abxSyncInstalled = true;
  const special = ${JSON.stringify(Object.keys(KEY_CODES))};
  const send = (o) => { try { window[${JSON.stringify(binding)}](JSON.stringify(o)); } catch (e) {} };
  addEventListener('click', (e) => send({ t: 'click', x: e.clientX, y: e.clientY, button: e.button, vw: innerWidth, vh: innerHeight }), true);
  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1) send({ t: 'text', text: e.key });
    else if (special.includes(e.key)) send({ t: 'key', key: e.key, code: e.code });
  }, true);
  addEventListener('paste', (e) => { const t = e.clipboardData && e.clipboardData.getData('text'); if (t) send({ t: 'text', text: t }); }, true);
  let st; addEventListener('scroll', (e) => { if (e.target !== document) return; clearTimeout(st); st = setTimeout(() => send({ t: 'scroll', x: scrollX, y: scrollY }), 80); }, true);
})()`;
}

export class Synchronizer {
  private offs: Array<() => void> = [];
  private followers: SyncMember[];
  private running = false;
  private paused = false;
  private queue: Promise<void> = Promise.resolve();
  private lastNav?: string;
  private viewport = new Map<string, { w: number; h: number } | null>();
  readonly binding: string;
  replayed = 0;

  constructor(private readonly o: SynchronizerOptions) {
    this.followers = [...o.followers];
    this.binding = o.bindingName ?? '__abxSync';
  }

  get isRunning() { return this.running; }
  get followerIds() { return this.followers.map((f) => f.id); }

  async start(): Promise<void> {
    if (this.running) return;
    const m = this.o.master.page;
    this.running = true;
    this.offs.push(
      m.on('Runtime.bindingCalled', (p) => {
        if (p.name !== this.binding) return;
        let ev: SyncEvent;
        try { ev = JSON.parse(p.payload); } catch { return; }
        this.dispatch(ev);
      }),
      m.on('Page.frameNavigated', (p) => {
        const f = p.frame;
        if (!f || f.parentId || !f.url || f.url === 'about:blank' || f.url === this.lastNav) return;
        this.lastNav = f.url;
        this.dispatch({ t: 'navigate', url: f.url });
      }),
    );
    await m.send('Page.enable');
    await m.send('Runtime.enable');
    await m.send('Runtime.addBinding', { name: this.binding });
    const source = captureScript(this.binding);
    await m.send('Page.addScriptToEvaluateOnNewDocument', { source });
    await m.send('Runtime.evaluate', { expression: source });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    for (const off of this.offs.splice(0)) off();
    await this.o.master.page.send('Runtime.removeBinding', { name: this.binding }).catch(() => undefined);
  }

  pause() { this.paused = true; }
  resume() { this.paused = false; }
  addFollower(f: SyncMember) { this.followers.push(f); }
  removeFollower(id: string) { this.followers = this.followers.filter((f) => f.id !== id); this.viewport.delete(id); }
  setText(id: string, text: string) {
    const f = [this.o.master, ...this.followers].find((m) => m.id === id);
    if (!f) throw new Error(`Unknown window: ${id}`);
    f.text = text;
  }

  /** Resolves once all queued replays have finished. */
  idle(): Promise<void> { return this.queue; }

  private dispatch(ev: SyncEvent) {
    if (!this.running || this.paused) return;
    this.o.onEvent?.(ev);
    this.queue = this.queue.then(() => this.replay(ev)).catch(() => undefined);
  }

  /** Replay an event on every follower (parallel across followers, ordered across events). */
  async replay(ev: SyncEvent): Promise<void> {
    await Promise.all(this.followers.map(async (f) => {
      try { await this.replayOn(f, ev); this.replayed++; }
      catch (e) { this.o.onError?.(f.id, e as Error, ev); }
    }));
  }

  private async followerViewport(f: SyncMember) {
    if (this.viewport.has(f.id)) return this.viewport.get(f.id)!;
    let vp: { w: number; h: number } | null = null;
    try {
      const m = await f.page.send('Page.getLayoutMetrics');
      const v = m?.cssVisualViewport ?? m?.visualViewport;
      if (v?.clientWidth > 0 && v?.clientHeight > 0) vp = { w: v.clientWidth, h: v.clientHeight };
    } catch { /* fall back to absolute coordinates */ }
    this.viewport.set(f.id, vp);
    return vp;
  }

  private async replayOn(f: SyncMember, ev: SyncEvent) {
    const p = f.page;
    switch (ev.t) {
      case 'navigate':
        await p.send('Page.navigate', { url: ev.url });
        this.viewport.delete(f.id);
        return;
      case 'click': {
        let { x, y } = ev;
        if (ev.vw && ev.vh) {
          const vp = await this.followerViewport(f);
          if (vp) { x = Math.round((x / ev.vw) * vp.w); y = Math.round((y / ev.vh) * vp.h); }
        }
        const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left';
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
        await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
        return;
      }
      case 'text':
        await p.send('Input.insertText', { text: ev.text });
        return;
      case 'key': {
        const vk = KEY_CODES[ev.key];
        const base = { key: ev.key, code: ev.code ?? ev.key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(ev.key === 'Enter' ? { text: '\r' } : {}) });
        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        return;
      }
      case 'scroll':
        await p.send('Runtime.evaluate', { expression: `window.scrollTo(${Number(ev.x) || 0}, ${Number(ev.y) || 0})` });
        return;
    }
  }

  /** Type each follower's own designated text into its focused field. Master included when `includeMaster`. */
  async typeDesignated(o: { includeMaster?: boolean; humanize?: boolean } = {}): Promise<void> {
    const targets = [...(o.includeMaster ? [this.o.master] : []), ...this.followers].filter((m) => m.text);
    const humanize = o.humanize ?? this.o.humanize ?? true;
    await Promise.all(targets.map(async (m) => {
      try {
        if (humanize) await typeHuman(m.page, m.text!, { rng: this.o.rng, sleep: this.o.sleep ?? defaultSleep });
        else await m.page.send('Input.insertText', { text: m.text! });
      } catch (e) { this.o.onError?.(m.id, e as Error); }
    }));
  }

  /** Type the same text into every follower. */
  async broadcastText(text: string): Promise<void> {
    await this.replay({ t: 'text', text });
  }
}
