// Package the desktop app: dist-desktop/AdsBrowser-win32-x64/AdsBrowser.exe  (run `npm run build` first; this script does it if dist is missing)
//   node scripts/desktop-package.mjs
// The patched engine is NOT bundled. If I:\AdsBrowser\.env (or ABX_ENGINE_PATH in the environment) points at an existing chrome.exe,
// its absolute path is recorded as the packaged default `enginePath` (users can still override it via config.json / the menu).
import { execFileSync, execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const out = join(root, 'dist-desktop');
const stage = join(out, 'stage');
const core = join(root, 'packages', 'core');
const desk = join(root, 'packages', 'desktop');

if (!existsSync(join(core, 'dist', 'main.js'))) execSync('npm run build', { cwd: root, stdio: 'inherit' });

// 1. stage
rmSync(stage, { recursive: true, force: true });
const appDir = join(stage, 'app'), beDir = join(stage, 'backend');
mkdirSync(join(appDir, 'src'), { recursive: true });
mkdirSync(beDir, { recursive: true });

execSync(`node "${join(root, 'scripts', 'desktop-icon.mjs')}" "${join(desk, 'src')}"`, { cwd: root, stdio: 'inherit' });
for (const f of readdirSync(join(desk, 'src'))) cpSync(join(desk, 'src', f), join(appDir, 'src', f));

const dpkg = JSON.parse(readFileSync(join(desk, 'package.json'), 'utf8'));
writeFileSync(join(appDir, 'package.json'), JSON.stringify({
  name: 'adsbrowser', productName: 'AdsBrowser', version: dpkg.version, description: dpkg.description, main: 'src/main.cjs', author: 'AdsBrowser',
}, null, 2));

// default engine path (build time, from .env / environment)
function readEnvFile() {
  const o = {};
  try { for (const l of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) { const m = /^\s*(?:export\s+)?(ABX_[A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(l); if (m) o[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2'); } } catch { /* no .env */ }
  return o;
}
const enginePath = process.env.ABX_ENGINE_PATH || readEnvFile().ABX_ENGINE_PATH;
const defaults = {};
if (enginePath && /chrome\.exe$/i.test(enginePath) && existsSync(enginePath)) defaults.enginePath = resolve(enginePath);
writeFileSync(join(appDir, 'src', 'defaults.json'), JSON.stringify(defaults, null, 2));
console.log(defaults.enginePath ? `default engine: ${defaults.enginePath}` : 'no engine path recorded (stock Chrome/Edge fallback)');

// backend: dist + UI assets where ui/index.ts looks for them (dist/ui/../../src/ui/public) + runtime deps only
cpSync(join(core, 'dist'), join(beDir, 'dist'), { recursive: true, filter: (s) => !/\.(d\.ts|map)$/.test(s) });
cpSync(join(core, 'src', 'ui', 'public'), join(beDir, 'src', 'ui', 'public'), { recursive: true });
const cpkg = JSON.parse(readFileSync(join(core, 'package.json'), 'utf8'));
writeFileSync(join(beDir, 'package.json'), JSON.stringify({ name: 'abx-backend', version: cpkg.version, private: true, type: 'module', dependencies: cpkg.dependencies ?? {} }, null, 2));
execSync('npm install --omit=dev --no-audit --no-fund --no-workspaces --package-lock=false', { cwd: beDir, stdio: 'inherit' });
if (!existsSync(join(beDir, 'node_modules'))) throw new Error('backend node_modules missing after npm install');
cpSync(join(root, 'README.md'), join(stage, 'README.md'));

// 2. package
const { packager } = await import('@electron/packager');
const electronVersion = require('electron/package.json').version;
const paths = await packager({
  dir: appDir, out, name: 'AdsBrowser', platform: 'win32', arch: 'x64', electronVersion, overwrite: true, asar: true, prune: false,
  icon: join(desk, 'src', 'icon.ico'), appVersion: dpkg.version,
  extraResource: [beDir, join(stage, 'README.md')],
  win32metadata: { CompanyName: 'AdsBrowser', FileDescription: 'AdsBrowser', ProductName: 'AdsBrowser', InternalName: 'AdsBrowser', OriginalFilename: 'AdsBrowser.exe' },
  quiet: false,
});
const dir = paths[0];
console.log('packaged:', dir);
const exe = join(dir, 'AdsBrowser.exe');
if (!existsSync(exe)) throw new Error('AdsBrowser.exe missing');
function size(p) { let n = 0; for (const e of readdirSync(p, { withFileTypes: true })) { const q = join(p, e.name); n += e.isDirectory() ? size(q) : statSync(q).size; } return n; }
console.log(`exe: ${exe}\nsize: ${(size(dir) / 1048576).toFixed(0)} MiB (unpacked folder)`);
