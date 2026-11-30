/** Third-party page visits (only when ABX_ACCEPT_ONLINE=1) and best-effort scraping. Parse problems never fail a test by themselves. */
import { chromium } from 'playwright-core';
import { sleep } from './stack.js';
import { evidencePath } from './report.js';

export interface Visit { url: string; ok: boolean; error?: string; text: string; shot?: string; ms: number }

/**
 * Open `url` in a NEW tab of the running profile browser through Playwright, wait until `waitFor` matches the visible text
 * (or `maxWaitMs`), take a FULL-PAGE screenshot to tests/evidence/<criterion>/<shotName>.png and return the visible text.
 * One retry for flaky third-party pages.
 */
export async function visit(ws: string, url: string, o: { criterion: string; shotName: string; waitFor?: RegExp; maxWaitMs?: number; settleMs?: number }): Promise<Visit> {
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
          if (!o.waitFor || o.waitFor.test(text)) break;
          if (Date.now() > end) break;
          await sleep(750);
        }
        await sleep(o.settleMs ?? 1500);
        text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => text);
        const shot = evidencePath(o.criterion, `${o.shotName}${attempt ? '-retry' : ''}.png`);
        await page.screenshot({ path: shot, fullPage: true }).catch(async () => { await page.screenshot({ path: shot }); });
        last = { url, ok: true, text, shot, ms: Date.now() - t0 };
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

/** CreepJS: lies count (max of all matches => conservative) and trust score. undefined => unparsed. */
export function parseCreep(text: string): { lies?: number; trust?: number; hashes: Record<string, string> } {
  const nums = [...text.matchAll(/\blies\b[^\d\n]{0,14}(\d+)/gi)].map((m) => Number(m[1])).concat([...text.matchAll(/\b(\d+)\s+lies\b/gi)].map((m) => Number(m[1])));
  const trust = /trust score[^\d]{0,14}(\d+(?:\.\d+)?)/i.exec(text);
  const hashes: Record<string, string> = {};
  for (const m of text.matchAll(/\b(canvas|webgl|audio|rects|fonts|screen|navigator|worker|timezone|css)\b[^\n0-9a-f]{0,30}\b([0-9a-f]{8,64})\b/gi)) { const k = m[1]!.toLowerCase(); if (!(k in hashes)) hashes[k] = m[2]!.toLowerCase(); }
  return { lies: nums.length ? Math.max(...nums) : undefined, trust: trust ? Number(trust[1]) : undefined, hashes };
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
