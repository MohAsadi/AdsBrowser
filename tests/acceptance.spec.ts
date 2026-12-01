/**
 * ABX acceptance suite: six criteria against the REAL built server + real Chrome/patched engine.
 *   npm run build && npm run acceptance:local     (no env needed)
 *   npm run acceptance                            (honours ABX_ENGINE_PATH / ABX_ACCEPT_PROXY / ABX_ACCEPT_ONLINE / CHROMEDRIVER_PATH)
 * Every test records {criterion,status,reason,details} to tests/evidence/report.json. SKIPPED is never PASSED:
 * fingerprint-dependent assertions skip (with a reason) on the stock engine, which spoofs nothing.
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { chromium } from 'playwright-core';
import puppeteer from 'puppeteer-core';
import { ACCEPT_OS, C, CANVAS_SPOOF_OFF, CHROMEDRIVER_PATH, CONCURRENCY, ENGINE_PATH, HEADFUL, ONLINE, PROXY, API_PORT, UI_PORT } from './support/env.js';
import { evidence, finalizeReport, record, type Status } from './support/report.js';
import { startStack, listListeners, parseListeners, isLoopbackHost, isWildcardHost, until, sleep, type Stack } from './support/stack.js';
import { startSite, type Site } from './support/site.js';
import { runPreflight, HANG_DIAGNOSIS } from './support/preflight.js';
import { openPage, hostTimeZone, tzOffsetMinutes } from './support/browser.js';
import { visit, labelledHashes, hexTokens, creepHashes, readCreep, CREEP_READY_EXPR, CREEP_PROBE_EXPR, consistencyFlags } from './support/online.js';

// ------------------------------------------------------------------ harness
class Skip extends Error { constructor(public reason: string, public details?: unknown) { super(reason); } }
class Fail extends Error { constructor(msg: string, public details?: unknown) { super(msg); } }
const must = (cond: unknown, msg: string, details?: unknown): void => { if (!cond) throw new Fail(msg, details); };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
type Result = { reason?: string; details?: unknown } | void;

function accept(criterion: string, name: string, fn: () => Promise<Result>, timeoutMs = 120_000) {
  it(`[${criterion}] ${name}`, async (ctx) => {
    const t0 = Date.now();
    const done = (status: Status, reason: string, details?: unknown) => {
      record({ criterion, name, status, reason, details, ms: Date.now() - t0 });
      try { evidence(criterion, `${slug(name)}.json`, { criterion, name, status, reason, details }); } catch { /* evidence is best effort */ }
    };
    try {
      const r = await fn();
      done('pass', (r && r.reason) || '', r ? r.details : undefined);
    } catch (e) {
      if (e instanceof Skip) { done('skipped', e.reason, e.details); ctx.skip(); return; }
      done('fail', String((e as Error).message ?? e).slice(0, 600), e instanceof Fail ? e.details : { stack: String((e as Error).stack ?? '').slice(0, 1200) });
      throw e;
    }
  }, timeoutMs);
}

let stack: Stack;
let site: Site;
const NEEDS_ENGINE = 'needs a patched engine (ABX_ENGINE_PATH): the STOCK engine spoofs nothing, so this assertion would pass or fail for the wrong reason';
const fpOs = ACCEPT_OS;

beforeAll(async () => {
  site = await startSite();
  stack = await startStack();
  if (stack.patched) {
    // Engine preflight (once, before any engine-dependent test): fail fast instead of 30 s timeouts per test.
    const pf = await runPreflight(stack, site);
    if (pf.canvasTextHang) stack.gate = HANG_DIAGNOSIS;
    else if (!pf.ok) stack.gate = `engine preflight failed (see tests/evidence/engine-preflight.json): ${JSON.stringify(pf.primitives).slice(0, 400)}`;
    console.log(`[acceptance] engine preflight: ${pf.ok ? 'OK' : 'FAILED'} in ${pf.totalMs} ms ${JSON.stringify(Object.fromEntries(Object.entries(pf.primitives).map(([k, v]) => [k, `${v.status}/${v.ms}ms`])))}`);
  }
}, 180_000);
afterAll(async () => {
  const eng = stack?.engine ?? 'not started';
  const log = stack?.log?.() ?? '';
  await stack?.close();
  await site?.close();
  finalizeReport({ engineId: eng, patchedEngine: !!stack?.patched, headful: HEADFUL, concurrency: CONCURRENCY, serverLogTail: log.slice(-400) });
}, 120_000);


// ------------------------------------------------------------------ probes
interface Flat { canvas: string; canvasPixels: string; webglParams: string; webglVendorRenderer: string; webglRender: string; audio: string; rects: string }
function flat(p: any): Flat {
  return {
    canvas: p.canvas, canvasPixels: p.canvasPixels,
    webglParams: p.webgl?.available ? p.webgl.paramsHash : 'webgl-unavailable',
    webglVendorRenderer: p.webgl?.available ? `${p.webgl.unmaskedVendor} | ${p.webgl.unmaskedRenderer}` : 'webgl-unavailable',
    webglRender: p.webgl?.available ? p.webgl.render : 'webgl-unavailable',
    audio: p.audio?.available ? p.audio.audio : 'audio-unavailable',
    rects: p.rects,
  };
}
async function probeRunning(ws: string): Promise<any> {
  const pg = await openPage(ws);
  try {
    await pg.goto(`${site.origin}/probe?r=${randomBytes(4).toString('hex')}`, "typeof window.abxProbe === 'function'");
    return await pg.eval('abxProbe()');
  } finally { await pg.close(); }
}

// ================================================================== 1. STABILITY
interface StabRun { run: number; local: Flat; online?: Record<string, { ok: boolean; error?: string; labelled: Record<string, string>; tokens: string[]; shot?: string }> }
let stab: { runs: StabRun[]; profile?: string } = { runs: [] };
const ONLINE_STAB_SITES = [
  { key: 'browserleaks-canvas', url: 'https://browserleaks.com/canvas', waitFor: /signature|hash/i },
  { key: 'browserleaks-webgl', url: 'https://browserleaks.com/webgl', waitFor: /hash|renderer/i },
  { key: 'creepjs', url: 'https://abrahamjuliot.github.io/creepjs/', waitFor: /trust score|lies/i, maxWaitMs: 60000 },
];

