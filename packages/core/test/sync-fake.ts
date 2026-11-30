/**
 * Fake CDP page for Synchronizer unit tests. Models exactly the surface the poll-based capture uses:
 * Page.getFrameTree, Page.createIsolatedWorld (-> executionContextId) and Runtime.evaluate({contextId}) install/drain.
 * Runtime.enable / bindings / context events are deliberately NOT modelled: the Synchronizer must never need them.
 */
import type { CdpTransport } from '../src/automation/cdp.js';

export class WorldPage implements CdpTransport {
  sent: Array<{ method: string; params: any }> = [];
  handlers = new Map<string, Array<(p: any) => void>>();
  /** Events queued inside our isolated world (what the in-world listeners would have captured). */
  pending: unknown[] = [];
  /** If set, the next drain returns this raw string instead of JSON.stringify(pending). */
  rawDrain?: string;
  nextCtx = 6;
  /** The only context id that currently exists; any other contextId fails like a stale context. */
  validCtx?: number;
  installed = 0;
  constructor(public frameId = 'MAIN') {}
  async send(method: string, params: any = {}): Promise<any> {
    this.sent.push({ method, params });
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: this.frameId } } };
    if (method === 'Page.createIsolatedWorld') { this.validCtx = ++this.nextCtx; return { executionContextId: this.validCtx }; }
    if (method === 'Runtime.evaluate') {
      if (typeof params.contextId !== 'number') return { result: { value: undefined } }; // main-world evaluate: never produces events
      if (params.contextId !== this.validCtx) throw new Error('Cannot find context with specified id');
      const e: string = params.expression;
      if (e.includes('const hn')) { this.installed++; return { result: { value: true } }; }
      if (e.includes('dispose')) return { result: {} };
      if (this.rawDrain !== undefined) { const v = this.rawDrain; this.rawDrain = undefined; return { result: { value: v } }; }
      return { result: { value: JSON.stringify(this.pending.splice(0)) } };
    }
    return {};
  }
  on(ev: string, h: (p: any) => void) { const a = this.handlers.get(ev) ?? []; a.push(h); this.handlers.set(ev, a); return () => { this.handlers.set(ev, (this.handlers.get(ev) ?? []).filter((x) => x !== h)); }; }
  emit(ev: string, p: any) { for (const h of [...(this.handlers.get(ev) ?? [])]) h(p); }
  calls(m: string) { return this.sent.filter((s) => s.method === m); }
  /** Number of Runtime.evaluate calls that drained the queue. */
  drains() { return this.calls('Runtime.evaluate').filter((c) => !String(c.params.expression).includes('const hn') && !String(c.params.expression).includes('dispose')).length; }
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
