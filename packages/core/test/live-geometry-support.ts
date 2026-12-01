/**
 * Shared harness for test/live-geometry.test.ts: launches a profile through the REAL Launcher on the engine from .env
 * (fingerprint-chromium, when installed) and/or stock Chrome/Edge, then collects screen/window/viewport/media-query geometry
 * from the first page (about:blank and a navigated page, at parse time AND after load), a new tab, a popup, a same-origin
 * iframe, a cross-site iframe and a worker. Every probe page reports itself to the local server at PARSE time (before first
 * paint of its own content), so per-context emulation gaps show up.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher, type RunningInfo } from '../src/launcher/index.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import { StockChromiumAdapter, findStockBrowser } from '../src/engine/stockChromium.js';
import type { EngineAdapter } from '../src/engine/adapter.js';
import { generateFingerprint } from '../src/fingerprint/index.js';
import { CdpClient } from '../src/automation/cdp.js';
import { killPid, processesWith, sleep, until } from './live-support.js';

/** ABX_ENGINE / ABX_ENGINE_PATH from the environment or the repo's .env (never downloads anything). */
function envVar(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  try {
    const txt = readFileSync(join(__dirnameCompat(), '..', '..', '..', '.env'), 'utf8');
    for (const line of txt.split(/\r?\n/)) { const m = new RegExp(`^\\s*${name}\\s*=\\s*(.*?)\\s*$`).exec(line); if (m) return m[1]!.replace(/^(['"])(.*)\1$/, '$2'); }
  } catch { /* no .env */ }
  return undefined;
}
function __dirnameCompat(): string { return decodeURIComponent(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')); }

export interface EngineCase { name: 'fingerprint-chromium' | 'stock'; adapter: EngineAdapter }
export function availableEngines(): EngineCase[] {
  const out: EngineCase[] = [];
  const p = envVar('ABX_ENGINE_PATH');
  if (envVar('ABX_ENGINE') === 'fingerprint-chromium' && p && existsSync(p)) {
    // canvas spoofing hangs on this upstream build (see main.ts); geometry does not need it
    out.push({ name: 'fingerprint-chromium', adapter: new FingerprintChromiumAdapter(p, { disableSpoofing: ['canvas'] }) });
  }
  const stock = findStockBrowser();
  if (stock) out.push({ name: 'stock', adapter: new StockChromiumAdapter(stock) });
  return out;
}

/** Runs in every context: all geometry the page can observe. Bisections read the REAL CSS media-query values (what CreepJS compares). */
export const MEASURE_SRC = `(function () {
  var hasMM = typeof matchMedia === 'function';
  var mm = function (q) { return hasMM ? matchMedia(q).matches : null; };
  var bis = function (fmt, lo, hi) { if (!hasMM) return null; while (lo < hi) { var mid = Math.ceil((lo + hi) / 2); if (matchMedia(fmt.replace('#', mid)).matches) lo = mid; else hi = mid - 1; } return lo; };
  var o = {};
  o.screen = [screen.width, screen.height]; o.avail = [screen.availWidth, screen.availHeight];
  o.inner = [innerWidth, innerHeight]; o.outer = [outerWidth, outerHeight]; o.pos = [screenX, screenY]; o.dpr = devicePixelRatio;
  o.vv = visualViewport ? [visualViewport.width, visualViewport.height, visualViewport.scale] : null;
  o.doc = [document.documentElement.clientWidth, document.documentElement.clientHeight];
  o.orient = screen.orientation ? screen.orientation.type : null;
  o.colorDepth = screen.colorDepth;
  if (hasMM) {
    o.mqDeviceW = bis('(min-device-width:#px)', 0, 10000); o.mqDeviceH = bis('(min-device-height:#px)', 0, 10000);
    o.mqW = bis('(min-width:#px)', 0, 10000); o.mqH = bis('(min-height:#px)', 0, 10000);
    o.mqDppx = bis('(min-resolution:#dppx)', 0, 5);
    var dppx = 0; for (var d = 0.25; d <= 5; d += 0.25) if (matchMedia('(min-resolution:' + d + 'dppx)').matches) dppx = d;
    o.mqDppxQuarter = dppx;
    o.mq = {
      deviceW: mm('(device-width:' + screen.width + 'px)'), deviceH: mm('(device-height:' + screen.height + 'px)'),
      w: mm('(width:' + innerWidth + 'px)'), h: mm('(height:' + innerHeight + 'px)'),
      minmaxW: mm('(min-width:' + innerWidth + 'px) and (max-width:' + innerWidth + 'px)'),
      webkitDpr: mm('(-webkit-device-pixel-ratio:' + devicePixelRatio + ')'), resolution: mm('(resolution:' + devicePixelRatio + 'dppx)'),
      landscape: mm('(orientation:landscape)'), portrait: mm('(orientation:portrait)'),
      aspect: mm('(aspect-ratio:' + innerWidth + '/' + innerHeight + ')'), deviceAspect: mm('(device-aspect-ratio:' + screen.width + '/' + screen.height + ')'),
      dark: mm('(prefers-color-scheme:dark)'), light: mm('(prefers-color-scheme:light)'),
    };
  }
  return o;
})()`;

const PROBE_PAGE = (ctx: string, frames: boolean, popup: boolean, orig: string, cross: string) => `<!doctype html><meta charset="utf-8"><title>${ctx}</title>
<body style="margin:0">probe ${ctx}
<script>
var M = function () { return ${MEASURE_SRC}; };
var send = function (c, o) { try { fetch('/report?ctx=' + encodeURIComponent(c), { method: 'POST', body: JSON.stringify(o), keepalive: true }); } catch (e) {} };
send('${ctx}:parse', M());
addEventListener('load', function () { setTimeout(function () { send('${ctx}:late', M()); }, 300); });
${frames ? `
var f1 = document.createElement('iframe'); f1.src = '${orig}/probe?ctx=iframe-same'; document.body.appendChild(f1);
var f2 = document.createElement('iframe'); f2.src = '${cross}/probe?ctx=iframe-cross'; document.body.appendChild(f2);
var w = new Worker(URL.createObjectURL(new Blob(['postMessage({ screen: typeof screen, matchMedia: typeof matchMedia, hc: navigator.hardwareConcurrency, dpr: typeof devicePixelRatio === "undefined" ? null : devicePixelRatio, ua: navigator.userAgent, platform: navigator.platform })'], { type: 'text/javascript' })));
w.onmessage = function (e) { send('${ctx}:worker', e.data); };
` : ''}${popup ? `window.openPopup = function () { return window.open('${orig}/probe?ctx=popup', '_blank') ? 1 : 0; };` : ''}
</script>`;

export interface Reports { [ctx: string]: any }
export interface Probe {
  /** Same server reachable through two distinct sites (127.0.0.1 and localhost). */
  origin: string; cross: string; reports: Reports; close(): Promise<void>;
}
export async function probeServer(): Promise<Probe> {
  const reports: Reports = {};
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/report') {
      let b = ''; req.on('data', (d) => { b += d; });
      req.on('end', () => { try { reports[u.searchParams.get('ctx')!] = JSON.parse(b); } catch { /* ignore */ } res.writeHead(204, { 'access-control-allow-origin': '*' }).end(); });
      return;
    }
    if (u.pathname === '/favicon.ico') { res.writeHead(404).end(); return; }
    const port = (server.address() as AddressInfo).port;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end(PROBE_PAGE(u.searchParams.get('ctx') ?? 'x', u.searchParams.get('frames') === '1', u.searchParams.get('popup') === '1', `http://127.0.0.1:${port}`, `http://localhost:${port}`));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); // IPv4 only: both hosts resolve to 127.0.0.1 below
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, cross: `http://localhost:${port}`, reports, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

export interface Measured {
  seed: number; os: 'windows' | 'macos'; headless: boolean; engine: string;
  fp: ReturnType<typeof generateFingerprint>;
  /** about:blank first page, evaluated right after launch (before any navigation). */
  blank: any;
  /** OS window bounds of the first page right after launch. */
  blankWindow: any;
  reports: Reports;
  pids: number[];
  info: RunningInfo;
}

/** Launch one profile, collect every context's geometry, stop it. */
export async function measureProfile(engine: EngineCase, seed: number, os: 'windows' | 'macos', headless: boolean, probe: Probe): Promise<Measured> {
  const dir = mkdtempSync(join(tmpdir(), 'abx-geom-'));
  const store = new ProfileStore(dir, 'geom-pw');
  const launcher = new Launcher({ store, adapter: engine.adapter, startTimeoutMs: 60000 });
  let client: CdpClient | undefined;
  try {
    const p = store.create({ name: `geom-${seed}`, tags: [], fingerprint: { seed, os } });
    const fp = generateFingerprint({ seed, os, ...(engine.name === 'fingerprint-chromium' ? { chromeMajor: 150 } : {}) });
    const info = await launcher.start(p.id, { headless });
    client = await CdpClient.connect(info.wsEndpoint, { timeoutMs: 30000 });
    const page = await client.firstPage();
    const evalIn = async (s: typeof page, expr: string) => {
      const r = await s.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    const blank = await evalIn(page, MEASURE_SRC);
    const blankWindow = (await client.send('Browser.getWindowForTarget', { targetId: page.targetId })).bounds;
    // navigated first page (parse + load), with same-origin + cross-site iframes and a worker
    await page.send('Page.enable');
    await page.send('Page.navigate', { url: `${probe.origin}/probe?ctx=main&frames=1&popup=1` });
    await until('main+frames+worker reports', () => ['main:late', 'iframe-same:late', 'iframe-cross:late', 'main:worker'].every((k) => probe.reports[k]), 20000);
    // popup (window.open from the page, with opener)
    await page.send('Runtime.evaluate', { expression: 'window.openPopup()', userGesture: true });
    await until('popup report', () => probe.reports['popup:late'], 20000);
    // brand-new tab (Target.createTarget, no opener)
    await client.send('Target.createTarget', { url: `${probe.origin}/probe?ctx=tab` });
    await until('tab report', () => probe.reports['tab:late'], 20000);
    const pids = (await processesWith(dir)).map((x) => x.pid);
    const reports = JSON.parse(JSON.stringify(probe.reports));
    for (const k of Object.keys(probe.reports)) delete probe.reports[k];
    return { seed, os, headless, engine: engine.name, fp, blank, blankWindow, reports, pids, info };
  } finally {
    await client?.close().catch(() => undefined);
    try { await launcher.stopAll(); } catch { /* best effort */ }
    for (const x of await processesWith(dir)) await killPid(x.pid);
    try { store.close(); } catch { /* closed */ }
    for (let i = 0; i < 25; i++) { try { rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(400); } }
  }
}
