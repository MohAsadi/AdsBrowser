/**
 * Engine preflight: before any engine-dependent test, prove that the engine's fingerprint primitives RESPOND.
 * Known upstream bug (fingerprint-chromium 150.0.7871.186 / Windows): with --fingerprint the main thread hangs forever
 * on canvas 2D fillText() followed by a readback. Without this check every probe would burn the 30 s evaluate timeout.
 * Each primitive runs in a NEW page target with a short Runtime.evaluate timeout; a hung target is closed with
 * Target.closeTarget so it cannot poison later tests. Result: tests/evidence/engine-preflight.json.
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CDP_JS, EVIDENCE, ROOT, ENGINE_PATH, HEADFUL } from './env.js';
import type { Stack } from './stack.js';
import type { Site } from './site.js';

export type PrimStatus = 'ok' | 'hung' | 'error' | 'not-run';
export interface PrimResult { status: PrimStatus; ms: number; detail?: string }
export interface Preflight {
  ok: boolean; canvasTextHang: boolean; generatedAt: string; totalMs: number;
  engine: { path: string; version?: string; chromeExeSha256?: string; lockFile?: string; id: string };
  spoofingDisabled: string[]; flags: unknown; headless: boolean;
  primitives: Record<string, PrimResult>;
}

export const PREFLIGHT_PROBE_TIMEOUT_MS = 6000;
export const PREFLIGHT_TOTAL_MS = 30_000;

export const HANG_DIAGNOSIS = 'engine hangs on canvas text readback with --fingerprint (upstream engine bug, see tests/evidence/engine-preflight.json); rerun with ABX_DISABLE_SPOOFING=canvas to test the remaining criteria, or try another engine release (scripts/setup-engine.mjs --release <tag>)';

const PRIMS: [string, string][] = [
  ['canvas-fillText-toDataURL', `(() => { const c = document.createElement('canvas'); c.width = 200; c.height = 40; const x = c.getContext('2d'); x.font = '14px Arial'; x.fillStyle = '#069'; x.fillText('Cwm fjordbank glyphs vext quiz', 2, 15); const u = c.toDataURL(); const d = x.getImageData(0, 0, 200, 40).data; return u.length > 100 && d.length === 200 * 40 * 4; })()`],
  ['webgl-parameters', `(() => { const gl = document.createElement('canvas').getContext('webgl'); if (!gl) return 'no-webgl'; const e = gl.getExtension('WEBGL_debug_renderer_info'); return String(gl.getParameter(gl.MAX_TEXTURE_SIZE)) + ' ' + (e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : '?'); })()`],
  ['offline-audio-render', `(async () => { const C = window.OfflineAudioContext; const ctx = new C(1, 4410, 44100); const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.value = 1000; o.connect(ctx.destination); o.start(0); const b = await ctx.startRendering(); return b.getChannelData(0).length; })()`],
  ['getBoundingClientRect', `(() => { const d = document.createElement('div'); d.style.cssText = 'position:absolute;font:16px Arial'; d.textContent = 'abx'; document.body.appendChild(d); const r = d.getBoundingClientRect(); d.remove(); return r.width > 0; })()`],
];

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> => new Promise((res, rej) => { const t = setTimeout(() => res('timeout'), ms); p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); }); });

export async function runPreflight(stack: Stack, site: Site): Promise<Preflight> {
  const t0 = Date.now();
  const deadline = t0 + PREFLIGHT_TOTAL_MS;
  const primitives: Record<string, PrimResult> = Object.fromEntries(PRIMS.map(([n]) => [n, { status: 'not-run' as PrimStatus, ms: 0 }]));
  const lockFile = join(ROOT, 'engines', 'engine-lock.json');
  const lock = existsSync(lockFile) ? (() => { try { return JSON.parse(readFileSync(lockFile, 'utf8')); } catch { return undefined; } })() : undefined;
  const disabled = (process.env.ABX_DISABLE_SPOOFING ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const out: Preflight = {
    ok: false, canvasTextHang: false, generatedAt: new Date().toISOString(), totalMs: 0,
    engine: { path: ENGINE_PATH, id: stack.engine, version: lock?.version, chromeExeSha256: lock?.chromeExeSha256, lockFile: lock ? lockFile : undefined },
    spoofingDisabled: disabled, flags: undefined, headless: !HEADFUL, primitives,
  };
  let profileId: string | undefined;
  let client: any;
  try {
    profileId = await stack.newProfile('acc-preflight', { seed: 1, os: 'windows' });
    const st = await stack.startRaw(profileId);
    try { const s = await stack.api('GET', `/profiles/${profileId}/state`); out.flags = { status: stack.status, state: s.j }; } catch { /* informational */ }
    const { CdpClient } = await import(/* @vite-ignore */ pathToFileURL(CDP_JS).href);
    client = await CdpClient.connect(st.wsEndpoint, { timeoutMs: 15000, connectTimeoutMs: 10000 });
    for (const [name, expr] of PRIMS) {
      const left = deadline - Date.now();
      if (left < 1500) { primitives[name] = { status: 'not-run', ms: 0, detail: 'preflight time budget exhausted' }; continue; }
      const t1 = Date.now();
      let targetId: string | undefined;
      try {
        const created = await withTimeout<any>(client.send('Target.createTarget', { url: `${site.origin}/echo` }), 5000);
        if (created === 'timeout') throw new Error('Target.createTarget timed out');
        targetId = created.targetId;
        const sess = await client.attach(targetId);
        // wait (short) for the local page; Runtime.evaluate only, no Runtime.enable
        for (let i = 0; i < 20; i++) {
          try { const r = await sess.send('Runtime.evaluate', { expression: "location.protocol === 'http:' && !!document.body", returnByValue: true }, 1500); if (r.result?.value === true) break; } catch { /* retry */ }
          await new Promise((r) => setTimeout(r, 100));
        }
        const t2 = Date.now();
        const r = await sess.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, Math.min(PREFLIGHT_PROBE_TIMEOUT_MS, Math.max(1500, deadline - t2)));
        if (r.exceptionDetails) primitives[name] = { status: 'error', ms: Date.now() - t2, detail: String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 300) };
        else primitives[name] = { status: 'ok', ms: Date.now() - t2, detail: String(r.result?.value).slice(0, 120) };
      } catch (e) {
        const msg = String((e as Error).message ?? e);
        primitives[name] = { status: /timed out/i.test(msg) ? 'hung' : 'error', ms: Date.now() - t1, detail: msg.slice(0, 300) };
      } finally {
        if (targetId) await withTimeout(Promise.resolve(client.send('Target.closeTarget', { targetId }, undefined, 4000)).catch(() => undefined), 4500).catch(() => undefined);
      }
      if (name === 'canvas-fillText-toDataURL' && primitives[name]!.status !== 'ok') break; // "only if that works" -> the rest stay not-run
    }
  } catch (e) {
    primitives['setup'] = { status: 'error', ms: Date.now() - t0, detail: String((e as Error).message ?? e).slice(0, 400) };
  } finally {
    try { await client?.close(); } catch { /* ignore */ }
    if (profileId) await stack.stop(profileId).catch(() => undefined);
  }
  out.canvasTextHang = primitives['canvas-fillText-toDataURL']?.status === 'hung';
  out.ok = !primitives['setup'] && primitives['canvas-fillText-toDataURL']?.status === 'ok';
  out.totalMs = Date.now() - t0;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, 'engine-preflight.json'), JSON.stringify(out, null, 2));
  return out;
}
