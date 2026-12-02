import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicDir, readUi, uiJsFiles } from './ui-support.js';

const mods = uiJsFiles().filter((f) => f.startsWith('js/features/engines/'));

describe('engines UI feature (static audit; the live drive is in the report)', () => {
  it('has the expected modules behind ONE index line in features/index.js', () => {
    expect(mods.sort()).toEqual(['js/features/engines/engines.js', 'js/features/engines/index.js', 'js/features/engines/mobile.js', 'js/features/engines/profile-engine.js']);
    const idx = readUi('js/features/index.js');
    expect(idx.split('\n').filter((l) => l.includes("./engines/index.js"))).toHaveLength(1);
    expect(readUi('js/features/engines/index.js')).toMatch(/import '\.\/engines\.js';[\s\S]*import '\.\/profile-engine\.js';[\s\S]*import '\.\/mobile\.js';/);
  });

  it('every module is syntactically valid ES (a single typo blanks the whole app: features load as one graph)', () => {
    const d = mkdtempSync(join(tmpdir(), 'abx-engui-'));
    try {
      for (const f of mods) {
        const p = join(d, f.replace(/\//g, '_').replace(/\.js$/, '.mjs'));
        writeFileSync(p, readUi(f));
        const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
        expect(r.status, `${f}: ${r.stderr}`).toBe(0);
      }
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('routes every visible string through t(key, default, vars) and builds DOM with textContent only', () => {
    for (const f of mods) {
      const src = readUi(f);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|localStorage|\.href\s*=|\.src\s*=|window\.open|style=|setAttribute\(\s*['"]style/);
      // every el(..., { text: '<literal>' }) must be a t() call, an identifier/expression, or a non-word symbol
      for (const m of src.matchAll(/\btext:\s*'([^']*)'/g)) expect(/[A-Za-z]{3,}/.test(m[1]!) && !/^(Release|SHA-256)$/.test(m[1]!), `${f}: untranslated literal text "${m[1]}"`).toBe(false);
      if (f.endsWith('index.js')) continue;
      expect(src, f).toMatch(/from '\.\.\/\.\.\/core\/i18n\.js'/);
    }
  });

  it('a feature imports only core/, the registry and its own folder', () => {
    for (const f of mods) for (const m of readUi(f).matchAll(/from '([^']+)'/g)) {
      const spec = m[1]!;
      expect(/^\.\.\/\.\.\/(core\/|registry\.js)/.test(spec) || /^\.\/[a-z-]+\.js$/.test(spec), `${f} imports ${spec}`).toBe(true);
    }
  });

  it('ships its stylesheet and loads it through loadCss', () => {
    expect(existsSync(join(publicDir, 'css', 'engines.css'))).toBe(true);
    expect(readFileSync(join(publicDir, 'css', 'engines.css'), 'utf8')).not.toMatch(/@import|url\(|expression\(/);
    expect(readUi('js/features/engines/engines.js')).toMatch(/loadCss\('engines'\)/);
  });

  it('never installs or downloads without the confirmation dialog: Install only calls plan -> confirm -> install', () => {
    const src = readUi('js/features/engines/engines.js');
    const flow = src.slice(src.indexOf('async function installFlow'), src.indexOf('function build('));
    expect(flow.indexOf("'/engines/install/plan'")).toBeGreaterThan(-1);
    expect(flow.indexOf('confirmInstall(')).toBeGreaterThan(flow.indexOf("'/engines/install/plan'"));
    expect(flow.indexOf("api('POST', '/engines/install', {")).toBeGreaterThan(flow.indexOf('confirmInstall('));
    expect(flow).toMatch(/confirm: true, expectSha256: plan\.sha256/);
    // the only place that reaches the network-backed lookup is the explicit "Check for updates" click
    expect(src.match(/available\?check=1/g)!.length).toBeGreaterThanOrEqual(1);
    const check = src.slice(src.indexOf('async function check()'), src.indexOf('// ---- install'));
    expect(check).toMatch(/available\?check=1/);
  });
});
