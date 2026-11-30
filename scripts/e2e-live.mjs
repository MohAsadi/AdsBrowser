// Live end-to-end run: starts dist/main.js with the STOCK engine (installed Chrome/Edge, headless) and drives the real API.
// Usage: npm run build && node scripts/e2e-live.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';

const KEY = 'e2e-key-1234567890-abcdefghijklmnopqrstuvwxyz';
const dir = mkdtempSync(join(tmpdir(), 'abx-e2e-'));
const results = [];
const ok = (name, cond, extra = '') => { results.push([name, !!cond, extra]); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };

// local test page
const page = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><head><title>E2E</title></head><body><button id="b" onclick="document.title=\'clicked\'">go</button><input id="i"></body></html>'); });
await new Promise((r) => page.listen(0, '127.0.0.1', r));
const pagePort = page.address().port;

// minimal unpacked extension
const extDir = join(dir, 'ext-src'); mkdirSync(extDir);
writeFileSync(join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'e2e-ext', version: '1.0', content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['c.js'] }] }));
writeFileSync(join(extDir, 'c.js'), 'document.documentElement.setAttribute("data-e2e-ext","loaded");');

const srv = spawn(process.execPath, [resolve('packages/core/dist/main.js')], {
  env: { ...process.env, ABX_PASSWORD: 'e2e-pass', ABX_DATA_DIR: join(dir, 'data'), ABX_API_KEY: KEY, ABX_API_PORT: '50410', ABX_UI_PORT: '50411' }, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; srv.stdout.on('data', (d) => (log += d)); srv.stderr.on('data', (d) => (log += d));
const api = async (method, path, body, key = KEY) => {
  const r = await fetch(`http://127.0.0.1:50410/v1${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j; try { j = await r.json(); } catch { /* none */ }
  return { s: r.status, j };
};
async function main() {
  for (let i = 0; i < 50; i++) { try { if ((await api('GET', '/status')).s === 200) break; } catch { /* wait */ } await new Promise((r) => setTimeout(r, 200)); }
  ok('server up (stock warning or patched-engine startup line shown)', log.includes('STOCK engine') || log.includes('KNOWN ENGINE BUG') || log.includes('[abx] API'));
  ok('no auth -> 401', (await api('GET', '/status', undefined, 'bad')).s === 401);

  const created = await api('POST', '/profiles', { name: 'e2e', tags: [], fingerprint: { seed: 5, os: 'windows' } });
  const id = created.j.id; ok('create profile', created.s === 201);
  const st = await api('POST', `/profiles/${id}/start`, { headless: true });
  ok('start headless (CDP endpoint returned)', st.s === 200 && st.j.wsEndpoint, `status ${st.s} ${JSON.stringify(st.j).slice(0, 120)}`);
  if (st.s === 200) {
    // cookie import/export through API (browser-level Storage.* path)
    const imp = await api('POST', `/profiles/${id}/cookies`, { format: 'json', data: JSON.stringify([{ name: 'abx', value: 'v1', domain: '127.0.0.1', path: '/', expires: Math.floor(Date.now() / 1000) + 86400 }]) });
    ok('cookie import via API', imp.s === 200, `status ${imp.s} ${JSON.stringify(imp.j).slice(0, 100)}`);
    const exp = await api('GET', `/profiles/${id}/cookies`);
    ok('cookie export via API sees imported cookie', exp.s === 200 && String(exp.j?.data).includes('abx'), `status ${exp.s}`);

    // workflow against local page
    const wf = await api('POST', `/profiles/${id}/workflow`, { workflow: { steps: [{ type: 'navigate', url: `http://127.0.0.1:${pagePort}/` }, { type: 'click', selector: '#b' }, { type: 'evaluate', expression: 'document.title', saveAs: 't' }] } });
    ok('workflow runs (navigate, click, evaluate)', wf.s === 200, `status ${wf.s} ${JSON.stringify(wf.j).slice(0, 160)}`);

    // Playwright attach
    try {
      const browser = await chromium.connectOverCDP(st.j.wsEndpoint);
      const ctx = browser.contexts()[0]; const p = ctx.pages()[0] ?? (await ctx.newPage());
      await p.goto(`http://127.0.0.1:${pagePort}/`);
      ok('Playwright connectOverCDP + goto', (await p.title()) === 'E2E');
      ok('navigator.webdriver false under Playwright attach', (await p.evaluate(() => navigator.webdriver)) === false);
      await browser.close();
    } catch (e) { ok('Playwright connectOverCDP', false, String(e).slice(0, 150)); }
    ok('stop', (await api('POST', `/profiles/${id}/stop`, {})).s === 200);
  }

  // password lock
  const lp = (await api('POST', '/profiles', { name: 'locked', tags: [], fingerprint: { seed: 6, os: 'windows' } })).j.id;
  const sp = await api('POST', `/profiles/${lp}/password`, { newPassword: 'secret-pw-1' });
  ok('set profile password', sp.s === 200, `status ${sp.s} ${JSON.stringify(sp.j).slice(0, 100)}`);
  ok('locked start -> 423', (await api('POST', `/profiles/${lp}/start`, { headless: true })).s === 423);

  // quick profile leaves nothing behind
  const q = await api('POST', '/profiles/quick', {});
  const qid = q.j?.profile?.id; ok('quick profile created', q.s === 201 || q.s === 200, `status ${q.s}`);
  const qs = await api('POST', `/profiles/${qid}/start`, { headless: true });
  ok('quick profile starts', qs.s === 200, `status ${qs.s}`);
  await api('POST', `/profiles/${qid}/stop`, {});
  await new Promise((r) => setTimeout(r, 1500));
  const after = await api('GET', `/profiles/${qid}`);
  ok('quick profile gone after stop (row + data dir)', after.s === 404 && !existsSync(join(dir, 'data', 'profiles-data', qid)), `get status ${after.s}`);

  // extension install + start
  const inst = await api('POST', '/extensions/install', { dir: extDir });
  ok('extension install from local dir', inst.s === 200 || inst.s === 201, `status ${inst.s} ${JSON.stringify(inst.j).slice(0, 160)}`);
  const extId = inst.j?.extension?.id;
  if (extId) {
    const ep = (await api('POST', '/profiles', { name: 'ext', tags: [], fingerprint: { seed: 9, os: 'windows' }, extensions: [extId] })).j.id;
    const es = await api('POST', `/profiles/${ep}/start`, { headless: true });
    ok('profile with extension starts', es.s === 200, `status ${es.s}`);
    if (es.s === 200) {
      const browser = await chromium.connectOverCDP(es.j.wsEndpoint);
      const ctx = browser.contexts()[0]; const p = ctx.pages()[0] ?? (await ctx.newPage());
      await p.goto(`http://127.0.0.1:${pagePort}/`);
      const loaded = await p.evaluate(() => document.documentElement.getAttribute('data-e2e-ext'));
      ok('extension content script injected (CDP Extensions.loadUnpacked)', loaded === 'loaded', `attribute=${loaded}`);
      await browser.close();
      await api('POST', `/profiles/${ep}/stop`, {});
    }
  }
}
try { await main(); } catch (e) { console.error('E2E crashed:', e); results.push(['crash', false, String(e)]); }
finally {
  srv.kill();
  await new Promise((r) => setTimeout(r, 1500));
  page.close();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  const failed = results.filter((r) => !r[1]);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