describe('1 stability', () => {
  accept(C.stability, 'same profile x10 launches: canvas/webgl/audio/clientRects hashes identical', async () => {
    const id = await stack.newProfile('acc-stability', { seed: 4242, os: fpOs });
    stab.profile = id;
    const runs: StabRun[] = [];
    for (let i = 1; i <= 10; i++) {
      const st = await stack.start(id);
      try {
        const run: StabRun = { run: i, local: flat(await probeRunning(st.wsEndpoint)) };
        if (ONLINE && stack.patched) {
          run.online = {};
          for (const s of ONLINE_STAB_SITES) {
            const v = await visit(st.wsEndpoint, s.url, { criterion: C.stability, shotName: `run${String(i).padStart(2, '0')}-${s.key}`, waitFor: s.waitFor, maxWaitMs: s.maxWaitMs ?? 25000 });
            const labelled = s.key === 'creepjs' ? creepHashes(v.text) : labelledHashes(v.text);
            run.online[s.key] = { ok: v.ok, error: v.error, labelled, tokens: hexTokens(v.text).slice(0, 12), shot: v.shot };
          }
        }
        runs.push(run);
      } finally { await stack.stop(id); }
    }
    stab.runs = runs;
    const keys = Object.keys(runs[0]!.local) as (keyof Flat)[];
    const table: Record<string, { distinct: number; values: string[] }> = {};
    for (const k of keys) { const vals = [...new Set(runs.map((r) => r.local[k]))]; table[k] = { distinct: vals.length, values: vals.slice(0, 4) }; }
    const identical = keys.every((k) => table[k]!.distinct === 1);
    const details = { engine: stack.engine, patched: stack.patched, runs: runs.length, identical, table, perRun: runs.map((r) => r.local) };
    evidence(C.stability, 'local-hashes.json', details);
    if (!stack.patched) throw new Skip(`${NEEDS_ENGINE}. Observed on stock: ${identical ? 'all 10 runs identical (real hardware determinism, not spoof stability)' : 'DIFFERENCES across runs'}`, details);
    const checked = CANVAS_SPOOF_OFF ? keys.filter((k) => k !== 'canvas' && k !== 'canvasPixels') : keys;
    const drifted = checked.filter((k) => table[k]!.distinct !== 1);
    must(!drifted.length, `hash drift across 10 launches: ${drifted.join(', ')}`, details);
    if (CANVAS_SPOOF_OFF) throw new Skip('canvas spoofing disabled: result would be hardware determinism, not spoof stability', { ...details, nonCanvasIdentical: true, note: 'webgl/audio/clientRects were identical across 10 launches (asserted); canvas/canvasPixels not counted' });
    return { reason: '100% identical across 10 launches (canvas, canvasPixels, webgl params/vendor/render, audio, clientRects)', details };
  }, 15 * 60_000);

  accept(C.stability, 'online checkers (browserleaks canvas/webgl, CreepJS) show identical hashes x10', async () => {
    if (!ONLINE) throw new Skip('ABX_ACCEPT_ONLINE=1 not set: third-party sites are not visited');
    if (!stack.patched) throw new Skip(NEEDS_ENGINE);
    if (!stab.runs.length || !stab.runs[0]!.online) throw new Skip('local stability run produced no online data');
    const per: Record<string, any> = {};
    let compared = 0;
    const drift: string[] = [];
    for (const s of ONLINE_STAB_SITES) {
      const labels = new Set<string>();
      stab.runs.forEach((r) => Object.keys(r.online?.[s.key]?.labelled ?? {}).forEach((l) => labels.add(l)));
      const res: Record<string, string[]> = {};
      for (const l of labels) {
        const vals = stab.runs.map((r) => r.online?.[s.key]?.labelled[l]);
        if (vals.some((v) => !v)) { res[l] = ['unparsed in some runs']; continue; }
        const distinct = [...new Set(vals as string[])];
        res[l] = distinct; compared++;
        if (distinct.length > 1) drift.push(`${s.key}/${l}`);
      }
      per[s.key] = { labelsFound: [...labels], values: res, unparsed: labels.size === 0 ? 'unparsed (screenshots kept)' : undefined };
    }
    evidence(C.stability, 'online-hashes.json', per);
    if (!compared) throw new Skip('no labelled hash could be parsed from any third-party page (screenshots saved in evidence)', per);
    must(!drift.length, `online hash drift: ${drift.join(', ')}`, per);
    return { reason: `${compared} labelled hashes identical across 10 runs`, details: per };
  }, 60_000);
});

// ================================================================== 2. UNIQUENESS & ANTI-TAMPER
const uniq: { profiles: { id: string; seed: number; h: Flat }[] } = { profiles: [] };

async function pool<T>(items: T[], n: number, fn: (x: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { for (;;) { const i = next++; if (i >= items.length) return; await fn(items[i]!, i); } }));
}

describe('2 uniqueness & anti-tamper', () => {
  accept(C.uniqueness, '50 profiles with distinct seeds: canvas/webgl/audio hash sets pairwise unique', async () => {
    if (!stack.patched) throw new Skip(NEEDS_ENGINE);
    const seeds = Array.from({ length: 50 }, (_, i) => 100_000 + i * 7919);
    const out: { id: string; seed: number; h: Flat }[] = [];
    await pool(seeds, CONCURRENCY, async (seed, i) => {
      const id = await stack.newProfile(`acc-uniq-${i}`, { seed, os: fpOs });
      const st = await stack.start(id);
      try { out.push({ id, seed, h: flat(await probeRunning(st.wsEndpoint)) }); } finally { await stack.stop(id); }
    });
    uniq.profiles = out;
    const dims: (keyof Flat)[] = CANVAS_SPOOF_OFF ? ['webglRender', 'audio'] : ['canvas', 'canvasPixels', 'webglRender', 'audio'];
    const collisions: Record<string, string[][]> = {};
    for (const d of [...dims, 'webglParams', 'webglVendorRenderer', 'rects'] as (keyof Flat)[]) {
      const m = new Map<string, string[]>();
      for (const p of out) m.set(p.h[d], [...(m.get(p.h[d]) ?? []), String(p.seed)]);
      const dup = [...m.values()].filter((v) => v.length > 1);
      if (dup.length) collisions[d] = dup;
    }
    const tuple = new Map<string, number>();
    for (const p of out) { const k = [CANVAS_SPOOF_OFF ? '' : p.h.canvas, p.h.webglRender, p.h.audio].join('|'); tuple.set(k, (tuple.get(k) ?? 0) + 1); }
    const tupleDup = [...tuple.values()].filter((n) => n > 1).length;
    const canvasCollided = CANVAS_SPOOF_OFF ? ['canvas', 'canvasPixels'].map((d) => ({ dim: d, distinct: new Set(out.map((p) => p.h[d as keyof Flat])).size, of: out.length })) : undefined;
    const details = { engine: stack.engine, profiles: out.length, collisions, tupleCollisions: tupleDup, canvasSpoofingDisabled: CANVAS_SPOOF_OFF, canvasNotDifferentiating: canvasCollided, hashes: out.map((p) => ({ seed: p.seed, ...p.h })) };
    evidence(C.uniqueness, 'hash-matrix.json', details);
    must(out.length === 50, `only ${out.length}/50 profiles probed`, details);
    const hard = dims.filter((d) => collisions[d]);
    const distinctCounts = Object.fromEntries(dims.map((d) => [d, new Set(out.map((p) => p.h[d])).size]));
    must(!hard.length && tupleDup === 0, `hash collisions across profiles: ${hard.map((d) => `${d} (${distinctCounts[d]} distinct of ${out.length})`).join(', ') || 'tuple'} (webglParams/vendor/rects collisions are informational: shared GPU preset)`, details);
    return { reason: CANVAS_SPOOF_OFF ? 'canvas spoofing disabled: canvas/canvasPixels collided as expected (real hardware, not counted); webgl render and audio unique over 50 seeds' : 'canvas, canvasPixels, webgl render and audio hashes pairwise unique over 50 seeds; tuples unique', details: { ...details, hashes: undefined } };
  }, 40 * 60_000);

  accept(C.uniqueness, 'local anti-tamper probe: overridden APIs look native (no in-page lies)', async () => {
    if (!stack.patched) throw new Skip(`${NEEDS_ENGINE} (on stock nothing is overridden in-page, so a "native" result would be vacuous)`);
    const id = await stack.newProfile('acc-tamper', { seed: 9090, os: fpOs });
    const st = await stack.start(id);
    try {
      const pg = await openPage(st.wsEndpoint);
      try {
        await pg.goto(`${site.origin}/probe?t=${randomBytes(3).toString('hex')}`, "typeof window.abxProbe === 'function'");
        const res = await pg.eval<any>(`(() => {
          const targets = [
            [HTMLCanvasElement.prototype, 'toDataURL'], [HTMLCanvasElement.prototype, 'toBlob'], [CanvasRenderingContext2D.prototype, 'getImageData'], [CanvasRenderingContext2D.prototype, 'fillText'],
            [WebGLRenderingContext.prototype, 'getParameter'], [WebGLRenderingContext.prototype, 'readPixels'], [WebGLRenderingContext.prototype, 'getSupportedExtensions'],
            [AudioBuffer.prototype, 'getChannelData'], [Element.prototype, 'getBoundingClientRect'], [Element.prototype, 'getClientRects'], [Range.prototype, 'getClientRects'],
            [Navigator.prototype, 'hardwareConcurrency'], [Navigator.prototype, 'platform'], [Navigator.prototype, 'languages'], [Navigator.prototype, 'userAgent'], [Navigator.prototype, 'webdriver'],
            [Screen.prototype, 'width'], [Intl.DateTimeFormat.prototype, 'resolvedOptions'], [Date.prototype, 'getTimezoneOffset'],
          ];
          const bad = [];
          const native = (f) => { try { return /\\[native code\\]/.test(Function.prototype.toString.call(f)); } catch (e) { return false; } };
          for (const [o, k] of targets) {
            const d = Object.getOwnPropertyDescriptor(o, k);
            if (!d) { bad.push(k + ': descriptor missing'); continue; }
            const f = d.get || d.value;
            if (typeof f !== 'function') { bad.push(k + ': not a function'); continue; }
            if (!native(f)) bad.push(k + ': toString not native');
            if (!native(f.toString)) bad.push(k + ': toString.toString not native');
            if (Object.prototype.hasOwnProperty.call(f, 'prototype')) bad.push(k + ': has own prototype');
            if (Object.getOwnPropertyNames(f).sort().join() !== 'length,name') bad.push(k + ': extra own props ' + Object.getOwnPropertyNames(f).join());
            const want = (d.get ? 'get ' : '') + k;
            if (f.name !== want) bad.push(k + ': name ' + f.name + ' != ' + want);
            try { new f(); bad.push(k + ': constructible'); } catch (e) { if (!(e instanceof TypeError)) bad.push(k + ': wrong error type'); }
          }
          const iframe = document.createElement('iframe'); document.body.appendChild(iframe);
          const cw = iframe.contentWindow;
          if (cw.HTMLCanvasElement.prototype.toDataURL.toString() !== HTMLCanvasElement.prototype.toDataURL.toString()) bad.push('iframe: toDataURL differs from top');
          if (!Object.getOwnPropertyDescriptor(cw.Navigator.prototype, 'hardwareConcurrency')) bad.push('iframe: Navigator.prototype.hardwareConcurrency descriptor missing');
          const ih = cw.navigator.hardwareConcurrency, it = cw.Intl.DateTimeFormat().resolvedOptions().timeZone;
          if (ih !== navigator.hardwareConcurrency) bad.push('iframe hardwareConcurrency ' + ih + ' != top ' + navigator.hardwareConcurrency);
          if (it !== Intl.DateTimeFormat().resolvedOptions().timeZone) bad.push('iframe timezone differs from top');
          iframe.remove();
          return { bad, checked: targets.length };
        })()`);
        evidence(C.uniqueness, 'anti-tamper-local.json', res);
        must(res.bad.length === 0, `in-page lies: ${res.bad.slice(0, 6).join('; ')}`, res);
        return { reason: `${res.checked} overridden-able APIs behave natively; iframe realm consistent`, details: res };
      } finally { await pg.close(); }
    } finally { await stack.stop(id); }
  }, 180_000);

  accept(C.uniqueness, 'CreepJS lies == 0 on a sample of profiles (online)', async () => {
    if (!ONLINE) throw new Skip('ABX_ACCEPT_ONLINE=1 not set: third-party sites are not visited');
    if (!stack.patched) throw new Skip(NEEDS_ENGINE);
    const sample = uniq.profiles.length ? uniq.profiles.slice(0, 5).map((p) => p.id) : await Promise.all([31337, 777, 20240601].map(async (seed) => { const id = await stack.newProfile(`acc-creep-${seed}`, { seed, os: fpOs }); uniq.profiles.push({ id, seed, h: undefined as never }); return id; }));
    const results: any[] = [];
    for (const [i, id] of sample.entries()) {
      const st = await stack.start(id);
      try {
        const v = await visit(st.wsEndpoint, 'https://abrahamjuliot.github.io/creepjs/', { criterion: C.uniqueness, shotName: `creepjs-sample-${i + 1}`, readyExpr: CREEP_READY_EXPR, probeExpr: CREEP_PROBE_EXPR, maxWaitMs: 60000, settleMs: 3000, saveHtml: true });
        const c = readCreep(v.probe, v.text);
        evidence(C.uniqueness, `creepjs-sample-${i + 1}.txt`, v.text.slice(0, 60000));
        results.push({ profile: id, seed: uniq.profiles.find((p) => p.id === id)?.seed, pageOk: v.ok, error: v.error, rendered: c.rendered, lies: c.liesCount ?? 'unreadable', liesSource: c.liesSource, trustScore: c.trustScore ?? 'not shown by this CreepJS build', liedSections: c.sections.lied, liesData: c.sections.liesData, boldFail: c.sections.failed, raw: c.raw, shot: v.shot, ms: v.ms });
      } finally { await stack.stop(id); }
    }
    evidence(C.uniqueness, 'creepjs-lies.json', results);
    const rendered = results.filter((r) => r.rendered);
    if (!rendered.length) throw new Skip(`CreepJS page did not load/render within the time budget (${results.map((r) => r.error ?? 'no window.Fingerprint').join('; ').slice(0, 300)})`, results);
    const unreadable = rendered.filter((r) => typeof r.lies !== 'number');
    must(!unreadable.length, `CreepJS rendered but the lies count could not be read for ${unreadable.length}/${rendered.length} profiles (extraction broken; see creepjs-lies.json)`, results);
    const lying = rendered.filter((r) => r.lies > 0);
    const summary = rendered.map((r) => `seed ${r.seed}: lies=${r.lies}, trust=${r.trustScore}`).join('; ');
    must(!lying.length, `CreepJS reports lies > 0 for ${lying.length}/${rendered.length} sampled profiles: ${lying.map((r) => `seed ${r.seed}: ${r.lies} lies in [${[...r.liedSections, ...Object.keys(r.liesData)].join(', ')}]`).join('; ')}`, results);
    return { reason: `lies == 0 for ${rendered.length}/${results.length} sampled profiles (${summary})`, details: results };
  }, 15 * 60_000);
});

