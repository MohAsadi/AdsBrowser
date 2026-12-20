/**
 * Task prompt parser: plain-language instructions -> workflow steps. Deterministic and local: no LLM, no network, no guessing.
 * A phrase that is not understood is a parse error that names the phrase; it is never interpreted loosely.
 *
 * Output steps use the EXISTING workflow step schema (automation/steps.ts), so lintSteps() accepts them unchanged. Where the schema
 * has no way to say "a random internal link" or "read the page", the meaning is carried by markers the task executor understands
 * (the normal workflow runner would simply fail on them, which is safe):
 *   click selector  "abx:random-internal" | "abx:link-text=<text>" | "abx:result=<n>"    (anything else = a real CSS selector)
 *   type selector   "abx:focused"                                                       (the element that has focus)
 *   step id         "task:search:<engine>" (first step of a search: rate-limit point), "task:read", "task:scroll-read"
 * Only http/https targets are accepted; private/loopback targets only with allowLocal (tests / local development).
 */
import { isIP } from 'node:net';
import { isPrivateAddress, privateName } from '../../proxy/rotation.js';
import { lintSteps, type LintError } from '../steps.js';

export type Engine = 'google' | 'bing' | 'duckduckgo';
export const ENGINE_HOME: Record<Engine, string> = { google: 'https://www.google.com/', bing: 'https://www.bing.com/', duckduckgo: 'https://duckduckgo.com/' };
export const SEARCH_BOX = 'textarea[name="q"], input[name="q"], input[type="search"]';
export const MAX_PROMPT_CHARS = 4000;
export const MAX_TASK_STEPS = 200;
export const MAX_REPEAT = 50;

export interface ParseOptions {
  /** Engine used by "search ..." without "on <engine>" (default google). */
  engine?: Engine;
  /** Permit private/loopback targets (tests, local development). Never reachable from the API request body. */
  allowLocal?: boolean;
}
export interface PlanLine { depth: number; text: string }
export interface ParseError { phrase: string; message: string }
export interface TaskStepNode { [k: string]: unknown; type: string }
export interface ParseOk { ok: true; steps: TaskStepNode[]; plan: PlanLine[]; warnings: string[]; estimate: { minSec: number; maxSec: number }; stepCount: number }
export interface ParseFail { ok: false; errors: ParseError[] }
export type ParseResult = ParseOk | ParseFail;

export class TaskParseError extends Error {
  constructor(readonly errors: ParseError[]) { super(errors.map((e) => e.message).join('; ')); this.name = 'TaskParseError'; }
}

// ---------------------------------------------------------------- URL safety
function isLocalHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  return isIP(h) ? isPrivateAddress(h) : privateName(h);
}

