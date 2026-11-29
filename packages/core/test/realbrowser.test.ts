import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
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
});
