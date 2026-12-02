import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { publicDir, readUi, uiHtml, uiJsFiles } from './ui-support.js';

// Static guard: no user-visible English literal may remain outside t()/tn() (or data-i18n markup) in the localized modules.
// Scope: every UI module except the catalogs and the i18n core (the former PENDING folders are now covered)
// Override with the env var I18N_SCOPE=<csv of path prefixes under js/> (e.g. "features/automation,dialogs") to focus a run.
// A deliberate technical literal (an example value, a brand name...) is exempted with a trailing "// i18n-ok" comment (JS)
// or a data-i18n-ok attribute (HTML).
export const PENDING: string[] = []; // all folders are localized
const scope = (process.env.I18N_SCOPE ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => 'js/' + s.replace(/^js\//, ''));

export const scanned = uiJsFiles().filter((f) => !f.startsWith('js/locales/') && f !== 'js/core/i18n.js'
  && !PENDING.some((p) => f.startsWith(p)) && (scope.length === 0 || scope.some((s) => f.startsWith(s))));

const LIT = String.raw`('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|` + '`(?:[^`\\\\]|\\\\.)*`)';
/** True when a literal reads like UI prose (words), not like an identifier, class, url, enum value or symbol. */
export function natural(raw: string): boolean {
  const s = raw.slice(1, -1);
  if (!/[A-Za-z]{3,}/.test(s)) return false;
  if (/^[a-z][a-z0-9_.:\/-]*$/.test(s)) return false; // lowercase identifier-ish: 'ok', 'err', 'danger', 'host:port'
  if (/^[A-Z0-9_]+$/.test(s)) return false; // CONSTANT / acronym
  if (/^(https?:|\/|\.|#|@)/.test(s)) return false;
  if (/^[\w.-]+$/.test(s) && !/^[A-Z][a-z]/.test(s)) return false; // single token that is not Capitalized prose
  return true;
}
const PATTERNS: Array<[string, RegExp]> = [
  ['text: literal', new RegExp(String.raw`\btext\s*:\s*${LIT}`, 'g')],
  ['textContent = literal', new RegExp(String.raw`\.textContent\s*(?:\+)?=\s*${LIT}`, 'g')],
  ['attribute literal', new RegExp(String.raw`(?:\b(?:placeholder|title|alt|label)|['"]aria-label['"])\s*:\s*${LIT}`, 'g')],
  ['setAttribute literal', new RegExp(String.raw`setAttribute\(\s*['"](?:placeholder|title|aria-label|alt)['"]\s*,\s*${LIT}`, 'g')],
  ['new Error literal', new RegExp(String.raw`new Error\(\s*${LIT}`, 'g')],
  ['ui call literal', new RegExp(String.raw`\b(?:btn|toast|msg|say|alert|confirm|prompt|banner|heading|hint)\(\s*(?:[^()'"\`]*,\s*)?${LIT}`, 'g')],
  ['ui call 2nd literal', new RegExp(String.raw`\b(?:toast|say)\(\s*(?:'[^']*'|"[^"]*"|[\w.$]+)\s*,\s*${LIT}`, 'g')],
  ['new Option literal', new RegExp(String.raw`new Option\(\s*${LIT}`, 'g')],
  ['createDialog title', new RegExp(String.raw`\btitle\s*:\s*${LIT}`, 'g')],
];

export function findJsOffenders(src: string, file: string): string[] {
  const out: string[] = [];
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    if (/i18n-ok/.test(line)) return;
    const code = line.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/\s.*$/, '');
    for (const [name, re] of PATTERNS) {
      re.lastIndex = 0;
      for (const m of code.matchAll(re)) {
        const lit = m[m.length - 1];
        if (/^`/.test(lit) ? /[A-Za-z]{3,}/.test(lit.replace(/\$\{[^}]*\}/g, '')) : natural(lit)) out.push(`${file}:${i + 1}: ${name}: ${lit}`);
      }
    }
  });
  return out;
}

describe('no untranslated user-visible literals', () => {
  it('scans the owned modules', () => { expect(scanned.length).toBeGreaterThan(30 * (scope.length ? 0 : 1)); });

  it('JS modules wrap every UI string in t()/tn()', () => {
    const bad = scanned.flatMap((f) => findJsOffenders(readUi(f), f));
    expect(bad.slice(0, 60)).toEqual([]);
  });

  it('index.html text and text attributes are data-i18n bound', () => {
    if (scope.length && !scope.includes('js/index.html')) return;
    let html = uiHtml();
    html = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
    const bad: string[] = [];
    // elements bound with data-i18n(-ok) consume their own text
    const bound = html.replace(/<([a-zA-Z0-9]+)\b[^>]*\bdata-i18n(?:-ok)?\b[^>]*>[^<]*<\/\1>/g, (m) => m.replace(/>[^<]*</, '><'));
    for (const m of bound.matchAll(/>([^<>]*[A-Za-z]{2,}[^<>]*)</g)) if (m[1].trim()) bad.push('text: ' + m[1].trim());
    for (const m of html.matchAll(/<([a-zA-Z0-9]+)\b([^>]*)>/g)) {
      const attrs = m[2];
      if (/\bdata-i18n-ok\b/.test(attrs)) continue;
      for (const a of [['placeholder', 'data-i18n-placeholder'], ['title', 'data-i18n-title'], ['aria-label', 'data-i18n-aria']]) {
        const v = new RegExp(String.raw`\s${a[0]}="([^"]*)"`).exec(attrs);
        if (v && natural(`"${v[1]}"`) && !new RegExp('\\b' + a[1] + '=').test(attrs)) bad.push(`<${m[1]}> ${a[0]}="${v[1]}"`);
      }
    }
    expect(bad.slice(0, 60)).toEqual([]);
  });

  it('every UI module still parses as an ES module (the extraction rewrote most of them)', () => {
    const bad: string[] = [];
    for (const f of uiJsFiles()) {
      const r = spawnSync(process.execPath, ['--check', join(publicDir, f)], { encoding: 'utf8' });
      if (r.status !== 0) bad.push(`${f}: ${(r.stderr || '').split('\n').filter((l) => /Error/.test(l))[0] ?? 'syntax error'}`);
    }
    expect(bad).toEqual([]);
  });

  it('every module that calls t()/tn()/fmt*() imports it, and never shadows t', () => {
    const bad: string[] = [];
    for (const f of uiJsFiles().filter((x) => !x.startsWith('js/locales/') && x !== 'js/core/i18n.js')) {
      const src = readUi(f).replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/\s.*$/gm, '');
      const imported = new Set([...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']*i18n\.js'/g)].flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop()!)));
      for (const name of ['t', 'tn', 'fmtNumber', 'fmtDate', 'fmtDateTime', 'fmtTime', 'fmtRelative', 'fmtBytes']) {
        if (new RegExp(String.raw`(?<![\w.$])${name}\(`).test(src.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, "''")) && !imported.has(name) && !new RegExp(String.raw`function\s+${name}\b|import\s*{[^}]*\b${name}\b[^}]*}`).test(src)) bad.push(`${f}: uses ${name}() without importing it from core/i18n.js`);
      }
      if (/(?:const|let|var)\s+t\s*=/.test(src) && imported.has('t')) bad.push(`${f}: a local named t shadows the imported t()`);
    }
    expect(bad).toEqual([]);
  });

  it('the heuristic itself flags what it should', () => {
    expect(findJsOffenders("el('b', { text: 'Save profile' })", 'x.js').length).toBe(1);
    expect(findJsOffenders("el('b', { text: t('a.b', 'Save profile') })", 'x.js').length).toBe(0);
    expect(findJsOffenders("throw new Error('Choose a profile');", 'x.js').length).toBe(1);
    expect(findJsOffenders("toast('ok', 'Saved');", 'x.js').length).toBe(1);
    expect(findJsOffenders("el('b', { class: 'danger', text: 'x' })", 'x.js').length).toBe(0);
    expect(findJsOffenders("el('i', { text: 'WebRTC' }) // i18n-ok", 'x.js').length).toBe(0);
  });
});
