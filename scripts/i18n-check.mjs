#!/usr/bin/env node
// i18n completeness tool (node, no dependencies).
//   node scripts/i18n-check.mjs [--strict] [--json] [--write-en] [--scope=<csv of path prefixes under js/>] [--exclude=<csv>]
// Statically extracts every t('key', 'English', ...) / tn('key', n, { one:..., other:... }) call under
// packages/core/src/ui/public/js/** and every data-i18n* attribute of index.html, then checks each catalog js/locales/<code>.js:
// every key present, no extra keys, no empty strings, {placeholders} identical, plural forms complete for the locale.
// Folders listed in PENDING (new feature folders still waiting for a localization sweep; currently none) are reported but only fail with --strict.
// --write-en regenerates js/locales/en.js (the English reference built from the code defaults).
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC = join(ROOT, 'packages', 'core', 'src', 'ui', 'public');
export const JS = join(PUBLIC, 'js');
export const LOCALES = ['es', 'ru', 'pt', 'zh', 'vi'];
export const PENDING = []; // folders still waiting for a localization sweep (none: every folder is translated)
const INTL = { es: 'es', ru: 'ru', pt: 'pt-BR', zh: 'zh-CN', vi: 'vi' };

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else if (e.name.endsWith('.js')) out.push(p);
  }
  return out.sort();
}
const rel = (p) => relative(JS, p).split(sep).join('/');
const inFolder = (file, folders) => folders.some((f) => file === f || file.startsWith(f.endsWith('/') ? f : f + '/'));
const folderOf = (f) => (f === 'index.html' ? 'index.html' : f.replace(/^js\//, '').split('/').slice(0, f.startsWith('js/features/') ? 2 : 1).join('/'));

// ---- string literal decoding ('..', "..", `..` without ${}) ----
const LIT = String.raw`(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|` + '`(?:[^`\\\\$]|\\\\.|\\$(?!\\{))*`)';
const ESC = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
function decode(lit) {
  const body = lit.slice(1, -1);
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/gs, (m, c) => {
    if (c[0] === 'u' && c.length > 1) return String.fromCodePoint(parseInt(c.startsWith('u{') ? c.slice(2, -1) : c.slice(1), 16));
    if (c[0] === 'x' && c.length > 1) return String.fromCharCode(parseInt(c.slice(1), 16));
    return c in ESC ? ESC[c] : c;
  });
}
const KEY = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_-]+)+$/;

/** Extracts t()/tn() calls from one module's source. Returns { entries: [{key, en|forms, file, line}], problems: [] }. */
export function extractJs(src, file) {
  const entries = [], problems = [];
  const lineOf = (i) => src.slice(0, i).split('\n').length;
  const T = new RegExp(String.raw`(?<![\w.$])t\(\s*(${LIT})\s*,\s*(${LIT})`, 'g');
  for (const m of src.matchAll(T)) entries.push({ key: decode(m[1]), en: decode(m[2]), file, line: lineOf(m.index) });
  const TN = new RegExp(String.raw`(?<![\w.$])tn\(\s*(${LIT})\s*,\s*[^,{}]+,\s*\{`, 'g');
  for (const m of src.matchAll(TN)) {
    // parse the forms object literal sequentially (string values may themselves contain braces such as {n})
    const forms = {};
    const FORM = new RegExp(String.raw`\s*(zero|one|two|few|many|other)\s*:\s*(${LIT})\s*,?`, 'y');
    FORM.lastIndex = m.index + m[0].length;
    for (let f = FORM.exec(src); f; f = FORM.exec(src)) forms[f[1]] = decode(f[2]);
    entries.push({ key: decode(m[1]), forms, file, line: lineOf(m.index) });
  }
  // every call must have been understood: compare raw t( / tn( call count (strings and comments blanked) with the matches
  const stripped = src.replace(new RegExp(LIT, 'g'), '""').replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const rawCalls = (stripped.match(/(?<![\w.$])tn?\(/g) || []).length;
  if (rawCalls > entries.length) {
    problems.push(`${file}: ${rawCalls - entries.length} t()/tn() call(s) with a non-literal key/default or plural form (keys and English defaults must be plain string literals)`);
  }
  return { entries, problems };
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', mdash: '—', ndash: '–', times: '×', rarr: '→', larr: '←', laquo: '«', raquo: '»', bull: '•', copy: '©' };
function decodeEntities(s, file, problems) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    if (e in NAMED) return NAMED[e];
    problems.push(`${file}: unknown HTML entity ${m}`);
    return m;
  });
}
/** Extracts data-i18n / data-i18n-placeholder|title|aria attributes from index.html. */
export function extractHtml(src, file) {
  const entries = [], problems = [];
  const lineOf = (i) => src.slice(0, i).split('\n').length;
  const TAG = /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*\bdata-i18n[^>]*)>/g;
  for (const m of src.matchAll(TAG)) {
    const tag = m[1], attrs = m[2], line = lineOf(m.index);
    const get = (n) => { const a = new RegExp(String.raw`(?:^|\s)${n}="([^"]*)"`).exec(attrs); return a ? decodeEntities(a[1], file, problems) : null; };
    const key = get('data-i18n');
    if (key !== null) {
      const close = src.indexOf('</' + tag + '>', m.index + m[0].length);
      const inner = close < 0 ? '' : src.slice(m.index + m[0].length, close);
      if (/</.test(inner)) problems.push(`${file}:${line}: data-i18n element <${tag}> must contain plain text only (wrap the text in its own <span>)`);
      else if (/\n/.test(inner) || inner !== inner.trim()) problems.push(`${file}:${line}: data-i18n element <${tag}> text must be on one line without surrounding whitespace`);
      else entries.push({ key, en: decodeEntities(inner, file, problems), file, line });
    }
    for (const [data, attr] of [['data-i18n-placeholder', 'placeholder'], ['data-i18n-title', 'title'], ['data-i18n-aria', 'aria-label']]) {
      const k = get(data);
      if (k === null) continue;
      const en = get(attr);
      if (en === null) problems.push(`${file}:${line}: ${data} without a ${attr} attribute holding the English text`);
      else entries.push({ key: k, en, file, line });
    }
  }
  return { entries, problems };
}

