/**
 * Page access for the humanize drivers WITHOUT enabling any CDP domain that a page can observe: every lookup is a Runtime.evaluate
 * with an explicit contextId inside an ISOLATED WORLD (Page.createIsolatedWorld), exactly like the synchronizer. The world is
 * re-created lazily whenever its context is gone (after a navigation). Nothing is written to the page.
 */
import type { CdpTransport } from '../cdp.js';

/** Elements of a CAPTCHA / bot-challenge widget. The task runner NEVER interacts with these (see docs/TASK-RUNNER.md). */
export const CAPTCHA_SELECTOR = '.g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], #captcha-form, #recaptcha, #challenge-form, #px-captcha, [id^="captcha"], [class*="captcha" i]';

export interface Box { x: number; y: number; width: number; height: number }
export interface Viewport { w: number; h: number; sy: number; sh: number }
export interface Found extends Box { href?: string; text?: string }
export interface FindResult { items: Found[]; refused?: 'captcha'; vw: number; vh: number }

export class PageProbe {
  private ctx?: number;
  constructor(private readonly page: CdpTransport, private readonly worldName = 'abx-task') {}
  /** Forget the execution context (call after anything that may navigate). */
  reset(): void { this.ctx = undefined; }

  private async ensure(): Promise<number> {
    if (this.ctx !== undefined) return this.ctx;
    const ft = await this.page.send('Page.getFrameTree');
    const frameId = ft?.frameTree?.frame?.id;
    if (typeof frameId !== 'string') throw new Error('No frame');
    const w = await this.page.send('Page.createIsolatedWorld', { frameId, worldName: this.worldName, grantUniveralAccess: false });
    if (typeof w?.executionContextId !== 'number') throw new Error('No isolated world');
    return (this.ctx = w.executionContextId);
  }

  async eval<T = any>(expression: string): Promise<T | undefined> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      let id: number;
      try { id = await this.ensure(); } catch (e) { lastErr = e; this.ctx = undefined; await new Promise((r) => setTimeout(r, 60)); continue; }
      try {
        const r = await this.page.send('Runtime.evaluate', { expression, contextId: id, returnByValue: true });
        if (r?.exceptionDetails) {
          const msg = String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? '');
          if (/context|destroyed|detached/i.test(msg) && attempt < 2) { this.ctx = undefined; continue; }
          throw new Error(`Page script failed: ${msg.split('\n')[0]!.slice(0, 160)}`);
        }
        return r?.result?.value as T | undefined;
      } catch (e) {
        lastErr = e;
        if (/Page script failed/.test(String((e as Error).message))) throw e;
        this.ctx = undefined; // stale context (navigation): re-create and retry
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Page evaluation failed');
  }

  viewport(): Promise<Viewport | undefined> {
    return this.eval<Viewport>('({w: innerWidth, h: innerHeight, sy: Math.round(scrollY), sh: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)})');
  }

  /** Find elements. mode: css (first match), text (links/buttons containing text), internal (same-site links), result (search result links). */
  async find(mode: 'css' | 'text' | 'internal' | 'result', arg = ''): Promise<FindResult> {
    const v = await this.eval<FindResult>(findScript(mode, arg));
    return v ?? { items: [], vw: 0, vh: 0 };
  }

  /** Characters of text currently visible in the viewport. */
  async visibleChars(): Promise<number> { return (await this.eval<number>(VISIBLE_CHARS)) ?? 0; }

  async focused(): Promise<{ tag: string; editable: boolean } | null> { return (await this.eval<{ tag: string; editable: boolean } | null>(FOCUSED)) ?? null; }
}

const J = JSON.stringify;

