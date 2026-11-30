/**
 * LIVE (installed Chrome/Edge): where does the emulated timezone NOT apply at parse time (finding L2)?
 * Checks the FIRST document of: window.open popups (with and without opener), a blob: iframe, a srcdoc iframe, a service worker
 * and a dedicated worker. Skipped without a browser.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CdpClient } from '../src/automation/cdp.js';
import { applyEmulation } from '../src/engine/cdpEmulation.js';
import { generateFingerprint } from '../src/fingerprint/index.js';
import { browserBin, goto, html, openPage, site, sleep, startStack, until, type PageHandle, type Site, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

// ---- L1 (unit): failures after startup fail closed and are reported; session loss is observable ----
describe('L1 applyEmulation fail-closed + closure (fake client)', () => {
  const fp = generateFingerprint({ seed: 5, os: 'windows' }) as any;
  type Handler = (m: string, p: any, sid?: string) => any;
  function fake(handler: Handler = () => ({})) {
    const calls: Array<[string, string | undefined, any]> = [];
    const attach: Array<(p: any, s?: string) => void> = [];
    let closeCb: (() => void) | undefined;
    const client = {
      async send(method: string, params?: any, sid?: string) { calls.push([method, sid, params]); return handler(method, params, sid) ?? {}; },
      on(_e: string, h: any) { attach.push(h); return () => undefined; },
      onceClosed(h: () => void) { closeCb = h; },
    };
    return { calls, client, emitAttach: (p: any) => attach.forEach((h) => h(p)), drop: () => closeCb?.(), names: (sid?: string) => calls.filter(([, s]) => s === sid).map(([m]) => m) };
  }
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  it('a target created AFTER startup whose emulation fails is closed, not resumed, and reported', async () => {
    const f = fake((m, _p, sid) => { if (sid === 'S9' && m === 'Emulation.setTimezoneOverride') throw new Error('tz boom'); });
    const seen: Array<[string, any]> = [];
    const h = await applyEmulation(f.client, fp, { onFailure: (e, t) => seen.push([e.message, t]) });
    expect(h.failureCount).toBe(0);
    f.emitAttach({ sessionId: 'S9', waitingForDebugger: true, targetInfo: { targetId: 'T9', type: 'page', url: '' } });
    await tick();
    expect(h.failureCount).toBe(1);
    expect(h.failures.join()).toContain('tz boom');
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toContain('tz boom');
    expect(seen[0]![1]).toMatchObject({ targetId: 'T9', type: 'page' });
    expect(f.calls.some(([m, , p]) => m === 'Target.closeTarget' && p.targetId === 'T9')).toBe(true);
    expect(f.names('S9')).not.toContain('Runtime.runIfWaitingForDebugger');
  });

  it('a target that cannot be closed (iframe) is detached; callback errors never break emulation', async () => {
    const f = fake((m, _p, sid) => { if (sid === 'SF' && m === 'Emulation.setUserAgentOverride') throw new Error('ua boom'); if (m === 'Target.closeTarget') throw new Error('cannot close'); });
    const h = await applyEmulation(f.client, fp, { onFailure: () => { throw new Error('cb throws'); } });
    f.emitAttach({ sessionId: 'SF', waitingForDebugger: true, targetInfo: { targetId: 'TF', type: 'iframe', url: 'https://x.test/' } });
    await tick();
    expect(f.calls.some(([m, , p]) => m === 'Target.detachFromTarget' && p.sessionId === 'SF')).toBe(true);
    expect(h.failureCount).toBe(1);
  });

  it('a vanished target and a duplicate/locale-conflict session are not failures', async () => {
    const f = fake((m, _p, sid) => {
      if (sid === 'SG') throw new Error('Session with given id not found.');
      if (sid === 'SL' && m === 'Emulation.setLocaleOverride') throw new Error('Another locale override is already in effect');
    });
    const h = await applyEmulation(f.client, fp);
    f.emitAttach({ sessionId: 'SG', waitingForDebugger: true, targetInfo: { targetId: 'TG', type: 'page' } });
    f.emitAttach({ sessionId: 'SL', waitingForDebugger: true, targetInfo: { targetId: 'TL', type: 'page', openerId: 'X' } });
    f.emitAttach({ sessionId: 'SL2', waitingForDebugger: false, targetInfo: { targetId: 'TL', type: 'page' } }); // second session on the same target
    await tick();
    expect(h.failureCount).toBe(0);
    expect(h.targetsConfigured).toBe(2);
    expect(f.names('SL2')).toEqual([]);
    expect(f.names('SL')).toContain('Runtime.runIfWaitingForDebugger');
  });

  it('replies withheld until resume (noopener popup quirk): resumed after the grace period, no deadlock', async () => {
    let resumed = false; const waiters: Array<() => void> = [];
    const f = fake((m, _p, sid) => {
      if (sid !== 'SP') return {};
      if (m === 'Runtime.runIfWaitingForDebugger') { resumed = true; waiters.splice(0).forEach((w) => w()); return {}; }
      return resumed ? {} : new Promise((r) => waiters.push(() => r({})));
    });
    const h = await applyEmulation(f.client, fp, { graceMs: 40 });
    f.emitAttach({ sessionId: 'SP', waitingForDebugger: true, targetInfo: { targetId: 'TP', type: 'page', url: '', openerId: 'O' } });
    await tick(250);
    expect(resumed).toBe(true);
    expect(h.targetsConfigured).toBe(1);
    expect(h.failureCount).toBe(0);
  });

  it('session loss: closed promise / onClosed fire (and immediately when already closed)', async () => {
    const f = fake();
    const h = await applyEmulation(f.client, fp);
    expect(h.isClosed).toBe(false);
    let n = 0; h.onClosed(() => n++);
    f.drop();
    await h.closed;
    expect(h.isClosed).toBe(true);
    expect(n).toBe(1);
    h.onClosed(() => n++);
    expect(n).toBe(2);
  });
});
const TZ_SRC = 'Intl.DateTimeFormat().resolvedOptions().timeZone';

d('live: emulated timezone in first documents of popups / blob / srcdoc / service worker (L2)', () => {
  let s: Stack; let web: Site; let h: PageHandle; let client: CdpClient; let tz: string; const real = Intl.DateTimeFormat().resolvedOptions().timeZone;

  beforeAll(async () => {
    tz = real === 'Pacific/Auckland' ? 'America/Sao_Paulo' : 'Pacific/Auckland';
    s = await startStack();
    web = await site((req, res) => {
      const p = new URL(req.url!, 'http://x').pathname;
      if (p === '/sw.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(`const tz=${TZ_SRC}; self.addEventListener('install',()=>self.skipWaiting()); self.addEventListener('activate',(e)=>e.waitUntil(clients.claim())); self.addEventListener('message',(e)=>e.source.postMessage(tz));`); return; }
      if (p === '/popup') { html(res, `<html><head><script>window.__early = ${TZ_SRC};</script></head><body>popup</body></html>`); return; }
      html(res, '<html><body>opener</body></html>');
    });
    const created = await s.call('POST', '/profiles', { name: 'tz-first-doc', tags: [], fingerprint: { seed: 91, os: 'windows', timezone: tz } });
    expect(created.s, JSON.stringify(created.j)).toBe(201);
    const info = await s.start(created.j.id);
    h = await openPage(info.wsEndpoint);
    client = h.client;
    await goto(h.page, web.origin + '/opener');
    await sleep(800); // let the launcher's one-time re-navigation settle
    await goto(h.page, web.origin + '/opener');
  }, 120000);
  afterAll(async () => { await h?.close().catch(() => undefined); await s?.close(); await web?.close(); }, 60000);

  const evalOpener = async (expression: string) => {
    const r = await h.page.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value as any;
  };

  async function popupTz(openExpr: string): Promise<string> {
    const before = new Set((await client.getTargets()).map((t) => t.targetId));
    await evalOpener(openExpr);
    const t = await until('popup target', async () => (await client.getTargets()).find((x) => !before.has(x.targetId) && x.type === 'page' && x.url.includes('/popup')), 30000)
      .catch(async (e) => { console.log('TARGETS', JSON.stringify((await client.getTargets()).filter((x) => !before.has(x.targetId)))); throw e; });
    const sess = await client.attach(t.targetId);
    try {
      await sess.send('Runtime.enable').catch(() => undefined);
      return await until('popup __early', async () => {
        const r = await sess.send('Runtime.evaluate', { expression: 'window.__early', returnByValue: true });
        return r.result?.value as string | undefined;
      });
    } finally { await sess.close(true).catch(() => undefined); }
  }

  it('window.open(url) popup (with opener): parse-time timezone is the emulated one', async () => {
    const got = await popupTz(`void window.open(${JSON.stringify(web.origin + '/popup')}); 1`);
    expect(got).toBe(tz);
  }, 30000);

  it('window.open(url, "_blank", "noopener") popup: parse-time timezone is the emulated one', async () => {
    const got = await popupTz(`void window.open(${JSON.stringify(web.origin + '/popup')}, '_blank', 'noopener'); 1`);
    expect(got).toBe(tz);
  }, 30000);

  it('blob: and srcdoc iframes see the emulated timezone at parse time', async () => {
    const r = await evalOpener(`new Promise((res) => {
      window.__r = {}; let n = 0; const done = () => { if (++n === 2) res(window.__r); };
      const a = document.createElement('iframe'); a.srcdoc = '<script>parent.__r.srcdoc = ' + ${JSON.stringify(TZ_SRC)} + '<\\/script>'; a.onload = done; document.body.appendChild(a);
      const b = document.createElement('iframe'); b.src = URL.createObjectURL(new Blob(['<script>parent.__r.blob = ' + ${JSON.stringify(TZ_SRC)} + '<\\/script>'], { type: 'text/html' })); b.onload = done; document.body.appendChild(b);
      setTimeout(() => res(window.__r), 8000);
    })`);
    expect(r).toEqual({ srcdoc: tz, blob: tz });
  }, 30000);

  it('service worker and dedicated worker report the emulated timezone', async () => {
    const sw = await evalOpener(`new Promise(async (res) => {
      try { const reg = await navigator.serviceWorker.register('/sw.js'); const w = reg.active || reg.installing || reg.waiting;
        navigator.serviceWorker.addEventListener('message', (e) => res(e.data));
        const send = () => (reg.active || w).postMessage('tz'); if (reg.active) send(); else w.addEventListener('statechange', () => { if (w.state === 'activated') send(); });
      } catch (e) { res('ERR ' + e); } setTimeout(() => res('TIMEOUT'), 10000); })`);
    expect(sw).toBe(tz);
    const wk = await evalOpener(`new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(${TZ_SRC})'], { type: 'text/javascript' }))); w.onmessage = (e) => res(e.data); setTimeout(() => res('TIMEOUT'), 8000); })`);
    expect(wk).toBe(tz);
  }, 40000);
});
