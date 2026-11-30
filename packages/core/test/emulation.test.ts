import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { buildEmulationCommands, applyEmulation, webrtcPolicyArgs } from '../src/engine/cdpEmulation.js';
import { generateFingerprint } from '../src/fingerprint/index.js';
import type { FullFingerprint } from '../src/fingerprint/index.js';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { StockChromiumAdapter, findStockBrowser } from '../src/engine/stockChromium.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import { CdpClient } from '../src/automation/cdp.js';

function fpOf(over: Partial<FullFingerprint> = {}): FullFingerprint {
  return { ...generateFingerprint({ seed: 11, os: 'windows', region: 'JP' }), ...over } as FullFingerprint;
}

describe('buildEmulationCommands (pure)', () => {
  it('maps the fingerprint onto native CDP overrides', () => {
    const fp = fpOf({ timezone: 'Asia/Tokyo', languages: ['ja-JP', 'ja'], hardwareConcurrency: 6 });
    const cmds = buildEmulationCommands(fp);
    const by = (m: string) => cmds.filter((c) => c.method === m);
    const ua = by('Emulation.setUserAgentOverride')[0]!.params as any;
    expect(ua.userAgent).toBe(fp.userAgent);
    expect(ua.platform).toBe('Win32');
    expect(ua.acceptLanguage).toBe('ja-JP,ja');
    expect(ua.userAgentMetadata.platform).toBe('Windows');
    expect(ua.userAgentMetadata.brands).toEqual(fp.clientHints.brands);
    expect(by('Emulation.setTimezoneOverride')[0]!.params).toEqual({ timezoneId: 'Asia/Tokyo' });
    expect(by('Emulation.setLocaleOverride')[0]!.params).toEqual({ locale: 'ja-JP' });
    expect(by('Emulation.setHardwareConcurrencyOverride')[0]!.params).toEqual({ hardwareConcurrency: 6 });
    expect(by('Emulation.setGeolocationOverride')[0]!.params).toMatchObject({ latitude: fp.geolocation.lat, longitude: fp.geolocation.lon });
    expect(by('Browser.grantPermissions')[0]!.params).toEqual({ permissions: ['geolocation'] });
    expect(by('Emulation.setDeviceMetricsOverride')[0]!.params).toMatchObject({ screenWidth: fp.screen.width, screenHeight: fp.screen.height, deviceScaleFactor: fp.devicePixelRatio, mobile: false });
    expect(by('Emulation.setTouchEmulationEnabled')[0]!.params).toEqual({ enabled: false });
    expect(by('Network.setUserAgentOverride').length).toBe(1);
  });
  it("skips what the profile leaves 'real'", () => {
    const fp = fpOf(); fp.modes = { ...fp.modes, timezone: 'real', geolocation: 'real', languages: 'real' };
    const m = buildEmulationCommands(fp).map((c) => c.method);
    expect(m).not.toContain('Emulation.setTimezoneOverride');
    expect(m).not.toContain('Emulation.setGeolocationOverride');
    expect(m).not.toContain('Browser.grantPermissions');
    expect(m).not.toContain('Emulation.setLocaleOverride');
  });
  it('webrtc policy flag only with a proxy or an explicit no-UDP mode', () => {
    const f = '--force-webrtc-ip-handling-policy=disable_non_proxied_udp';
    expect(webrtcPolicyArgs('masked', true)).toEqual([f]);
    expect(webrtcPolicyArgs({ ip: '1.2.3.4' }, true)).toEqual([f]);
    expect(webrtcPolicyArgs('masked', false)).toEqual([]);
    expect(webrtcPolicyArgs('real', true)).toEqual([]);
    expect(webrtcPolicyArgs('disabled', false)).toEqual([f]);
    expect(webrtcPolicyArgs('disabled-udp', false)).toEqual([f]);
  });
  it('adapters: only the stock adapter advertises cdpEmulation', () => {
    expect(new StockChromiumAdapter('x').capabilities.cdpEmulation).toBe(true);
    expect((new FingerprintChromiumAdapter('x') as any).capabilities?.cdpEmulation).toBe('partial');
    const spec = { profileId: 'p', userDataDir: 'd', fingerprint: fpOf(), proxy: { type: 'http' as const, host: '127.0.0.1', port: 1 } };
    expect(new StockChromiumAdapter('x').buildLaunchArgs(spec)).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(new StockChromiumAdapter('x').buildLaunchArgs({ ...spec, proxy: undefined })).not.toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
  });
});

