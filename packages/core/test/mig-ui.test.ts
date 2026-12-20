import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { jsDir, publicDir, readUi, uiJsFiles } from './ui-support.js';

const mods = uiJsFiles().filter((f) => f.startsWith('js/features/migrate/'));
const CATALOGS = ['en', 'es', 'ru', 'pt', 'zh', 'vi'];

describe('Move to another PC UI feature (static audit)', () => {
  it('has the expected modules behind ONE index line in features/index.js', () => {
    expect(mods.sort()).toEqual(['js/features/migrate/desk.js', 'js/features/migrate/index.js', 'js/features/migrate/logic.js', 'js/features/migrate/panel.js', 'js/features/migrate/wizard.js']);
    expect(readUi('js/features/index.js').split('\n').filter((l) => l.includes('./migrate/index.js'))).toHaveLength(1);
    expect(readUi('js/features/migrate/index.js')).toMatch(/import '\.\/panel\.js';/);
  });

  it('every module is syntactically valid ES', () => {
    const d = mkdtempSync(join(tmpdir(), 'abx-migui-'));
    try {
      for (const f of mods) {
        const p = join(d, f.replace(/\//g, '_').replace(/\.js$/, '.mjs'));
        writeFileSync(p, readUi(f));
        const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
        expect(r.status, `${f}: ${r.stderr}`).toBe(0);
      }
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('strict-CSP rules: textContent only, no inline handlers/styles/localStorage, strings through t()', () => {
    for (const f of mods) {
      const src = readUi(f);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|localStorage|\.href\s*=|\.src\s*=|window\.open|style=|setAttribute\(\s*['"]style/);
      for (const m of src.matchAll(/\btext:\s*'([^']*)'/g)) expect(/[A-Za-z]{3,}/.test(m[1]!), `${f}: untranslated literal text "${m[1]}"`).toBe(false);
      if (f.endsWith('panel.js') || f.endsWith('wizard.js')) expect(src, f).toMatch(/from '\.\.\/\.\.\/core\/i18n\.js'/);
    }
  });

  it('a feature imports only core/, the registry and its own folder', () => {
    for (const f of mods) for (const m of readUi(f).matchAll(/from '([^']+)'/g)) {
      const spec = m[1]!;
      expect(/^\.\.\/\.\.\/(core\/|registry\.js)/.test(spec) || /^\.\/[a-z-]+\.js$/.test(spec), `${f} imports ${spec}`).toBe(true);
    }
  });

  it('registers its Settings panel, loads its stylesheet and never stores the passphrase', () => {
    const panel = readUi('js/features/migrate/panel.js');
    expect(panel).toMatch(/registerSettingsPanel\(\{\s*id: 'migrate'/);
    expect(panel).toMatch(/loadCss\('migrate'\)/);
    expect(existsSync(join(publicDir, 'css', 'migrate.css'))).toBe(true);
    expect(readFileSync(join(publicDir, 'css', 'migrate.css'), 'utf8')).not.toMatch(/@import|url\(|expression\(/);
    const wiz = readUi('js/features/migrate/wizard.js');
    expect(wiz).not.toMatch(/sessionStorage|document\.cookie/);
    // password inputs are cleared after use
    expect(wiz).toMatch(/p1\.value = ''; p2\.value = ''/);
    expect(wiz).toMatch(/pass\.value = ''/);
  });

  it('every new key exists in all five catalogs (and en) with identical placeholders', async () => {
    const keys = [...new Set([...mods.map((f) => readUi(f)).join('\n').matchAll(/\bt\('(mig\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]!))];
    expect(keys.length).toBeGreaterThan(100);
    const cats: Record<string, Record<string, string>> = {};
    for (const c of CATALOGS) cats[c] = (await import(pathToFileURL(join(jsDir, 'locales', c + '.js')).href))[c];
    const ph = (s: string) => (s.match(/\{[A-Za-z0-9_]+\}/g) ?? []).sort().join(',');
    for (const k of keys) {
      for (const c of CATALOGS) expect(typeof cats[c]![k], `${c}:${k}`).toBe('string');
      for (const c of CATALOGS.slice(1)) expect(ph(cats[c]![k]!), `${c}:${k}`).toBe(ph(cats.en![k]!));
    }
  });
});

describe('Move to another PC UI logic (pure)', () => {
  const load = async () => import(pathToFileURL(join(jsDir, 'features/migrate/logic.js')).href);
  it('passphrase strength and problems', async () => {
    const m = await load();
    expect(m.strength('short')).toBe(0);
    expect(m.strength('aaaaaaaaaaaaaaaa')).toBe(0);
    expect(m.strength('correct horse battery staple 42!')).toBeGreaterThanOrEqual(3);
    expect(m.strength('abcdefghijkl')).toBeLessThanOrEqual(2);
    expect(m.passphraseProblem('short', 'short')).toBe('short');
    expect(m.passphraseProblem('a long enough passphrase', 'a long enough passphras')).toBe('mismatch');
    expect(m.passphraseProblem('a long enough passphrase', 'a long enough passphrase')).toBe('');
  });
  it('request bodies and progress', async () => {
    const m = await load();
    expect(m.exportBody({ all: true, ids: new Set(), path: 'x.abxmove', password: 'p', includeSecrets: false })).toEqual({ path: 'x.abxmove', password: 'p', includeSecrets: false, includeState: true, includeTrash: false, all: true });
    expect(m.exportBody({ all: false, ids: new Set(['a', 'b']), path: 'x', password: 'p' }).ids).toEqual(['a', 'b']);
    expect(m.importBody({ all: false, ids: new Set(['a']), path: 'x', password: 'p', state: { templates: true, accounts: false }, applySecrets: false })).toEqual({ path: 'x', password: 'p', mode: 'merge', options: { profiles: ['a'], state: { templates: true }, applySecrets: false } });
    expect(m.percent({ bytes: 50, bytesTotal: 200 })).toBe(25);
    expect(m.percent({ profilesDone: 1, profilesTotal: 4 })).toBe(25);
    expect(m.percent({})).toBe(0);
    expect(m.defaultFileName(new Date(2026, 0, 5))).toBe('adsbrowser-move-20260105.abxmove');
    expect(m.ensureExt('a')).toBe('a.abxmove'); expect(m.ensureExt('a.ABXMOVE')).toBe('a.ABXMOVE');
    expect(m.reportCounts([{ status: 'ok', warnings: ['x'] }, { status: 'failed' }])).toEqual({ ok: 1, failed: 1, warnings: 1 });
  });
});
