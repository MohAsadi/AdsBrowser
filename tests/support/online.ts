/** Third-party page visits (only when ABX_ACCEPT_ONLINE=1) and best-effort scraping. Parse problems never fail a test by themselves. */
import { chromium } from 'playwright-core';
import { writeFileSync } from 'node:fs';
import { sleep } from './stack.js';
import { evidencePath } from './report.js';

export interface Visit { url: string; ok: boolean; error?: string; text: string; shot?: string; ms: number; html?: string; probe?: unknown }

/**
 * Open `url` in a NEW tab of the running profile browser through Playwright, wait until `waitFor` matches the visible text
 * (or `maxWaitMs`), take a FULL-PAGE screenshot to tests/evidence/<criterion>/<shotName>.png and return the visible text.
 * One retry for flaky third-party pages.
 */
export async function visit(ws: string, url: string, o: { criterion: string; shotName: string; waitFor?: RegExp; maxWaitMs?: number; settleMs?: number; /** JS expression polled in the page; truthy => ready (ends the wait early, replaces waitFor) */ readyExpr?: string; /** JS expression evaluated after the wait; its JSON value is returned as Visit.probe */ probeExpr?: string; /** also save document.documentElement.outerHTML to tests/evidence/<criterion>/<shotName>.html */ saveHtml?: boolean }): Promise<Visit> {
  let last: Visit = { url, ok: false, text: '', ms: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
    try {
      browser = await chromium.connectOverCDP(ws, { timeout: 30000 });
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      const page = await ctx.newPage();
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        const end = Date.now() + (o.maxWaitMs ?? 30000);
        let text = '';
        for (;;) {
          text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
          if (o.readyExpr) { if (await page.evaluate(o.readyExpr).catch(() => false)) break; }
          else if (!o.waitFor || o.waitFor.test(text)) break;
          if (Date.now() > end) break;
          await sleep(750);
        }
        await sleep(o.settleMs ?? 1500);
        text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => text);
        const shot = evidencePath(o.criterion, `${o.shotName}${attempt ? '-retry' : ''}.png`);
        await page.screenshot({ path: shot, fullPage: true }).catch(async () => { await page.screenshot({ path: shot }); });
        const probe = o.probeExpr ? await page.evaluate(o.probeExpr).catch((e) => ({ probeError: String(e?.message ?? e).slice(0, 200) })) : undefined;
        let html: string | undefined;
        if (o.saveHtml) { html = await page.evaluate(() => document.documentElement.outerHTML).catch(() => undefined); if (html) writeFileSync(evidencePath(o.criterion, `${o.shotName}${attempt ? '-retry' : ''}.html`), html); }
        last = { url, ok: true, text, shot, ms: Date.now() - t0, probe, html };
        await page.close().catch(() => undefined);
        return last;
      } finally { await page.close().catch(() => undefined); }
    } catch (e) {
      last = { url, ok: false, error: String((e as Error).message ?? e).slice(0, 300), text: '', ms: Date.now() - t0 };
    } finally { await browser?.close().catch(() => undefined); }
    await sleep(2000);
  }
  return last;
}

/** label -> hash for lines like "Signature: <hex>" / "Image Hash <hex>" (browserleaks style). */
export function labelledHashes(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const rx = /([A-Za-z][A-Za-z0-9 \/_-]{1,40}?(?:hash|signature|fingerprint|id))\s*[:\-]?\s*\n?\s*([0-9a-f]{16,64})\b/gi;
  for (const m of text.matchAll(rx)) { const k = m[1]!.trim().toLowerCase().replace(/\s+/g, ' '); if (!(k in out)) out[k] = m[2]!.toLowerCase(); }
  return out;
}
export function hexTokens(text: string): string[] { return [...new Set([...text.matchAll(/\b[0-9a-f]{32,64}\b/gi)].map((m) => m[0].toLowerCase()))]; }

/**
 * CreepJS (abrahamjuliot.github.io/creepjs, build with creep.js). Verified against the real rendered page (tests/evidence/creepjs):
 * this build has NO textual "trust score"/"lies" header. The structured data is exposed on `window.Fingerprint`:
 *   Fingerprint.lies = { data: {<api>: [lie descriptions]}, totalLies: n }   (the lies tally)
 *   Fingerprint.<section> = { lied: boolean|number, ... }                       (per-section lie flag)
 * and the DOM marks inconsistencies with elements of class `bold-fail` (inside a `<strong>Section</strong>` block).
 * Older/newer builds may render "trust score: NN%" / "lies (N)" text: parsed from the DOM/innerText as fallbacks.
 */
