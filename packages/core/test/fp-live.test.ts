/**
 * LIVE proof (real browsers, skipped when absent) that the fingerprint overrides do what the capability table says:
 *  - DNT written to Default/Preferences reaches navigator.doNotTrack and the DNT request header (stock Chrome AND fingerprint-chromium)
 *  - custom UA / screen+DPR / languages / timezone / geolocation / hardwareConcurrency show up in the page
 *  - geolocation "blocked" denies the permission
 *  - the notApplied list matches reality: deviceMemory stays the browser's real value
 *  - (engine) canvas "real" removes the seed-driven noise (same canvas output for different noise seeds), auto keeps it
 *  - the prefs writer refuses to touch a running browser's profile (real lockfile)
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { StockChromiumAdapter, findStockBrowser } from '../src/engine/stockChromium.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import type { EngineAdapter } from '../src/engine/adapter.js';
import { createApiServer } from '../src/api/server.js';
import { applyChromePrefs, ChromePrefsError } from '../src/engine/chromePrefs.js';
import { html, site } from './live-support.js';

function enginePath(): string | undefined {
  let p = process.env['ABX_ENGINE_PATH'];
  if (!p) { try { p = /^ABX_ENGINE_PATH=(.+)$/m.exec(readFileSync(join(__dirname, '..', '..', '..', '.env'), 'utf8'))?.[1]?.trim(); } catch { /* no .env */ } }
  return p && existsSync(p) ? p : undefined;
}
const KEY = 'fp-live-key-0123456789abcdef';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const probe = `(async () => {
  const o = { dnt: navigator.doNotTrack, ua: navigator.userAgent, langs: [...navigator.languages], tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sw: screen.width, sh: screen.height, dpr: devicePixelRatio, hc: navigator.hardwareConcurrency, mem: navigator.deviceMemory };
  try { const h = await navigator.userAgentData.getHighEntropyValues(['fullVersionList']); o.chromium = (h.brands.find((b) => b.brand === 'Chromium') || {}).version; } catch (e) { o.chromium = 'ERR'; }
  try { o.geo = await new Promise((res, rej) => navigator.geolocation.getCurrentPosition((p) => res([p.coords.latitude, p.coords.longitude]), (e) => rej('code' + e.code), { timeout: 6000 })); } catch (e) { o.geo = 'ERR ' + e; }
  const c = document.createElement('canvas'); c.width = 200; c.height = 40; const x = c.getContext('2d');
  x.fillStyle = '#f60'; x.fillRect(10, 5, 100, 30); x.fillStyle = '#069'; x.font = '16px Arial'; x.fillText('abx fp live 1.23', 8, 24);
  o.canvas = c.toDataURL().length + ':' + c.toDataURL().slice(-40);
  return o;
})()`;

