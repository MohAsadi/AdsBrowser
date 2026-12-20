/**
 * Task executor: runs a plan (workflow-schema steps, see parse.ts) on ONE page with the humanize drivers. It deliberately does NOT
 * use the instant workflow runner: clicks are curved mouse paths with hover and offset, typing has a keyboard rhythm, scrolling is
 * eased wheel input, and every deliberate action is preceded by think time. Page lookups use an isolated world (no observable CDP
 * domain is enabled). After every page change the page is checked for CAPTCHA / consent / block pages; on a hit the executor stops
 * all input and waits for a human (env.onBlocked) - it never touches those elements.
 */
import { waitForEvent, type CdpTransport } from '../cdp.js';
import { HumanDriver, PageProbe, between, type HumanEnv, type Persona } from '../humanize/index.js';
import type { Found } from '../humanize/probe.js';
import { redactUrl, type StepLog, type TabHandle, type TabHost, WorkflowAbortedError } from '../workflow.js';
import { detectBlock, SNAPSHOT_SCRIPT, type BlockInfo, type PageSnapshot } from './detect.js';
import { safeTaskUrl, SEARCH_BOX, type TaskStepNode } from './parse.js';

export interface ExecEnv extends HumanEnv {
  persona: Persona;
  allowLocal?: boolean;
  rateLimit?: { acquire(engine: string): Promise<void> };
  /** Called when a CAPTCHA/consent/block page is detected. Resolves when a human resumed the profile (rejects when aborted). */
  onBlocked(info: BlockInfo & { url: string }): Promise<void>;
  onStep?(p: { index: number; total: number; label: string; path: string }): void;
  onLog?(l: StepLog): void;
  tabs?: TabHost;
  /** Throws when the profile must stop (browser closed, kill-switch fired, ...). */
  guard?(): void;
  loadTimeoutMs?: number;
}

export class TaskExecError extends Error { constructor(msg: string, readonly code = 'step_failed') { super(msg); this.name = 'TaskExecError'; } }

/** Number of leaf steps with loops expanded (progress denominator). */
export function expandedCount(steps: readonly TaskStepNode[]): number {
  let n = 0;
  for (const s of steps) n += s.type === 'loop' ? Math.max(0, Number(s.count) || 0) * expandedCount((s.steps as TaskStepNode[]) ?? []) : 1;
  return n;
}

function label(s: TaskStepNode): string {
  switch (s.type) {
    case 'navigate': case 'openTab': return `${s.type === 'navigate' ? 'open' : 'new tab'} ${s.url ? redactUrl(String(s.url)) : ''}`.trim();
    case 'type': return `type (${String(s.text ?? '').length} characters)`;
    case 'pressKey': return `press ${String(s.key)}`;
    case 'click': { const sel = String(s.selector); return sel === 'abx:random-internal' ? 'click a random internal link' : sel.startsWith('abx:result=') ? `click result ${sel.slice(11)}` : sel.startsWith('abx:link-text=') ? 'click a link by its text' : 'click an element'; }
    case 'scroll': return s.to ? `scroll to the ${String(s.to)}` : `scroll ${Number(s.y) < 0 ? 'up' : 'down'}`;
    case 'wait': return s.id === 'task:scroll-read' ? 'scroll and read' : s.id === 'task:read' ? 'read' : `wait ${Math.round(Number(s.ms) / 100) / 10} s`;
    case 'randomDelay': return s.id === 'task:read' ? 'read' : 'wait';
    default: return String(s.type);
  }
}

class Tab { constructor(readonly page: CdpTransport, readonly driver: HumanDriver, readonly handle?: TabHandle) {} }

