/** Synchronizer: mirror a master page's input onto follower pages over CDP, plus window tiling. */
import { randomBytes } from 'node:crypto';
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
  | { t: 'click'; x: number; y: number; button?: number; vw?: number; vh?: number; /** CSS path of the clicked element */ sel?: string; /** position inside the element's box, in percent */ ox?: number; oy?: number }
  | { t: 'text'; text: string }
  | { t: 'key'; key: string; code?: string }
  | { t: 'scroll'; x: number; y: number }
  | { t: 'navigate'; url: string };

export interface SynchronizerOptions {
  master: SyncMember;
  followers: SyncMember[];
  /** Binding name; default is a random per-session name (never guessable by page content). */
  bindingName?: string;
  onError?: (memberId: string, err: Error, ev?: SyncEvent) => void;
  onEvent?: (ev: SyncEvent) => void;
  rng?: Rng;
  sleep?: Sleep;
  /** Type designated text with human delays (default true). */
  humanize?: boolean;
}

const MAX_TEXT = 1000, MAX_URL = 2048, MAX_COORD = 100_000, MAX_SCROLL = 10_000_000, MAX_PAYLOAD = 8192;

const KEY_CODES: Record<string, number> = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};

/**
 * Capture script. It runs ONLY in an ISOLATED WORLD (never the page's main world): isolated-world globals/prototypes cannot be
 * overridden or observed by page scripts, and the binding is exposed to that world alone (Runtime.addBinding executionContextName),
 * so a hostile master page can neither steal the binding nor poison JSON.stringify & co. Every builtin is captured in the closure
 * at install time. DOM listeners still receive the real (isTrusted) input events.
 */
export function captureScript(binding: string): string {
  return `(() => {
  const bn = ${JSON.stringify(binding)};
  const flag = bn + '_i';
  if (window[flag]) return;
  const fn = window[bn];
  if (typeof fn !== 'function') return;
  window[flag] = true;
  const stringify = JSON.stringify.bind(JSON), setT = setTimeout, clearT = clearTimeout, esc = CSS.escape.bind(CSS);
  const special = ${JSON.stringify(Object.keys(KEY_CODES))};
  const send = (o) => { try { fn(stringify(o)); } catch (e) {} };
  const cssPath = (el) => {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      let i = 1; for (let s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === n.localName) i++;
      parts.unshift(esc(n.localName) + ':nth-of-type(' + i + ')');
      if (parts.length > 40) return null;
    }
    return 'html > ' + parts.join(' > ');
  };
  addEventListener('click', (e) => {
    if (!e.isTrusted) return;
    const o = { t: 'click', x: e.clientX, y: e.clientY, button: e.button, vw: innerWidth, vh: innerHeight };
    try {
      const el = e.target;
      if (el && el.nodeType === 1 && el !== document.documentElement && el !== document.body) {
        const r = el.getBoundingClientRect(); const sel = cssPath(el);
        if (sel && sel.length <= 1000 && r.width > 0 && r.height > 0) { o.sel = sel; o.ox = Math.min(100, Math.max(0, (e.clientX - r.left) / r.width * 100)); o.oy = Math.min(100, Math.max(0, (e.clientY - r.top) / r.height * 100)); }
      }
    } catch (err) {}
    send(o);
  }, true);
  addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length === 1) send({ t: 'text', text: e.key });
    else if (special.includes(e.key)) send({ t: 'key', key: e.key, code: e.code });
  }, true);
  addEventListener('paste', (e) => { if (!e.isTrusted) return; const t = e.clipboardData && e.clipboardData.getData('text'); if (t && t.length <= ${MAX_TEXT}) send({ t: 'text', text: t }); }, true);
  let st; addEventListener('scroll', (e) => { if (!e.isTrusted || e.target !== document) return; clearT(st); st = setT(() => send({ t: 'scroll', x: scrollX, y: scrollY }), 80); }, true);
})()`;
}

