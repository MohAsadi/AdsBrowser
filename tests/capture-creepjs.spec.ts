/** Dev tool (not part of the acceptance run): capture the rendered CreepJS page into tests/evidence/creepjs/. Run: node tests/capture-creepjs.mjs */
import { it, beforeAll, afterAll } from 'vitest';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { EVIDENCE, ACCEPT_OS } from './support/env.js';
import { startStack, sleep, type Stack } from './support/stack.js';

let stack: Stack;
beforeAll(async () => { stack = await startStack(); }, 120_000);
afterAll(async () => { await stack?.close(); }, 120_000);

const SEEDS = (process.env.CAP_SEEDS ?? '31337').split(',').map(Number);
it('capture creepjs', async () => {
  const out = join(EVIDENCE, 'creepjs'); mkdirSync(out, { recursive: true });
  for (const seed of SEEDS) {
    const id = await stack.newProfile(`cap-${seed}`, { seed, os: ACCEPT_OS });
    const st = await stack.start(id);
    const browser = await chromium.connectOverCDP(st.wsEndpoint, { timeout: 30000 });
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      const page = await ctx.newPage();
      const t0 = Date.now();
      await page.goto('https://abrahamjuliot.github.io/creepjs/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      let snap = '';
      while (Date.now() - t0 < 80000) {
        await sleep(2000);
        snap = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
        if (await page.evaluate(() => !!((window as any).Fingerprint?.lies && (window as any).Fingerprint?.features)).catch(() => false)) break;
      }
      await sleep(5000);
      const tag = `seed${seed}`;
      const text = await page.evaluate(() => document.body.innerText);
      const html = await page.evaluate(() => document.documentElement.outerHTML);
      const win = await page.evaluate(() => {
        const o: any = {};
        for (const k of ['Fingerprint', 'Creep', 'creep', 'fp', 'Hash', 'Trust']) { try { const v = (window as any)[k]; if (v !== undefined) o[k] = JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'function' ? '[fn]' : x))); } catch (e) { o[k] = 'ERR ' + e; } }
        o._ownKeysNonStd = Object.keys(window).filter((k) => !/^(on|webkit)/.test(k)).slice(0, 80);
        return o;
      });
      writeFileSync(join(out, `${tag}.txt`), text);
      writeFileSync(join(out, `${tag}.html`), html);
      writeFileSync(join(out, `${tag}-window.json`), JSON.stringify(win, null, 2));
      await page.screenshot({ path: join(out, `${tag}.png`), fullPage: true }).catch(() => undefined);
      console.log(`[capture] seed ${seed}: ${Date.now() - t0} ms, text ${text.length} chars, html ${html.length}`);
      await page.close();
    } finally { await browser.close().catch(() => undefined); await stack.stop(id); }
  }
}, 15 * 60_000);