export async function runTaskPlan(page: CdpTransport, steps: readonly TaskStepNode[], env: ExecEnv): Promise<{ executed: number }> {
  const rng = env.rng;
  const loadTimeout = env.loadTimeoutMs ?? 20000;
  const mkTab = async (p: CdpTransport, handle?: TabHandle) => {
    await p.send('Page.enable').catch(() => undefined);
    await p.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined); // the page reports a focused window
    await p.send('Page.bringToFront').catch(() => undefined);
    return new Tab(p, new HumanDriver(p, env, env.persona, new PageProbe(p)), handle);
  };
  const tabs: Tab[] = [await mkTab(page)];
  let active = 0;
  const cur = () => tabs[active]!;
  const total = expandedCount(steps);
  let executed = 0;

  const snapshot = async (): Promise<PageSnapshot | undefined> => { try { return await cur().driver.probe.eval<PageSnapshot>(SNAPSHOT_SCRIPT); } catch { return undefined; } };
  /** Stop all input while a CAPTCHA / consent / block page is showing; continue after a human resumed. */
  const clearBlocks = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) {
      env.guard?.();
      const s = await snapshot();
      const hit = s && detectBlock(s);
      if (!hit) return;
      await env.onBlocked({ ...hit, url: redactUrl(s.url) });
      cur().driver.probe.reset();
      await env.sleep(Math.round(between(rng, 800, 1800))); // the page may still be reloading after the human acted
    }
    throw new TaskExecError('The page still shows a CAPTCHA / consent / block page', 'blocked');
  };
  const state = async () => { try { return await cur().driver.probe.eval<{ href: string; ready: string }>('({ href: location.href, ready: document.readyState })'); } catch { return undefined; } };
  const settle = async (prevHref?: string, waitForChange = false): Promise<void> => {
    const end = env.now() + (waitForChange ? Math.min(4000, loadTimeout) : loadTimeout);
    let changed = !waitForChange;
    await env.sleep(Math.round(between(rng, 300, 800)));
    for (;;) {
      const st = await state();
      if (st) { if (st.href !== prevHref) changed = true; if (changed && st.ready === 'complete') break; }
      if (env.now() >= end) break;
      await env.sleep(250);
      await env.check?.();
    }
    cur().driver.probe.reset();
    await env.sleep(Math.round(between(rng, 200, 700)));
    await clearBlocks();
  };
  const goto = async (p: CdpTransport, url: string) => {
    await p.send('Page.enable').catch(() => undefined);
    const loaded = waitForEvent(p, 'Page.loadEventFired', { timeoutMs: loadTimeout }).catch(() => undefined);
    const r = await p.send('Page.navigate', { url });
    if (r?.errorText) throw new TaskExecError(`Navigation failed: ${String(r.errorText).slice(0, 80)}`, 'nav_failed');
    await loaded;
    cur().driver.probe.reset();
  };
  const waitFor = async <T>(fn: () => Promise<T | undefined>, ms: number, what: string): Promise<T> => {
    const end = env.now() + ms;
    for (;;) {
      const v = await fn();
      if (v !== undefined) return v;
      if (env.now() >= end) throw new TaskExecError(`${what} was not found on the page`, 'not_found');
      await env.sleep(400); await env.check?.();
    }
  };
  /** Locator for a click/hover/type target. For list modes the element is chosen once (random for internal links) and re-found by index. */
  const resolve = async (selector: string): Promise<{ locate: () => Promise<Found | undefined> }> => {
    const probe = cur().driver.probe;
    const pick = async (mode: 'css' | 'text' | 'internal' | 'result', arg: string, choose: (n: number) => number): Promise<() => Promise<Found | undefined>> => {
      const first = await waitFor(async () => { const r = await probe.find(mode, arg); if (r.refused) throw new TaskExecError('Refusing to interact with a CAPTCHA element', 'captcha_refused'); return r.items.length ? r : undefined; }, mode === 'css' || mode === 'text' ? 10000 : 6000, mode === 'internal' ? 'An internal link' : mode === 'result' ? 'A search result' : 'The element');
      const idx = Math.min(first.items.length - 1, Math.max(0, choose(first.items.length)));
      const href = first.items[idx]!.href;
      return async () => { const r = await probe.find(mode, arg); if (r.refused) throw new TaskExecError('Refusing to interact with a CAPTCHA element', 'captcha_refused'); return r.items.find((x) => x.href === href && href) ?? r.items[Math.min(idx, r.items.length - 1)]; };
    };
    let m: RegExpExecArray | null;
    if (selector === 'abx:random-internal') return { locate: await pick('internal', '', (n) => Math.floor(rng() * Math.min(n, 25))) };
    if ((m = /^abx:link-text=(.+)$/s.exec(selector))) return { locate: await pick('text', m[1]!, () => 0) };
    if ((m = /^abx:result=(\d+)$/.exec(selector))) {
      const n = Number(m[1]);
      const loc = await pick('result', '', () => n - 1);
      const r = await probe.find('result');
      if (r.items.length < n) throw new TaskExecError(`The page has only ${r.items.length} search result(s), not ${n}`, 'not_found');
      return { locate: loc };
    }
    if (selector === 'abx:focused') throw new TaskExecError('internal: focused handled by caller');
    return { locate: await pick('css', selector, () => 0) };
  };

  const runList = async (list: readonly TaskStepNode[], prefix: string): Promise<void> => {
    for (let i = 0; i < list.length; i++) {
      const s = list[i]!;
      const path = prefix ? `${prefix}.${i}` : String(i);
      await env.check?.(); env.guard?.();
      if (s.type === 'loop') {
        for (let n = 0; n < Number(s.count); n++) { await env.check?.(); await runList(s.steps as TaskStepNode[], path); }
        continue;
      }
      const t0 = env.now();
      executed++;
      env.onStep?.({ index: executed, total, label: label(s), path });
      try {
        await runStep(s);
        env.onLog?.({ ts: env.now(), path, type: String(s.type), status: 'ok', ms: env.now() - t0, message: label(s) });
      } catch (e) {
        if (e instanceof WorkflowAbortedError || (e as Error)?.message === 'aborted') throw e;
        env.onLog?.({ ts: env.now(), path, type: String(s.type), status: 'error', ms: env.now() - t0, message: String((e as Error).message).slice(0, 200) });
        if (s.continueOnError === true) continue;
        (e as any).stepPath = path;
        throw e;
      }
      if (i < list.length - 1) await cur().driver.idle();
    }
  };

  const runStep = async (s: TaskStepNode): Promise<void> => {
    const d = cur().driver;
    switch (s.type) {
      case 'navigate': {
        const r = safeTaskUrl(String(s.url), { allowLocal: env.allowLocal === true });
        if ('error' in r) throw new TaskExecError(r.error, 'url_refused');
        const id = typeof s.id === 'string' ? /^task:search:(.+)$/.exec(s.id) : null;
        if (id) await env.rateLimit?.acquire(id[1]!);
        await d.think(1.1);
        await goto(cur().page, r.url);
        await settle(undefined, false);
        return;
      }
      case 'waitLoad': await settle(undefined, false); return;
      case 'type': case 'click': case 'hover': {
        await clearBlocks();
        const sel = String(s.selector);
        if (s.type === 'type') {
          const text = String(s.text ?? '');
          if (sel === 'abx:focused') {
            const f = await d.probe.focused();
            if (!f?.editable) throw new TaskExecError('No text field has focus to type into', 'not_found');
          } else {
            const { locate } = await resolve(sel === SEARCH_BOX ? SEARCH_BOX : sel);
            await d.think(0.8);
            await d.click(locate);
            await env.sleep(Math.round(between(rng, 200, 600)));
          }
          await d.typeText(text);
          return;
        }
        const { locate } = await resolve(sel);
        await d.think(0.9);
        const before = (await state())?.href;
        if (s.type === 'hover') { await d.hover(locate); return; }
        await d.click(locate);
        await settle(before, true);
        return;
      }
      case 'pressKey': {
        await clearBlocks();
        const before = (await state())?.href;
        await d.pressKey(String(s.key), String(s.key) === 'Enter');
        await settle(before, String(s.key) === 'Enter');
        return;
      }
      case 'scroll': {
        await clearBlocks();
        const vp = await d.probe.viewport();
        if (s.to === 'bottom') {
          for (let n = 0; n < 40; n++) {
            const v = await d.probe.viewport();
            if (!v || v.sy + v.h >= v.sh - 4) break;
            await d.scrollBy(Math.min(v.h * between(rng, 0.6, 0.95), v.sh - v.sy - v.h));
            await env.sleep(Math.round(between(rng, 250, 900) * env.persona.paceFactor));
            await env.check?.();
          }
        } else if (s.to === 'top') { if (vp && vp.sy > 0) await d.scrollBy(-vp.sy); }
        else await d.scrollBy(Number(s.y) || 0);
        return;
      }
      case 'wait': case 'randomDelay': {
        const readish = s.id === 'task:read' || s.id === 'task:scroll-read';
        if (s.type === 'wait' && !readish) { await env.sleep(Math.max(1, Number(s.ms) || 1)); return; }
        if (readish) {
          await clearBlocks();
          const ms = s.type === 'randomDelay' ? Math.round(between(rng, Number(s.minMs), Number(s.maxMs))) : undefined;
          await d.read({ ...(ms !== undefined ? { totalMs: ms } : {}), scroll: s.id === 'task:scroll-read' || s.type === 'randomDelay' });
          return;
        }
        await env.sleep(Math.max(1, Math.round(between(rng, Number(s.minMs), Number(s.maxMs)))));
        return;
      }
      case 'goBack': case 'goForward': case 'reload': {
        await d.think(0.8);
        const p = cur().page;
        const before = (await state())?.href;
        await p.send('Page.enable').catch(() => undefined);
        if (s.type === 'reload') await p.send('Page.reload', {});
        else {
          const h = await p.send('Page.getNavigationHistory');
          const entry = h?.entries?.[(h?.currentIndex ?? 0) + (s.type === 'goBack' ? -1 : 1)];
          if (!entry) throw new TaskExecError(s.type === 'goBack' ? 'No page to go back to' : 'No page to go forward to', 'no_history');
          await p.send('Page.navigateToHistoryEntry', { entryId: entry.id });
        }
        await settle(s.type === 'reload' ? undefined : before, s.type !== 'reload');
        return;
      }
      case 'openTab': {
        if (!env.tabs) throw new TaskExecError('Tabs are not available in this session', 'no_tabs');
        if (tabs.length >= 6) throw new TaskExecError('Too many tabs (max 6)', 'too_many_tabs');
        let url = 'about:blank';
        if (typeof s.url === 'string' && s.url) { const r = safeTaskUrl(s.url, { allowLocal: env.allowLocal === true }); if ('error' in r) throw new TaskExecError(r.error, 'url_refused'); url = r.url; await d.think(1); }
        const h = await env.tabs.open(url);
        tabs.push(await mkTab(h.page, h)); active = tabs.length - 1;
        await settle(undefined, false);
        return;
      }
      case 'closeTab': {
        if (active < 1) throw new TaskExecError('Only tabs opened by this task can be closed', 'no_tabs');
        const t = tabs.splice(active, 1)[0]!;
        active = Math.min(active - 1, tabs.length - 1);
        await t.handle?.close().catch(() => undefined);
        await cur().page.send('Page.bringToFront').catch(() => undefined);
        return;
      }
      case 'switchTab': {
        const i = Number(s.index);
        if (!Number.isInteger(i) || i < 0 || i >= tabs.length) throw new TaskExecError('No such tab', 'no_tabs');
        active = i;
        await tabs[i]!.page.send('Page.bringToFront').catch(() => undefined);
        return;
      }
      default: throw new TaskExecError(`Step type "${String(s.type)}" is not supported in a task`, 'unsupported');
    }
  };

  try { await runList(steps, ''); }
  finally { for (const t of tabs.slice(1)) await t.handle?.detach().catch(() => undefined); }
  return { executed };
}
