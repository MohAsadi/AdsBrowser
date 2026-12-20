import { describe, expect, it } from 'vitest';
import { seededRng } from '../src/automation/human.js';
import { personaFromSeed } from '../src/automation/humanize/index.js';
import { detectBlock } from '../src/automation/taskprompt/detect.js';
import { runTaskPlan, TaskExecError, type ExecEnv } from '../src/automation/taskprompt/exec.js';
import { parseTaskOrThrow } from '../src/automation/taskprompt/parse.js';
import { WorldPage } from './sync-fake.js';

/** Fake page: models the probe scripts the executor uses (isolated world) and records every call. */
class Page extends WorldPage {
  t = 0; href = 'about:blank'; snap: any = null; items: any[] = []; refused = false; vp = { w: 1280, h: 720, sy: 0, sh: 2400 };
  onNavigate?: (url: string) => void; blockedUrls = new Set<string>();
  async send(method: string, params: any = {}): Promise<any> {
    if (method === 'Page.navigate') { this.sent.push({ method, params }); this.href = params.url; this.onNavigate?.(params.url); setTimeout(() => this.emit('Page.loadEventFired', {}), 0); return {}; }
    if (method === 'Runtime.evaluate' && typeof params.contextId === 'number' && params.contextId === this.validCtx) {
      this.sent.push({ method, params });
      const e: string = params.expression;
      if (e.includes('innerWidth, h: innerHeight')) return { result: { value: this.vp } };
      if (e.includes('const mode =')) return { result: { value: { items: this.items, vw: 1280, vh: 720, ...(this.refused ? { refused: 'captcha' } : {}) } } };
      if (e.includes('captchaEl')) return { result: { value: this.snap ?? { url: this.href, title: 'ok', text: 'hello world', frames: [], captchaEl: false } } };
      if (e.includes('document.readyState })')) return { result: { value: { href: this.href, ready: 'complete' } } };
      if (e.includes('createTreeWalker')) return { result: { value: 800 } };
      if (e.includes('activeElement')) return { result: { value: { tag: 'INPUT', editable: true } } };
      return { result: { value: undefined } };
    }
    return super.send(method, params);
  }
  input() { return this.sent.filter((s) => s.method.startsWith('Input.')); }
}
function env(page: Page, o: Partial<ExecEnv> = {}): ExecEnv {
  return { rng: seededRng(3), now: () => page.t, sleep: async (ms) => { page.t += ms; await new Promise((r) => setImmediate(r)); }, persona: personaFromSeed('x', { typoRate: 0 }), allowLocal: false, onBlocked: async () => { throw new Error('unexpected block'); }, ...o };
}
const box = (x: number, y: number) => ({ x, y, width: 140, height: 24, href: 'https://example.com/a' + x, text: 'link' });

describe('executor: a search plan', () => {
  it('rate-limits, navigates, clicks into the box, types with key events, presses Enter, never logs the typed text', async () => {
    const page = new Page(); page.items = [box(500, 300)];
    const logs: string[] = []; const acquired: string[] = [];
    const plan = parseTaskOrThrow('search "best running shoes" on google');
    await runTaskPlan(page, plan.steps, env(page, { rateLimit: { acquire: async (e) => { acquired.push(e); } }, onLog: (l) => logs.push(`${l.type}:${l.message}`) }));
    expect(acquired).toEqual(['google']);
    expect(page.calls('Page.navigate').map((c) => c.params.url)).toEqual(['https://www.google.com/']);
    const keys = page.input().filter((s) => s.params.type === 'keyDown');
    expect(keys.length).toBe('best running shoes'.length + 1); // + Enter
    expect(keys.at(-1)!.params.key).toBe('Enter');
    expect(page.input().filter((s) => s.params.type === 'mouseMoved').length).toBeGreaterThan(8);
    expect(page.input().some((s) => s.params.type === 'mousePressed')).toBe(true);
    expect(logs.join('\n')).not.toMatch(/running shoes/);
    expect(logs.some((l) => l.includes('type (18 characters)'))).toBe(true);
  });
  it('never enables observable CDP domains (Runtime/Console/Debugger/Log/DOM/Accessibility)', async () => {
    const page = new Page(); page.items = [box(500, 300)];
    await runTaskPlan(page, parseTaskOrThrow('search "a" on bing, scroll down, read, click a random link').steps, env(page));
    for (const d of ['Runtime', 'Console', 'Debugger', 'Log', 'DOM', 'Accessibility', 'Network']) expect(page.calls(d + '.enable'), d).toHaveLength(0);
    expect(page.calls('Page.addScriptToEvaluateOnNewDocument')).toHaveLength(0);
    expect(page.calls('Runtime.evaluate').every((c) => typeof c.params.contextId === 'number')).toBe(true); // isolated world only
  });
});

