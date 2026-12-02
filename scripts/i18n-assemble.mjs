#!/usr/bin/env node
// Merges translation fragments (JSON objects: key -> string | { one, few, many, other }) into js/locales/<code>.js.
//   node scripts/i18n-assemble.mjs <code> <fragment.json> [more.json ...]
// Existing catalog entries are kept (fragments win on conflicts); keys are written sorted. The generated file starts with the
// "machine-assisted translation" notice. Used for the initial translation pass and for later sweeps of new feature folders.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadCatalog, JS } from './i18n-check.mjs';

const NAMES = { es: 'Spanish', ru: 'Russian', pt: 'Portuguese (Brazil)', zh: 'Simplified Chinese', vi: 'Vietnamese' };
const [code, ...files] = process.argv.slice(2);
if (!NAMES[code] || files.length === 0) { console.error('usage: i18n-assemble.mjs <es|ru|pt|zh|vi> <fragment.json>...'); process.exit(2); }
const merged = { ...((await loadCatalog(code)) || {}) };
for (const f of files) Object.assign(merged, JSON.parse(readFileSync(f, 'utf8')));
const body = Object.keys(merged).sort().map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(merged[k])},`).join('\n');
writeFileSync(join(JS, 'locales', code + '.js'),
  `// ${NAMES[code]} catalog: machine-assisted translation, review welcome.\n// Keys come from the t()/tn() calls in js/**; {placeholders} must stay intact; plural keys hold CLDR forms. Check with: npm run i18n:check\nexport const ${code} = {\n${body}\n};\n`);
console.log(`${code}: wrote ${Object.keys(merged).length} entries`);