describe('applyEmulation (fake client)', () => {
  function fake(failOn?: string) {
    const calls: Array<[string, string | undefined]> = [];
    const handlers: Array<(p: any, s?: string) => void> = [];
    const client = {
      async send(method: string, _p?: any, sid?: string) {
        calls.push([method, sid]);
        if (method === 'Target.setAutoAttach' && !sid) {
          setTimeout(() => handlers.forEach((h) => h({ sessionId: 'S1', targetInfo: { targetId: 'T1', type: 'page' }, waitingForDebugger: true })), 0);
        }
        if (failOn && method === failOn) throw new Error('boom');
        return {};
      },
      on(_e: string, h: any) { handlers.push(h); return () => undefined; },
    };
    return { calls, client };
  }
  it('configures attached targets, resumes them last, and recurses via setAutoAttach', async () => {
    const { calls, client } = fake();
    const h = await applyEmulation(client, fpOf());
    expect(h.failures).toEqual([]);
    expect(h.targetsConfigured).toBe(1);
    const names = calls.filter(([, s]) => s === 'S1').map(([m]) => m);
    expect(names).toContain('Emulation.setUserAgentOverride');
    expect(names.indexOf('Runtime.runIfWaitingForDebugger')).toBe(names.length - 1);
    expect(names).toContain('Target.setAutoAttach');
    expect(calls.some(([m, s]) => m === 'Browser.grantPermissions' && !s)).toBe(true);
  });
  it('reports failures and fails the target closed (closed, not resumed un-emulated)', async () => {
    const { calls, client } = fake('Emulation.setTimezoneOverride');
    const h = await applyEmulation(client, fpOf());
    expect(h.failures.some((f) => f.includes('setTimezoneOverride'))).toBe(true);
    expect(h.failureCount).toBe(1);
    expect(calls.map(([m]) => m)).toContain('Target.closeTarget');
    expect(calls.filter(([, s]) => s === 'S1').map(([m]) => m)).not.toContain('Runtime.runIfWaitingForDebugger');
  });
});

const bin = findStockBrowser();
const d = bin ? describe : describe.skip;