// ================================================================== 3. CONSISTENCY
const expectedOs = {
  windows: { ua: /Windows NT 10\.0; Win64; x64/, platform: /^Win32$/, uad: 'Windows', gl: /(ANGLE|Direct3D|D3D11|NVIDIA|Intel|AMD|Radeon|GeForce)/i },
  macos: { ua: /Macintosh; Intel Mac OS X/, platform: /^MacIntel$/, uad: 'macOS', gl: /(Apple|Metal|ANGLE|Intel|AMD|Radeon)/i },
  linux: { ua: /X11; Linux x86_64/, platform: /^Linux/, uad: 'Linux', gl: /(Mesa|OpenGL|NVIDIA|Intel|AMD|Radeon|ANGLE)/i },
}[fpOs];
const SOFTWARE_GL = /(swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic|vmware|virtualbox|parallels)/i;
const AUDIT_TZ = ['Europe/Berlin', 'Asia/Tokyo', 'America/Sao_Paulo'].find((z) => z !== hostTimeZone())!;
const AUDIT_LANGS = ['de-DE', 'de'];
let auditMemo: Promise<{ a: any; profileId: string; navHeaders: Record<string, any> | undefined; fp: any }> | undefined;
function getAudit() {
  return (auditMemo ??= (async () => {
    const fp = { seed: 777, os: fpOs, timezone: AUDIT_TZ, languages: AUDIT_LANGS, hardwareConcurrency: 8, deviceMemory: 8 };
    const id = await stack.newProfile('acc-audit', fp);
    const st = await stack.start(id);
    try {
      const pg = await openPage(st.wsEndpoint);
      try {
        const url = `${site.origin}/audit?a=${randomBytes(4).toString('hex')}`;
        await pg.goto(url, "typeof window.abxAudit === 'function'");
        const a = await pg.eval<any>('abxAudit(6000)');
        const navHeaders = [...site.seen].reverse().find((s) => s.path === '/audit')?.headers;
        evidence(C.consistency, 'local-audit-raw.json', { fp, a, navHeaders });
        return { a, profileId: id, navHeaders, fp };
      } finally { await pg.close(); }
    } finally { await stack.stop(id); }
  })());
}

function classifyIce(cands: string[]) {
  const rows = cands.map((c) => {
    const parts = c.replace(/^a=/, '').split(/\s+/);
    const ip = parts[4] ?? '';
    const typ = /\btyp (\w+)/.exec(c)?.[1] ?? '?';
    const mdns = /\.local$/i.test(ip);
    const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
    const priv = !!v4 && (v4[1] === '10' || v4[1] === '127' || (v4[1] === '192' && v4[2] === '168') || (v4[1] === '172' && +v4[2]! >= 16 && +v4[2]! <= 31) || (v4[1] === '169' && v4[2] === '254') || (v4[1] === '100' && +v4[2]! >= 64 && +v4[2]! <= 127))
      || /^(fe80|fc|fd|::1)/i.test(ip);
    return { candidate: c, ip, typ, mdns, raw: !mdns && ip !== '', private: !mdns && priv, public: !mdns && ip !== '' && !priv };
  });
  return rows;
}

