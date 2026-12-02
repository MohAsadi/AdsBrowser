import { describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { createUiServer } from '../src/ui/index.js';
import { readUi, uiJsFiles } from './ui-support.js';

describe('automation UI (static)', () => {
  const mods = uiJsFiles().filter((f) => f.startsWith('js/features/automation/'));
  it('has the entry feature, the five tabs and the shared kit, registered with ONE line in features/index.js', () => {
    for (const f of ['kit', 'stepeditor', 'workflows', 'robot', 'sync', 'schedules', 'runs']) expect(mods).toContain(`js/features/automation/${f}.js`);
    expect(mods).toContain('js/features/automation/automation.js');
    expect(readUi('js/features/index.js').split('\n').filter((l) => l.includes("automation/automation.js"))).toHaveLength(1);
    expect(readUi('js/features/automation/automation.js')).toMatch(/registerSidebarItem\(\{ id: 'automation', label: \(\) => t\('auto\.main\.nav', 'Automation'\)/);
  });
  it('loads its stylesheet via loadCss and has no inline-style / sink patterns, no URL literals', () => {
    expect(readUi('js/features/automation/kit.js')).toContain("loadCss('automation')");
    for (const f of mods) {
      const src = readUi(f);
      expect(src, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|\.style\b|setAttribute\(\s*['"]style|localStorage|window\.open|\.href\s*=|\.src\s*=|eval\(/);
      expect(src.replace('http://www.w3.org/2000/svg', ''), f).not.toMatch(/https?:\/\//);
    }
    expect(readUi('css/automation.css')).not.toMatch(/@import|url\(/);
  });
  it('screenshots are drawn on a canvas with the session header (no img / blob sources)', () => {
    const kit = readUi('js/features/automation/kit.js');
    expect(kit).toContain('createImageBitmap');
    expect(kit).toContain("'x-abx-session'");
    expect(kit).not.toMatch(/createElement\(['"]img|el\(\s*['"]img/);
  });
  it('the UI server serves /css/automation.css', async () => {
    const ui = createUiServer({ apiUrl: 'http://127.0.0.1:9', apiKey: 'k', port: 0, token: 't' });
    const { port } = await ui.listen();
    try {
      const r = await new Promise<{ s: number; t: string }>((res, rej) => {
        request({ host: '127.0.0.1', port, path: '/css/automation.css' }, (m) => { let t = ''; m.on('data', (c) => (t += c)); m.on('end', () => res({ s: m.statusCode!, t })); }).on('error', rej).end();
      });
      expect(r.s).toBe(200);
      expect(r.t).toContain('.stepeditor');
    } finally { await ui.close(); }
  });
});