export const CREEP_READY_EXPR = `(() => { const F = window.Fingerprint; return !!(F && F.lies && typeof F.lies.totalLies === 'number' && F.features); })()`;
export const CREEP_PROBE_EXPR = `(() => {
  const F = window.Fingerprint; const out = { hasFingerprint: !!F, totalLies: null, liesData: null, lied: [], failed: [], trustDom: null, liesDom: null, gradeDom: null };
  try {
    if (F && F.lies) { out.totalLies = typeof F.lies.totalLies === 'number' ? F.lies.totalLies : null; out.liesData = JSON.parse(JSON.stringify(F.lies.data ?? {})); }
    if (F) for (const k of Object.keys(F)) { const v = F[k]; if (v && typeof v === 'object' && (v.lied === true || (typeof v.lied === 'number' && v.lied > 0))) out.lied.push(k); }
  } catch (e) { out.error = String(e); }
  try {
    for (const el of document.querySelectorAll('.bold-fail')) {
      const blk = el.closest('.relative') || el.parentElement; const sec = blk && blk.querySelector('strong');
      out.failed.push({ section: sec ? sec.textContent.trim() : null, text: el.textContent.trim().slice(0, 80) });
    }
    const t = document.body ? document.body.innerText : '';
    const m = /trust score[^\\d]{0,20}(\\d+(?:\\.\\d+)?)/i.exec(t); if (m) out.trustDom = Number(m[1]);
    const l = /\\blies\\b[^\\d\\n]{0,14}(\\d+)/i.exec(t) || /\\b(\\d+)\\s+lies\\b/i.exec(t); if (l) out.liesDom = Number(l[1]);
    const g = document.querySelector('.visitor-info .grade, .scale-up[class*="grade-"]'); if (g) out.gradeDom = g.textContent.trim().slice(0, 20);
  } catch (e) { out.error2 = String(e); }
  return out;
})()`;

export interface CreepResult { rendered: boolean; trustScore?: number; liesCount?: number; liesSource?: string; sections: { lied: string[]; failed: { section: string | null; text: string }[]; liesData: Record<string, unknown> }; raw: unknown }

/** Normalise the in-page probe (+ visible text fallback) into {trustScore, liesCount, sections, raw}. liesCount undefined => could not be read. */
export function readCreep(probe: unknown, text: string): CreepResult {
  const p = (probe && typeof probe === 'object' ? probe : {}) as any;
  let liesCount: number | undefined; let liesSource: string | undefined;
  if (typeof p.totalLies === 'number') { liesCount = p.totalLies; liesSource = 'window.Fingerprint.lies.totalLies'; }
  else if (typeof p.liesDom === 'number') { liesCount = p.liesDom; liesSource = 'DOM text'; }
  else {
    const nums = [...text.matchAll(/\blies\b[^\d\n]{0,14}(\d+)/gi)].map((m) => Number(m[1])).concat([...text.matchAll(/\b(\d+)\s+lies\b/gi)].map((m) => Number(m[1])));
    if (nums.length) { liesCount = Math.max(...nums); liesSource = 'innerText regex'; }
  }
  // a per-section lie flag with a zero total would be a CreepJS inconsistency: count it so a lie is never hidden
  const lied: string[] = Array.isArray(p.lied) ? p.lied : [];
  if (lied.length && (liesCount ?? 0) === 0) { liesCount = lied.length; liesSource = 'per-section lied flags'; }
  let trust: number | undefined = typeof p.trustDom === 'number' ? p.trustDom : undefined;
  if (trust === undefined) { const m = /trust score[^\d]{0,20}(\d+(?:\.\d+)?)/i.exec(text); if (m) trust = Number(m[1]); }
  return { rendered: !!p.hasFingerprint || liesCount !== undefined, trustScore: trust, liesCount, liesSource, sections: { lied, failed: Array.isArray(p.failed) ? p.failed : [], liesData: (p.liesData ?? {}) as Record<string, unknown> }, raw: probe };
}

/** Section hashes from the visible text ("Canvas 2d f7968695" style headings). Used by the stability test only. */
export function creepHashes(text: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const m of text.matchAll(/^\s*(Canvas 2d|WebGL|Audio|DOMRect|SVGRect|Fonts|Screen|Navigator|Worker|Timezone|Intl|Headless|CSS Media Queries|Computed Style)\s*([0-9a-f]{8,10})\s*$/gim)) { const k = m[1]!.toLowerCase(); if (!(k in hashes)) hashes[k] = m[2]!.toLowerCase(); }
  return hashes;
}

const CATEGORY = /(proxy|vpn|time ?zone|\bdst\b|daylight|language|webrtc|geo ?location|\blocation\b|ip address|\bos\b|operating system|webgl|\bgpu\b|platform|user[- ]agent)/i;
const NEGATIVE = /(mismatch|mis-match|does not match|doesn'?t match|not match|inconsisten|differs|leak(ed|ing)?\b|spoof|suspicious|masking detected|not consistent|detected as)/i;
const EXCLUDE = /\b(no|not|without|none|never|0)\b[^.\n]{0,25}(mismatch|inconsisten|leak|spoof|suspicious|detected)|(mismatch|leak|spoof|suspicious)[^.\n]{0,15}\b(not detected|none|0)\b|\?\s*$|^(what|how|why|learn|click)\b/i;

/** Lines of visible text that look like a consistency problem flag. Heuristic by design: the screenshot is the source of truth. */
export function consistencyFlags(text: string): string[] {
  const flags: string[] = [];
  for (const raw of text.split(/\n+/)) {
    const l = raw.trim();
    if (l.length < 8 || l.length > 220) continue;
    if (CATEGORY.test(l) && NEGATIVE.test(l) && !EXCLUDE.test(l)) flags.push(l);
  }
  return [...new Set(flags)].slice(0, 25);
}
