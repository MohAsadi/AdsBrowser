/** RPA-lite: JSON workflow runner over CDP. No CAPTCHA solving / SMS-code services (out of scope by design). */
import { mkdir, writeFile as fsWriteFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { waitForEvent, type CdpTransport } from './cdp.js';
import { defaultSleep, typeHuman, type Rng, type Sleep } from './human.js';
import { isSafeNavUrl } from './sync.js';
import { lintSteps, NAMED_KEYS } from './steps.js';

type Common = { id?: string; /** Per-step timeout in ms (leaf steps). */ timeoutMs?: number; continueOnError?: boolean };
export type WorkflowStep = Common & (
  | { type: 'navigate'; url: string }
  | { type: 'click'; selector: string }
  | { type: 'type'; selector: string; text: string; humanize?: boolean }
  | { type: 'wait'; ms?: number; selector?: string }
  | { type: 'scroll'; x?: number; y?: number; to?: 'top' | 'bottom' }
  | { type: 'evaluate'; expression: string; saveAs?: string }
  | { type: 'screenshot'; path: string; format?: 'png' | 'jpeg' }
  | { type: 'loop'; count: number | string; steps: WorkflowStep[]; indexVar?: string }
  | { type: 'if'; selector: string; then: WorkflowStep[]; else?: WorkflowStep[] }
  | { type: 'setVar'; name: string; value: string | number | boolean }
  | { type: 'pressKey'; key: string; selector?: string }
  | { type: 'selectOption'; selector: string; value: string; by?: 'value' | 'label' }
  | { type: 'hover'; selector: string }
  | { type: 'goBack' } | { type: 'goForward' } | { type: 'reload' }
  | { type: 'waitLoad' }
  | { type: 'waitUrl'; contains: string }
  | { type: 'openTab'; url?: string } | { type: 'switchTab'; index: number } | { type: 'closeTab' }
  | { type: 'extract'; selector: string; attr?: string; saveAs: string }
  | { type: 'randomDelay'; minMs: number; maxMs: number }
  | { type: 'elementScreenshot'; selector: string; path: string; format?: 'png' | 'jpeg' }
  | { type: 'setCookie'; name: string; value: string; url?: string; path?: string; secure?: boolean; httpOnly?: boolean; expiresInSec?: number }
  | { type: 'clearCookies' }
  | { type: 'fillAccount'; accountId: string; usernameSelector?: string; passwordSelector?: string; instant?: boolean; allowAnyOrigin?: boolean }
  | { type: 'typeTotp'; accountId: string; selector: string; instant?: boolean; allowAnyOrigin?: boolean }
);

/**
 * Credential access for fillAccount / typeTotp. Resolved by account id for the ONE profile the run belongs to; the secrets are typed
 * straight into the page and never enter vars, outputs, log messages or error messages (every message below is a fixed string).
 */
export interface WorkflowSecrets {
  account(accountId: string): { username: string; password: string; host?: string } | undefined;
  totp(accountId: string): { code: string; host?: string } | undefined;
  /** Called once a secret was typed (bookkeeping: lastUsed). */
  used?(accountId: string): void;
}

const SLD_LIKE = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac']);
/** Naive registrable domain (last two labels, three after a short co./com. style second level). Good enough to refuse look-alike redirects. */
function baseDomain(host: string): string {
  const l = host.split('.').filter(Boolean);
  if (l.length <= 2) return l.join('.');
  const last = l[l.length - 1]!, sld = l[l.length - 2]!;
  return (last.length === 2 && SLD_LIKE.has(sld) ? l.slice(-3) : l.slice(-2)).join('.');
}
/** True when the page host may receive credentials stored for `expected` (same registrable domain). */
export function hostsRelated(pageHost: string, expected: string): boolean {
  const a = pageHost.toLowerCase().replace(/\.$/, ''), b = expected.toLowerCase().replace(/\.$/, '');
  return !!a && !!b && (a === b || baseDomain(a) === baseDomain(b));
}

export interface Workflow { name?: string; vars?: Record<string, unknown>; steps: WorkflowStep[] }

export interface StepLog { ts: number; path: string; type: string; status: 'ok' | 'error' | 'skipped'; ms: number; message?: string }

export interface WorkflowResult {
  ok: boolean; aborted: boolean; error?: string; failedPath?: string;
  vars: Record<string, unknown>; logs: StepLog[]; durationMs: number;
  /** Variables written by extract/evaluate(saveAs) steps (the data a run produces). */
  outputs: string[];
}

/** Browser-level capability for the tab steps; page targets only. */
export interface TabHandle { page: CdpTransport; /** Close the tab itself. */ close(): Promise<void>; /** Release the session, leave the tab open. */ detach(): Promise<void> }
export interface TabHost { open(url: string): Promise<TabHandle> }

export interface WorkflowRunOptions {
  signal?: AbortSignal;
  vars?: Record<string, unknown>;
  rng?: Rng;
  sleep?: Sleep;
  now?: () => number;
  /** Default per-step timeout (default 30000). */
  stepTimeoutMs?: number;
  /** Poll interval for wait-for-selector (default 100). */
  pollMs?: number;
  /** Max wait for page load after navigate (default 15000; load timeout is not an error). */
  loadTimeoutMs?: number;
  onLog?: (l: StepLog) => void;
  writeFile?: (path: string, data: Buffer) => Promise<void>;
  /** Hard cap on total executed steps (loop guard, default 10000). */
  maxSteps?: number;
  /** Max screenshots per run (default 20). */
  maxScreenshots?: number;
  /** Max bytes of a single screenshot (default 10 MiB). */
  maxScreenshotBytes?: number;
  /** Needed by openTab/switchTab/closeTab. */
  tabs?: TabHost;
  /** Needed by fillAccount/typeTotp (platform accounts of the run's profile). */
  secrets?: WorkflowSecrets;
}

export class WorkflowError extends Error { constructor(msg: string) { super(msg); this.name = 'WorkflowError'; } }
export class WorkflowAbortedError extends WorkflowError { constructor() { super('Workflow aborted'); this.name = 'WorkflowAbortedError'; } }
export class WorkflowTimeoutError extends WorkflowError { constructor(readonly ms: number) { super(`Step timed out after ${ms}ms`); this.name = 'WorkflowTimeoutError'; } }

/** Structural validation of a (possibly untrusted JSON) workflow. Throws WorkflowError (first problem, with its step path). */
export function validateWorkflow(w: unknown): Workflow {
  if (!w || typeof w !== 'object') throw new WorkflowError('Workflow must be an object');
  const errs = lintSteps((w as Workflow).steps, { strictKeys: false, maxSteps: 1_000_000, maxDepth: 1000 });
  if (errs.length) throw new WorkflowError(`steps[${errs[0]!.path}]: ${errs[0]!.message}`);
  return w as Workflow;
}

export function renderTemplate(s: string, vars: Record<string, unknown>): string {
  return s.replace(/\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g, (_m, name: string) => {
    if (!Object.hasOwn(vars, name)) throw new WorkflowError(`Undefined variable {{${name}}}`);
    const v = vars[name];
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
}

/** Max resolved loop count; nested loops may not multiply past this. */
export const MAX_LOOP_COUNT = 1000;

/** Only http(s) (and about:blank) may be navigated to: never file:, chrome:, view-source:, data:, javascript:, ... */
export function assertSafeUrl(url: string): string {
  if (!isSafeNavUrl(url)) throw new WorkflowError('URL not allowed: only http(s) and about:blank');
  return url;
}

const yieldTurn = () => new Promise<void>((r) => setImmediate(r));

async function guarded<T>(ms: number, parent: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (parent?.aborted) throw new WorkflowAbortedError();
  const ac = new AbortController();
  let reason: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    const trip = (e: Error) => { reason ??= e; ac.abort(); reject(e); };
    timer = setTimeout(() => trip(new WorkflowTimeoutError(ms)), ms);
    onAbort = () => trip(new WorkflowAbortedError());
    parent?.addEventListener('abort', onAbort);
  });
  stop.catch(() => undefined);
  try {
    return await Promise.race([fn(ac.signal), stop]);
  } finally {
    clearTimeout(timer);
    if (onAbort) parent?.removeEventListener('abort', onAbort);
  }
}

/** Origin + path only: query strings and fragments often carry tokens. */
export function redactUrl(u: string): string {
  try {
    const x = new URL(u);
    if (x.protocol === 'about:') return u;
    return x.username || x.password ? `${x.origin}${x.pathname}` : (u.split(/[?#]/, 1)[0] ?? '');
  } catch { return '(url)'; }
}

const KEY_CODES: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
};
const MAX_TABS = 10;

class Runner {
  page: CdpTransport;
  tabs: Array<{ page: CdpTransport; handle?: TabHandle }>;
  outputs = new Set<string>();
  logs: StepLog[] = [];
  vars: Record<string, unknown>;
  executed = 0;
  screenshots = 0;
  private loopFactor = 1;
  private sleep: Sleep;
  private now: () => number;
  constructor(page: CdpTransport, readonly o: WorkflowRunOptions) {
    this.page = page;
    this.tabs = [{ page }];
    this.vars = { ...(o.vars ?? {}) };
    this.sleep = o.sleep ?? defaultSleep;
    this.now = o.now ?? Date.now;
  }

  log(path: string, type: string, status: StepLog['status'], t0: number, message?: string) {
    const l: StepLog = { ts: this.now(), path, type, status, ms: this.now() - t0, ...(message ? { message } : {}) };
    this.logs.push(l);
    this.o.onLog?.(l);
  }

  /** Count one unit of work toward maxSteps (steps AND loop iterations). */
  private tick() { if (++this.executed > (this.o.maxSteps ?? 10000)) throw new WorkflowError('maxSteps exceeded'); }

  private t(s: string) { return renderTemplate(s, this.vars); }

  async runSteps(steps: WorkflowStep[], prefix: string): Promise<void> {
    for (let i = 0; i < steps.length; i++) {
      if (this.o.signal?.aborted) throw new WorkflowAbortedError();
      const path = prefix ? `${prefix}.${i}` : String(i);
      const step = steps[i];
      const t0 = this.now();
      this.tick();
      if (this.executed % 16 === 0) await yieldTurn();
      if (this.o.signal?.aborted) throw new WorkflowAbortedError();
      try {
        const msg = await this.runStep(step, path);
        this.log(path, step.type, 'ok', t0, msg);
      } catch (e) {
        this.log(path, step.type, 'error', t0, (e as Error).message);
        if (step.continueOnError && !(e instanceof WorkflowAbortedError)) continue;
        (e as any).stepPath ??= path;
        throw e;
      }
    }
  }

  private async runStep(step: WorkflowStep, path: string): Promise<string | undefined> {
    if (step.type === 'loop') {
      const raw = typeof step.count === 'string' ? Number(this.t(step.count)) : step.count;
      if (!Number.isInteger(raw) || raw < 0) throw new WorkflowError(`loop count must be a non-negative integer, got ${String(step.count)}`);
      const iv = step.indexVar ?? 'i';
      if (raw > MAX_LOOP_COUNT || raw * this.loopFactor > MAX_LOOP_COUNT) throw new WorkflowError(`loop count too large (max ${MAX_LOOP_COUNT} including nested loops)`);
      const outer = this.loopFactor;
      this.loopFactor *= Math.max(raw, 1);
      try {
        for (let n = 0; n < raw; n++) {
          if (this.o.signal?.aborted) throw new WorkflowAbortedError();
          this.tick();
          await yieldTurn();
          this.vars[iv] = n;
          await this.runSteps(step.steps, path);
        }
      } finally { this.loopFactor = outer; }
      return `${raw} iterations`;
    }
    if (step.type === 'if') {
      const exists = await guarded(step.timeoutMs ?? this.o.stepTimeoutMs ?? 30000, this.o.signal, () => this.exists(this.t(step.selector)));
      const branch = exists ? step.then : (step.else ?? []);
      await this.runSteps(branch, path + (exists ? '.then' : '.else'));
      return exists ? 'then' : 'else';
    }
    return guarded(step.timeoutMs ?? this.o.stepTimeoutMs ?? 30000, this.o.signal, (signal) => this.leaf(step, signal));
  }

  private async eval(expression: string, awaitPromise = false): Promise<any> {
    const r = await this.page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (r?.exceptionDetails) throw new WorkflowError(`Script error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'unknown'}`);
    return r?.result?.value;
  }

  /** Like eval but returns undefined instead of throwing (the page may be mid-navigation). */
  private async evalSafe(expression: string): Promise<any> {
    try { return await this.eval(expression); } catch { return undefined; }
  }

  private async pollUntil(check: () => Promise<boolean>, signal: AbortSignal): Promise<void> {
    while (!(await check())) {
      if (signal.aborted) throw new WorkflowAbortedError();
      await (this.o.sleep ?? defaultSleep)(this.o.pollMs ?? 100);
      await yieldTurn();
    }
  }

  /**
   * After a history navigation: back/forward-cache restores never fire Page.loadEventFired, so settle on EITHER that event or
   * "address changed and readyState complete" (polled). Never an error on timeout. Everything is torn down when one wins.
   */
  private async settleAfterNav(page: CdpTransport, prev: unknown, signal: AbortSignal): Promise<void> {
    const timeout = this.o.loadTimeoutMs ?? 15000;
    const local = new AbortController();
    const onParent = () => local.abort();
    signal.addEventListener('abort', onParent, { once: true });
    const loaded = waitForEvent(page, 'Page.loadEventFired', { timeoutMs: timeout, signal: local.signal }).then(() => true, () => false);
    const polled = (async () => {
      const end = this.now() + timeout;
      while (!local.signal.aborted && this.now() < end) {
        const href = await this.evalSafe('location.href');
        if (href !== undefined && href !== prev && (await this.evalSafe('document.readyState')) === 'complete') return true;
        await (this.o.sleep ?? defaultSleep)(this.o.pollMs ?? 100);
        await yieldTurn();
      }
      return false;
    })();
    try { await Promise.race([loaded, polled]); }
    finally { local.abort(); signal.removeEventListener('abort', onParent); await polled.catch(() => undefined); }
  }

  private takeShot() {
    if (++this.screenshots > (this.o.maxScreenshots ?? 20)) throw new WorkflowError(`too many screenshots (max ${this.o.maxScreenshots ?? 20} per run)`);
  }

  private async saveShot(path: string, r: any) {
    const b64 = String(r?.data ?? '');
    const limit = this.o.maxScreenshotBytes ?? 10 * 1024 * 1024;
    if (b64.length > Math.ceil(limit / 3) * 4) throw new WorkflowError('screenshot too large');
    const data = Buffer.from(b64, 'base64');
    const write = this.o.writeFile ?? (async (p, d) => { await mkdir(dirname(p), { recursive: true }); await fsWriteFile(p, d); });
    await write(path, data);
  }

  private exists(selector: string): Promise<boolean> {
    return this.eval(`!!document.querySelector(${JSON.stringify(selector)})`).then(Boolean);
  }

  private async leaf(step: Exclude<WorkflowStep, { type: 'loop' | 'if' }>, signal: AbortSignal): Promise<string | undefined> {
    const page = this.page;
    switch (step.type) {
      case 'navigate': {
        const url = assertSafeUrl(this.t(step.url));
        await page.send('Page.enable');
        const loaded = waitForEvent(page, 'Page.loadEventFired', { timeoutMs: this.o.loadTimeoutMs ?? 15000, signal }).catch(() => undefined);
        const r = await page.send('Page.navigate', { url });
        if (r?.errorText) throw new WorkflowError(`Navigation failed: ${r.errorText}`);
        await loaded;
        return redactUrl(url);
      }
      case 'click': {
        const sel = this.t(step.selector);
        const pt = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        if (!pt) throw new WorkflowError(`Element not found: ${sel}`);
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
        return sel;
      }
      case 'type': {
        const sel = this.t(step.selector), text = this.t(step.text);
        const ok = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.focus(); return true; })()`);
        if (!ok) throw new WorkflowError(`Element not found: ${sel}`);
        if (step.humanize) await typeHuman(page, text, { rng: this.o.rng, sleep: this.o.sleep, signal });
        else await page.send('Input.insertText', { text });
        return sel;
      }
      case 'wait': {
        if (step.selector !== undefined) {
          const sel = this.t(step.selector);
          while (!(await this.exists(sel))) {
            if (signal.aborted) throw new WorkflowAbortedError();
            await (this.o.sleep ?? defaultSleep)(this.o.pollMs ?? 100);
            await yieldTurn();
          }
          return sel;
        }
        await (this.o.sleep ?? defaultSleep)(step.ms ?? 0);
        return `${step.ms ?? 0}ms`;
      }
      case 'scroll': {
        const expr = step.to === 'bottom' ? 'window.scrollTo(0, document.documentElement.scrollHeight)'
          : step.to === 'top' ? 'window.scrollTo(0, 0)'
          : `window.scrollBy(${Number(step.x) || 0}, ${Number(step.y) || 0})`;
        await this.eval(expr);
        return;
      }
      case 'evaluate': {
        const v = await this.eval(this.t(step.expression), true);
        if (step.saveAs) { this.vars[step.saveAs] = v; this.outputs.add(step.saveAs); }
        return;
      }
      case 'screenshot': {
        const path = this.t(step.path);
        this.takeShot();
        const r = await page.send('Page.captureScreenshot', { format: step.format ?? 'png' });
        await this.saveShot(path, r);
        return path;
      }
      case 'elementScreenshot': {
        const path = this.t(step.path), sel = this.t(step.selector);
        this.takeShot();
        const box = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; })()`);
        if (!box) throw new WorkflowError(`Element not found: ${sel}`);
        if (!(box.width > 0 && box.height > 0)) throw new WorkflowError('Element has no size');
        const clip = { x: Math.max(0, box.x), y: Math.max(0, box.y), width: Math.min(8000, box.width), height: Math.min(8000, box.height), scale: 1 };
        const r = await page.send('Page.captureScreenshot', { format: step.format ?? 'png', clip, captureBeyondViewport: true });
        await this.saveShot(path, r);
        return path;
      }
      case 'pressKey': {
        const key = step.key;
        if (!(NAMED_KEYS as readonly string[]).includes(key) && !/^[A-Za-z0-9]$/.test(key)) throw new WorkflowError('Unsupported key');
        if (step.selector !== undefined && step.selector !== '') {
          const sel = this.t(step.selector);
          const ok = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.focus(); return true; })()`);
          if (!ok) throw new WorkflowError(`Element not found: ${sel}`);
        }
        const vk = KEY_CODES[key] ?? key.toUpperCase().charCodeAt(0);
        const text = key === 'Enter' ? '\r' : key === 'Space' ? ' ' : key.length === 1 ? key : undefined;
        const base = { key: key === 'Space' ? ' ' : key, code: key.length === 1 ? (/[0-9]/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`) : key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
        await page.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
        return key;
      }
      case 'selectOption': {
        const sel = this.t(step.selector), val = this.t(step.value);
        const r = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return 'notfound'; if (e.tagName !== 'SELECT') return 'notselect'; const v = ${JSON.stringify(val)}; const byLabel = ${step.by === 'label'}; const o = Array.from(e.options).find((x) => byLabel ? (x.label === v || x.text.trim() === v) : x.value === v); if (!o) return 'nooption'; e.value = o.value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`);
        if (r === 'notfound') throw new WorkflowError(`Element not found: ${sel}`);
        if (r === 'notselect') throw new WorkflowError('Element is not a <select>');
        if (r === 'nooption') throw new WorkflowError('No such option');
        return sel;
      }
      case 'hover': {
        const sel = this.t(step.selector);
        const pt = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
        if (!pt) throw new WorkflowError(`Element not found: ${sel}`);
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
        return sel;
      }
      case 'goBack': case 'goForward': {
        await page.send('Page.enable');
        const h = await page.send('Page.getNavigationHistory');
        const to = (h?.currentIndex ?? 0) + (step.type === 'goBack' ? -1 : 1);
        const entry = h?.entries?.[to];
        if (!entry) throw new WorkflowError(step.type === 'goBack' ? 'No page to go back to' : 'No page to go forward to');
        const prev = await this.evalSafe('location.href');
        const done = this.settleAfterNav(page, prev, signal);
        await page.send('Page.navigateToHistoryEntry', { entryId: entry.id });
        await done;
        return;
      }
      case 'reload': {
        await page.send('Page.enable');
        const loaded = waitForEvent(page, 'Page.loadEventFired', { timeoutMs: this.o.loadTimeoutMs ?? 15000, signal }).catch(() => undefined);
        await page.send('Page.reload', {});
        await loaded;
        return;
      }
      case 'waitLoad': {
        await this.pollUntil(async () => (await this.evalSafe('document.readyState')) === 'complete', signal);
        return;
      }
      case 'waitUrl': {
        const part = this.t(step.contains);
        await this.pollUntil(async () => { const u = await this.evalSafe('location.href'); return typeof u === 'string' && u.includes(part); }, signal);
        return;
      }
      case 'openTab': {
        if (!this.o.tabs) throw new WorkflowError('Tabs are not available in this run');
        if (this.tabs.length >= MAX_TABS) throw new WorkflowError(`too many tabs (max ${MAX_TABS})`);
        const url = assertSafeUrl(step.url === undefined || step.url === '' ? 'about:blank' : this.t(step.url));
        const h = await this.o.tabs.open(url);
        this.tabs.push({ page: h.page, handle: h });
        this.page = h.page;
        await h.page.send('Page.enable');
        return `tab ${this.tabs.length - 1}`;
      }
      case 'switchTab': {
        const t = this.tabs[step.index];
        if (!t) throw new WorkflowError(`No tab ${step.index} (this run has ${this.tabs.length})`);
        this.page = t.page;
        await t.page.send('Page.bringToFront').catch(() => undefined);
        return `tab ${step.index}`;
      }
      case 'closeTab': {
        const i = this.tabs.findIndex((x) => x.page === this.page);
        const cur = this.tabs[i];
        if (!cur?.handle) throw new WorkflowError('Only tabs opened by this run can be closed');
        await cur.handle.close().catch(() => undefined);
        this.tabs.splice(i, 1);
        this.page = this.tabs[Math.max(0, i - 1)]!.page;
        await this.page.send('Page.bringToFront').catch(() => undefined);
        return `tab ${Math.max(0, i - 1)}`;
      }
      case 'extract': {
        const sel = this.t(step.selector);
        const attr = step.attr ?? '';
        const v = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const a = ${JSON.stringify(attr)}; const v = a === '' ? (e.innerText ?? e.textContent) : a === 'value' ? e.value : e.getAttribute(a); return v == null ? '' : String(v).slice(0, 10000); })()`);
        if (v === null || v === undefined) throw new WorkflowError(`Element not found: ${sel}`);
        this.vars[step.saveAs] = typeof v === 'string' ? v.trim() : v;
        this.outputs.add(step.saveAs);
        return `saved ${step.saveAs}`;
      }
      case 'randomDelay': {
        const rng = this.o.rng ?? Math.random;
        const n = Math.round(step.minMs + rng() * (step.maxMs - step.minMs));
        await (this.o.sleep ?? defaultSleep)(n);
        return `${n}ms`;
      }
      case 'setCookie': {
        const href = step.url !== undefined && step.url !== '' ? this.t(step.url) : String(await this.eval('location.href'));
        assertSafeUrl(href);
        if (href === 'about:blank') throw new WorkflowError('Cookies need an http(s) page');
        const params: Record<string, unknown> = { name: step.name, value: this.t(step.value), url: href, path: step.path || '/' };
        if (step.secure !== undefined) params.secure = step.secure;
        if (step.httpOnly !== undefined) params.httpOnly = step.httpOnly;
        if (step.expiresInSec !== undefined) params.expires = Math.floor(this.now() / 1000) + step.expiresInSec;
        const r = await page.send('Network.setCookie', params);
        if (r?.success === false) throw new WorkflowError('The browser rejected the cookie');
        return `set ${step.name}`;
      }
      case 'clearCookies': {
        const href = String(await this.eval('location.href'));
        if (!/^https?:\/\//i.test(href)) throw new WorkflowError('Cookies need an http(s) page');
        const r = await page.send('Network.getCookies', { urls: [href] });
        const list: Array<{ name: string; domain?: string; path?: string }> = Array.isArray(r?.cookies) ? r.cookies : [];
        for (const c of list) await page.send('Network.deleteCookies', { name: c.name, ...(c.domain ? { domain: c.domain } : { url: href }), ...(c.path ? { path: c.path } : {}) });
        return `${list.length} cookie(s)`;
      }
      case 'fillAccount': case 'typeTotp': {
        // Fixed error strings only: nothing derived from the account (username, password, code) may reach a message.
        const sec = this.o.secrets;
        if (!sec) throw new WorkflowError('Platform accounts are not available in this run');
        const acc = step.type === 'fillAccount' ? sec.account(step.accountId) : undefined;
        const tp = step.type === 'typeTotp' ? sec.totp(step.accountId) : undefined;
        if (step.type === 'fillAccount' ? !acc : !tp) throw new WorkflowError(step.type === 'typeTotp' && sec.account(step.accountId) ? 'This account has no authenticator secret' : 'Account not found');
        const host = (acc ?? tp)!.host;
        if (host && step.allowAnyOrigin !== true) {
          const here = await this.eval('location.hostname');
          if (typeof here !== 'string' || !hostsRelated(here, host)) throw new WorkflowError('The page does not belong to the account login URL (set allowAnyOrigin to override)');
        }
        const typeInto = async (selector: string, text: string) => {
          const ok = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false; e.scrollIntoView({block:'center'}); e.focus(); if (e.select) e.select(); return true; })()`);
          if (!ok) throw new WorkflowError(`Element not found: ${selector}`);
          // select() makes the first inserted character replace any existing value
          if (!step.instant) await typeHuman(page, text, { rng: this.o.rng, sleep: this.o.sleep, signal });
          else await page.send('Input.insertText', { text });
        };
        if (step.type === 'typeTotp') {
          await typeInto(this.t(step.selector), tp!.code);
          sec.used?.(step.accountId);
          return 'authenticator code typed';
        }
        const what: string[] = [];
        if (step.usernameSelector) { await typeInto(this.t(step.usernameSelector), acc!.username); what.push('username'); }
        if (step.passwordSelector) {
          if (!acc!.password) throw new WorkflowError('This account has no password');
          await typeInto(this.t(step.passwordSelector), acc!.password); what.push('password');
        }
        sec.used?.(step.accountId);
        return what.length ? `${what.join(' + ')} typed` : 'nothing to fill';
      }
      case 'setVar':
        this.vars[step.name] = typeof step.value === 'string' ? this.t(step.value) : step.value;
        return;
    }
  }
}

export async function runWorkflow(page: CdpTransport, workflow: Workflow, opts: WorkflowRunOptions = {}): Promise<WorkflowResult> {
  validateWorkflow(workflow);
  const now = opts.now ?? Date.now;
  const t0 = now();
  const r = new Runner(page, { ...opts, vars: { ...(workflow.vars ?? {}), ...(opts.vars ?? {}) } });
  let error: string | undefined, failedPath: string | undefined, aborted = false;
  try { await r.runSteps(workflow.steps, ''); }
  catch (e) {
    aborted = e instanceof WorkflowAbortedError;
    error = (e as Error).message;
    failedPath = (e as any).stepPath;
  } finally {
    // tabs the workflow opened and left open stay open in the browser, but our sessions are released
    for (const t of r.tabs) if (t.handle) await t.handle.detach().catch(() => undefined);
  }
  return { ok: !error, aborted, ...(error ? { error } : {}), ...(failedPath ? { failedPath } : {}), vars: r.vars, logs: r.logs, durationMs: now() - t0, outputs: [...r.outputs] };
}

// ---- Scheduler ----

export type Schedule =
  | { kind: 'once'; at: number }
  | { kind: 'interval'; everyMs: number; startAt?: number }
  | { kind: 'daily'; at: string /* HH:MM */ };

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Next fire time strictly after `from` (for once: its `at`, undefined once passed). */
export function nextRun(s: Schedule, from: number, o: { utc?: boolean } = {}): number | undefined {
  if (s.kind === 'once') return s.at > from ? s.at : undefined;
  if (s.kind === 'interval') {
    if (!(s.everyMs > 0)) throw new RangeError('everyMs must be > 0');
    return s.startAt !== undefined && s.startAt > from ? s.startAt : from + s.everyMs;
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.at);
  if (!m || +m[1] > 23 || +m[2] > 59) throw new RangeError(`daily "at" must be HH:MM, got ${s.at}`);
  const d = new Date(from);
  if (o.utc) d.setUTCHours(+m[1], +m[2], 0, 0); else d.setHours(+m[1], +m[2], 0, 0);
  if (d.getTime() <= from) { if (o.utc) d.setUTCDate(d.getUTCDate() + 1); else d.setDate(d.getDate() + 1); }
  return d.getTime();
}

export interface ScheduledJob { id: string; schedule: Schedule; task: (ctx: { signal: AbortSignal }) => Promise<unknown> }
export interface RunRecord { jobId: string; startedAt: number; finishedAt: number; ok: boolean; error?: string }

export interface SchedulerOptions {
  clock?: Clock;
  /** Evaluate daily times in UTC instead of local time. */
  utc?: boolean;
  onRun?: (r: RunRecord) => void;
}

const MAX_TIMER = 2_147_483_647;

export class Scheduler {
  private clock: Clock;
  private jobs = new Map<string, { job: ScheduledJob; handle?: unknown; next?: number; running: boolean; ac?: AbortController }>();
  readonly history: RunRecord[] = [];
  private inflight = new Set<Promise<void>>();

  constructor(private readonly o: SchedulerOptions = {}) { this.clock = o.clock ?? realClock; }

  add(job: ScheduledJob): void {
    if (this.jobs.has(job.id)) throw new Error(`Job already exists: ${job.id}`);
    const now = this.clock.now();
    let next = job.schedule.kind === 'once' ? job.schedule.at : nextRun(job.schedule, now, { utc: this.o.utc });
    if (job.schedule.kind === 'once' && next! < now) next = now; // overdue: run immediately
    const e = { job, next, running: false };
    this.jobs.set(job.id, e);
    this.arm(job.id);
  }

  remove(id: string): boolean {
    const e = this.jobs.get(id);
    if (!e) return false;
    if (e.handle !== undefined) this.clock.clearTimeout(e.handle);
    e.ac?.abort();
    return this.jobs.delete(id);
  }

  list(): Array<{ id: string; schedule: Schedule; nextRunAt?: number; running: boolean }> {
    return [...this.jobs.values()].map((e) => ({ id: e.job.id, schedule: e.job.schedule, nextRunAt: e.next, running: e.running }));
  }

  stop(): void { for (const id of [...this.jobs.keys()]) this.remove(id); }

  /** Resolves when currently running jobs finish. */
  async idle(): Promise<void> { while (this.inflight.size) await Promise.all([...this.inflight]); }

  async runNow(id: string): Promise<RunRecord | undefined> {
    const e = this.jobs.get(id);
    if (!e || e.running) return undefined;
    return this.execute(e);
  }

  private arm(id: string) {
    const e = this.jobs.get(id);
    if (!e || e.next === undefined) return;
    const delay = Math.max(0, e.next - this.clock.now());
    e.handle = this.clock.setTimeout(() => {
      e.handle = undefined;
      if (!this.jobs.has(id)) return;
      if (this.clock.now() < e.next! && delay >= MAX_TIMER) return this.arm(id); // long wait: re-arm
      this.fire(e);
    }, Math.min(delay, MAX_TIMER));
  }

  private fire(e: NonNullable<ReturnType<Scheduler['jobs']['get']>>) {
    const id = e.job.id;
    const now = this.clock.now();
    // schedule the next run first so a slow/failed task never stops the schedule
    if (e.job.schedule.kind === 'once') { e.next = undefined; }
    else if (e.job.schedule.kind === 'interval') { e.next = Math.max(now + 1, (e.next ?? now) + e.job.schedule.everyMs); if (e.next <= now) e.next = now + e.job.schedule.everyMs; }
    else e.next = nextRun(e.job.schedule, now, { utc: this.o.utc });
    if (e.running) { this.arm(id); return; } // skip overlapping run
    void this.execute(e);
    if (e.job.schedule.kind === 'once') this.jobs.delete(id); else this.arm(id);
  }

  private execute(e: { job: ScheduledJob; running: boolean; ac?: AbortController }): Promise<RunRecord> {
    e.running = true;
    e.ac = new AbortController();
    const startedAt = this.clock.now();
    const p = (async () => {
      let rec: RunRecord;
      try { await e.job.task({ signal: e.ac!.signal }); rec = { jobId: e.job.id, startedAt, finishedAt: this.clock.now(), ok: true }; }
      catch (err) { rec = { jobId: e.job.id, startedAt, finishedAt: this.clock.now(), ok: false, error: (err as Error).message }; }
      e.running = false;
      this.history.push(rec);
      if (this.history.length > 200) this.history.shift();
      try { this.o.onRun?.(rec); } catch { /* ignore */ }
      return rec;
    })();
    const tracker = p.then(() => undefined);
    this.inflight.add(tracker);
    void tracker.finally(() => this.inflight.delete(tracker));
    return p;
  }
}