const placeholders = (s) => [...new Set([...String(s).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))].sort();
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Collects the key table for the given scope (path prefixes under js/, 'index.html' for the markup; empty = everything). */
export function collect({ scope, exclude = [] } = {}) {
  const keys = new Map(), problems = [];
  const all = !scope || scope.length === 0;
  const sources = walk(JS).map((p) => ({ p, f: rel(p) }))
    .filter(({ f }) => !f.startsWith('locales/') && f !== 'core/i18n.js')
    .filter(({ f }) => all || inFolder(f, scope))
    .filter(({ f }) => !inFolder(f, exclude))
    .map(({ p, f }) => ['js/' + f, readFileSync(p, 'utf8'), extractJs]);
  if (all || scope.includes('index.html')) sources.push(['index.html', readFileSync(join(PUBLIC, 'index.html'), 'utf8'), extractHtml]);
  for (const [file, src, fn] of sources) {
    const r = fn(src, file);
    problems.push(...r.problems);
    for (const e of r.entries) {
      if (!KEY.test(e.key)) { problems.push(`${e.file}:${e.line}: bad key "${e.key}" (expected area.name, e.g. dlg.create.title)`); continue; }
      const cur = keys.get(e.key);
      const sig = JSON.stringify(e.forms || e.en);
      if (!cur) keys.set(e.key, { key: e.key, en: e.en, forms: e.forms, sig, files: new Set([e.file]) });
      else {
        cur.files.add(e.file);
        if (cur.sig !== sig) problems.push(`${e.file}:${e.line}: key "${e.key}" is used with different English defaults (also in ${[...cur.files][0]})`);
      }
    }
  }
  return { keys, problems };
}

export async function loadCatalog(code) {
  const file = join(JS, 'locales', code + '.js');
  if (!existsSync(file)) return null;
  const mod = await import(pathToFileURL(file).href + '?t=' + Date.now());
  return mod[code] || mod.default || null;
}

export function enReference(keys) {
  const out = {};
  for (const k of [...keys.keys()].sort()) { const v = keys.get(k); out[k] = v.forms ? { ...v.forms } : v.en; }
  return out;
}