describe('executor: CAPTCHA / consent / block pages', () => {
  it('stops all input while blocked and continues only after onBlocked resolves', async () => {
    const page = new Page(); page.items = [box(500, 300)];
    page.onNavigate = (u) => { if (u.includes('google')) page.snap = { url: 'https://www.google.com/sorry/index?continue=x', title: 'Sorry', text: 'Our systems have detected unusual traffic', frames: [], captchaEl: false }; };
    const blocked: any[] = []; let inputAtBlock = -1;
    const e = env(page, { onBlocked: async (info) => { blocked.push(info); inputAtBlock = page.input().length; await new Promise((r) => setTimeout(r, 20)); page.snap = null; } });
    await runTaskPlan(page, parseTaskOrThrow('search "x" on google').steps, e);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ kind: 'captcha', url: 'https://www.google.com/sorry/index' });
    expect(inputAtBlock).toBe(0);                               // nothing was typed or clicked before the human resolved it
    expect(page.input().length).toBeGreaterThan(0);              // and the plan continued afterwards
  });
  it('refuses to interact with a CAPTCHA element (never clicks it)', async () => {
    const page = new Page(); page.refused = true;
    await expect(runTaskPlan(page, [{ type: 'click', selector: '#recaptcha-anchor' }], env(page))).rejects.toMatchObject({ code: 'captcha_refused' });
    expect(page.input().some((s) => s.params.type === 'mousePressed')).toBe(false);
  });
  it('detectBlock heuristics', () => {
    const s = (o: any) => ({ url: 'https://x.com/', title: '', text: '', frames: [], captchaEl: false, ...o });
    expect(detectBlock(s({ url: 'https://www.google.com/sorry/index' }))?.kind).toBe('captcha');
    expect(detectBlock(s({ text: 'About this page. Our systems have detected unusual traffic from your computer network' }))?.kind).toBe('captcha');
    expect(detectBlock(s({ frames: ['https://www.google.com/recaptcha/api2/anchor?k=1'] }))?.kind).toBe('captcha');
    expect(detectBlock(s({ frames: ['https://hcaptcha.com/x'] }))?.kind).toBe('captcha');
    expect(detectBlock(s({ captchaEl: true }))?.kind).toBe('captcha');
    expect(detectBlock(s({ title: 'Just a moment...', text: 'Checking if the site connection is secure' }))?.kind).toBe('captcha');
    expect(detectBlock(s({ url: 'https://consent.google.com/m?continue=x' }))?.kind).toBe('consent');
    expect(detectBlock(s({ text: 'Before you continue to Google' }))?.kind).toBe('consent');
    expect(detectBlock(s({ title: 'Access Denied', text: 'You do not have permission. Access denied.' }))?.kind).toBe('blocked');
    expect(detectBlock(s({ title: 'Shoes - Store', text: 'Great running shoes. Buy now. '.repeat(100) }))).toBeUndefined();
    expect(detectBlock(s({ url: 'about:blank' }))).toBeUndefined();
  });
});

describe('executor: clicks and refusals', () => {
  it('random internal link: picks one of the candidates, clicks inside its box, waits for the page change', async () => {
    const page = new Page(); page.items = [box(100, 200), box(400, 300), box(700, 400)];
    await runTaskPlan(page, [{ type: 'click', selector: 'abx:random-internal' }], env(page));
    const pr = page.input().find((s) => s.params.type === 'mousePressed')!.params;
    expect(page.items.some((b) => pr.x > b.x && pr.x < b.x + b.width && pr.y > b.y && pr.y < b.y + b.height)).toBe(true);
    expect(pr.x === Math.round(page.items.find((b) => pr.x > b.x && pr.x < b.x + b.width)!.x + 70) && pr.y === 212).toBe(false); // not the exact centre
  });
  it('the Nth result: error when the page has fewer; text link: errors when none', async () => {
    const page = new Page(); page.items = [box(100, 200)];
    await expect(runTaskPlan(page, [{ type: 'click', selector: 'abx:result=3' }], env(page))).rejects.toMatchObject({ code: 'not_found' });
    const p2 = new Page(); // no items at all: waits, then fails
    await expect(runTaskPlan(p2, [{ type: 'click', selector: 'abx:link-text=Nope' }], env(p2))).rejects.toBeInstanceOf(TaskExecError);
  });
  it('refuses private targets unless allowLocal; refuses unknown step types', async () => {
    const page = new Page();
    await expect(runTaskPlan(page, [{ type: 'navigate', url: 'http://127.0.0.1:9/' }], env(page))).rejects.toMatchObject({ code: 'url_refused' });
    await runTaskPlan(page, [{ type: 'navigate', url: 'http://127.0.0.1:9/' }], env(page, { allowLocal: true }));
    await expect(runTaskPlan(page, [{ type: 'evaluate', expression: '1' } as any], env(page))).rejects.toMatchObject({ code: 'unsupported' });
  });
  it('loops repeat the body; progress counts expanded steps; the abort check stops it', async () => {
    const page = new Page(); const seen: number[] = []; let n = 0;
    await runTaskPlan(page, [{ type: 'loop', count: 3, steps: [{ type: 'wait', ms: 10 }, { type: 'wait', ms: 10 }] }], env(page, { onStep: (p) => seen.push(p.total) }));
    expect(seen).toEqual([6, 6, 6, 6, 6, 6]);
    await expect(runTaskPlan(page, [{ type: 'loop', count: 50, steps: [{ type: 'wait', ms: 10 }] }], env(page, { check: async () => { if (++n > 5) throw new Error('aborted'); } }))).rejects.toThrow('aborted');
  });
  it('guard failures (browser gone) stop the plan before the next step', async () => {
    const page = new Page(); let calls = 0;
    await expect(runTaskPlan(page, [{ type: 'wait', ms: 5 }, { type: 'wait', ms: 5 }], env(page, { guard: () => { if (++calls > 1) throw new TaskExecError('gone', 'profile_lost'); } }))).rejects.toMatchObject({ code: 'profile_lost' });
  });
});
