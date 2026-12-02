import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { ExtensionManager } from '../src/features/extensions.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { StockChromiumAdapter, findStockBrowser } from '../src/engine/stockChromium.js';
import { CdpClient } from '../src/automation/cdp.js';
import { importCookies, exportCookies } from '../src/automation/profileData.js';

// Runs against the real, locally installed Chrome/Edge (headless, temp data dirs). Skipped if none is installed.
const bin = findStockBrowser();
const d = bin ? describe : describe.skip;

d('real browser integration (stock Chromium)', () => {
  let dir: string, store: ProfileStore, launcher: Launcher, upstream: Server, upPort: number;
  const seen: string[] = [];
  const fp = { seed: 7, os: 'windows' as const };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'abx-real-'));
    store = new ProfileStore(dir, 'pw');
    launcher = new Launcher({ store, adapter: new StockChromiumAdapter(bin), startTimeoutMs: 45000 });
    // fake authenticated HTTP proxy: answers every plain-HTTP request itself
    upstream = createServer((req, res) => {
      seen.push(String(req.headers['proxy-authorization'] ?? ''));
      if (!req.headers['proxy-authorization']) { res.writeHead(407, { 'proxy-authenticate': 'Basic' }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>VIA-UPSTREAM</body></html>');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    upPort = (upstream.address() as { port: number }).port;
  });
  afterAll(async () => {
    await launcher.stopAll();
    upstream.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const cookie = { name: 'abx', value: 'A', domain: 'abx-cookie.test', path: '/', httpOnly: false, secure: false, expires: Math.floor(Date.now() / 1000) + 86400 };

  it('launches, exposes CDP, isolates cookies between profiles, and stops/purges cleanly', async () => {
    const a = store.create({ name: 'A', tags: [], fingerprint: fp });
    const b = store.create({ name: 'B', tags: [], fingerprint: { ...fp, seed: 8 } });
    const ia = await launcher.start(a.id, { headless: true });
    const ib = await launcher.start(b.id, { headless: true });
    expect(ia.port).not.toBe(ib.port);
    const ca = await CdpClient.connect(ia.wsEndpoint);
    const cb = await CdpClient.connect(ib.wsEndpoint);
    const pa = await ca.firstPage(); const pb = await cb.firstPage();
    await importCookies(pa, [cookie]);
    expect((await exportCookies(pa)).some((c) => c.name === 'abx' && c.value === 'A')).toBe(true);
    expect((await exportCookies(pb)).some((c) => c.name === 'abx')).toBe(false);
    // webdriver flag must not be set on a launcher-started (non-automation) browser
    const wd = await pa.send('Runtime.evaluate', { expression: 'navigator.webdriver', returnByValue: true });
    expect(wd.result.value).toBe(false);
    await ca.close(); await cb.close();
    await launcher.stop(a.id); await launcher.stop(b.id);
    expect(launcher.status(a.id).running).toBe(false);
    store.purge(a.id); // must not hit EBUSY: the whole process tree is gone
    expect(existsSync(store.userDataDir(a.id))).toBe(false);
    store.purge(b.id);
  }, 120000);

  it('routes traffic through the local forwarder using upstream credentials kept off the command line', async () => {
    const p = store.create({ name: 'P', tags: [], fingerprint: fp, proxy: { type: 'http', host: '127.0.0.1', port: upPort, username: 'user', password: 'PW-SECRET' } });
    const info = await launcher.start(p.id, { headless: true });
    const c = await CdpClient.connect(info.wsEndpoint);
    const page = await c.firstPage();
    await page.send('Page.navigate', { url: 'http://abx-proxy-test.invalid/' });
    let text = '';
    for (let i = 0; i < 50 && !text.includes('VIA-UPSTREAM'); i++) {
      await new Promise((r) => setTimeout(r, 200));
      const r = await page.send('Runtime.evaluate', { expression: 'document.body ? document.body.innerText : ""', returnByValue: true });
      text = r.result.value ?? '';
    }
    expect(text).toContain('VIA-UPSTREAM');
    expect(seen.some((h) => h === 'Basic ' + Buffer.from('user:PW-SECRET').toString('base64'))).toBe(true);
    await c.close();
    await launcher.stop(p.id);
  }, 120000);

  /** Helper extension (bookmarks permission) loaded via CDP to read the browser's own view of the bookmark tree. */
  async function browserBookmarks(wsEndpoint: string): Promise<string[]> {
    const probe = join(dir, 'probe-ext');
    mkdirSync(probe, { recursive: true });
    writeFileSync(join(probe, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'probe', version: '1', permissions: ['bookmarks'] }));
    writeFileSync(join(probe, 'p.html'), '<html><body>probe</body></html>');
    const c = await CdpClient.connect(wsEndpoint);
    try {
      const { id } = await c.send('Extensions.loadUnpacked', { path: probe });
      const { targetId } = await c.send('Target.createTarget', { url: `chrome-extension://${id}/p.html` });
      const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const r = await c.send('Runtime.evaluate', {
          expression: `typeof chrome !== 'undefined' && chrome.bookmarks ? chrome.bookmarks.getTree().then(t => { const o = []; const w = (n) => { if (n.url) o.push(n.title + '|' + n.url); (n.children || []).forEach(w); }; t.forEach(w); return JSON.stringify(o); }) : ''`,
          awaitPromise: true, returnByValue: true,
        }, sessionId);
        if (r.result?.value) return JSON.parse(r.result.value);
      }
      return [];
    } finally { await c.close(); }
  }

  it('applies profile bookmarks in the real browser and re-syncs them on restart', async () => {
    const p = store.create({ name: 'BM', tags: [], fingerprint: fp, bookmarks: [{ title: 'Alpha', url: 'https://alpha.example/' }, { title: 'Beta', url: 'https://beta.example/', folder: 'Work' }] });
    const info = await launcher.start(p.id, { headless: true });
    const first = await browserBookmarks(info.wsEndpoint);
    expect(first).toContain('Alpha|https://alpha.example/');
    expect(first).toContain('Beta|https://beta.example/');
    await launcher.stop(p.id);
    store.update(p.id, { bookmarks: [{ title: 'Gamma', url: 'https://gamma.example/' }] });
    const info2 = await launcher.start(p.id, { headless: true });
    const second = await browserBookmarks(info2.wsEndpoint);
    expect(second).toContain('Gamma|https://gamma.example/');
    expect(second.some((t) => t.startsWith('Alpha|') || t.startsWith('Beta|'))).toBe(false);
    await launcher.stop(p.id);
    store.purge(p.id);
  }, 120000);

  const installed = [
    ['chrome', 'Google/Chrome/Application/chrome.exe'],
    ['edge', 'Microsoft/Edge/Application/msedge.exe'],
  ].flatMap(([label, rel]) => [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']]
    .filter(Boolean).map((r) => [label, `${r}/${rel}`]).filter(([, f]) => existsSync(f)).slice(0, 1))
    // KNOWN LIMITATION (found 2026-12-02, Edge 158.0.4370.45): msedge.exe is now a launcher stub: the process we spawn exits with
    // code 0 and the real browser keeps running under another PID, so the Launcher (which requires the debugging port to belong to
    // the process it spawned) reports "Engine did not expose a debugging endpoint". Chrome and the patched engine are unaffected.
    // Opt in with ABX_TEST_EDGE=1 to run the Edge case anyway.
    .filter(([label]) => label !== 'edge' || process.env['ABX_TEST_EDGE'] === '1');

  it.each(installed)('loads a verified extension into the real %s (content script injects into the start page)', async (_label, binPath) => {
    const src = join(dir, 'ext-src-' + _label); mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'e2e-ext', version: '1.0', content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['c.js'] }] }));
    writeFileSync(join(src, 'c.js'), 'document.documentElement.setAttribute("data-e2e-ext","loaded");');
    const mgr = new ExtensionManager(join(dir, 'extmgr-' + _label));
    const { meta } = mgr.installFromDir(src);
    const page = createServer((_q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<html><body>x</body></html>'); });
    await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
    const pagePort = (page.address() as { port: number }).port;
    const l2 = new Launcher({ store, adapter: new StockChromiumAdapter(binPath), extensions: mgr, startTimeoutMs: 45000 });
    const p = store.create({ name: 'EXT', tags: [], fingerprint: fp, extensions: [meta.id], startPages: [`http://127.0.0.1:${pagePort}/`] });
    try {
      const info = await l2.start(p.id, { headless: true });
      const c = await CdpClient.connect(info.wsEndpoint);
      let v: unknown = null;
      for (let i = 0; i < 40 && v !== 'loaded'; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const t = (await c.getTargets()).filter((x) => x.type === 'page' && x.url.startsWith('http://127.0.0.1'));
        if (!t.length) continue;
        const { sessionId } = await c.send('Target.attachToTarget', { targetId: t[0].targetId, flatten: true });
        v = (await c.send('Runtime.evaluate', { expression: 'document.documentElement.getAttribute("data-e2e-ext")', returnByValue: true }, sessionId)).result.value;
      }
      expect(v).toBe('loaded');
      await c.close();
    } finally { await l2.stopAll(); page.close(); store.purge(p.id); }

    // a tampered extension must refuse to start
    writeFileSync(join(mgr.packageDir(meta.id), 'c.js'), 'evil()');
    const p2 = store.create({ name: 'EXT2', tags: [], fingerprint: fp, extensions: [meta.id] });
    await expect(l2.start(p2.id, { headless: true })).rejects.toMatchObject({ code: 'start_failed' });
    store.purge(p2.id);
  }, 120000);
});