/** Validate + normalise a navigation target. Returns the URL or an error message. */
export function safeTaskUrl(raw: string, o: { allowLocal?: boolean } = {}): { url: string } | { error: string } {
  let s = raw.trim().replace(/[.,;!?]+$/, '');
  if (!s) return { error: 'empty address' };
  if (s.length > 2000) return { error: 'address is too long' };
  const sch = /^([a-z][a-z0-9+.-]*):/i.exec(s);
  const hostPort = /^[a-z0-9.-]+:\d+(?:[/?#]|$)/i.test(s); // example.com:8080
  if (sch && !hostPort) {
    const scheme = sch[1]!.toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return { error: `"${scheme}:" addresses are not allowed (http and https only)` };
    if (!/^https?:\/\//i.test(s)) return { error: 'malformed address' };
  } else {
    if (/\s/.test(s)) return { error: `"${s.slice(0, 40)}" is not a web address` };
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(s) && !/^(?:localhost|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#].*)?$/i.test(s)) return { error: `"${s.slice(0, 40)}" is not a web address` };
    s = 'https://' + s;
  }
  let u: URL;
  try { u = new URL(s); } catch { return { error: 'malformed address' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: `"${u.protocol}" addresses are not allowed (http and https only)` };
  if (u.username || u.password) return { error: 'addresses with a user name or password are not allowed' };
  if (!o.allowLocal && isLocalHost(u.hostname)) return { error: 'private, loopback and local-network addresses are not allowed' };
  return { url: u.href };
}

// ---------------------------------------------------------------- helpers
const NUMW: Record<string, number> = { one: 1, a: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const ORD: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, one: 1 };
const num = (w: string | undefined): number | undefined => {
  if (!w) return undefined;
  const l = w.toLowerCase();
  if (/^\d+$/.test(l)) return Number(l);
  return NUMW[l] ?? ORD[l];
};
const VERBS = 'search|google|look|find|open|visit|go|goto|navigate|browse|load|head|scroll|scrollread|read|wait|pause|sleep|stay|click|select|choose|type|press|back|forward|reload|refresh|close|switch|repeat|end|new|hover|return|dwell|linger';
const KEYS: Record<string, string> = { enter: 'Enter', return: 'Enter', tab: 'Tab', esc: 'Escape', escape: 'Escape', space: 'Space', backspace: 'Backspace', delete: 'Delete', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' };
const ENGINE_NAME: Record<string, Engine> = { google: 'google', bing: 'bing', duckduckgo: 'duckduckgo', ddg: 'duckduckgo' };
const ENGINE_LABEL: Record<Engine, string> = { google: 'Google', bing: 'Bing', duckduckgo: 'DuckDuckGo' };

interface Node { steps: TaskStepNode[]; text: string; children?: Node[]; engine?: boolean; loop?: boolean }
class Fail extends Error { constructor(readonly phrase: string, msg: string) { super(msg); } }

const TIME = String.raw`(\d+(?:\.\d+)?)\s*(?:(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?`;
function toMs(v: string, unit: string | undefined): number {
  const n = Number(v);
  const u = (unit ?? 's').toLowerCase();
  if (u.startsWith('ms') || u.startsWith('milli')) return Math.round(n);
  if (u === 'm' || u.startsWith('min')) return Math.round(n * 60000);
  return Math.round(n * 1000);
}
function parseTime(s: string, phrase: string): { min: number; max: number } {
  const m = new RegExp('^' + TIME + '$', 'i').exec(s.trim());
  if (!m) throw new Fail(phrase, `I can't read the duration in "${phrase}" (use e.g. "5 seconds" or "10-20 seconds")`);
  const min = toMs(m[1]!, m[3]), max = m[2] !== undefined ? toMs(m[2], m[3]) : min;
  if (min > max) throw new Fail(phrase, `"${phrase}": the first number of the range must not be larger than the second`);
  if (max > 120000) throw new Fail(phrase, `"${phrase}": a single wait can be at most 120 seconds (repeat it for longer)`);
  if (max <= 0) throw new Fail(phrase, `"${phrase}": the duration must be greater than zero`);
  return { min, max };
}
const secs = (ms: number) => (ms % 1000 === 0 ? `${ms / 1000}` : (ms / 1000).toFixed(1));
const range = (r: { min: number; max: number }) => (r.min === r.max ? `${secs(r.min)} s` : `${secs(r.min)}-${secs(r.max)} s`);

// ---------------------------------------------------------------- clause grammar
function parseClause(c0: string, lits: string[], o: ParseOptions, warnings: Set<string>): Node {
  const phrase0 = c0.replace(/\u0001(\d+)\u0001/g, (_m, i) => `"${lits[Number(i)]}"`).trim();
  const lit = (t: string | undefined): string | undefined => {
    const m = t ? /^\u0001(\d+)\u0001$/.exec(t.trim()) : null;
    return m ? lits[Number(m[1])] : undefined;
  };
  const c = c0.trim().replace(/\s+/g, ' ');
  let m: RegExpExecArray | null;
  const L = '(\\u0001\\d+\\u0001)';

  // ---- new tab / close tab / switch
  if ((m = /^(?:open|start|create)\s+(?:a\s+)?new\s+tab(?:\s+(?:with|at|to|on|and\s+go\s+to)\s+(.+))?$/i.exec(c)) || (m = /^new\s+tab(?:\s+(.+))?$/i.exec(c))) {
    if (!m[1]) return { steps: [{ type: 'openTab' }], text: 'Open a new tab' };
    const r = safeTaskUrl(lit(m[1]) ?? m[1], o);
    if ('error' in r) throw new Fail(phrase0, `"${phrase0}": ${r.error}`);
    return { steps: [{ type: 'openTab', url: r.url }], text: `Open a new tab at ${r.url}` };
  }
  if (/^close\s+(?:this\s+|the\s+current\s+|the\s+)?tab$/i.test(c)) return { steps: [{ type: 'closeTab' }], text: 'Close the current tab' };
  if (/^switch\s+(?:back\s+)?to\s+(?:the\s+)?(?:first|original|1st)\s+tab$/i.test(c)) return { steps: [{ type: 'switchTab', index: 0 }], text: 'Switch to the first tab' };

  // ---- search
  if ((m = /^(search|google|look\s*up|lookup|find)\b\s*(.*)$/i.exec(c))) {
    const verb = m[1]!.toLowerCase();
    let rest = m[2]!.trim();
    let engine: Engine | undefined = verb === 'google' ? 'google' : undefined;
    let home: string | undefined;
    let em = /^(?:on|in|using|via|with)\s+(google|bing|duckduckgo|ddg)(?:\.com)?\s+(?:for\s+)?(.+)$/i.exec(rest);
    if (em) { engine = ENGINE_NAME[em[1]!.toLowerCase()]; rest = em[2]!; }
    em = /^(google|bing|duckduckgo|ddg)(?:\.com)?\s+(?:for\s+)?(.+)$/i.exec(rest);
    if (em) { engine = ENGINE_NAME[em[1]!.toLowerCase()]; rest = em[2]!; }
    em = /^(.*?)\s+(?:on|in|using|via|with)\s+(google|bing|duckduckgo|ddg)(?:\.com)?$/i.exec(rest);
    if (em) { engine = ENGINE_NAME[em[2]!.toLowerCase()]; rest = em[1]!; }
    em = /^(.*?)\s+(?:on|in|using|via|with)\s+(\u0001\d+\u0001|https?:\/\/\S+)$/i.exec(rest);
    if (em) {
      const target = lit(em[2]) ?? em[2]!;
      const r = safeTaskUrl(target, o);
      if ('error' in r) throw new Fail(phrase0, `"${phrase0}": search engine address: ${r.error}`);
      home = r.url; engine ??= o.engine ?? 'google'; rest = em[1]!;
    }
    rest = rest.replace(/^for\s+/i, '').trim();
    const q = (lit(rest) ?? rest.replace(/\u0001(\d+)\u0001/g, (_x, i) => lits[Number(i)]!)).trim();
    if (!q) throw new Fail(phrase0, `"${phrase0}": what should be searched for? (e.g. search "best running shoes" on google)`);
    if (q.length > 200 || /[\u0000-\u001f]/.test(q)) throw new Fail(phrase0, `"${phrase0}": the search text must be 1-200 printable characters`);
    const eng = engine ?? o.engine ?? 'google';
    const url = home ?? ENGINE_HOME[eng];
    warnings.add(`Searching ${home ? 'a search engine' : ENGINE_LABEL[eng]} repeatedly may trigger CAPTCHAs. They are never solved automatically: the profile pauses and waits for you.`);
    return {
      steps: [
        { type: 'navigate', url, id: `task:search:${eng}` },
        { type: 'type', selector: SEARCH_BOX, text: q, humanize: true },
        { type: 'pressKey', key: 'Enter' },
        { type: 'waitLoad' },
      ],
      text: `Search ${home ? url : ENGINE_LABEL[eng]} for “${q}” (open the engine, type in the search box, press Enter)`, engine: true,
    };
  }

  // ---- open / visit
  if ((m = /^(?:open|visit|go\s+to|goto|navigate\s+to|browse\s+to|load|head\s+to)\s+(.+)$/i.exec(c))) {
    const target = m[1]!.trim();
    if (/^(?:the\s+)?(?:first|second|third|fourth|fifth|\d+(?:st|nd|rd|th)?)\s+(?:search\s+)?result$/i.test(target)) return parseClause(`click ${target}`, lits, o, warnings);
    const r = safeTaskUrl(lit(target) ?? target, o);
    if ('error' in r) throw new Fail(phrase0, `"${phrase0}": ${r.error}`);
    return { steps: [{ type: 'navigate', url: r.url }], text: `Open ${r.url}` };
  }

  // ---- click
  if (/^(?:click|select|choose|tap)\b/i.test(c)) {
    const body = c.replace(/^(?:click|select|choose|tap)(?:\s+on)?\s+/i, '');
    if ((m = new RegExp('^(?:the\\s+)?(?:selector|css)\\s+' + L + '$', 'i').exec(body))) {
      const css = lit(m[1])!;
      if (!css || css.length > 500 || /^abx:/i.test(css)) throw new Fail(phrase0, `"${phrase0}": the CSS selector must be 1-500 characters`);
      return { steps: [{ type: 'click', selector: css }], text: `Click the element matching ${css}` };
    }
    if ((m = /^(?:the\s+)?(?:(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th)?)\s+)?(?:search\s+)?result(?:\s+(?:number\s+)?(\d+))?$/i.exec(body))) {
      const n = num((m[1] ?? m[2] ?? '1').replace(/^(\d+)(?:st|nd|rd|th)$/i, '$1')) ?? 1;
      if (n < 1 || n > 30) throw new Fail(phrase0, `"${phrase0}": the result number must be between 1 and 30`);
      return { steps: [{ type: 'click', selector: `abx:result=${n}` }], text: `Click search result #${n}` };
    }
    if (/^(?:(?:a|an|one|any|the)\s+)?(?:(?:random|different|another)\s+)?(?:(?:internal|inner|same[- ]site|site|page)\s+)?link(?:\s+on\s+(?:the|this)\s+page)?$/i.test(body)) {
      return { steps: [{ type: 'click', selector: 'abx:random-internal' }], text: 'Click a random internal link (same site; skips downloads and new-tab links)' };
    }
    if ((m = new RegExp('^(?:the\\s+|a\\s+)?(?:link|button)?\\s*(?:containing|with\\s+(?:the\\s+)?text|that\\s+(?:says|contains)|labell?ed|named|called|saying|reading)?\\s*' + L + '\\s*(?:link|button)?$', 'i').exec(body))) {
      const t = lit(m[1])!.trim();
      if (!t || t.length > 100) throw new Fail(phrase0, `"${phrase0}": the link text must be 1-100 characters`);
      return { steps: [{ type: 'click', selector: `abx:link-text=${t}` }], text: `Click the link or button containing “${t}”` };
    }
    throw new Fail(phrase0, `I don't understand "${phrase0}". Clicks can be: click a random internal link / click the 2nd result / click link containing "text" / click selector "css"`);
  }

  // ---- scroll
  if (c.toLowerCase() === 'scrollread') {
    return { steps: [{ type: 'wait', ms: 0, id: 'task:scroll-read' }], text: 'Scroll and read: skim the page, scrolling down in steps with reading pauses' };
  }
  if ((m = /^scroll\b\s*(.*)$/i.exec(c))) {
    const s = m[1]!.trim().replace(/\s+(?:slowly|naturally|smoothly|a\s+bit\s+more)$/i, '');
    if (/^(?:down\s+)?(?:all\s+the\s+way(?:\s+down)?|(?:to\s+)?(?:the\s+)?(?:bottom|end)(?:\s+of\s+the\s+page)?)$/i.test(s)) return { steps: [{ type: 'scroll', to: 'bottom' }], text: 'Scroll to the bottom of the page (in steps, like a person)' };
    if (/^(?:up\s+)?(?:all\s+the\s+way\s+)?(?:to\s+)?(?:the\s+)?top(?:\s+of\s+the\s+page)?$/i.test(s)) return { steps: [{ type: 'scroll', to: 'top' }], text: 'Scroll back to the top' };
    if ((m = /^(?:(down|up)(?:\s+|$))?(?:by\s+)?(?:(\d+)\s*(?:px|pixels?)|(a\s+bit|a\s+little|slightly)|(half\s+a\s+screen)|(?:(?:(\d+|a|one|two|three|four|five)\s+)?(?:screens?|pages?)))?$/i.exec(s))) {
      const dir = (m[1] ?? 'down').toLowerCase() === 'up' ? -1 : 1;
      let px = 700;
      if (m[2]) px = Number(m[2]); else if (m[3]) px = 300; else if (m[4]) px = 400; else if (/screens?|pages?/i.test(s)) px = 800 * (num(m[5]) ?? 1);
      if (px < 1 || px > 20000) throw new Fail(phrase0, `"${phrase0}": the scroll distance must be 1-20000 px`);
      return { steps: [{ type: 'scroll', y: dir * px }], text: `Scroll ${dir > 0 ? 'down' : 'up'} about ${px}px` };
    }
    throw new Fail(phrase0, `I don't understand "${phrase0}". Try: scroll down / scroll to the bottom / scroll down 2 screens / scroll and read`);
  }

  // ---- read / wait
  if ((m = new RegExp('^(read|wait|pause|sleep|stay|dwell|linger)(?:\\s+(?:on\\s+the\\s+page|on\\s+it|there|here|the\\s+page|the\\s+article|the\\s+content|it))?(?:\\s+for)?(?:\\s+(?:about|around|roughly))?\\s*(.*)$', 'i').exec(c))) {
    const verb = m[1]!.toLowerCase();
    const rest = m[2]!.trim();
    const isRead = verb === 'read' || verb === 'stay' || verb === 'dwell' || verb === 'linger';
    if (!rest) {
      if (isRead) return { steps: [{ type: 'wait', ms: 0, id: 'task:read' }], text: 'Read the page (pause in proportion to the visible text)' };
      throw new Fail(phrase0, `"${phrase0}": how long? (e.g. wait 5 seconds, wait 10-20 seconds)`);
    }
    const t = parseTime(rest, phrase0);
    if (isRead) return { steps: [{ type: 'randomDelay', minMs: t.min, maxMs: t.max, id: 'task:read' }], text: `Read the page for ${range(t)} (scrolling and pausing like a reader)` };
    if (t.min === t.max) return { steps: [{ type: 'wait', ms: t.min }], text: `Wait ${range(t)}` };
    return { steps: [{ type: 'randomDelay', minMs: t.min, maxMs: t.max }], text: `Wait a random time of ${range(t)}` };
  }

  // ---- type / press
  if ((m = new RegExp('^type\\s+' + L + '(?:\\s+(?:into|in|on)\\s+(.+))?$', 'i').exec(c))) {
    const text = lit(m[1])!;
    if (!text || text.length > 500) throw new Fail(phrase0, `"${phrase0}": the text to type must be 1-500 characters`);
    const tg = (m[2] ?? '').trim();
    let selector = 'abx:focused', where = 'the focused field';
    if (tg) {
      let tm: RegExpExecArray | null;
      if (/^(?:the\s+)?search\s*(?:box|field|bar|input)?$/i.test(tg)) { selector = SEARCH_BOX; where = 'the search box'; }
      else if (/^(?:the\s+)?(?:(?:focused|current|text)\s+)?(?:field|input|box|it|there)$/i.test(tg)) { selector = 'abx:focused'; where = 'the focused field'; }
      else if ((tm = new RegExp('^(?:the\\s+)?(?:selector|css|field)\\s+' + L + '$', 'i').exec(tg))) {
        const css = lit(tm[1])!;
        if (!css || css.length > 500 || /^abx:/i.test(css)) throw new Fail(phrase0, `"${phrase0}": the CSS selector must be 1-500 characters`);
        selector = css; where = css;
      } else throw new Fail(phrase0, `I don't understand where to type in "${phrase0}". Use: into the search box / into the field / into selector "css"`);
    }
    return { steps: [{ type: 'type', selector, text, humanize: true }], text: `Type “${text}” into ${where}` };
  }
  if ((m = /^press\s+(?:the\s+)?(enter|return|tab|esc|escape|space|backspace|delete|home|end|page\s*up|page\s*down|(?:arrow\s+)?(?:up|down|left|right)(?:\s+arrow)?|[a-z0-9])(?:\s+key)?$/i.exec(c))) {
    const k = m[1]!.toLowerCase().replace(/\s+/g, '').replace(/arrow/g, '');
    const key = KEYS[k] ?? (k.length === 1 ? k : undefined);
    if (!key) throw new Fail(phrase0, `"${phrase0}": unsupported key`);
    return { steps: [{ type: 'pressKey', key }], text: `Press ${key}` };
  }

  // ---- history
  if (/^(?:(?:go|navigate|press)\s+)?back(?:\s+to\s+the\s+previous\s+page|\s+one\s+page)?$/i.test(c) || /^return\s+to\s+the\s+previous\s+page$/i.test(c)) return { steps: [{ type: 'goBack' }], text: 'Go back to the previous page' };
  if (/^(?:(?:go|navigate)\s+)?forward$/i.test(c)) return { steps: [{ type: 'goForward' }], text: 'Go forward' };
  if (/^(?:reload|refresh)(?:\s+the\s+page)?$/i.test(c)) return { steps: [{ type: 'reload' }], text: 'Reload the page' };

  throw new Fail(phrase0, `I don't understand "${phrase0}". Supported: search, open/visit, scroll, read, wait, click, type, press, back, forward, reload, new tab, close tab, repeat N times`);
}

// ---------------------------------------------------------------- estimate
function estimate(steps: readonly TaskStepNode[]): [number, number] {
  let lo = 0, hi = 0;
  for (const s of steps) {
    let a = 1, b = 2;
    switch (s.type) {
      case 'navigate': case 'openTab': a = 4; b = 12; break;
      case 'type': a = 1.5 + String(s.text ?? '').length * 0.15; b = 3 + String(s.text ?? '').length * 0.45; break;
      case 'pressKey': a = 0.5; b = 2; break;
      case 'click': a = 2; b = 8; break;
      case 'scroll': a = 1.5; b = 8; break;
      case 'goBack': case 'goForward': case 'reload': a = 2; b = 7; break;
      case 'waitLoad': a = 0.5; b = 4; break;
      case 'wait': if (s.id === 'task:read') { a = 4; b = 14; } else { a = b = Number(s.ms ?? 0) / 1000; } break;
      case 'randomDelay': a = Number(s.minMs) / 1000; b = Number(s.maxMs) / 1000; break;
      case 'loop': { const [x, y] = estimate(s.steps as TaskStepNode[]); const n = Number(s.count); a = x * n; b = y * n; break; }
    }
    if (s.id === 'task:scroll-read') { a = 8; b = 40; }
    lo += a; hi += b;
  }
  return [lo, hi];
}

// ---------------------------------------------------------------- main
export function parseTask(prompt: string, o: ParseOptions = {}): ParseResult {
  const errors: ParseError[] = [];
  const warnings = new Set<string>();
  if (typeof prompt !== 'string' || !prompt.trim()) return { ok: false, errors: [{ phrase: '', message: 'The prompt is empty' }] };
  if (prompt.length > MAX_PROMPT_CHARS) return { ok: false, errors: [{ phrase: '', message: `The prompt is too long (max ${MAX_PROMPT_CHARS} characters)` }] };
  // protect quoted strings and URLs from the splitter
  const lits: string[] = [];
  const hold = (s: string) => `\u0001${lits.push(s) - 1}\u0001`;
  let text = prompt.replace(/[\u201c\u201d\u00ab\u00bb\u201e]/g, '"').replace(/[\u2018\u2019]/g, "'").replace(/\u0001/g, ' ');
  text = text.replace(/"([^"\n]*)"|(?<![A-Za-z0-9])'([^'\n]*)'(?![A-Za-z0-9])/g, (_m, a, b) => hold(a ?? b));
  text = text.replace(/https?:\/\/[^\s,;]+/gi, (u) => hold(u));
  // "for all selected profiles:" style preamble
  text = text.replace(/^\s*(?:for|on|in|with)\s+(?:all|each|every)(?:\s+of)?(?:\s+the)?(?:\s+selected)?\s+profiles?\s*[:,-]\s*/i, '');
  text = text.replace(/\bscroll(?:\s+down)?(?:\s+(?:through\s+)?the\s+page)?\s*(?:,\s*)?(?:and|then)\s+read(?:\s+(?:the\s+page|it|the\s+article|the\s+content))?\b/gi, ' ; scrollread ; ');
  text = text.replace(/\brepeat\s+(?:(?:this|that|the\s+above|everything)\s+)?(?:(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+times?|twice)\s*:/gi, (_m, n) => ` ; §repeat ${n ?? 'two'} ; `);
  text = text.replace(/\bend\s+repeat\b/gi, ' ; §end ; ');
  const SEP = new RegExp(String.raw`\s*[;\n]\s*|\s*,?\s*\b(?:and\s+)?then\b\s*,?\s*|\s*,?\s*\bafter\s+that\b\s*,?\s*|\s*,?\s*\bafterwards\b\s*,?\s*|\s*,\s*(?:and\s+)?|\s+and\s+(?=(?:${VERBS})\b)`, 'gi');
  const raw = text.split(SEP).map((s) => s.trim()).filter(Boolean);

  type Frame = { count: number; nodes: Node[]; label: string };
  const root: Frame = { count: 1, nodes: [], label: '' };
  const stack: Frame[] = [root];
  const cur = () => stack[stack.length - 1]!;
  const wrap = (nodes: Node[], count: number, label: string): Node => ({
    steps: [{ type: 'loop', count, steps: nodes.flatMap((n) => n.steps) }], text: `Repeat ${count} times${label}`, children: nodes, loop: true,
  });
  const check = (n: number, phrase: string): boolean => {
    if (!Number.isInteger(n) || n < 1 || n > MAX_REPEAT) { errors.push({ phrase, message: `"${phrase}": the repeat count must be between 1 and ${MAX_REPEAT}` }); return false; }
    if (n > 10) warnings.add(`Repeating ${n} times produces a long, repetitive session; a real person rarely does that.`);
    return true;
  };
  for (const part of raw) {
    let clause = part.replace(/^\s*(?:\d+[.)]|[-*•])\s+/, '');
    for (let i = 0; i < 4; i++) clause = clause.replace(/^(?:please|first|also|finally|just|now|then|and|next)\s+/i, '');
    clause = clause.replace(new RegExp(String.raw`^(${VERBS}|press|type|click)\s*:\s*`, 'i'), '$1 ').trim().replace(/[.!]+$/, '').trim();
    if (!clause) continue;
    const shown = clause.replace(/\u0001(\d+)\u0001/g, (_m, i) => `"${lits[Number(i)]}"`);
    let m: RegExpExecArray | null;
    if ((m = /^§repeat\s+(\S+)$/.exec(clause))) {
      const n = m[1] === 'two' ? 2 : num(m[1]) ?? 0;
      if (stack.length > 3) { errors.push({ phrase: shown, message: 'Repeat blocks are nested too deeply (max 3)' }); continue; }
      if (!check(n, `repeat ${m[1]} times`)) continue;
      stack.push({ count: n, nodes: [], label: '' });
      continue;
    }
    if (clause === '§end') { if (stack.length > 1) { const f = stack.pop()!; if (f.nodes.length) cur().nodes.push(wrap(f.nodes, f.count, ':')); } else errors.push({ phrase: 'end repeat', message: '"end repeat" without a matching "repeat N times:"' }); continue; }
    if ((m = /^repeat\s+(?:(?:this|that|the\s+above|all\s+of\s+this|everything)\s+)?(?:(\w+)\s+times?|(twice))$/i.exec(clause))) {
      const n = m[2] ? 2 : num(m[1]) ?? 0;
      if (!check(n, shown)) continue;
      const f = cur();
      if (!f.nodes.length) { errors.push({ phrase: shown, message: `"${shown}": there is nothing before it to repeat` }); continue; }
      const nodes = f.nodes.splice(0, f.nodes.length);
      f.nodes.push(wrap(nodes, n, ' (everything above)'));
      continue;
    }
    // "<clause> N times"
    let times = 1;
    if (!/^(?:wait|pause|sleep|read|stay)\b/i.test(clause) && (m = /^(.*?)\s+(?:(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+times|(twice))$/i.exec(clause))) {
      times = m[3] ? 2 : num(m[2]) ?? 0;
      if (!check(times, shown)) continue;
      clause = m[1]!.trim();
    }
    try {
      const node = parseClause(clause, lits, o, warnings);
      cur().nodes.push(times > 1 ? wrap([node], times, '') : node);
      if (times > 1 && node.engine) warnings.add('A search inside a repeat sends the same query several times in a row; expect CAPTCHAs.');
    } catch (e) {
      if (e instanceof Fail) errors.push({ phrase: e.phrase || shown, message: e.message }); else throw e;
    }
  }
  while (stack.length > 1) { const f = stack.pop()!; if (f.nodes.length) cur().nodes.push(wrap(f.nodes, f.count, ':')); }
  if (!errors.length && !root.nodes.length) errors.push({ phrase: '', message: 'No actions found in the prompt' });
  if (errors.length) return { ok: false, errors };

  const steps = root.nodes.flatMap((n) => n.steps);
  let total = 0; const count = (l: readonly TaskStepNode[]) => { for (const s of l) { total++; if (Array.isArray(s.steps)) count(s.steps as TaskStepNode[]); } };
  count(steps);
  if (total > MAX_TASK_STEPS) return { ok: false, errors: [{ phrase: '', message: `The plan has ${total} steps (max ${MAX_TASK_STEPS})` }] };
  const lint = lintSteps(steps);
  if (lint.length) return { ok: false, errors: lint.map((e) => ({ phrase: e.path, message: `Internal plan error at step ${e.path}: ${e.message}` })) };
  const plan: PlanLine[] = [];
  let n = 0;
  const flat = (nodes: Node[], depth: number) => { for (const nd of nodes) { plan.push({ depth, text: nd.text }); n++; if (nd.children) flat(nd.children, depth + 1); } };
  flat(root.nodes, 0);
  const searches = (function cnt(l: readonly TaskStepNode[], mult: number): number { return l.reduce((a, s) => a + (typeof s.id === 'string' && s.id.startsWith('task:search:') ? mult : 0) + (Array.isArray(s.steps) ? cnt(s.steps as TaskStepNode[], mult * Number(s.count)) : 0), 0); })(steps, 1);
  if (searches > 3) warnings.add(`The plan runs ${searches} searches per profile; search engines rate-limit and challenge repeated queries.`);
  const [minSec, maxSec] = estimate(steps);
  return { ok: true, steps, plan, warnings: [...warnings], estimate: { minSec: Math.round(minSec), maxSec: Math.round(maxSec) }, stepCount: total };
}

export function parseTaskOrThrow(prompt: string, o: ParseOptions = {}): ParseOk {
  const r = parseTask(prompt, o);
  if (!r.ok) throw new TaskParseError(r.errors);
  return r;
}

// ---------------------------------------------------------------- structured steps (API "steps")
export const TASK_STEP_TYPES = new Set(['navigate', 'click', 'hover', 'type', 'pressKey', 'scroll', 'wait', 'randomDelay', 'waitLoad', 'goBack', 'goForward', 'reload', 'openTab', 'closeTab', 'switchTab', 'loop']);
const ABX = /^abx:(?:focused|random-internal|link-text=.{1,100}|result=(?:[1-9]|[12]\d|30))$/;

/** Validate steps that were not produced by the parser (API `steps`): workflow schema + task allow-list + URL/selector rules. */
export function lintTaskSteps(steps: unknown, o: { allowLocal?: boolean } = {}): LintError[] {
  const errs = lintSteps(steps, { maxSteps: MAX_TASK_STEPS, maxDepth: 4 });
  const walk = (list: unknown, prefix: string) => {
    if (!Array.isArray(list)) return;
    list.forEach((raw, i) => {
      const s = raw as Record<string, unknown>;
      const path = prefix ? `${prefix}.${i}` : String(i);
      if (!s || typeof s.type !== 'string') return;
      if (!TASK_STEP_TYPES.has(s.type)) errs.push({ path, message: `step type "${s.type}" is not allowed in a task` });
      if ((s.type === 'navigate' || s.type === 'openTab') && typeof s.url === 'string' && s.url) { const r = safeTaskUrl(s.url, o); if ('error' in r) errs.push({ path, message: `${s.type}: ${r.error}` }); }
      if ((s.type === 'click' || s.type === 'hover' || s.type === 'type') && typeof s.selector === 'string' && /^abx:/i.test(s.selector) && !ABX.test(s.selector)) errs.push({ path, message: `unknown marker selector` });
      if (s.type === 'loop') walk(s.steps, path);
    });
  };
  walk(steps, '');
  return errs;
}