describe('3 consistency (local in-page audit)', () => {
  accept(C.consistency, 'UA vs navigator.platform vs userAgentData vs sec-ch-ua headers', async () => {
    const { a, navHeaders } = await getAudit();
    const bad: string[] = [];
    if (!expectedOs.ua.test(a.ua)) bad.push(`UA "${a.ua}" does not look like ${fpOs}`);
    if (!expectedOs.platform.test(a.platform)) bad.push(`navigator.platform "${a.platform}" vs ${fpOs}`);
    if (/Headless/i.test(a.ua)) bad.push('UA contains "Headless"');
    if (a.vendor !== 'Google Inc.') bad.push(`navigator.vendor ${a.vendor}`);
    if (a.productSub !== '20030107') bad.push(`productSub ${a.productSub}`);
    if (!a.appVersion.startsWith('5.0 (') || !a.ua.includes(a.appVersion.slice(5))) bad.push('appVersion not derived from UA');
    const major = /Chrome\/(\d+)\./.exec(a.ua)?.[1];
    if (!a.uaData) bad.push('navigator.userAgentData missing');
    else {
      if (a.uaData.platform !== expectedOs.uad) bad.push(`uaData.platform ${a.uaData.platform} vs ${expectedOs.uad}`);
      if (a.uaData.mobile !== false) bad.push('uaData.mobile !== false');
      const brandVers = (a.uaData.brands as { brand: string; version: string }[]).filter((b) => /Chrome|Chromium/.test(b.brand)).map((b) => b.version);
      if (!brandVers.length || brandVers.some((v) => v !== major)) bad.push(`uaData brand major ${brandVers.join('/')} vs UA Chrome/${major}`);
      if (a.uaData.brands.some((b: any) => /Headless/i.test(b.brand))) bad.push('uaData brands contain Headless');
      const h = a.uaData.high;
      if (h && !h.error) {
        if (h.platform !== expectedOs.uad) bad.push(`high-entropy platform ${h.platform}`);
        if (h.fullVersionList?.some((b: any) => /Chrome|Chromium/.test(b.brand) && !String(b.version).startsWith(`${major}.`))) bad.push('fullVersionList major != UA major');
        if (h.bitness && h.bitness !== '64') bad.push(`bitness ${h.bitness}`);
      }
    }
    const hd = a.headers ?? {};
    if (hd['user-agent'] !== a.ua) bad.push('request User-Agent header != navigator.userAgent');
    if (hd['sec-ch-ua-platform'] && hd['sec-ch-ua-platform'].replace(/"/g, '') !== expectedOs.uad) bad.push(`sec-ch-ua-platform ${hd['sec-ch-ua-platform']}`);
    if (hd['sec-ch-ua-mobile'] && hd['sec-ch-ua-mobile'] !== '?0') bad.push(`sec-ch-ua-mobile ${hd['sec-ch-ua-mobile']}`);
    if (a.worker && !a.worker.error && (a.worker.ua !== a.ua || a.worker.platform !== a.platform)) bad.push('worker UA/platform differ from main thread');
    must(!bad.length, bad.join('; '), { bad, ua: a.ua, platform: a.platform, uaData: a.uaData, headers: { ua: hd['user-agent'], 'sec-ch-ua': hd['sec-ch-ua'], 'sec-ch-ua-platform': hd['sec-ch-ua-platform'] }, navHeaders: navHeaders && { 'sec-ch-ua': navHeaders['sec-ch-ua'], 'sec-ch-ua-platform': navHeaders['sec-ch-ua-platform'] } });
    return { reason: `${fpOs} UA, platform, userAgentData and client-hint headers agree (Chrome/${major})`, details: { ua: a.ua, platform: a.platform, uaDataPlatform: a.uaData.platform } };
  });

  accept(C.consistency, 'timezone: Intl zone == Date offset (incl. DST) == profile timezone; worker agrees', async () => {
    const { a } = await getAudit();
    const bad: string[] = [];
    const expect = Object.fromEntries(Object.entries(a.dates as Record<string, number>).map(([k, ms]) => [k, tzOffsetMinutes(AUDIT_TZ, ms)]));
    if (a.tz !== AUDIT_TZ) bad.push(`Intl timeZone ${a.tz} != profile ${AUDIT_TZ}`);
    for (const k of Object.keys(expect)) if (a.offsets[k] !== expect[k]) bad.push(`getTimezoneOffset(${k}) ${a.offsets[k]} != ${expect[k]} for ${AUDIT_TZ}`);
    if (expect.jan === expect.jul) bad.push(`test zone ${AUDIT_TZ} has no DST in this sample (test bug)`);
    const m = /GMT([+-]\d{4})/.exec(a.dateString);
    const off = m ? (m[1]![0] === '-' ? -1 : 1) * (Number(m[1]!.slice(1, 3)) * 60 + Number(m[1]!.slice(3))) : NaN;
    if (!m || -off !== expect.jul) bad.push(`Date.toString offset ${m?.[1]} inconsistent with ${AUDIT_TZ} in July`);
    if (a.worker && !a.worker.error) { if (a.worker.tz !== a.tz) bad.push(`worker tz ${a.worker.tz} != main ${a.tz}`); if (a.worker.off !== a.offsets.jul) bad.push('worker Date offset differs from main'); }
    else bad.push(`worker probe failed: ${a.worker?.error}`);
    must(!bad.length, bad.join('; '), { bad, expectedOffsets: expect, got: a.offsets, tz: a.tz, host: hostTimeZone() });
    return { reason: `${AUDIT_TZ}: zone, now/Jan/Jul offsets, DST and worker all agree (host tz is ${hostTimeZone()})`, details: { offsets: a.offsets, expect } };
  });

  accept(C.consistency, 'languages: navigator.languages == Accept-Language header (document + fetch) == profile', async () => {
    const { a, navHeaders } = await getAudit();
    const fromHeader = (h?: string) => (h ?? '').split(',').map((x) => x.split(';')[0]!.trim()).filter(Boolean);
    const bad: string[] = [];
    const j = (x: unknown) => JSON.stringify(x);
    if (j(a.languages) !== j(AUDIT_LANGS)) bad.push(`navigator.languages ${j(a.languages)} != profile ${j(AUDIT_LANGS)}`);
    if (a.language !== AUDIT_LANGS[0]) bad.push(`navigator.language ${a.language}`);
    const f = fromHeader(a.headers?.['accept-language']);
    if (j(f) !== j(a.languages)) bad.push(`fetch Accept-Language ${j(f)} != navigator.languages`);
    const d = fromHeader(navHeaders?.['accept-language'] as string | undefined);
    if (j(d) !== j(a.languages)) bad.push(`document Accept-Language ${j(d)} != navigator.languages`);
    if (a.worker && !a.worker.error && j(a.worker.languages) !== j(a.languages)) bad.push('worker navigator.languages differ');
    if (!String(a.locale).toLowerCase().startsWith(AUDIT_LANGS[0]!.slice(0, 2))) bad.push(`Intl locale ${a.locale} does not follow ${AUDIT_LANGS[0]}`);
    must(!bad.length, bad.join('; '), { bad, languages: a.languages, fetchAL: a.headers?.['accept-language'], docAL: navHeaders?.['accept-language'], locale: a.locale });
    return { reason: 'navigator.languages, Accept-Language (document+fetch), worker and Intl locale agree', details: { languages: a.languages, acceptLanguage: a.headers?.['accept-language'] } };
  });

  accept(C.consistency, 'WebGL UNMASKED vendor/renderer plausible for the claimed OS', async () => {
    if (!stack.patched) throw new Skip(NEEDS_ENGINE);
    const { a } = await getAudit();
    const w = a.webgl;
    must(w.available, 'WebGL unavailable (a real desktop Chrome has it)', w);
    const text = `${w.vendor} ${w.renderer}`;
    const bad: string[] = [];
    if (!w.vendor || !w.renderer) bad.push('UNMASKED vendor/renderer missing');
    if (SOFTWARE_GL.test(text)) bad.push(`software/virtual renderer exposed: ${text}`);
    if (!expectedOs.gl.test(text)) bad.push(`renderer "${text}" does not look like a ${fpOs} GPU`);
    if (fpOs === 'windows' && /Metal|Apple M/i.test(text)) bad.push('Apple/Metal GPU on a Windows profile');
    if (fpOs === 'macos' && /Direct3D|D3D11/i.test(text)) bad.push('Direct3D renderer on a macOS profile');
    must(!bad.length, bad.join('; '), { bad, ...w, params: undefined });
    return { reason: `renderer "${w.renderer}" fits ${fpOs}`, details: { vendor: w.vendor, renderer: w.renderer } };
  });

  accept(C.consistency, 'screen vs viewport vs DPR sanity', async () => {
    const { a, fp } = await getAudit();
    const s = a.screen, v = a.viewport, bad: string[] = [];
    if (s.width < v.innerWidth || s.height < v.innerHeight) bad.push(`viewport ${v.innerWidth}x${v.innerHeight} larger than screen ${s.width}x${s.height}`);
    if (s.availWidth > s.width || s.availHeight > s.height) bad.push('avail > screen');
    if (v.outerWidth < v.innerWidth || v.outerHeight < v.innerHeight) bad.push(`outer ${v.outerWidth}x${v.outerHeight} < inner ${v.innerWidth}x${v.innerHeight}`);
    if (!(s.dpr > 0 && s.dpr <= 4)) bad.push(`devicePixelRatio ${s.dpr}`);
    if (![24, 30, 32, 48].includes(s.colorDepth)) bad.push(`colorDepth ${s.colorDepth}`);
    if (s.width < 800 || s.height < 600) bad.push(`implausibly small screen ${s.width}x${s.height}`);
    must(!bad.length, bad.join('; '), { bad, screen: s, viewport: v });
    const notes: string[] = [];
    if (s.availHeight === s.height && fpOs !== 'linux') notes.push('availHeight == height (no taskbar/menubar gap; real desktops usually differ; known emulation gap)');
    return { reason: `screen ${s.width}x${s.height}, viewport ${v.innerWidth}x${v.innerHeight}, dpr ${s.dpr}`, details: { screen: s, viewport: v, notes, profile: fp } };
  });

  accept(C.consistency, 'hardwareConcurrency / deviceMemory plausibility', async () => {
    const { a, fp } = await getAudit();
    const bad: string[] = [];
    const hc = a.hardwareConcurrency;
    if (hc !== fp.hardwareConcurrency) bad.push(`hardwareConcurrency ${hc} != profile ${fp.hardwareConcurrency}`);
    if (!Number.isInteger(hc) || hc < 2 || hc > 64) bad.push(`hardwareConcurrency ${hc} implausible`);
    if (a.worker && !a.worker.error && a.worker.hc !== hc) bad.push(`worker hardwareConcurrency ${a.worker.hc} != main ${hc}`);
    const dm = a.deviceMemory;
    if (dm !== undefined && ![0.25, 0.5, 1, 2, 4, 8, 16, 32].includes(dm)) bad.push(`deviceMemory ${dm} is not a power-of-two GB bucket Chrome reports`);
    if (dm !== undefined && hc >= 8 && dm < 2) bad.push(`deviceMemory ${dm} too low for ${hc} cores`);
    must(!bad.length, bad.join('; '), { bad, hc, dm });
    return { reason: `hardwareConcurrency=${hc} (matches profile), deviceMemory=${dm}${dm !== fp.deviceMemory ? ` (profile asked ${fp.deviceMemory}: not applied by this engine; informational)` : ''}`, details: { hc, dm, profile: { hc: fp.hardwareConcurrency, dm: fp.deviceMemory } } };
  });

  accept(C.consistency, 'WebRTC: no raw private/LAN IP candidate (no proxy)', async () => {
    const { a } = await getAudit();
    const rows = classifyIce(a.rtc?.candidates ?? []);
    const leaked = rows.filter((r) => r.private);
    const details = { complete: a.rtc?.complete, error: a.rtc?.error, candidates: rows, note: 'mDNS (.local) host candidates are the browser-native obfuscation and are not a leak. Public/srflx exposure is asserted only in the proxy test.' };
    evidence(C.consistency, 'webrtc-local.json', details);
    must(!leaked.length, `raw private IP exposed via WebRTC: ${leaked.map((l) => l.ip).join(', ')}`, details);
    return { reason: rows.length ? `${rows.length} candidates, none with a raw private IP (${rows.filter((r) => r.mdns).length} mDNS)` : `no candidates gathered${a.rtc?.error ? ` (${a.rtc.error})` : ''}`, details };
  });

  accept(C.consistency, 'WebRTC with proxy: no host/srflx candidate with any raw IP', async () => {
    if (!PROXY) throw new Skip('ABX_ACCEPT_PROXY not set');
    const id = await stack.newProfile('acc-webrtc-proxy', { seed: 888, os: fpOs }, { proxy: PROXY });
    const st = await stack.start(id);
    try {
      const pg = await openPage(st.wsEndpoint);
      try {
        await pg.goto(`${site.origin}/audit?w=${randomBytes(3).toString('hex')}`, "typeof window.iceCandidates === 'function'");
        const rtc = await pg.eval<any>('iceCandidates(8000)');
        const rows = classifyIce(rtc.candidates ?? []);
        const raw = rows.filter((r) => r.raw && ['host', 'srflx', 'prflx'].includes(r.typ));
        const details = { rtc: { complete: rtc.complete, error: rtc.error }, candidates: rows };
        evidence(C.consistency, 'webrtc-proxy.json', details);
        must(!raw.length, `WebRTC exposes raw IP(s) behind the proxy: ${raw.map((r) => `${r.typ}:${r.private ? 'private' : 'public'}`).join(', ')}`, details);
        return { reason: rows.length ? `${rows.length} candidates, all mDNS/relay` : 'no candidates (UDP restricted to the proxy)', details };
      } finally { await pg.close(); }
    } finally { await stack.stop(id); }
  }, 180_000);

  accept(C.consistency, 'online checkers via proxy: Pixelscan, CreepJS, BrowserScan, Iphey show no mismatch flags', async () => {
    if (!PROXY) throw new Skip('ABX_ACCEPT_PROXY not set (a clean residential proxy is required)');
    if (!ONLINE) throw new Skip('ABX_ACCEPT_ONLINE=1 not set: third-party sites are not visited');
    const id = await stack.newProfile('acc-consistency-online', { seed: 4711, os: fpOs }, { proxy: PROXY });
    const st = await stack.start(id);
    const sites = [
      { key: 'pixelscan', url: 'https://pixelscan.net/fingerprint-check', waitFor: /consistent|inconsistent|masking|fingerprint/i, maxWaitMs: 50000 },
      { key: 'creepjs', url: 'https://abrahamjuliot.github.io/creepjs/', waitFor: /trust score|lies/i, maxWaitMs: 70000 },
      { key: 'browserscan', url: 'https://www.browserscan.net/', waitFor: /authenticity|test results|fingerprint/i, maxWaitMs: 45000 },
      { key: 'iphey', url: 'https://iphey.com/', waitFor: /trustworthy|suspicious|software|hardware|location/i, maxWaitMs: 50000 },
    ];
    const res: Record<string, any> = {};
    try {
      for (const s of sites) {
        const v = await visit(st.wsEndpoint, s.url, { criterion: C.consistency, shotName: `${s.key}-fullpage`, waitFor: s.waitFor, maxWaitMs: s.maxWaitMs, settleMs: 4000, ...(s.key === 'creepjs' ? { readyExpr: CREEP_READY_EXPR, probeExpr: CREEP_PROBE_EXPR } : {}) });
        evidence(C.consistency, `${s.key}-text.txt`, v.text.slice(0, 80000));
        const flags = consistencyFlags(v.text);
        const creep = s.key === 'creepjs' ? readCreep(v.probe, v.text) : undefined;
        const verdict = !v.ok || v.text.length < 200 ? 'unparsed' : (flags.length || (creep?.liesCount ?? 0) > 0 ? 'flags' : 'clean');
        res[s.key] = { verdict, ok: v.ok, error: v.error, flags, lies: creep?.liesCount, trust: creep?.trustScore, shot: v.shot, textChars: v.text.length };
      }
    } finally { await stack.stop(id); }
    evidence(C.consistency, 'online-summary.json', res);
    const flagged = Object.entries(res).filter(([, r]) => r.verdict === 'flags');
    must(!flagged.length, `mismatch flags on: ${flagged.map(([k, r]) => `${k} (${(r.flags[0] ?? `lies=${r.lies}`).slice(0, 80)})`).join('; ')}`, res);
    const clean = Object.entries(res).filter(([, r]) => r.verdict === 'clean').map(([k]) => k);
    if (!clean.length) throw new Skip('no checker page could be parsed (all unparsed): review the full-page screenshots in evidence', res);
    return { reason: `clean: ${clean.join(', ')}; unparsed: ${Object.entries(res).filter(([, r]) => r.verdict === 'unparsed').map(([k]) => k).join(', ') || 'none'} (heuristic text scan; screenshots are the source of truth)`, details: res };
  }, 15 * 60_000);
});

// ================================================================== 4. AUTOMATION STEALTH
// NOTE on navigator.webdriver: real Chrome (not under --enable-automation) returns `false` and exposes it as an accessor
// on Navigator.prototype. We therefore assert "!== true" AND that the prototype accessor still exists with a native-looking
// getter. Asserting `undefined` would be WRONG: deleting the property is itself a well-known detectable deviation from Chrome.
interface Leak { fired: number | null; note?: string }
let stealthProfile: { id: string; st: Awaited<ReturnType<Stack['start']>> } | undefined;
async function getStealth() {
  if (!stealthProfile) {
    const id = await stack.newProfile('acc-stealth', { seed: 2024, os: fpOs });
    stealthProfile = { id, st: await stack.start(id) };
  }
  return stealthProfile;
}
function assertStealthResult(r: any, who: string) {
  const bad: string[] = [];
  if (r.webdriver === true) bad.push('navigator.webdriver === true');
  if (r.webdriver !== false) bad.push(`navigator.webdriver is ${String(r.webdriver)} (real Chrome returns false)`);
  if (!r.inNavigator) bad.push("'webdriver' in navigator is false (property removed: detectable)");
  if (!r.protoDescriptor?.hasGetter) bad.push('Navigator.prototype.webdriver is not an accessor');
  else if (!r.protoDescriptor.getterNative) bad.push('webdriver getter is not native-looking');
  if (r.ownDescriptor) bad.push('webdriver is an OWN property of navigator (real Chrome: prototype only)');
  if (r.leakedGlobals.length) bad.push(`automation globals present: ${r.leakedGlobals.join(', ')}`);
  must(!bad.length, `${who}: ${bad.join('; ')}`, { bad, result: r });
}

describe('4 automation stealth', () => {
  accept(C.stealth, 'bridge-only (no external client): webdriver descriptor and automation globals clean', async () => {
    const { st } = await getStealth();
    const pg = await openPage(st.wsEndpoint);
    try {
      await pg.goto(`${site.origin}/stealth?b=${randomBytes(3).toString('hex')}`, "typeof window.abxStealth === 'function'");
      const r = await pg.eval<any>('abxStealth()');
      evidence(C.stealth, 'bridge-stealth.json', r);
      assertStealthResult(r, 'bridge');
      return { reason: `webdriver=${r.webdriver}, accessor on Navigator.prototype is native, no automation globals`, details: r };
    } finally { await pg.close(); }
  }, 120_000);

  accept(C.stealth, 'bridge-only: no Runtime.enable leak (detector validated by a positive control)', async () => {
    const { st } = await getStealth();
    const pg = await openPage(st.wsEndpoint);
    try {
      const n = randomBytes(3).toString('hex');
      // a client that never sent Runtime.enable
      await pg.goto(`${site.origin}/leak?b=${n}`, 'window.__leak && window.__leak.done');
      const bridge = await pg.eval<number>('window.__leak.fired');
      // positive control: the detector must fire when Runtime.enable IS active, otherwise this Chrome neutered the trick
      await pg.send('Runtime.enable');
      await pg.goto(`${site.origin}/leak?c=${n}`, 'window.__leak && window.__leak.done');
      const control = await pg.eval<number>('window.__leak.fired');
      await pg.send('Runtime.disable').catch(() => undefined);
      const details = { bridgeFired: bridge, controlFired: control };
      evidence(C.stealth, 'bridge-leak.json', details);
      if (!control) throw new Skip('Runtime.enable detector is insensitive on this Chrome build (positive control with Runtime.enable explicitly on did NOT fire), so a "no leak" result would be vacuous', details);
      must(bridge === 0, `Runtime.enable leak detected with only our bridge attached (getter fired ${bridge}x)`, details);
      return { reason: `no leak (fired 0x) while the control fired ${control}x`, details };
    } finally { await pg.close(); }
  }, 180_000);

  accept(C.stealth, 'Playwright connectOverCDP: webdriver/globals clean; Runtime.enable leak recorded (informational)', async () => {
    const { st } = await getStealth();
    const browser = await chromium.connectOverCDP(st.wsEndpoint, { timeout: 30000 });
    try {
      const ctx = browser.contexts()[0] ?? (await browser.newContext());
      const page = await ctx.newPage();
      const n = randomBytes(3).toString('hex');
      await page.goto(`${site.origin}/stealth?p=${n}`);
      const r = await page.evaluate(() => (window as any).abxStealth());
      await page.goto(`${site.origin}/leak?p=${n}`);
      await page.waitForFunction(() => (window as any).__leak?.done === true, undefined, { timeout: 15000 });
      const fired = await page.evaluate(() => (window as any).__leak.fired as number);
      await page.close();
      const details = { client: 'playwright-core', stealth: r, runtimeEnableLeak: fired > 0, fired, informational: 'Playwright calls Runtime.enable itself; a leak here is expected and not a failure' };
      evidence(C.stealth, 'playwright.json', details);
      assertStealthResult(r, 'playwright');
      return { reason: `webdriver=${r.webdriver}, no automation globals; Runtime.enable leak: ${fired > 0 ? 'YES' : 'no'} (informational)`, details };
    } finally { await browser.close().catch(() => undefined); }
  }, 120_000);

  accept(C.stealth, 'Puppeteer connect: webdriver/globals clean; Runtime.enable leak recorded (informational)', async () => {
    const { st } = await getStealth();
    const browser = await puppeteer.connect({ browserWSEndpoint: st.wsEndpoint, defaultViewport: null });
    try {
      const page = await browser.newPage();
      const n = randomBytes(3).toString('hex');
      await page.goto(`${site.origin}/stealth?q=${n}`);
      const r = await page.evaluate(() => (window as any).abxStealth());
      await page.goto(`${site.origin}/leak?q=${n}`);
      await page.waitForFunction(() => (window as any).__leak?.done === true, { timeout: 15000 });
      const fired = await page.evaluate(() => (window as any).__leak.fired as number);
      await page.close();
      const details = { client: 'puppeteer-core', stealth: r, runtimeEnableLeak: fired > 0, fired, informational: 'Puppeteer calls Runtime.enable itself; a leak here is expected and not a failure' };
      evidence(C.stealth, 'puppeteer.json', details);
      assertStealthResult(r, 'puppeteer');
      return { reason: `webdriver=${r.webdriver}, no automation globals; Runtime.enable leak: ${fired > 0 ? 'YES' : 'no'} (informational)`, details };
    } finally { await browser.disconnect().catch(() => undefined); }
  }, 120_000);

  accept(C.stealth, 'Selenium (chromedriver attach): webdriver/globals clean; leak recorded (informational)', async () => {
    if (!CHROMEDRIVER_PATH) throw new Skip('CHROMEDRIVER_PATH not set (Selenium needs a chromedriver binary; this suite never downloads one)');
    if (!existsSync(CHROMEDRIVER_PATH)) throw new Skip(`CHROMEDRIVER_PATH does not exist: ${CHROMEDRIVER_PATH}`);
    let sel: any, chrome: any;
    try {
      const a = 'selenium-webdriver', b = 'selenium-webdriver/chrome.js';
      sel = await import(/* @vite-ignore */ a); chrome = await import(/* @vite-ignore */ b);
    } catch { throw new Skip('selenium-webdriver is not installed (install it with `npm i --no-save selenium-webdriver`; it is deliberately not a dependency)'); }
    sel = sel.default ?? sel; chrome = chrome.default ?? chrome;
    const { st } = await getStealth();
    const options = new chrome.Options(); options.debuggerAddress(`127.0.0.1:${st.port}`);
    const driver = await new sel.Builder().forBrowser('chrome').setChromeOptions(options).setChromeService(new chrome.ServiceBuilder(CHROMEDRIVER_PATH)).build();
    try {
      const n = randomBytes(3).toString('hex');
      await driver.get(`${site.origin}/stealth?s=${n}`);
      const r = await driver.executeScript('return window.abxStealth()');
      await driver.get(`${site.origin}/leak?s=${n}`);
      await driver.wait(async () => (await driver.executeScript('return !!(window.__leak && window.__leak.done)')) === true, 15000);
      const fired = Number(await driver.executeScript('return window.__leak.fired'));
      const details = { client: 'selenium-webdriver', stealth: r, runtimeEnableLeak: fired > 0, fired, informational: 'chromedriver attach: leak result is informational' };
      evidence(C.stealth, 'selenium.json', details);
      assertStealthResult(r, 'selenium');
      return { reason: `webdriver=${(r as any).webdriver}, no automation globals; leak: ${fired > 0 ? 'YES' : 'no'} (informational)`, details };
    } finally { await driver.quit().catch(() => undefined); }
  }, 180_000);

  afterAll(async () => { if (stealthProfile) { await stack.stop(stealthProfile.id).catch(() => undefined); stealthProfile = undefined; } }, 60_000);
});

// ================================================================== 5. ISOLATION & PURGE
function walkFiles(root: string, out: string[] = []): string[] {
  let ents: import('node:fs').Dirent[] = [];
  try { ents = readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) { const p = join(root, e.name); if (e.isDirectory()) walkFiles(p, out); else out.push(p); }
  return out;
}
function filesContaining(root: string, marker: string): string[] {
  const needle = Buffer.from(marker); const hits: string[] = [];
  for (const f of walkFiles(root)) {
    try { if (statSync(f).size > 200 * 1024 * 1024) continue; if (readFileSync(f).includes(needle)) hits.push(f.slice(root.length)); } catch { /* locked/unreadable */ }
  }
  return hits;
}
async function purge(id: string) {
  for (let i = 0; i < 6; i++) {
    const r = await stack.api('DELETE', `/profiles/${id}?purge=1`);
    if (r.s === 200) return { via: 'purge=1', status: 200, attempts: i + 1 };
    if (r.s === 404 && i > 0) return { via: 'purge=1 (earlier attempt was applied)', status: 404, attempts: i + 1 };
    if (i === 2) { await stack.api('DELETE', `/profiles/${id}`); } // trash first, then purge, if direct purge is refused
    await sleep(1000);
  }
  throw new Fail('purge did not succeed');
}
const dataRoot = () => join(stack.dir, 'data');

describe('5 isolation & purge', () => {
  const marker = `abxmark${randomBytes(8).toString('hex')}`;
  let A = '', B = '';

  accept(C.isolation, 'profile B cannot see A cookie/localStorage; A keeps them across restart', async () => {
    A = await stack.newProfile('acc-iso-A', { seed: 51, os: fpOs });
    B = await stack.newProfile('acc-iso-B', { seed: 52, os: fpOs });
    const origin = site.origin;
    // --- A sets a server cookie, a JS cookie and localStorage
    let st = await stack.start(A);
    let pg = await openPage(st.wsEndpoint);
    await pg.goto(`${origin}/cookie?name=abx_iso&value=${marker}&x=1`);
    await pg.goto(`${origin}/probe?iso=a`, 'document.readyState === "complete"');
    await pg.eval(`document.cookie = "abx_iso_js=${marker}; max-age=86400; path=/"; localStorage.setItem("abx_iso", "${marker}"); true`);
    const aSees = await pg.eval<any>('({ cookie: document.cookie, ls: localStorage.getItem("abx_iso") })');
    await pg.close(); await stack.stop(A);
    must(aSees.cookie.includes(marker) && aSees.ls === marker, 'A could not set its own cookie/localStorage', aSees);
    // --- B (same origin!) must see nothing
    st = await stack.start(B);
    pg = await openPage(st.wsEndpoint);
    await pg.goto(`${origin}/whoami?b=1`);
    const bBody = await pg.eval<string>('document.body.innerText');
    await pg.goto(`${origin}/probe?iso=b`, 'document.readyState === "complete"');
    const bSees = await pg.eval<any>('({ cookie: document.cookie, ls: localStorage.getItem("abx_iso"), lsLen: localStorage.length })');
    await pg.close(); await stack.stop(B);
    const headerSeen = [...site.seen].reverse().find((s) => s.path === '/whoami')?.headers.cookie;
    // --- positive control: A restarted still has them (proves the isolation check is sensitive)
    st = await stack.start(A);
    pg = await openPage(st.wsEndpoint);
    await pg.goto(`${origin}/whoami?a=2`);
    const aAgain = await pg.eval<string>('document.body.innerText');
    await pg.goto(`${origin}/probe?iso=a2`, 'document.readyState === "complete"');
    const aLs = await pg.eval<string | null>('localStorage.getItem("abx_iso")');
    await pg.close(); await stack.stop(A);
    const details = { aSees, bSees, bCookieHeaderSeenByServer: headerSeen ?? null, bWhoami: bBody, aAfterRestart: { whoami: aAgain, localStorage: aLs } };
    evidence(C.isolation, 'isolation.json', details);
    must(!String(bBody).includes(marker) && !headerSeen && !bSees.cookie && bSees.ls === null, 'profile B can see profile A data', details);
    must(String(aAgain).includes(marker) && aLs === marker, 'positive control failed: A lost its own data across restart (cannot judge isolation)', details);
    return { reason: 'B (same origin) saw no cookie header, document.cookie or localStorage; A kept both across restart', details };
  }, 5 * 60_000);

  accept(C.isolation, 'purge A via API removes its user-data-dir (and every trace of its data) from disk', async () => {
    must(A && B, 'previous isolation test did not create the profiles');
    const aDir = join(dataRoot(), 'profiles-data', A), bDir = join(dataRoot(), 'profiles-data', B);
    const before = { aDirExists: existsSync(aDir), aFiles: walkFiles(aDir).length, markerBefore: filesContaining(dataRoot(), marker) };
    must(before.aDirExists, 'A data dir missing before purge (test cannot judge)', before);
    const how = await purge(A);
    await until('A dir removed', () => !existsSync(aDir), 15000, 250).catch(() => undefined);
    const run = join(dataRoot(), 'run', A), sealed = join(dataRoot(), 'vault', `${A}.abxv`);
    const after = {
      how, aDirExists: existsSync(aDir), runDirExists: existsSync(run), sealedExists: existsSync(sealed), bDirIntact: existsSync(bDir),
      apiGetA: (await stack.api('GET', `/profiles/${A}`)).s, markerAfter: filesContaining(dataRoot(), marker),
      leftoverEntries: existsSync(aDir) ? walkFiles(aDir).slice(0, 10) : [],
    };
    evidence(C.isolation, 'purge.json', { before, after });
    must(!after.aDirExists, `A user-data-dir still on disk (${after.leftoverEntries.length} files)`, { before, after });
    must(!after.runDirExists && !after.sealedExists, 'A run dir / vault sealed file remains', { before, after });
    must(after.apiGetA === 404, `A still resolvable through the API (${after.apiGetA})`, { before, after });
    must(after.bDirIntact, 'purging A damaged B', { before, after });
    must(after.markerAfter.length === 0, `A unique marker still found on disk: ${after.markerAfter.join(', ')}`, { before, after });
    return { reason: `A dir, run dir, sealed file and marker gone; B intact (marker had ${before.markerBefore.length} on-disk hit(s) before purge)`, details: { before, after } };
  }, 120_000);

  accept(C.isolation, 'vault-enabled profile: purge also removes the sealed .abxv file', async () => {
    const vs = await stack.api('GET', '/vault/status');
    if (vs.s !== 200) throw new Skip(`vault API not available (GET /vault/status -> ${vs.s})`);
    const V = await stack.newProfile('acc-iso-vault', { seed: 53, os: fpOs });
    const on = await stack.api('POST', `/profiles/${V}/vault`, { enabled: true });
    must(on.s === 200, `could not enable the vault for the profile (${on.s} ${JSON.stringify(on.j)})`);
    const st = await stack.start(V);
    const pg = await openPage(st.wsEndpoint);
    await pg.goto(`${site.origin}/probe?v=1`, 'document.readyState === "complete"');
    await pg.eval(`localStorage.setItem("abx_vault", "${marker}v"); true`);
    await pg.close(); await stack.stop(V);
    const sealed = join(dataRoot(), 'vault', `${V}.abxv`);
    await until('sealed file written', () => existsSync(sealed), 20000, 250).catch(() => undefined);
    const before = { sealedExists: existsSync(sealed), plainDirExists: existsSync(join(dataRoot(), 'profiles-data', V)), runDirExists: existsSync(join(dataRoot(), 'run', V)) };
    must(before.sealedExists, 'positive control failed: no sealed file after stop (vault not active)', before);
    const how = await purge(V);
    await until('sealed file removed', () => !existsSync(sealed), 15000, 250).catch(() => undefined); // forget() is async
    const after = { how, sealedExists: existsSync(sealed), plainDirExists: existsSync(join(dataRoot(), 'profiles-data', V)), runDirExists: existsSync(join(dataRoot(), 'run', V)), markerOnDisk: filesContaining(dataRoot(), `${marker}v`) };
    evidence(C.isolation, 'purge-vault.json', { before, after });
    must(!after.sealedExists && !after.plainDirExists && !after.runDirExists, 'sealed file / plain dir / run dir remain after purge', { before, after });
    must(after.markerOnDisk.length === 0, 'vault marker still found on disk after purge', { before, after });
    return { reason: 'sealed file existed after stop; after purge sealed file, plain dir and run dir are gone', details: { before, after } };
  }, 180_000);
});

// ================================================================== 6. SECURITY
function rawGet(headers: Record<string, string>, method = 'GET', path = '/v1/status'): Promise<{ s: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: API_PORT, path, method, headers, agent: false }, (res) => {
      let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ s: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject); req.setTimeout(10000, () => req.destroy(new Error('timeout'))); req.end();
  });
}

