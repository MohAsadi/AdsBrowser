import { describe, expect, it } from 'vitest';
import { lintSteps } from '../src/automation/steps.js';
import { lintTaskSteps, parseTask, safeTaskUrl, type ParseOk } from '../src/automation/taskprompt/parse.js';

const ok = (p: string, o = {}) => { const r = parseTask(p, o); if (!r.ok) throw new Error(JSON.stringify(r.errors)); return r as ParseOk; };
const types = (r: ParseOk) => r.steps.map((s) => s.type);

describe('task parser: the example prompt', () => {
  const r = ok('for all selected profiles: search "best running shoes" on google, then open example.com, scroll and read, click one internal link');
  it('produces the expected steps (all valid workflow steps)', () => {
    expect(types(r)).toEqual(['navigate', 'type', 'pressKey', 'waitLoad', 'navigate', 'wait', 'click']);
    expect(r.steps[0]).toMatchObject({ url: 'https://www.google.com/', id: 'task:search:google' });
    expect(r.steps[1]).toMatchObject({ text: 'best running shoes', humanize: true });
    expect(r.steps[4]).toMatchObject({ url: 'https://example.com/' });
    expect(r.steps[5]).toMatchObject({ id: 'task:scroll-read' });
    expect(r.steps[6]).toMatchObject({ selector: 'abx:random-internal' });
    expect(lintSteps(r.steps)).toEqual([]);
  });
  it('has a plan preview and a CAPTCHA warning', () => {
    expect(r.plan.length).toBe(4);
    expect(r.plan[0]!.text).toContain('Google');
    expect(r.warnings.join(' ')).toMatch(/CAPTCHA/);
    expect(r.estimate.maxSec).toBeGreaterThan(r.estimate.minSec);
  });
});

describe('task parser: table', () => {
  const T: Array<[string, (r: ParseOk) => void]> = [
    ['search bing for "x y"', (r) => expect(r.steps[0]).toMatchObject({ url: 'https://www.bing.com/', id: 'task:search:bing' })],
    ['search "shoes" on duckduckgo', (r) => expect(r.steps[0]).toMatchObject({ url: 'https://duckduckgo.com/' })],
    ['google cheap flights', (r) => expect(r.steps[1]).toMatchObject({ text: 'cheap flights' })],
    ['search for best pizza on bing', (r) => expect(r.steps[1]).toMatchObject({ text: 'best pizza' })],
    ['visit https://example.org/a/b?x=1', (r) => expect(r.steps[0]).toMatchObject({ type: 'navigate', url: 'https://example.org/a/b?x=1' })],
    ['go to www.example.co.uk', (r) => expect(r.steps[0]).toMatchObject({ url: 'https://www.example.co.uk/' })],
    ['scroll down', (r) => expect(r.steps[0]).toMatchObject({ type: 'scroll', y: 700 })],
    ['scroll up a bit', (r) => expect(r.steps[0]).toMatchObject({ y: -300 })],
    ['scroll down 2 screens', (r) => expect(r.steps[0]).toMatchObject({ y: 1600 })],
    ['scroll to the bottom', (r) => expect(r.steps[0]).toMatchObject({ to: 'bottom' })],
    ['read for 20 seconds', (r) => expect(r.steps[0]).toMatchObject({ type: 'randomDelay', minMs: 20000, maxMs: 20000, id: 'task:read' })],
    ['read', (r) => expect(r.steps[0]).toMatchObject({ type: 'wait', ms: 0, id: 'task:read' })],
    ['wait 5 seconds', (r) => expect(r.steps[0]).toEqual({ type: 'wait', ms: 5000 })],
    ['wait 5-12 seconds', (r) => expect(r.steps[0]).toEqual({ type: 'randomDelay', minMs: 5000, maxMs: 12000 })],
    ['wait 1 to 2 minutes', (r) => expect(r.steps[0]).toEqual({ type: 'randomDelay', minMs: 60000, maxMs: 120000 })],
    ['click a random link', (r) => expect(r.steps[0]).toMatchObject({ selector: 'abx:random-internal' })],
    ['click the 2nd result', (r) => expect(r.steps[0]).toMatchObject({ selector: 'abx:result=2' })],
    ['open the third result', (r) => expect(r.steps[0]).toMatchObject({ selector: 'abx:result=3' })],
    ['click link containing "Pricing"', (r) => expect(r.steps[0]).toMatchObject({ selector: 'abx:link-text=Pricing' })],
    ['click on the "About us" link', (r) => expect(r.steps[0]).toMatchObject({ selector: 'abx:link-text=About us' })],
    ['click selector "#go"', (r) => expect(r.steps[0]).toMatchObject({ selector: '#go' })],
    ['type "hello" into the search box', (r) => expect(r.steps[0]).toMatchObject({ type: 'type', text: 'hello', humanize: true })],
    ['type "hello"', (r) => expect(r.steps[0]).toMatchObject({ selector: 'abx:focused' })],
    ['press enter', (r) => expect(r.steps[0]).toEqual({ type: 'pressKey', key: 'Enter' })],
    ['go back', (r) => expect(types(r)).toEqual(['goBack'])],
    ['open a new tab and go to example.com', (r) => expect(types(r)).toEqual(['openTab', 'navigate'])],
    ['new tab', (r) => expect(types(r)).toEqual(['openTab'])],
    ['close this tab', (r) => expect(types(r)).toEqual(['closeTab'])],
    ['reload the page', (r) => expect(types(r)).toEqual(['reload'])],
    ['1. open example.com\n2. scroll down; 3. wait 3 seconds', (r) => expect(types(r)).toEqual(['navigate', 'scroll', 'wait'])],
    ['open: example.com\nscroll: down', (r) => expect(types(r)).toEqual(['navigate', 'scroll'])],
    ['open example.com and then scroll down, and then go back', (r) => expect(types(r)).toEqual(['navigate', 'scroll', 'goBack'])],
    ['scroll down 3 times', (r) => expect(r.steps[0]).toMatchObject({ type: 'loop', count: 3 })],
    ['open example.com, scroll down, repeat 3 times', (r) => { expect(r.steps).toHaveLength(1); expect(r.steps[0]).toMatchObject({ type: 'loop', count: 3 }); expect((r.steps[0] as any).steps).toHaveLength(2); }],
    ['repeat 2 times: scroll down, wait 1 second end repeat then open example.com', (r) => { expect(types(r)).toEqual(['loop', 'navigate']); }],
    ['"search" is not quoted here but open example.com', () => { /* placeholder: see error table */ }],
  ];
  for (const [p, f] of T.slice(0, -1)) it(JSON.stringify(p), () => { const r = ok(p); f(r); expect(lintSteps(r.steps)).toEqual([]); });
  it('a repeated search warns about CAPTCHAs', () => { expect(ok('search "a" on google 3 times').warnings.join(' ')).toMatch(/repeat/); });
  it('the engine option changes the default engine', () => { expect(ok('search "a"', { engine: 'bing' }).steps[0]).toMatchObject({ url: 'https://www.bing.com/' }); });
  it('curly quotes work', () => { expect(ok('search \u201cwhy\u201d').steps[1]).toMatchObject({ text: 'why' }); });
  it('non-ASCII queries are kept', () => { expect(ok('search "кроссовки 跑鞋" on bing').steps[1]).toMatchObject({ text: 'кроссовки 跑鞋' }); });
  it('commas inside quotes do not split', () => { expect(ok('search "a, then b and c" on bing').steps[1]).toMatchObject({ text: 'a, then b and c' }); });
});