/** Full check. Returns { problems, perLocale, perFolder, total, keys }. */
export async function check({ scope, exclude, strict = false, locales = LOCALES } = {}) {
  const { keys, problems } = collect({ scope, exclude });
  const pendingKey = (v) => !strict && [...v.files].every((f) => inFolder(f.replace(/^js\//, ''), PENDING));
  const perLocale = {};
  const perFolder = {};
  for (const v of keys.values()) for (const f of v.files) { (perFolder[folderOf(f)] ??= { keys: 0, translated: Object.fromEntries(locales.map((l) => [l, 0])) }).keys++; }
  for (const code of locales) {
    const cat = await loadCatalog(code);
    const r = { present: 0, missing: [], pendingMissing: [], unused: [], errors: [] };
    perLocale[code] = r;
    if (!cat) { r.errors.push(`catalog js/locales/${code}.js is missing or exports nothing`); continue; }
    for (const [k, v] of keys) {
      const have = cat[k];
      if (have === undefined) { (pendingKey(v) ? r.pendingMissing : r.missing).push(k); continue; }
      r.present++;
      for (const f of v.files) perFolder[folderOf(f)].translated[code]++;
      if (v.forms) {
        if (typeof have !== 'object' || have === null) { r.errors.push(`${k}: plural key needs an object of forms`); continue; }
        const allowed = placeholders(Object.values(v.forms).join(' ')).concat('n');
        for (const c of new Intl.PluralRules(INTL[code]).resolvedOptions().pluralCategories) {
          if (typeof have[c] !== 'string' || !have[c].trim()) r.errors.push(`${k}: missing/empty plural form "${c}"`);
        }
        for (const [f, s] of Object.entries(have)) for (const p of placeholders(s)) if (!allowed.includes(p)) r.errors.push(`${k}.${f}: unknown placeholder {${p}}`);
      } else {
        if (typeof have !== 'string' || !have.trim()) { r.errors.push(`${k}: empty or non-string translation`); continue; }
        if (!same(placeholders(have), placeholders(v.en))) r.errors.push(`${k}: placeholders {${placeholders(have)}} differ from English {${placeholders(v.en)}}`);
      }
    }
    // extra keys only make sense when the whole code base was scanned
    if (!scope || scope.length === 0) for (const k of Object.keys(cat)) if (!keys.has(k)) r.unused.push(k);
  }
  const all = [...problems];
  for (const [code, r] of Object.entries(perLocale)) {
    for (const k of r.missing) all.push(`${code}: missing key ${k}`);
    for (const k of r.unused) all.push(`${code}: unused key ${k}`);
    for (const e of r.errors) all.push(`${code}: ${e}`);
  }
  return { problems: all, perLocale, perFolder, total: keys.size, keys };
}

const csv = (a) => (a ? a.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
async function main() {
  const args = process.argv.slice(2);
  const opt = (n) => { const a = args.find((x) => x.startsWith('--' + n + '=')); return a ? a.slice(n.length + 3) : undefined; };
  const strict = args.includes('--strict');
  if (args.includes('--write-en')) {
    const { keys } = collect({});
    const body = Object.entries(enReference(keys)).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n');
    writeFileSync(join(JS, 'locales', 'en.js'), `// GENERATED by scripts/i18n-check.mjs --write-en from the t()/tn() defaults in the code. Reference only: English is the in-code default.\nexport const en = {\n${body}\n};\n`);
    console.log(`wrote js/locales/en.js (${keys.size} keys)`);
    return;
  }
  const rep = await check({ scope: csv(opt('scope')), exclude: csv(opt('exclude')), strict });
  if (args.includes('--json')) { const { keys, ...rest } = rep; void keys; console.log(JSON.stringify(rest, null, 1)); }
  else {
    console.log(`keys extracted: ${rep.total}`);
    const areas = {};
    for (const k of rep.keys.keys()) areas[k.split('.')[0]] = (areas[k.split('.')[0]] || 0) + 1;
    console.log('per area: ' + Object.entries(areas).sort().map(([a, n]) => `${a}=${n}`).join(' '));
    for (const [c, r] of Object.entries(rep.perLocale)) console.log(`${c}: ${r.present} translated, ${r.missing.length} missing, ${r.pendingMissing.length} missing in pending folders, ${r.unused.length} unused, ${r.errors.length} errors`);
    console.log('coverage per folder (keys used there / translated per locale):');
    for (const [d, v] of Object.entries(rep.perFolder).sort()) console.log(`  ${d}: ${v.keys} keys; ` + Object.entries(v.translated).map(([l, n]) => `${l} ${n}`).join(', ') + (PENDING.includes(d) ? '  [pending sweep]' : ''));
    for (const p of rep.problems.slice(0, 200)) console.log('PROBLEM ' + p);
    if (rep.problems.length > 200) console.log(`... ${rep.problems.length - 200} more`);
  }
  process.exit(rep.problems.length ? 1 : 0);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
