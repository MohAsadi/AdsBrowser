import type { ExtCtx } from '../ext.js';
import { CdpClient } from '../../automation/cdp.js';
import { importCookies } from '../../automation/profileData.js';
import type { PendingCookies } from '../../data/importers/pendingCookies.js';

/**
 * Applies imported cookies ONCE, after the profile has been started (by any path: UI, API, bulk run, scheduler), then deletes them.
 * A lazy unref'd poll over the launcher's running profiles: it only runs while something is pending, so there is nothing to close.
 * The entry is deleted only after Storage.setCookies succeeded; a failure keeps it for the next tick (bounded by MAX_ATTEMPTS).
 */
const POLL_MS = 700;
const SETTLE_MS = 1200;

export function createPendingApplier(ctx: ExtCtx, pending: PendingCookies) {
  const { store, launcher } = ctx.opts;
  const connect = ctx.opts.connectCdp ?? ((ws: string) => CdpClient.connect(ws, { timeoutMs: 20000 }) as never);
  const applying = new Set<string>();
  let timer: ReturnType<typeof setInterval> | undefined;

  async function apply(id: string, wsEndpoint: string): Promise<void> {
    const cookies = pending.get(id);
    if (!cookies?.length) { pending.delete(id); return; }
    applying.add(id);
    let c: { close(): Promise<void> } | undefined;
    try {
      c = (await connect(wsEndpoint)) as never as { close(): Promise<void> };
      await importCookies(c as never, cookies, { via: 'storage' });
      pending.delete(id);
      try { ctx.features.record('cookies_imported', id, { details: { count: cookies.length, source: 'import (applied after first start)' } }); } catch { /* history never fails */ }
    } catch {
      pending.failed(id);
    } finally {
      applying.delete(id);
      await c?.close().catch(() => undefined);
    }
  }

  function tick(): void {
    if (pending.size() === 0) { if (timer) clearInterval(timer); timer = undefined; return; }
    pending.prune((id) => !!store.get(id));
    for (const id of pending.ids()) {
      if (applying.has(id)) continue;
      const st = launcher.status(id);
      if (!st.running || !st.wsEndpoint) continue;
      if (typeof st.startedAt === 'number' && Date.now() - st.startedAt < SETTLE_MS) continue;
      void apply(id, st.wsEndpoint);
    }
  }

  return {
    /** Call after something was put into the pending store (or at startup when the store is not empty). */
    ensure(): void {
      if (timer || pending.size() === 0) return;
      timer = setInterval(tick, POLL_MS);
      timer.unref?.();
    },
    /** Test hook: run one pass now and wait for any apply in flight. */
    async flush(): Promise<void> {
      tick();
      for (let i = 0; i < 200 && applying.size; i++) await new Promise((r) => setTimeout(r, 10));
    },
  };
}
