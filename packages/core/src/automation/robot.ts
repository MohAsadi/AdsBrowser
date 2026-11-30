/** Cookie Robot: warm a profile by visiting a shuffled subset of sites like a person would. */
import { waitForEvent, type CdpTransport } from './cdp.js';
import { isSafeNavUrl } from './sync.js';
import { defaultSleep, randBetween, shuffled, type Rng, type Sleep } from './human.js';

export type FractionMode = 'all' | 'half' | 'third' | 'random' | number;

export interface RobotOptions {
  sites: string[];
  /** Which share of `sites` to visit: all | half | third | random (30-80%) | number 0..1 (default 'all'). */
  fractionMode?: FractionMode;
  shuffle?: boolean; // default true
  dwellMs?: { min: number; max: number }; // default 3000..8000
  /** Scroll like a human while dwelling (default true). */
  scroll?: boolean;
  /** Block images + media via the Fetch domain. */
  blockMedia?: boolean;
  /** Try clicking common cookie-consent "accept" buttons. */
  acceptConsent?: boolean;
  rng?: Rng;
  sleep?: Sleep;
  /** Max wait for Page.loadEventFired (default 15000). */
  loadTimeoutMs?: number;
  signal?: AbortSignal;
  onSite?: (r: RobotSiteResult) => void;
}

export interface RobotSiteResult {
  site: string; ok: boolean; error?: string;
  consentClicked?: string | null; scrolls: number; dwellMs: number; blocked: number;
}
export interface RobotReport { visited: number; ok: number; failed: number; results: RobotSiteResult[]; aborted: boolean }

export function selectSites(sites: string[], mode: FractionMode, rng: Rng, shuffle = true): string[] {
  if (!sites.length) return [];
  const f = typeof mode === 'number' ? mode
    : mode === 'half' ? 0.5 : mode === 'third' ? 1 / 3
    : mode === 'random' ? randBetween(rng, 0.3, 0.8) : 1;
  const n = Math.min(sites.length, Math.max(1, Math.round(sites.length * Math.min(1, Math.max(0, f)))));
  return (shuffle ? shuffled(sites, rng) : [...sites]).slice(0, n);
}

const CONSENT_TEXTS = [
  'accept all', 'accept all cookies', 'accept cookies', 'accept', 'i accept', 'i agree', 'agree', 'allow all', 'allow all cookies',
  'got it', 'ok', 'okay', 'consent', 'agree and continue', 'accept & continue', 'allow cookies',
  'alle akzeptieren', 'akzeptieren', 'tout accepter', 'accepter', 'aceptar todo', 'aceptar', 'accetta tutto', 'accetta',
];
const CONSENT_SELECTORS = ['#onetrust-accept-btn-handler', '#accept-cookies', '.cc-allow', '.cc-dismiss', 'button[aria-label*="accept" i]', '[data-testid*="accept" i]', '#cookie-accept', '.fc-cta-consent'];

/** Expression that clicks the first visible consent button and returns its label, or null. */
export const CONSENT_SCRIPT = `(() => {
  const texts = ${JSON.stringify(CONSENT_TEXTS)};
  const sels = ${JSON.stringify(CONSENT_SELECTORS)};
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  for (const s of sels) { const e = document.querySelector(s); if (e && visible(e)) { e.click(); return s; } }
  const cands = Array.from(document.querySelectorAll('button, [role="button"], a, input[type="button"], input[type="submit"]'));
  for (const t of texts) {
    for (const e of cands) {
      const label = (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase();
      if (label === t && visible(e)) { e.click(); return label; }
    }
  }
  return null;
})()`;

export async function runCookieRobot(cdp: CdpTransport, opts: RobotOptions): Promise<RobotReport> {
  const rng = opts.rng ?? Math.random;
  const sleep = opts.sleep ?? defaultSleep;
  const dwell = opts.dwellMs ?? { min: 3000, max: 8000 };
  const plan = selectSites(opts.sites, opts.fractionMode ?? 'all', rng, opts.shuffle ?? true);
  const results: RobotSiteResult[] = [];
  let aborted = false;
  let blocked = 0;
  const offs: Array<() => void> = [];

  await cdp.send('Page.enable');
  if (opts.blockMedia) {
    await cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Image' }, { resourceType: 'Media' }] });
    offs.push(cdp.on('Fetch.requestPaused', (p) => {
      blocked++;
      void cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
    }));
  }
  try {
    for (const site of plan) {
      if (opts.signal?.aborted) { aborted = true; break; }
      const r: RobotSiteResult = { site, ok: false, scrolls: 0, dwellMs: 0, blocked: 0 };
      const blockedBefore = blocked;
      try {
        const url = /^[a-z]+:\/\//i.test(site) ? site : 'https://' + site;
        if (!/^https?:\/\//i.test(url) || !isSafeNavUrl(url)) throw new Error('URL not allowed: only http(s)');
        const loaded = waitForEvent(cdp, 'Page.loadEventFired', { timeoutMs: opts.loadTimeoutMs ?? 15000, signal: opts.signal }).catch((e) => {
          if (opts.signal?.aborted) throw e; // load timeouts are tolerated
        });
        const nav = await cdp.send('Page.navigate', { url });
        if (nav?.errorText) throw new Error(nav.errorText);
        await loaded;
        if (opts.acceptConsent) {
          await sleep(Math.round(randBetween(rng, 300, 900)));
          const c = await cdp.send('Runtime.evaluate', { expression: CONSENT_SCRIPT, returnByValue: true });
          r.consentClicked = (c?.result?.value as string | null | undefined) ?? null;
        }
        const total = Math.round(randBetween(rng, dwell.min, dwell.max));
        r.dwellMs = total;
        if (opts.scroll ?? true) {
          let left = total;
          while (left > 0 && !opts.signal?.aborted) {
            const wait = Math.min(left, Math.round(randBetween(rng, 400, 1400)));
            await sleep(wait);
            left -= wait;
            // occasionally scroll back up a little, like a human re-reading
            const dy = Math.round(rng() < 0.15 ? -randBetween(rng, 80, 200) : randBetween(rng, 120, 480));
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(randBetween(rng, 200, 800)), y: Math.round(randBetween(rng, 200, 600)), deltaX: 0, deltaY: dy });
            r.scrolls++;
          }
        } else {
          await sleep(total);
        }
        r.ok = true;
      } catch (e) {
        if (opts.signal?.aborted) { aborted = true; r.error = 'aborted'; } else r.error = (e as Error).message;
      }
      r.blocked = blocked - blockedBefore;
      results.push(r);
      opts.onSite?.(r);
      if (aborted) break;
    }
  } finally {
    for (const off of offs) off();
    if (opts.blockMedia) await cdp.send('Fetch.disable').catch(() => undefined);
  }
  const ok = results.filter((r) => r.ok).length;
  return { visited: results.length, ok, failed: results.length - ok, results, aborted };
}
