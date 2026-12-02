// Shared helpers for the UI static-audit tests: the UI script is a tree of ES modules under src/ui/public/js/.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'public');
export const jsDir = join(publicDir, 'js');

/** Every module path relative to public/, e.g. "js/core/api.js" (posix separators), sorted. */
export function uiJsFiles(dir = jsDir): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...uiJsFiles(p));
    else out.push(relative(publicDir, p).split(String.fromCharCode(92)).join('/'));
  }
  return out.sort();
}
export const readUi = (rel: string) => readFileSync(join(publicDir, rel), 'utf8');
/** All modules concatenated (for "no such pattern anywhere in the UI code" assertions). */
// (js/locales/* are pure data catalogs of translated prose: their shape is checked by test/i18n-catalogs.test.ts, so they are not code to audit here)
export const uiJs = () => uiJsFiles().filter((f) => !f.startsWith('js/locales/')).map((f) => `// ==== ${f}\n${readUi(f)}`).join('\n');
export const uiHtml = () => readUi('index.html');
