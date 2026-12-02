import { describe, expect, it } from 'vitest';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { jsDir, publicDir, readUi, uiHtml, uiJs, uiJsFiles } from './ui-support.js';

// Static module graph of the UI: every import resolves to an existing file under js/, nothing is cyclic, nothing is orphaned.
const files = uiJsFiles();
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"\n;]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

function importsOf(f: string): string[] {
  const src = readUi(f);
  return [...[...src.matchAll(IMPORT_RE)].map((m) => m[1]), ...[...src.matchAll(DYNAMIC_RE)].map((m) => m[1])];
}
const resolveImport = (from: string, spec: string) => posix.normalize(posix.join(posix.dirname(from), spec));

describe('UI module graph', () => {
  it('has the expected layout', () => {
    for (const f of ['js/app.js', 'js/registry.js', 'js/features/index.js', 'js/core/api.js', 'js/core/state.js', 'js/core/dom.js', 'js/core/toast.js', 'js/core/dialog.js', 'js/core/store.js']) expect(files, f).toContain(f);
    expect(files.length).toBeGreaterThan(30);
  });

  it('every import is relative, ends in .js, stays under js/ and exists', () => {
    for (const f of files) {
      for (const spec of importsOf(f)) {
        expect(spec, `${f}: ${spec}`).toMatch(/^\.\.?\/[A-Za-z0-9_./-]+\.js$/);
        const target = resolveImport(f, spec);
        expect(target.startsWith('js/'), `${f} -> ${target}`).toBe(true);
        expect(files, `${f} imports missing ${target}`).toContain(target);
      }
    }
  });

  it('has no import cycles (core/ and the registry are leaves of the graph)', () => {
    const graph = new Map(files.map((f) => [f, importsOf(f).map((s) => resolveImport(f, s))]));
    const state = new Map<string, number>(); // 1 = visiting, 2 = done
    const stack: string[] = [];
    const visit = (f: string) => {
      if (state.get(f) === 2) return;
      if (state.get(f) === 1) throw new Error('import cycle: ' + [...stack.slice(stack.indexOf(f)), f].join(' -> '));
      state.set(f, 1); stack.push(f);
      for (const t of graph.get(f) ?? []) visit(t);
      stack.pop(); state.set(f, 2);
    };
    for (const f of files) visit(f);
    // layering: core/* never imports views/, dialogs/ or features/; only app.js imports features/
    for (const [f, deps] of graph) {
      if (f.startsWith('js/core/')) for (const d of deps) expect(/^js\/(views|dialogs|features)\//.test(d), `${f} -> ${d}`).toBe(false);
      if (f !== 'js/app.js') for (const d of deps) expect(d === 'js/features/index.js', `${f} -> ${d}`).toBe(false);
      // A feature may import only core/ + the registry, plus its OWN subfolder (js/features/<name>/*.js, so a feature can be split into files behind one index line).
      if (f.startsWith('js/features/') && f !== 'js/features/index.js') {
        const own = posix.dirname(f) !== 'js/features' ? posix.dirname(f) + '/' : null;
        for (const d of deps) {
          const otherFeature = /^js\/features\/(?!index)/.test(d) && !(own && d.startsWith(own));
          expect(otherFeature || /^js\/(views|dialogs)\//.test(d), `${f} -> ${d}`).toBe(false);
        }
      }
    }
  });

  it('every module is reachable from app.js (no orphans), and index.html only loads js/app.js', () => {
    const graph = new Map(files.map((f) => [f, importsOf(f).map((s) => resolveImport(f, s))]));
    const seen = new Set<string>();
    const walk = (f: string) => { if (seen.has(f)) return; seen.add(f); for (const t of graph.get(f) ?? []) walk(t); };
    walk('js/app.js');
    expect(files.filter((f) => !seen.has(f))).toEqual([]);
    const scripts = [...uiHtml().matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
    expect(scripts).toEqual(['<script src="/js/app.js" type="module">']);
    expect(uiHtml()).not.toMatch(/src="\/app\.js"/);
  });

  it('modules contain no HTML sinks, inline handlers or style attributes', () => {
    for (const f of files.filter((x) => !x.startsWith('js/locales/'))) { // catalogs are data (see i18n-catalogs.test.ts)
      const src = readUi(f);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|createContextualFragment|srcdoc/);
      expect(src, f).not.toMatch(/setAttribute\(\s*['"]style['"]|\.cssText|\.on[a-z]+\s*=\s*function|\bon(click|change|input|submit)\s*=\s*['"]/);
      expect(src, f).not.toMatch(/localStorage/);
      expect(src.replace('http://www.w3.org/2000/svg', ''), f).not.toMatch(/https?:\/\//); // the SVG namespace is not a network URL
    }
    expect(uiJs()).not.toMatch(/\.href\s*=|\.src\s*=|window\.open/);
  });

  it('the registry rejects duplicate ids and orders entries', async () => {
    const reg = await import(pathToFileURL(join(jsDir, 'registry.js')).href + '?t=' + Date.now());
    reg.registerSidebarItem({ id: 'a', label: 'A', order: 20, section: 'tools' });
    reg.registerSidebarItem({ id: 'b', label: 'B', order: 10, section: 'tools' });
    expect(() => reg.registerSidebarItem({ id: 'a', label: 'dup' })).toThrow(/duplicate/);
    expect(reg.sidebarItems('tools').map((i: { id: string }) => i.id)).toEqual(['b', 'a']);
    reg.registerKebabItem({ id: 'k1', order: 2, build: () => ({ label: 'Two', fn() {}, separatorBefore: true }) });
    reg.registerKebabItem({ id: 'k0', order: 1, build: () => ({ label: 'One', fn() {} }) });
    reg.registerKebabItem({ id: 'kn', order: 3, build: () => null });
    expect(reg.kebabItemsFor({}).map((i: unknown) => (typeof i === 'string' ? i : (i as { label: string }).label))).toEqual(['One', '-', 'Two']);
    let inits = 0;
    reg.registerInit(() => { inits++; });
    reg.runInits(); reg.runInits();
    expect(inits).toBe(1);
    await expect(Promise.resolve().then(() => reg.openDialog('nope'))).rejects.toThrow(/unknown dialog/);
    expect(publicDir).toBeTruthy(); expect(dirname(jsDir)).toBe(publicDir);
  });
});