describe('task parser: errors name the phrase and never guess', () => {
  const E: Array<[string, RegExp, string]> = [
    ['open example.com then juggle three oranges', /juggle three oranges/, 'juggle three oranges'],
    ['scroll sideways', /scroll sideways/, 'scroll sideways'],
    ['click the big red button', /click the big red button/, 'click the big red button'],
    ['wait', /how long/, 'wait'],
    ['wait 9-3 seconds', /first number/, 'wait 9-3 seconds'],
    ['wait 500 seconds', /120 seconds/, 'wait 500 seconds'],
    ['search', /what should be searched/, 'search'],
    ['visit file:///c:/windows/win.ini', /"file:"/, 'visit file:///c:/windows/win.ini'],
    ['visit javascript:alert(1)', /"javascript:"/, ''],
    ['visit chrome://settings', /"chrome:"/, ''],
    ['visit http://127.0.0.1:8080/', /private|loopback/, ''],
    ['visit localhost', /private|loopback/, ''],
    ['visit http://192.168.1.1/', /private/, ''],
    ['visit http://169.254.169.254/latest', /private/, ''],
    ['visit http://2130706433/', /private/, ''],
    ['visit http://[::1]/', /private/, ''],
    ['visit http://user:pw@example.com/', /user name/, ''],
    ['visit not a url', /web address/, ''],
    ['repeat 99 times: scroll down', /between 1 and 50/, ''],
    ['repeat 3 times', /nothing before/, ''],
    ['', /empty/, ''],
  ];
  for (const [p, re, phrase] of E) it(JSON.stringify(p), () => {
    const r = parseTask(p);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.message).join(' | ')).toMatch(re);
    if (phrase) expect(r.errors[0]!.phrase).toBe(phrase);
  });
  it('allowLocal opens loopback targets', () => { expect(ok('visit http://127.0.0.1:8080/x', { allowLocal: true }).steps[0]).toMatchObject({ url: 'http://127.0.0.1:8080/x' }); });
  it('all errors of a prompt are reported, not only the first', () => {
    const r = parseTask('juggle, wiggle'); expect(r.ok).toBe(false); if (!r.ok) expect(r.errors).toHaveLength(2);
  });
  it('too long prompts are refused', () => { expect(parseTask('scroll down, '.repeat(400)).ok).toBe(false); });
  it('safeTaskUrl: example.com:8080 is a host:port, not a scheme', () => { expect(safeTaskUrl('example.com:8080/x')).toEqual({ url: 'https://example.com:8080/x' }); });
});

describe('lintTaskSteps (API structured steps)', () => {
  it('accepts parser output', () => { expect(lintTaskSteps(ok('search "a" on bing, open example.com, click a random link').steps)).toEqual([]); });
  it('rejects evaluate / setCookie / cookie-ish steps', () => {
    expect(lintTaskSteps([{ type: 'evaluate', expression: '1' }]).map((e) => e.message).join()).toMatch(/not allowed/);
    expect(lintTaskSteps([{ type: 'setCookie', name: 'a', value: 'b' }]).length).toBeGreaterThan(0);
  });
  it('rejects unsafe urls and unknown markers', () => {
    expect(lintTaskSteps([{ type: 'navigate', url: 'http://127.0.0.1/' }]).length).toBe(1);
    expect(lintTaskSteps([{ type: 'navigate', url: 'http://127.0.0.1/' }], { allowLocal: true })).toEqual([]);
    expect(lintTaskSteps([{ type: 'click', selector: 'abx:evil' }]).length).toBe(1);
    expect(lintTaskSteps([{ type: 'navigate', url: 'file:///x' }]).length).toBeGreaterThan(0);
  });
  it('checks nested loops', () => { expect(lintTaskSteps([{ type: 'loop', count: 2, steps: [{ type: 'evaluate', expression: '1' }] }]).length).toBeGreaterThan(0); });
});
