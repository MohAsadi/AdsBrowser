import { randomBytes } from 'node:crypto';
import type { CdpTransport } from '../automation/cdp.js';
import type { FingerprintCapabilities } from '../engine/capabilities.js';
import { evaluate, summarize, type Check, type Expected, type RawAudit } from './evaluate.js';
import { startDiagServer, type DiagServer } from './server.js';

export interface DiagnosticReport {
  id: string;
  profileId: string;
  at: number;
  ms: number;
  engine: string;
  engineKind: string;
  windowMode: 'natural' | 'emulated';
  verdict: 'pass' | 'warn' | 'fail';
  summary: { pass: number; warn: number; fail: number; info: number };
  checks: Check[];
  /** Compact facts the page reported (no secrets). */
  observed: { userAgent: string; platform: string; timezone: string; language: string; languages: string[]; screen: string; dpr: number; cores: number; memory?: number; webglRenderer?: string };
  /** What the profile was expected to show (UA/timezone/screen/...; no proxy credentials). */
  expected: { os: string; preset?: string; timezone?: string; languages?: string[]; screen: string; hasProxy: boolean; exitCountry?: string; exitIp?: string };
  notes: string[];
}

export interface DiagConn {
  createPage?(url?: string): Promise<CdpTransport & { close(closeTarget?: boolean): Promise<void> }>;
  close(): Promise<void>;
}

export interface RunDeps {
  connect(wsEndpoint: string): Promise<DiagConn>;
  startServer?: () => Promise<DiagServer>;
  now?: () => number;
}

export class DiagnosticsError extends Error {
  constructor(readonly code: 'no_tab' | 'page_failed' | 'timeout', message: string) { super(message); this.name = 'DiagnosticsError'; }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Opens the local audit page in a NEW tab of the running profile (Target.createTarget through the existing bridge), reads the observations with
 * Runtime.evaluate (the Runtime domain is never enabled), closes the tab, and judges them. Nothing leaves the machine.
 */
export async function runDiagnosis(deps: RunDeps, input: { profileId: string; wsEndpoint: string; expected: Expected; caps?: FingerprintCapabilities; engine: string; notes?: string[] }): Promise<DiagnosticReport> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const server = await (deps.startServer ?? startDiagServer)();
  let conn: DiagConn | undefined;
  let page: (CdpTransport & { close(closeTarget?: boolean): Promise<void> }) | undefined;
  try {
    conn = await deps.connect(input.wsEndpoint);
    if (!conn.createPage) throw new DiagnosticsError('no_tab', 'This browser connection cannot open a tab');
    page = await conn.createPage(server.pageUrl);
    const evalJs = async (expression: string, awaitPromise = false): Promise<any> => {
      const r = await page!.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
      if (r?.exceptionDetails) throw new DiagnosticsError('page_failed', String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'script error').slice(0, 200));
      return r?.result?.value;
    };
    // A freshly created tab can still be replaced (about:blank -> our page, emulation attach): wait for a COMPLETE document and retry once the context was swapped.
    let raw: RawAudit | undefined;
    for (let attempt = 0; attempt < 3 && !raw; attempt++) {
      let ready = false;
      for (let i = 0; i < 100 && !ready; i++) {
        try { ready = (await evalJs("typeof window.abxDiag === 'function' && document.readyState === 'complete'")) === true; } catch { ready = false; }
        if (!ready) await sleep(150);
      }
      if (!ready) throw new DiagnosticsError('timeout', 'The check page did not load in the profile browser');
      try { raw = (await evalJs('window.abxDiag(2500)', true)) as RawAudit | undefined; }
      catch (e) {
        const m = e instanceof Error ? e.message : '';
        if (attempt < 2 && /navigated or closed|context|destroyed/i.test(m)) { await sleep(300); continue; }
        throw e;
      }
    }
    if (!raw || typeof raw !== 'object' || typeof raw.ua !== 'string') throw new DiagnosticsError('page_failed', 'The check page returned no data');
    const checks = evaluate(raw, input.expected, input.caps);
    const sum = summarize(checks);
    const e = input.expected;
    return {
      id: randomBytes(8).toString('hex'), profileId: input.profileId, at: t0, ms: now() - t0, engine: input.engine, engineKind: input.caps?.kind ?? 'generic', windowMode: e.windowMode,
      verdict: sum.verdict, summary: { pass: sum.pass, warn: sum.warn, fail: sum.fail, info: sum.info }, checks,
      observed: { userAgent: raw.ua, platform: raw.platform, timezone: raw.tz, language: raw.language, languages: raw.languages, screen: `${raw.screen.width}x${raw.screen.height}`, dpr: raw.screen.dpr, cores: raw.hardwareConcurrency, ...(raw.deviceMemory !== undefined ? { memory: raw.deviceMemory } : {}), ...(raw.webgl?.available ? { webglRenderer: String(raw.webgl.renderer ?? raw.webgl.baseRenderer ?? '') } : {}) },
      expected: { os: e.os, ...(e.presetId ? { preset: e.presetId } : {}), ...(e.timezone ? { timezone: e.timezone.value } : {}), ...(e.languages ? { languages: e.languages } : {}), screen: `${e.screen.width}x${e.screen.height}`, hasProxy: e.hasProxy, ...(e.exit?.country ? { exitCountry: e.exit.country } : {}), ...(e.exit?.ip ? { exitIp: e.exit.ip } : {}) },
      notes: input.notes ?? [],
    };
  } finally {
    await page?.close(true).catch(() => undefined);
    await conn?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
