/** Minimal Chrome DevTools Protocol client over the global WebSocket (Node 22+). */

export class CdpError extends Error {
  constructor(readonly method: string, message: string, readonly code?: number) {
    super(`CDP ${method}: ${message}`);
    this.name = 'CdpError';
  }
}
export class CdpTimeoutError extends Error {
  constructor(readonly method: string, readonly ms: number) {
    super(`CDP ${method} timed out after ${ms}ms`);
    this.name = 'CdpTimeoutError';
  }
}

/** What the automation modules need: a page-level (or session-scoped) command channel. */
export interface CdpTransport {
  send<T = any>(method: string, params?: Record<string, unknown>): Promise<T>;
  on(event: string, handler: (params: any) => void): () => void;
}

export interface CdpClientOptions {
  /** Default per-command timeout (default 30000). */
  timeoutMs?: number;
  /** Connect timeout (default 10000). */
  connectTimeoutMs?: number;
  /** Override the WebSocket constructor (defaults to globalThis.WebSocket). */
  WebSocketImpl?: new (url: string) => any;
}

export interface TargetInfo { targetId: string; type: string; title: string; url: string; attached?: boolean }

type EventHandler = (params: any, sessionId?: string) => void;
interface Pending { method: string; resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

export class CdpClient implements CdpTransport {
  private ws: any;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<EventHandler>>();
  private closeHandlers = new Set<() => void>();
  private _closed = false;
  readonly timeoutMs: number;

  private constructor(ws: any, opts: CdpClientOptions) {
    this.ws = ws;
    this.timeoutMs = opts.timeoutMs ?? 30000;
    ws.addEventListener('message', (ev: { data: unknown }) => this.onMessage(String(ev.data)));
    ws.addEventListener('close', () => this.onClose());
    ws.addEventListener('error', () => { /* close follows */ });
  }

  static connect(wsEndpoint: string, opts: CdpClientOptions = {}): Promise<CdpClient> {
    const Impl = opts.WebSocketImpl ?? (globalThis as any).WebSocket;
    if (!Impl) return Promise.reject(new Error('No global WebSocket available (Node 22+ required)'));
    return new Promise((resolve, reject) => {
      const ws = new Impl(wsEndpoint);
      const ms = opts.connectTimeoutMs ?? 10000;
      const timer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } reject(new Error(`CDP connect timed out after ${ms}ms`)); }, ms);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new CdpClient(ws, opts)); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`CDP connect failed: ${wsEndpoint}`)); });
    });
  }

  get closed() { return this._closed; }

  private onMessage(text: string) {
    let msg: any;
    try { msg = JSON.parse(text); } catch { return; }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new CdpError(p.method, String(msg.error.message ?? 'error'), msg.error.code));
      else p.resolve(msg.result ?? {});
    } else if (typeof msg.method === 'string') {
      for (const h of [...(this.listeners.get(msg.method) ?? [])]) {
        try { h(msg.params ?? {}, msg.sessionId); } catch { /* handler errors must not kill the socket */ }
      }
    }
  }

  private onClose() {
    this._closed = true;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new CdpError(p.method, 'connection closed')); this.pending.delete(id); }
    for (const h of [...this.closeHandlers]) { try { h(); } catch { /* ignore */ } }
  }

  onceClosed(h: () => void): void { if (this._closed) h(); else this.closeHandlers.add(h); }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs?: number): Promise<T> {
    if (this._closed) return Promise.reject(new CdpError(method, 'connection closed'));
    const id = this.nextId++;
    const ms = timeoutMs ?? this.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CdpTimeoutError(method, ms)); }, ms);
      this.pending.set(id, { method, resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e as Error); }
    });
  }

  /** Subscribe to an event; returns an unsubscribe function. */
  on(event: string, handler: EventHandler): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(handler);
    return () => { set!.delete(handler); };
  }

  /** Resolve with the params of the next matching event. */
  waitFor(event: string, o: { sessionId?: string; predicate?: (p: any) => boolean; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<any> {
    return waitForEvent({ on: (e, h) => this.on(e, (p, sid) => { if (!o.sessionId || sid === o.sessionId) h(p); }) }, event, o);
  }

  // ---- targets ----
  async getTargets(): Promise<TargetInfo[]> {
    const r = await this.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
    return r.targetInfos ?? [];
  }

  /** Attach (flatten) to a target and return a session-scoped transport. */
  async attach(targetId: string): Promise<CdpSession> {
    const r = await this.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    return new CdpSession(this, r.sessionId, targetId);
  }

  /** Attach to the first existing page target, or create one. */
  async firstPage(): Promise<CdpSession> {
    const page = (await this.getTargets()).find((t) => t.type === 'page');
    return page ? this.attach(page.targetId) : this.createPage();
  }

  async createPage(url = 'about:blank'): Promise<CdpSession> {
    const r = await this.send<{ targetId: string }>('Target.createTarget', { url });
    return this.attach(r.targetId);
  }

  close(): Promise<void> {
    if (this._closed) return Promise.resolve();
    return new Promise((resolve) => {
      this.closeHandlers.add(resolve);
      try { this.ws.close(); } catch { this.onClose(); }
    });
  }
}

export class CdpSession implements CdpTransport {
  constructor(readonly client: CdpClient, readonly sessionId: string, readonly targetId: string) {}
  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    return this.client.send<T>(method, params, this.sessionId, timeoutMs);
  }
  on(event: string, handler: (params: any) => void): () => void {
    return this.client.on(event, (p, sid) => { if (sid === this.sessionId) handler(p); });
  }
  async close(closeTarget = false): Promise<void> {
    try {
      if (closeTarget) await this.client.send('Target.closeTarget', { targetId: this.targetId });
      else await this.client.send('Target.detachFromTarget', { sessionId: this.sessionId });
    } catch { /* already gone */ }
  }
}

/** Wait for one event on any transport (real timers). Rejects on timeout/abort. */
export function waitForEvent(
  t: Pick<CdpTransport, 'on'>, event: string,
  o: { predicate?: (p: any) => boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<any> {
  return new Promise((resolve, reject) => {
    const ms = o.timeoutMs ?? 30000;
    let off = () => {};
    const done = (fn: () => void) => { clearTimeout(timer); off(); o.signal?.removeEventListener('abort', onAbort); fn(); };
    const timer = setTimeout(() => done(() => reject(new CdpTimeoutError(`waitFor(${event})`, ms))), ms);
    const onAbort = () => done(() => reject(new Error('aborted')));
    if (o.signal?.aborted) return done(() => reject(new Error('aborted')));
    o.signal?.addEventListener('abort', onAbort);
    off = t.on(event, (p) => { if (!o.predicate || o.predicate(p)) done(() => resolve(p)); });
  });
}