describe('6 security', () => {
  accept(C.security, 'API without key and with invalid key => 401', async () => {
    const none = await stack.api('GET', '/profiles', undefined, { key: null });
    const wrong = await stack.api('GET', '/profiles', undefined, { key: randomBytes(32).toString('hex') });
    const short = await stack.api('GET', '/profiles', undefined, { key: 'x' });
    const basic = await stack.api('GET', '/profiles', undefined, { key: null, headers: { authorization: `Basic ${Buffer.from(`u:${stack.key}`).toString('base64')}` } });
    const ok = await stack.api('GET', '/profiles');
    const details = { noKey: none.s, wrongKey: wrong.s, shortKey: short.s, basicScheme: basic.s, validKey: ok.s };
    must(none.s === 401 && wrong.s === 401 && short.s === 401 && basic.s === 401, 'unauthenticated request was not rejected with 401', details);
    must(ok.s === 200, 'valid key was rejected right after failed attempts (lockout DoS)', details);
    const body = JSON.stringify([none.j, wrong.j]);
    must(!body.includes(stack.key), 'response echoes the API key', details);
    return { reason: 'no key / wrong key / short key / Basic scheme => 401; valid key still works', details };
  });

  accept(C.security, 'Host header spoofing and Origin header => 403', async () => {
    const auth = { authorization: `Bearer ${stack.key}` };
    const cases: Record<string, { s: number; body: string }> = {
      'Host: evil.example.com': await rawGet({ ...auth, host: 'evil.example.com' }),
      'Host: 127.0.0.1.evil.com': await rawGet({ ...auth, host: `127.0.0.1.evil.com:${API_PORT}` }),
      'Host: attacker.test:50430': await rawGet({ ...auth, host: `attacker.test:${API_PORT}` }),
      'Origin: http://evil.example': await rawGet({ ...auth, origin: 'http://evil.example' }),
      'Origin: null': await rawGet({ ...auth, origin: 'null' }),
      'Origin: http://127.0.0.1 (same-host browser origin)': await rawGet({ ...auth, origin: `http://127.0.0.1:${API_PORT}` }),
      'OPTIONS preflight': await rawGet({ ...auth, 'access-control-request-method': 'POST' }, 'OPTIONS'),
      'Host spoof without key': await rawGet({ host: 'evil.example.com' }),
    };
    const details = Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, v.s]));
    const bad = Object.entries(cases).filter(([, v]) => v.s !== 403);
    must(!bad.length, `expected 403, got: ${bad.map(([k, v]) => `${k} -> ${v.s}`).join('; ')}`, details);
    return { reason: `${Object.keys(cases).length} spoofed Host/Origin/preflight requests all answered 403`, details };
  });

  accept(C.security, 'listener parser self-test (netstat -ano / ss -ltnp samples)', async () => {
    const win = [
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1020',
      '  TCP    127.0.0.1:50430        0.0.0.0:0              LISTENING       4321',
      '  TCP    [::]:445               [::]:0                 LISTENING       4',
      '  TCP    [::1]:50999            [::]:0                 LISTENING       4322',
      '  TCP    127.0.0.1:50430        127.0.0.1:60001        ESTABLISHED     4321',
      '  UDP    0.0.0.0:5353           *:*                                    1234',
    ].join('\r\n');
    const w = parseListeners(win, 'win32');
    const lin = [
      'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
      'LISTEN 0      511        127.0.0.1:50430      0.0.0.0:*     users:(("node",pid=77,fd=19))',
      'LISTEN 0      4096         0.0.0.0:22         0.0.0.0:*',
      'LISTEN 0      4096            [::]:22            [::]:*',
      'LISTEN 0      4096           [::1]:50999         [::]:*     users:(("chrome",pid=88,fd=9))',
      'LISTEN 0      4096               *:8080             *:*',
    ].join('\n');
    const l = parseListeners(lin, 'linux');
    const c = {
      winCount: w.length === 4, winLoop: w.filter((r) => isLoopbackHost(r.host)).length === 2, winWild: w.filter((r) => isWildcardHost(r.host)).length === 2, winPid: w.find((r) => r.port === 50430)?.pids[0] === 4321,
      linCount: l.length === 5, linLoop: l.filter((r) => isLoopbackHost(r.host)).length === 2, linWild: l.filter((r) => isWildcardHost(r.host)).length === 3, linPid: l.find((r) => r.port === 50430)?.pids[0] === 77,
    };
    must(Object.values(c).every(Boolean), `parser self-test failed: ${JSON.stringify(c)}`, c);
    return { reason: 'wildcard vs loopback classification and PID extraction verified on synthetic netstat/ss output', details: c };
  });

  accept(C.security, 'API, UI and every browser remote-debugging port listen on loopback only', async () => {
    const id = await stack.newProfile('acc-sec', { seed: 66, os: fpOs });
    const st = await stack.start(id);
    try {
      const pids = new Set(await stack.ownPids());
      const ls = await listListeners();
      const ours = ls.rows.filter((r) => pids.has(r.pids[0]!) || r.pids.some((p) => pids.has(p)));
      const named = { api: API_PORT, ui: UI_PORT, cdp: st.port };
      const verdicts: Record<string, { rows: string[]; loopbackOnly: boolean; found: boolean }> = {};
      for (const [k, port] of Object.entries(named)) {
        const rows = ls.rows.filter((r) => r.port === port);
        verdicts[k] = { rows: rows.map((r) => r.raw), found: rows.length > 0, loopbackOnly: rows.length > 0 && rows.every((r) => isLoopbackHost(r.host)) };
      }
      const exposed = ours.filter((r) => !isLoopbackHost(r.host));
      const details = { command: ls.command, ports: named, verdicts, ownPidCount: pids.size, ownListeners: ours.map((r) => r.raw), nonLoopbackOwnListeners: exposed.map((r) => r.raw), totalListenRowsParsed: ls.rows.length };
      evidence(C.security, 'listeners.json', details);
      evidence(C.security, 'netstat-relevant-lines.txt', [`# ${ls.command}`, ...new Set([...Object.values(verdicts).flatMap((v) => v.rows), ...ours.map((r) => r.raw)])].join('\n'));
      must(ls.rows.length > 0, `could not parse any LISTEN rows from \`${ls.command}\` (tool missing or unparsable)`, { raw: ls.raw.slice(0, 500) });
      for (const [k, v] of Object.entries(verdicts)) must(v.found, `${k} port ${named[k as keyof typeof named]} not found among LISTEN rows (cannot verify)`, details);
      for (const [k, v] of Object.entries(verdicts)) must(v.loopbackOnly, `${k} port ${named[k as keyof typeof named]} is NOT loopback-only: ${v.rows.join(' | ')}`, details);
      must(!exposed.length, `our processes listen on non-loopback addresses: ${exposed.map((r) => r.local).join(', ')}`, details);
      return { reason: `API:${API_PORT}, UI:${UI_PORT}, CDP:${st.port} and all ${ours.length} listeners owned by our ${pids.size} PIDs are on loopback`, details };
    } finally { await stack.stop(id); }
  }, 180_000);
});
