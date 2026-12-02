import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { publicDir, readUi, uiJsFiles } from './ui-support.js';

describe('accounts UI (static)', () => {
  const files = uiJsFiles().filter((f) => f.startsWith('js/features/accounts/'));
  const src = files.map((f) => readUi(f)).join('\n');
  it('is wired through exactly one line of features/index.js and loads its stylesheet', () => {
    expect(files.sort()).toEqual(['accounts', 'clip', 'form', 'import', 'index', 'login', 'totp'].map((n) => `js/features/accounts/${n}.js`));
    expect(readUi('js/features/index.js').split('\n').filter((l) => l.includes("'./accounts/index.js'"))).toHaveLength(1);
    expect(existsSync(join(publicDir, 'css', 'accounts.css'))).toBe(true);
    expect(src).toContain("loadCss('accounts')");
  });
  it('registers the kebab item, dialog and profile tab; every visible string goes through t()', () => {
    expect(src).toMatch(/registerKebabItem\(\{ id: 'accounts'/);
    expect(src).toMatch(/registerDialog\(\{\s*id: 'accounts'/);
    expect(src).toMatch(/registerProfileTab\(\{ id: 'accounts'/);
    expect(src).not.toMatch(/text: '[A-Z][a-z]+ [a-z]+/); // no raw English literal as element text
  });
  it('secrets: password fields are type=password, reveal asks for confirmation, clipboard is cleared after 30 s, nothing stored in the browser', () => {
    expect(readUi('js/features/accounts/form.js')).toContain("type: 'password'");
    expect(readUi('js/features/accounts/form.js')).toContain('askConfirm');
    expect(readUi('js/features/accounts/accounts.js')).toContain('confirm: true');
    expect(readUi('js/features/accounts/clip.js')).toMatch(/CLEAR_MS = 30000/);
    expect(readUi('js/features/accounts/clip.js')).toContain("writeText('')");
    expect(src).not.toMatch(/sessionStorage|indexedDB|document\.cookie/);
  });
  it('the countdown ring uses SVG attributes, never inline styles', () => {
    const t = readUi('js/features/accounts/totp.js');
    expect(t).toContain('stroke-dashoffset');
    expect(t).not.toMatch(/\.style\b|style=/);
  });
});