export function findScript(mode: 'css' | 'text' | 'internal' | 'result', arg: string): string {
  return `(() => {
  const CAP = ${J(CAPTCHA_SELECTOR)};
  const vis = (e) => { const r = e.getBoundingClientRect(); if (r.width < 4 || r.height < 4) return null; const cs = getComputedStyle(e); if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) < 0.05) return null; return r; };
  const item = (e, r) => ({ x: r.left, y: r.top, width: r.width, height: r.height, href: e.href || '', text: (e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) });
  const out = []; const mode = ${J(mode)}, arg = ${J(arg)};
  if (mode === 'css') {
    const e = document.querySelector(arg);
    if (!e) return { items: [], vw: innerWidth, vh: innerHeight };
    if (e.closest(CAP)) return { items: [], refused: 'captcha', vw: innerWidth, vh: innerHeight };
    const r = e.getBoundingClientRect();
    return { items: [item(e, r)], vw: innerWidth, vh: innerHeight };
  }
  if (mode === 'text') {
    const t = arg.toLowerCase().replace(/\\s+/g, ' ').trim();
    for (const a of document.querySelectorAll('a[href], button, [role="button"], [role="link"]')) {
      if (a.closest(CAP)) continue;
      const s = (a.innerText || a.textContent || a.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      if (!s || !s.includes(t)) continue;
      const r = vis(a); if (!r) continue;
      const it = item(a, r); it.exact = s === t; out.push(it);
      if (out.length >= 60) break;
    }
    out.sort((a, b) => Number(!!b.exact) - Number(!!a.exact));
    return { items: out, vw: innerWidth, vh: innerHeight };
  }
  if (mode === 'internal') {
    const here = new URL(location.href);
    const BAD = /\\.(pdf|zip|rar|7z|exe|msi|dmg|apk|iso|mp3|mp4|avi|mov|docx?|xlsx?|pptx?)$/i;
    for (const a of document.querySelectorAll('a[href]')) {
      if (a.closest(CAP) || a.hasAttribute('download') || a.target === '_blank') continue;
      let u; try { u = new URL(a.href); } catch { continue; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (u.hostname !== here.hostname) continue;
      if (u.pathname === here.pathname && u.search === here.search) continue;
      if (BAD.test(u.pathname)) continue;
      const r = vis(a); if (!r) continue;
      out.push(item(a, r));
      if (out.length >= 60) break;
    }
    return { items: out, vw: innerWidth, vh: innerHeight };
  }
  const SELS = ['#search a:has(h3)', '#b_results li.b_algo h2 a', 'a[data-testid="result-title-a"]', 'a.result__a', '[data-abx-result] a', '.result a[href]', 'main h3 a'];
  for (const s of SELS) {
    const list = []; const seen = new Set();
    for (const a of document.querySelectorAll(s)) {
      if (a.closest(CAP) || a.closest('[data-text-ad], .b_ad, .ads-ad, #tads, #tadsb')) continue;
      if (!a.href || seen.has(a.href) || a.getAttribute('href') === '#') continue;
      const r = vis(a); if (!r) continue;
      seen.add(a.href); list.push(item(a, r));
      if (list.length >= 30) break;
    }
    if (list.length) return { items: list, vw: innerWidth, vh: innerHeight };
  }
  return { items: [], vw: innerWidth, vh: innerHeight };
})()`;
}

const VISIBLE_CHARS = `(() => {
  if (!document.body) return 0;
  const vh = innerHeight, vw = innerWidth; let n = 0, nodes = 0;
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const rg = document.createRange();
  for (let t = w.nextNode(); t && nodes < 4000; t = w.nextNode()) {
    nodes++;
    const s = t.nodeValue.trim(); if (!s) continue;
    const p = t.parentElement; if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName)) continue;
    rg.selectNodeContents(t); const r = rg.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) n += s.length;
  }
  return n;
})()`;

const FOCUSED = `(() => { const a = document.activeElement; if (!a || a === document.body || a === document.documentElement) return null; return { tag: a.tagName, editable: !!a.isContentEditable || /^(INPUT|TEXTAREA)$/.test(a.tagName) }; })()`;