/** Only http(s) and about:blank may be replayed on followers. */
export function isSafeNavUrl(u: unknown): u is string {
  if (typeof u !== 'string' || u.length === 0 || u.length > MAX_URL) return false;
  if (u === 'about:blank') return true;
  try { const p = new URL(u).protocol; return p === 'http:' || p === 'https:'; } catch { return false; }
}

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const numIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Strict schema check of an untrusted sync event. Returns a fresh clean object, or null. */
export function parseSyncEvent(raw: unknown): SyncEvent | null {
  if (!isRec(raw) || typeof raw.t !== 'string') return null;
  switch (raw.t) {
    case 'click': {
      if (!numIn(raw.x, -MAX_COORD, MAX_COORD) || !numIn(raw.y, -MAX_COORD, MAX_COORD)) return null;
      const ev: SyncEvent = { t: 'click', x: raw.x, y: raw.y };
      if (raw.button !== undefined) { if (raw.button !== 0 && raw.button !== 1 && raw.button !== 2) return null; ev.button = raw.button; }
      if (raw.vw !== undefined || raw.vh !== undefined) {
        if (!numIn(raw.vw, 1, MAX_COORD) || !numIn(raw.vh, 1, MAX_COORD)) return null;
        ev.vw = raw.vw; ev.vh = raw.vh;
      }
      if (raw.sel !== undefined) {
        if (typeof raw.sel !== 'string' || raw.sel.length === 0 || raw.sel.length > 1000 || !numIn(raw.ox, 0, 100) || !numIn(raw.oy, 0, 100)) return null;
        ev.sel = raw.sel; ev.ox = raw.ox; ev.oy = raw.oy;
      }
      return ev;
    }
    case 'text': return typeof raw.text === 'string' && raw.text.length > 0 && raw.text.length <= MAX_TEXT ? { t: 'text', text: raw.text } : null;
    case 'key': {
      if (typeof raw.key !== 'string' || !Object.prototype.hasOwnProperty.call(KEY_CODES, raw.key)) return null;
      if (raw.code !== undefined && (typeof raw.code !== 'string' || !/^[A-Za-z0-9]{1,32}$/.test(raw.code))) return null;
      return { t: 'key', key: raw.key, ...(raw.code !== undefined ? { code: raw.code as string } : {}) };
    }
    case 'scroll': return numIn(raw.x, 0, MAX_SCROLL) && numIn(raw.y, 0, MAX_SCROLL) ? { t: 'scroll', x: raw.x, y: raw.y } : null;
    case 'navigate': return isSafeNavUrl(raw.url) ? { t: 'navigate', url: raw.url } : null;
    default: return null;
  }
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
  /** Name of the isolated world that hosts the capture script and the only binding. */
  readonly worldName: string;
  replayed = 0;
  /** Our isolated-world execution contexts of the master page: contextId -> frameId. */
  private contexts = new Map<number, string>();
  private mainFrameId?: string;

  constructor(private readonly o: SynchronizerOptions) {
    this.followers = [...o.followers];
    this.binding = o.bindingName ?? '__abx_' + randomBytes(12).toString('hex');
    this.worldName = '__abxw_' + randomBytes(12).toString('hex');
  }

  get isRunning() { return this.running; }
  get followerIds() { return this.followers.map((f) => f.id); }

  async start(): Promise<void> {
    if (this.running) return;
    const m = this.o.master.page;
    this.running = true;
    this.offs.push(
      m.on('Runtime.bindingCalled', (p) => {
        if (!p || p.name !== this.binding || typeof p.payload !== 'string' || p.payload.length > MAX_PAYLOAD) return;
        // Only OUR isolated world of the main frame may drive followers: drop the page's main world, sub-frames and any other world.
        if (typeof p.executionContextId !== 'number' || this.mainFrameId === undefined) return;
        if (this.contexts.get(p.executionContextId) !== this.mainFrameId) return;
        let ev: SyncEvent | null;
        try { ev = parseSyncEvent(JSON.parse(p.payload)); } catch { return; }
        if (ev) this.dispatch(ev);
      }),
      m.on('Runtime.executionContextCreated', (p) => {
        const c = p?.context;
        if (c && typeof c.id === 'number' && c.name === this.worldName && c.auxData?.isDefault !== true && c.auxData?.type === 'isolated' && typeof c.auxData.frameId === 'string') this.contexts.set(c.id, c.auxData.frameId);
      }),
      m.on('Runtime.executionContextDestroyed', (p) => { this.contexts.delete(p?.executionContextId); }),
      m.on('Runtime.executionContextsCleared', () => { this.contexts.clear(); }),
      m.on('Page.frameNavigated', (p) => {
        const f = p.frame;
        if (f && !f.parentId && typeof f.id === 'string') this.mainFrameId = f.id;
        if (!f || f.parentId || !f.url || f.url === 'about:blank' || f.url === this.lastNav) return;
        this.lastNav = f.url;
        this.dispatch({ t: 'navigate', url: f.url });
      }),
    );
    await m.send('Page.enable');
    try { const t = await m.send('Page.getFrameTree'); const id = t?.frameTree?.frame?.id; if (typeof id === 'string') this.mainFrameId = id; } catch { /* fail closed: unknown main frame -> events dropped */ }
    await m.send('Runtime.enable');
    // The binding exists ONLY in contexts named worldName (the isolated world), never in the page's main world.
    await m.send('Runtime.addBinding', { name: this.binding, executionContextName: this.worldName });
    const source = captureScript(this.binding);
    await m.send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: this.worldName });
    // Already-loaded document: create the isolated world now and install there (page code never sees it).
    if (this.mainFrameId !== undefined) {
      const w = await m.send('Page.createIsolatedWorld', { frameId: this.mainFrameId, worldName: this.worldName });
      if (typeof w?.executionContextId === 'number') await m.send('Runtime.evaluate', { expression: source, contextId: w.executionContextId });
    }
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

  private dispatch(raw: SyncEvent) {
    if (!this.running || this.paused) return;
    const ev = parseSyncEvent(raw);
    if (!ev) return;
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

  /** Resolve the master's target element in the follower and return the equivalent point inside it. */
  private async resolveTarget(p: CdpTransport, sel: string, ox: number, oy: number): Promise<{ x: number; y: number } | null> {
    try {
      const expression = `(() => { try { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return null; return { x: r.left + r.width * ${Number(ox)} / 100, y: r.top + r.height * ${Number(oy)} / 100 }; } catch (e) { return null; } })()`;
      const r = await p.send('Runtime.evaluate', { expression, returnByValue: true });
      const v = r?.result?.value;
      return v && Number.isFinite(v.x) && Number.isFinite(v.y) ? { x: v.x, y: v.y } : null;
    } catch { return null; }
  }

  private async replayOn(f: SyncMember, ev: SyncEvent) {
    const p = f.page;
    switch (ev.t) {
      case 'navigate':
        await p.send('Page.navigate', { url: ev.url === 'about:blank' ? ev.url : new URL(ev.url).href }); // normalised: no parser differential
        this.viewport.delete(f.id);
        return;
      case 'click': {
        let { x, y } = ev;
        const hit = ev.sel ? await this.resolveTarget(p, ev.sel, ev.ox ?? 50, ev.oy ?? 50) : null;
        if (hit) { x = hit.x; y = hit.y; }
        else if (ev.vw && ev.vh) {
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