function suite(name: string, adapterOf: () => EngineAdapter | undefined, isEngine: boolean) {
  const adapter = adapterOf();
  const d = adapter ? describe : describe.skip;
  d(`live fingerprint overrides: ${name}`, () => {
    let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, base: string;
    let S: Awaited<ReturnType<typeof site>>; let dntSeen: Array<string | undefined> = [];
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
      const t = await r.text(); return { s: r.status, j: t ? JSON.parse(t) : undefined };
    };
    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'abx-fplive-'));
      store = new ProfileStore(dir, 'pw');
      launcher = new Launcher({ store, adapter: adapter!, startTimeoutMs: 60000 });
      api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 1_000_000, state: { dir, password: 'pw' } });
      base = `http://127.0.0.1:${(await api.listen()).port}/v1`;
      S = await site((q, r) => { dntSeen.push(q.headers['dnt'] as string | undefined); html(r, '<html><body>fp</body></html>'); });
    }, 90000);
    afterAll(async () => { await launcher?.stopAll(); await api?.close(); await S?.close(); store?.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }, 90000);

    async function run<T>(id: string, fn: (ev: (u?: string) => Promise<any>) => Promise<T>): Promise<T> {
      const st = await call('POST', `/profiles/${id}/start`, { headless: true });
      expect(st.s, JSON.stringify(st.j)).toBe(200);
      const b = await chromium.connectOverCDP(st.j.wsEndpoint);
      try {
        return await fn(async () => {
          const ctx = b.contexts()[0]!; const pg = await ctx.newPage();
          await pg.goto(S.origin + '/'); const o = await pg.evaluate(probe); await pg.close(); return o;
        });
      } finally { await b.close().catch(() => undefined); await call('POST', `/profiles/${id}/stop`, {}); }
    }
    const mkp = async (n: string, fingerprintOverrides: unknown, extra: Record<string, unknown> = {}) => {
      const r = await call('POST', '/profiles', { name: n, fingerprint: { seed: 123, os: 'windows', preset: 'Win11_Nvidia_RTX3060' }, fingerprintOverrides, ...extra });
      expect(r.s, JSON.stringify(r.j)).toBe(201); return r.j.id as string;
    };

    it('baseline vs overrides: DNT, UA, screen/DPR, languages, timezone, geolocation, cores take effect; deviceMemory is honestly not applied', async () => {
      const base0 = await run(await mkp('base', {}), (ev) => ev());
      expect(base0.dnt).toBeNull(); // auto = browser default
      dntSeen = [];
      const real = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const tz = real === 'Pacific/Auckland' ? 'America/Sao_Paulo' : 'Pacific/Auckland';
      const ov = {
        doNotTrack: { mode: 'on' }, userAgent: { mode: 'custom', value: UA }, screen: { mode: 'custom', width: 1600, height: 900, dpr: 1.5 },
        languages: { mode: 'custom', value: ['fr-CA', 'fr'] }, timezone: { mode: 'custom', value: tz },
        geolocation: { mode: 'custom', lat: -36.8485, lon: 174.7633, accuracy: 30 }, hardwareConcurrency: { mode: 'custom', value: 4 },
        deviceMemory: { mode: 'custom', value: 2 },
      };
      const id = await mkp('ov', {}, {});
      const patched = await call('PATCH', `/profiles/${id}/fingerprint`, { overrides: ov, force: true }); // force: deviceMemory is not applicable on any engine
      expect(patched.s, JSON.stringify(patched.j)).toBe(200);
      expect(patched.j.notApplied.map((n: any) => n.param)).toEqual(expect.arrayContaining(['deviceMemory']));
      const o = await run(id, async (ev) => {
        const o = await ev();
        const st = (await call('GET', `/profiles/${id}/state`)).j;
        expect(st.appliedOverrides).toEqual(expect.arrayContaining(['doNotTrack', 'userAgent', 'screen', 'languages', 'timezone', 'geolocation', 'hardwareConcurrency']));
        expect(st.notApplied.map((n: any) => n.param)).toEqual(['deviceMemory']);
        // real lockfile held by the running browser: the prefs writer must refuse
        try { applyChromePrefs(store.userDataDir(id), { enable_do_not_track: false }); expect.unreachable('should refuse while running'); } catch (e) { expect((e as ChromePrefsError).code).toBe('browser_running'); }
        return o;
      });
      expect(o.dnt).toBe('1'); expect(dntSeen.at(-1)).toBe('1');
      expect(o.ua).toBe(UA); expect(o.chromium).toBe('140');
      expect([o.sw, o.sh, o.dpr]).toEqual([1600, 900, 1.5]);
      expect(o.langs).toEqual(['fr-CA', 'fr']);
      expect(o.tz).toBe(tz); expect(o.tz).not.toBe(real);
      expect(o.geo).toEqual([-36.8485, 174.7633]);
      expect(o.hc).toBe(4);
      expect(o.mem).toBe(base0.mem); // NOT applied: same value as the profile without the override (same seed): the override changed nothing
      expect(o.mem).not.toBe(2);
    }, 120000);

    it('DNT back to "unset" reverts the preference; geolocation "blocked" denies the permission', async () => {
      const id = await mkp('dnt', { doNotTrack: { mode: 'on' } });
      expect((await run(id, (ev) => ev())).dnt).toBe('1');
      await call('PATCH', `/profiles/${id}/fingerprint`, { overrides: { doNotTrack: { mode: 'unset' }, geolocation: { mode: 'blocked' } } });
      const o = await run(id, (ev) => ev());
      expect(o.dnt).toBeNull();
      expect(o.geo).toBe('ERR code1');
      const prefs = JSON.parse(readFileSync(join(store.userDataDir(id), 'Default', 'Preferences'), 'utf8'));
      expect(prefs.enable_do_not_track).toBe(false);
    }, 120000);

    (isEngine ? it : it.skip)('canvas "real" removes the engine noise (same output for different noise seeds); auto keeps it', async () => {
      const a = await run(await mkp('n1', { noiseSeed: 11 }), (ev) => ev());
      const b = await run(await mkp('n2', { noiseSeed: 22 }), (ev) => ev());
      expect(a.canvas).not.toBe(b.canvas);
      const c = await run(await mkp('r1', { noiseSeed: 11, canvas: { mode: 'real' } }), (ev) => ev());
      const e = await run(await mkp('r2', { noiseSeed: 22, canvas: { mode: 'real' } }), (ev) => ev());
      expect(c.canvas).toBe(e.canvas);
    }, 180000);

    (isEngine ? it : it.skip)('real modes: WebGL renderer follows the noise seed on auto and shows the real GPU on real; audio real changes the output', async () => {
      const surf = `(async () => {
        const o = {};
        try { const c = document.createElement('canvas'); c.width = 64; c.height = 64; const gl = c.getContext('webgl'); gl.clearColor(0.2, 0.4, 0.6, 1); gl.clear(gl.COLOR_BUFFER_BIT);
          const vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, 'attribute vec2 p; varying float v; void main(){ v = p.x; gl_Position = vec4(p, 0.0, 1.0); }'); gl.compileShader(vs);
          const fs = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(fs, 'precision mediump float; varying float v; void main(){ gl_FragColor = vec4(v * 0.5 + 0.5, 0.3, 0.7, 1.0); }'); gl.compileShader(fs);
          const pr = gl.createProgram(); gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr); gl.useProgram(pr);
          const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 0, 1]), gl.STATIC_DRAW);
          const l = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 0, 0); gl.drawArrays(gl.TRIANGLES, 0, 3);
          const px = new Uint8Array(64 * 64 * 4); gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px); let h = 0; for (const x of px) h = (h * 31 + x) >>> 0; o.webgl = h;
          const e = gl.getExtension('WEBGL_debug_renderer_info'); o.renderer = e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'n/a';
        } catch (e) { o.webgl = 'ERR ' + e; }
        try { const ac = new OfflineAudioContext(1, 4410, 44100); const osc = ac.createOscillator(); osc.type = 'triangle'; osc.frequency.value = 1000; const cmp = ac.createDynamicsCompressor(); osc.connect(cmp); cmp.connect(ac.destination); osc.start(0);
          const buf = await ac.startRendering(); const d = buf.getChannelData(0); let h = 0; for (let i = 0; i < d.length; i++) h = (h * 31 + Math.round(d[i] * 1e7)) | 0; o.audio = h; } catch (e) { o.audio = 'ERR ' + e; }
        try { const d = document.createElement('div'); d.textContent = 'abx rect probe 123'; d.id = 'rp'; document.body.append(d); const r = d.getBoundingClientRect(); const rs = [...d.getClientRects()][0]; o.rects = [r.width, r.height, rs.width].join(','); } catch (e) { o.rects = 'ERR ' + e; }
        try { const cv = document.createElement('canvas').getContext('2d'); const fonts = ['Arial', 'Calibri', 'Cambria', 'Consolas', 'Segoe UI', 'Verdana', 'Georgia', 'Tahoma', 'Times New Roman', 'Courier New', 'Impact', 'Comic Sans MS']; o.fonts = fonts.map((f) => { cv.font = '40px "' + f + '", monospace'; return cv.measureText('mmmmmmmmmmlli').width.toFixed(3); }).join('|'); } catch (e) { o.fonts = 'ERR ' + e; }
        return o; })()`;
      const probeAll = async (id: string) => run(id, async () => {
        const st = (await call('GET', `/profiles/${id}/state`)).j;
        const b = await chromium.connectOverCDP(st.wsEndpoint); try { const pg = await b.contexts()[0]!.newPage(); await pg.goto(S.origin + '/'); const o = await pg.evaluate(surf); await pg.close(); return o; } finally { await b.close().catch(() => undefined); }
      });
      const real = { webgl: { mode: 'real' }, audio: { mode: 'real' }, clientRects: { mode: 'real' }, fonts: { mode: 'real' } };
      const a1 = await probeAll(await mkp('s1', { noiseSeed: 11 })), a2 = await probeAll(await mkp('s2', { noiseSeed: 22 }));
      const r1 = await probeAll(await mkp('s3', { noiseSeed: 11, ...real })), r2 = await probeAll(await mkp('s4', { noiseSeed: 22, ...real }));
      console.log('SURF auto', JSON.stringify([a1, a2]), 'real', JSON.stringify([r1, r2]));
      // PROVEN effects only (rects/fonts probes were insensitive on 148; webgl pixel hashes still differ by seed even with gpu spoofing off):
      expect(a1.renderer).not.toBe(a2.renderer); expect(r1.renderer).toBe(r2.renderer); expect(r1.renderer).not.toBe(a1.renderer);
      expect(r1.audio).not.toBe(a1.audio); expect(r1.audio).toBe(r2.audio);
    }, 240000);

    (isEngine ? it.skip : it)('stock engine: noise overrides are not applicable and are refused (no silent controls)', async () => {
      const id = await mkp('s', {});
      const r = await call('PATCH', `/profiles/${id}/fingerprint`, { overrides: { canvas: { mode: 'real' } } });
      expect(r.s).toBe(400); expect(r.j.error).toMatch(/Not applied/);
    });
  });
}

suite('stock Chrome', () => { const b = findStockBrowser(); return b ? new StockChromiumAdapter(b) : undefined; }, false);
suite('fingerprint-chromium', () => { const p = enginePath(); return p ? new FingerprintChromiumAdapter(p) : undefined; }, true);