d('live: stock Chrome/Edge reflects the stored fingerprint (CDP emulation)', () => {
  let dir: string, store: ProfileStore, launcher: Launcher, srvA: Server, srvB: Server, portA: number, portB: number;
  const probeSrc = `(async () => {
    const out = {
      ua: navigator.userAgent, platform: navigator.platform, lang: navigator.language, langs: navigator.languages,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale,
      hc: navigator.hardwareConcurrency, sw: screen.width, sh: screen.height, dpr: devicePixelRatio, iw: innerWidth, ih: innerHeight,
      touch: navigator.maxTouchPoints,
    };
    try { const h = await navigator.userAgentData.getHighEntropyValues(['platform','platformVersion','architecture','bitness','fullVersionList','model']);
      out.uad = { brands: navigator.userAgentData.brands, mobile: navigator.userAgentData.mobile, platform: navigator.userAgentData.platform, hi: h }; } catch (e) { out.uad = 'ERR ' + e; }
    try { out.geo = await new Promise((res, rej) => navigator.geolocation.getCurrentPosition((p) => res([p.coords.latitude, p.coords.longitude, p.coords.accuracy]), (e) => rej(e.message), { timeout: 8000 })); } catch (e) { out.geo = 'ERR ' + e; }
    return out;
  })()`;
  const workerSrc = `new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage({ua:navigator.userAgent,platform:navigator.platform,lang:navigator.language,langs:navigator.languages,tz:Intl.DateTimeFormat().resolvedOptions().timeZone,hc:navigator.hardwareConcurrency})'], {type:'text/javascript'}))); w.onmessage = (e) => res(e.data); w.onerror = (e) => res('ERR ' + e.message); setTimeout(() => res('TIMEOUT'), 8000); })`;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'abx-emu-'));
    store = new ProfileStore(dir, 'pw');
    launcher = new Launcher({ store, adapter: new StockChromiumAdapter(bin), startTimeoutMs: 45000 });
    const handler = (_q: unknown, r: any) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<html><head><script>window.__early = { ua: navigator.userAgent, platform: navigator.platform, lang: navigator.language, langs: navigator.languages, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, hc: navigator.hardwareConcurrency, sw: screen.width };</script></head><body>x</body></html>'); };
    srvA = createServer(handler); srvB = createServer(handler);
    await new Promise<void>((r) => srvA.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => srvB.listen(0, '127.0.0.1', r));
    portA = (srvA.address() as any).port; portB = (srvB.address() as any).port;
  });
  afterAll(async () => { await launcher.stopAll(); srvA.close(); srvB.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  async function evalIn(c: CdpClient, sessionId: string, expression: string) {
    const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value as any;
  }
  async function openTab(c: CdpClient, url: string) {
    const { targetId } = await c.send('Target.createTarget', { url });
    await new Promise((r) => setTimeout(r, 1200)); // let the emulation layer configure/re-navigate the paused tab before we look at it
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Runtime.enable', {}, sessionId);
    for (let i = 0; i < 60; i++) { const s = await evalIn(c, sessionId, 'document.readyState'); if (s === 'complete') break; await new Promise((r) => setTimeout(r, 100)); }
    return sessionId;
  }

  it('page, NEW tab, iframes (same-process + cross-site) and workers all report the profile fingerprint', async () => {
    const real = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const tz = real === 'Asia/Tokyo' ? 'America/Sao_Paulo' : 'Asia/Tokyo';
    const base = generateFingerprint({ seed: 21, os: 'windows' });
    const cores = availableParallelism() === 6 ? 10 : 6;
    const want = { timezone: tz, languages: ['pt-BR', 'pt'], geolocation: { lat: 35.6762, lon: 139.6503, accuracy: 25 }, hardwareConcurrency: cores, screen: { width: 1920, height: 1080 }, availScreen: { width: 1920, height: 1040 }, viewport: { width: 1880, height: 960 }, devicePixelRatio: 1.25 };
    const p = store.create({ name: 'EMU', tags: [], fingerprint: { seed: 21, os: 'windows', ...want } as any, startPages: [`http://127.0.0.1:${portA}/`] });
    const info = await launcher.start(p.id, { headless: true });
    const c = await CdpClient.connect(info.wsEndpoint);
    try {
      const check = (o: any) => {
        expect(o.ua).toBe(base.userAgent);
        expect(o.platform).toBe('Win32');
        expect(o.langs).toEqual(['pt-BR', 'pt']);
        expect(o.lang).toBe('pt-BR');
        expect(o.tz).toBe(tz);
        expect(o.hc).toBe(cores);
      };
      // 1) the start page (opened by the launcher after emulation)
      const t = (await c.getTargets()).find((x) => x.type === 'page' && x.url.startsWith(`http://127.0.0.1:${portA}`))!;
      expect(t).toBeTruthy();
      const { sessionId: s1 } = await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      await new Promise((r) => setTimeout(r, 300));
      // values captured by an inline <script> at parse time = what page scripts saw BEFORE anything else could run
      const e1 = await evalIn(c, s1, 'window.__early');
      check(e1); expect(e1.sw).toBe(1920);
      const o1 = await evalIn(c, s1, probeSrc);
      check(o1);
      expect([o1.sw, o1.sh, o1.dpr, o1.iw, o1.ih]).toEqual([1920, 1080, 1.25, 1880, 960]);
      expect(o1.touch).toBe(0);
      expect(o1.geo).toEqual([35.6762, 139.6503, 25]);
      expect(o1.uad.platform).toBe('Windows');
      expect(o1.uad.mobile).toBe(false);
      expect(o1.uad.hi.platformVersion).toBe(base.clientHints.platformVersion);
      expect(o1.uad.hi.architecture).toBe(base.clientHints.architecture);
      expect(o1.uad.brands.map((b: any) => b.brand).sort()).toEqual(base.clientHints.brands.map((b) => b.brand).sort());
      check(await evalIn(c, s1, workerSrc)); // worker spawned from that page

      // 2) a NEW tab created after launch (nobody applied anything to it manually)
      const s2 = await openTab(c, `http://127.0.0.1:${portA}/new`);
      const e2 = await evalIn(c, s2, 'window.__early');
      check(e2); expect(e2.sw).toBe(1920);
      const o2 = await evalIn(c, s2, probeSrc);
      check(o2); expect([o2.sw, o2.sh]).toEqual([1920, 1080]); expect(o2.geo).toEqual([35.6762, 139.6503, 25]);
      check(await evalIn(c, s2, workerSrc));

      // 3) iframes: same-process about:blank and a cross-site one (localhost vs 127.0.0.1)
      const frame = (url: string) => `new Promise((res) => { const f = document.createElement('iframe'); f.src = ${JSON.stringify(url)}; f.onload = () => res(1); document.body.appendChild(f); })`;
      await evalIn(c, s2, frame('about:blank'));
      const same = await evalIn(c, s2, `(() => { const w = document.querySelector('iframe').contentWindow; return {ua:w.navigator.userAgent,platform:w.navigator.platform,lang:w.navigator.language,langs:w.navigator.languages,tz:w.Intl.DateTimeFormat().resolvedOptions().timeZone,hc:w.navigator.hardwareConcurrency,sw:w.screen.width}; })()`);
      check(same); expect(same.sw).toBe(1920);
      await evalIn(c, s2, frame(`http://localhost:${portB}/`));
      await new Promise((r) => setTimeout(r, 500));
      const oopif = (await c.getTargets()).find((x) => x.type === 'iframe' && x.url.includes(`localhost:${portB}`));
      if (oopif) {
        const { sessionId: s3 } = await c.send('Target.attachToTarget', { targetId: oopif.targetId, flatten: true });
        const o3 = await evalIn(c, s3, probeSrc);
        check(o3); // geolocation is blocked by Permissions-Policy in cross-origin iframes by design (not an emulation gap)
        expect(String(o3.geo)).toMatch(/permissions policy|disabled/i);
      } else console.warn('no OOPIF target materialised (site isolation off?)');

      // 4) the real timezone must not leak anywhere
      for (const o of [o1, o2, same]) expect(o.tz).not.toBe(real);
    } finally { await c.close(); await launcher.stop(p.id); store.purge(p.id); }
  }, 120000);

  it('emulation can be disabled (Launcher option): the stock browser keeps its own values', async () => {
    const l2 = new Launcher({ store, adapter: new StockChromiumAdapter(bin), emulation: false, startTimeoutMs: 45000 });
    const cores = availableParallelism() === 3 ? 4 : 3;
    const p = store.create({ name: 'NOEMU', tags: [], fingerprint: { seed: 22, os: 'windows', hardwareConcurrency: cores } as any });
    const info = await l2.start(p.id, { headless: true });
    const c = await CdpClient.connect(info.wsEndpoint);
    try {
      const page = await c.firstPage();
      const r = await page.send('Runtime.evaluate', { expression: 'navigator.hardwareConcurrency', returnByValue: true });
      expect(r.result.value).not.toBe(cores);
    } finally { await c.close(); await l2.stopAll(); store.purge(p.id); }
  }, 120000);
});
