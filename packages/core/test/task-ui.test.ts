import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { jsDir, publicDir, readUi, uiJsFiles } from './ui-support.js';

const mods = uiJsFiles().filter((f) => f.startsWith('js/features/taskrunner/'));
const CATALOGS = ['en', 'es', 'ru', 'pt', 'zh', 'vi'];
const load = async () => import(pathToFileURL(join(jsDir, 'features/taskrunner/logic.js')).href);

describe('Task Runner UI (static audit)', () => {
  it('has the expected modules behind ONE index line in features/index.js', () => {
    expect(mods.sort()).toEqual(['js/features/taskrunner/index.js', 'js/features/taskrunner/logic.js', 'js/features/taskrunner/view.js']);
    expect(readUi('js/features/index.js').split('\n').filter((l) => l.includes('./taskrunner/index.js'))).toHaveLength(1);
  });
  it('modules are valid ES', () => {
    const d = mkdtempSync(join(tmpdir(), 'abx-taskui-'));
    try {
      for (const f of mods) {
        const p = join(d, f.replace(/\//g, '_').replace(/\.js$/, '.mjs'));
        writeFileSync(p, readUi(f));
        const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
        expect(r.status, `${f}: ${r.stderr}`).toBe(0);
      }
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  it('strict-CSP rules and imports', () => {
    for (const f of mods) {
      const src = readUi(f);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|localStorage|\.href\s*=|\.src\s*=|window\.open|style=|setAttribute\(\s*['"]style|\.style\./);
      for (const m of src.matchAll(/\btext:\s*'([^']*)'/g)) expect(/[A-Za-z]{3,}/.test(m[1]!), `${f}: untranslated literal "${m[1]}"`).toBe(false);
      for (const m of src.matchAll(/from '([^']+)'/g)) expect(/^\.\.\/\.\.\/(core\/|registry\.js)/.test(m[1]!) || /^\.\/[a-z-]+\.js$/.test(m[1]!), `${f} imports ${m[1]}`).toBe(true);
    }
    const css = readFileSync(join(publicDir, 'css', 'taskrunner.css'), 'utf8');
    expect(css).not.toMatch(/@import|url\(|expression\(/);
    expect(readUi('js/features/taskrunner/view.js')).toMatch(/loadCss\('taskrunner'\)/);
    expect(existsSync(join(publicDir, 'css', 'taskrunner.css'))).toBe(true);
  });
  it('says clearly that CAPTCHAs are never auto-solved, and registers the view + sidebar item', () => {
    const v = readUi('js/features/taskrunner/view.js');
    expect(v).toMatch(/NEVER solved or clicked automatically/);
    expect(v).toMatch(/cannot guarantee/);
    expect(v).toMatch(/registerView\(\{\s*id: 'taskrunner'/);
    expect(v).toMatch(/registerSidebarItem\(\{ id: 'taskrunner'/);
  });
  it('every t() key exists in all catalogs with identical placeholders', async () => {
    const src = mods.map((f) => readUi(f)).join('\n');
    const keys = [...new Set([...src.matchAll(/\b(?:t|tn)\('(task\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]!))];
    expect(keys.length).toBeGreaterThan(50);
    const cats: Record<string, Record<string, any>> = {};
    for (const c of CATALOGS) cats[c] = (await import(pathToFileURL(join(jsDir, 'locales', c + '.js')).href))[c];
    const ph = (s: unknown) => [...new Set(JSON.stringify(s).match(/\{[A-Za-z0-9_]+\}/g) ?? [])].sort().join(',');
    for (const k of keys) for (const c of CATALOGS) { expect(cats[c]![k], `${c}:${k}`).toBeTruthy(); if (c !== 'en') expect(ph(cats[c]![k]), `${c}:${k}`).toBe(ph(cats.en![k])); }
  });
  it("the Runs tab can filter by kind 'task'", () => { expect(readUi('js/features/automation/runs.js')).toMatch(/'stop', 'task'/); });
});

describe('Task Runner UI logic', () => {
  it('proxyStatus: none / unchecked / ok with exit IP / failed (no lookups)', async () => {
    const m = await load();
    expect(m.proxyStatus({ name: 'a' })).toEqual({ kind: 'none' });
    expect(m.proxyStatus({ proxy: { host: 'h' } })).toEqual({ kind: 'unchecked' });
    expect(m.proxyStatus({ proxy: {}, proxyCheck: { ok: true, exitIp: '1.2.3.4', country: 'DE' } })).toEqual({ kind: 'ok', exitIp: '1.2.3.4', country: 'DE' });
    expect(m.proxyStatus({ proxy: {}, proxyCheck: { ok: false } })).toEqual({ kind: 'failed' });
  });
  it('buildRunBody has the shape POST /tasks/run expects (percent -> fraction, ordered spread, clamped)', async () => {
    const m = await load();
    const b = m.buildRunBody({ prompt: '  scroll down ', profileIds: new Set(['a', 'b']), maxConcurrent: '25', startMin: '90', startMax: '10', pace: 'fast', typoPercent: '2.5', allowNoProxy: false, keepOpen: true });
    expect(b).toEqual({ prompt: 'scroll down', profileIds: ['a', 'b'], options: { maxConcurrent: 10, startDelay: { minSec: 10, maxSec: 90 }, actionPace: 'fast', typoRate: 0.025, allowNoProxy: false, keepOpen: true } });
    expect(m.buildRunBody({ prompt: 'x', profileIds: [], pace: 'bogus' }).options.actionPace).toBe('normal');
    expect(Object.keys(b.options).sort()).toEqual(['actionPace', 'allowNoProxy', 'keepOpen', 'maxConcurrent', 'startDelay', 'typoRate']);
  });
  it('control endpoints and row actions', async () => {
    const m = await load();
    expect(m.controlPath('r 1', 'abort')).toBe('/tasks/runs/r%201/abort');
    expect(m.controlPath('r', 'resume', 'p/1')).toBe('/tasks/runs/r/profiles/p%2F1/resume');
    expect(m.rowActions({ status: 'needs_human' })).toEqual(['resume', 'abort']);
    expect(m.rowActions({ status: 'running' })).toEqual(['pause', 'abort']);
    expect(m.rowActions({ status: 'paused' })).toEqual(['resume', 'abort']);
    expect(m.rowActions({ status: 'waiting' })).toEqual(['abort']);
    expect(m.rowActions({ status: 'done' })).toEqual([]);
  });
  it('countdowns and needs_human detection', async () => {
    const m = await load();
    expect(m.secondsUntil(10_500, 10_000)).toBe(1); expect(m.secondsUntil(1, 10_000)).toBe(0); expect(m.secondsUntil(undefined, 1)).toBeNull();
    expect(m.fmtCountdown(45)).toBe('45s'); expect(m.fmtCountdown(125)).toBe('2:05');
    const run = { status: 'active', profiles: [{ status: 'running' }, { status: 'needs_human' }, { status: 'needs_human' }] };
    expect(m.needsHumanList(run)).toHaveLength(2);
    expect(m.isFinished({ status: 'finished' })).toBe(true); expect(m.isFinished(run)).toBe(false);
  });
});

describe('Task Runner polling (mocked api + timers)', () => {
  const fakeTimers = () => { const q: Array<() => void> = []; return { q, setTimer: (f: () => void) => { q.push(f); return q.length; }, clearTimer: (i: number) => { q[i - 1] = () => {}; }, run: async () => { const f = q.shift(); f?.(); await new Promise((r) => setTimeout(r, 0)); } }; };
  it('polls GET /tasks/runs/:id until the run is finished, then stops by itself', async () => {
    const m = await load(); const tm = fakeTimers();
    const calls: string[] = []; const views: string[] = [];
    const seq = ['active', 'active', 'finished'];
    const api = async (method: string, path: string) => { calls.push(method + ' ' + path); return { id: 'r1', status: seq.shift() }; };
    const p = m.createPoller({ api, runId: 'r1', onView: (v: any) => views.push(v.status), setTimer: tm.setTimer, clearTimer: tm.clearTimer });
    await p.start(); await tm.run(); await tm.run();
    expect(views).toEqual(['active', 'active', 'finished']);
    expect(calls.every((c) => c === 'GET /tasks/runs/r1')).toBe(true);
    expect(p.stopped).toBe(true); expect(tm.q).toHaveLength(0);
  });
  it('stop() (unmount) ends polling and no further request is made', async () => {
    const m = await load(); const tm = fakeTimers(); let n = 0;
    const p = m.createPoller({ api: async () => { n++; return { status: 'active' }; }, runId: 'r', onView: () => {}, setTimer: tm.setTimer, clearTimer: tm.clearTimer });
    await p.start(); expect(n).toBe(1);
    p.stop(); await tm.run(); await tm.run();
    expect(n).toBe(1);
  });
  it('a transient error does not stop polling', async () => {
    const m = await load(); const tm = fakeTimers(); let n = 0; const errs: string[] = [];
    const p = m.createPoller({ api: async () => { n++; if (n === 1) throw new Error('net'); return { status: 'finished' }; }, runId: 'r', onView: () => {}, onError: (e: Error) => errs.push(e.message), setTimer: tm.setTimer, clearTimer: tm.clearTimer });
    await p.start(); await tm.run();
    expect(errs).toEqual(['net']); expect(n).toBe(2); expect(p.stopped).toBe(true);
  });
});
