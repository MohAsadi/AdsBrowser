// End-to-end test of the PACKAGED desktop app (npm run desktop:build first):  node scripts/desktop-test.mjs
// Uses a throwaway data dir + userData dir in the OS temp dir and a throwaway password (never the real %APPDATA%\AdsBrowser).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const { _electron } = require('playwright-core');
const exe = process.env.ABX_DESKTOP_EXE || join(root, 'dist-desktop', 'AdsBrowser-win32-x64', 'AdsBrowser.exe');
if (!existsSync(exe)) { console.error(`missing ${exe}; run npm run desktop:build`); process.exit(2); }

const tmp = mkdtempSync(join(tmpdir(), 'abx-desktop-test-'));
const dataDir = join(tmp, 'data'), userDir = join(tmp, 'user');
const scripts = join(tmp, 'ps'); // helper scripts live in the temp dir (not the data dir)
const PASSWORD = 'throwaway-' + Math.random().toString(36).slice(2, 10);
let failures = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error(`timeout: ${what}`); await sleep(400); } }

// ---------- OS helpers (PowerShell) ----------
import { mkdirSync } from 'node:fs';
mkdirSync(scripts, { recursive: true });
writeFileSync(join(scripts, 'procs.ps1'), `Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; ppid=$_.ParentProcessId; name=$_.Name; cmd=$_.CommandLine } } | ConvertTo-Json -Compress`);
writeFileSync(join(scripts, 'wins.ps1'), `Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class W { public delegate bool CB(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumWindows(CB cb, IntPtr l);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 public static List<string> All(){ var r=new List<string>(); EnumWindows((h,l)=>{ if(IsWindowVisible(h)){ uint p; GetWindowThreadProcessId(h,out p); var t=new StringBuilder(256); GetWindowText(h,t,256); var c=new StringBuilder(256); GetClassName(h,c,256); r.Add(p+"|"+c+"|"+t);} return true;}, IntPtr.Zero); return r; } }
"@
[W]::All() | ConvertTo-Json -Compress`);
const ps = (f) => { const o = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, f)], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 }).trim(); const j = o ? JSON.parse(o) : []; return Array.isArray(j) ? j : [j]; };
const procs = () => ps('procs.ps1');
const wins = () => ps('wins.ps1').map((s) => { const [pid, cls, ...t] = s.split('|'); return { pid: Number(pid), cls, title: t.join('|') }; });
function descendants(rootPid, all = procs()) {
  const set = new Set([rootPid]); let grew = true;
  while (grew) { grew = false; for (const p of all) if (set.has(p.ppid) && !set.has(p.pid)) { set.add(p.pid); grew = true; } }
  return all.filter((p) => set.has(p.pid));
}
const lc = tmp.toLowerCase();
const mine = (p) => (p.cmd || '').toLowerCase().includes(lc) && !/[\\/]ps[\\/](procs|wins)\.ps1/.test(p.cmd || '');
const seen = new Map(); // pid -> cmd of every process of this test's tree (the backend's command line does not contain the temp dir)
const remember = (list) => { for (const p of list) seen.set(p.pid, p.cmd || ''); };
function survivors() { return procs().filter((p) => mine(p) || (seen.has(p.pid) && seen.get(p.pid) === (p.cmd || ''))); }

let app;
try {
  console.log(`exe: ${exe}\ntemp: ${tmp}`);
  const env = { ...process.env, ABX_DATA_DIR: dataDir, ABX_USER_DATA_DIR: userDir, ABX_DESKTOP_TEST_PASSWORD: PASSWORD, ABX_DESKTOP_AUTO_CONFIRM: '1', ABX_ENGINE: process.env.ABX_TEST_ENGINE || 'stock' };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ABX_PASSWORD; delete env.ABX_API_KEY; delete env.ABX_UI_TOKEN;
  app = await _electron.launch({ executablePath: exe, env, timeout: 60000 });
  // Playwright starts the exe through cmd.exe; the app process is its AdsBrowser.exe child (no --type flag).
  const appPid = await until(() => procs().find((p) => p.ppid === app.process().pid && /^AdsBrowser\.exe$/i.test(p.name))?.pid, 30000, 'app process');

  // 1. dashboard without any token/port prompt
  const page = await until(async () => app.windows().find((w) => /^http:\/\/127\.0\.0\.1:\d+\//.test(w.url())), 90000, 'main window on the UI origin');
  await page.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  ok(await page.locator('#login').isHidden(), 'dashboard shown; no token prompt (#login hidden)');
  ok(!/token=/.test(page.url()), 'token fragment scrubbed from the address');
  ok((await page.title()) !== '' && (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()))).every((t) => t === 'AdsBrowser'), 'native window title is AdsBrowser');
  const prefs = await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; return { wc: w.webContents.getWebPreferences?.() ?? null, min: w.getMinimumSize() }; });
  ok(prefs.min[0] >= 1000 && prefs.min[1] >= 640, `min size ${prefs.min.join('x')}`);

  // 2. process tree: no console / terminal windows
  const tree = descendants(appPid); remember(tree);
  console.log('process tree:'); for (const p of tree) console.log(`   ${p.pid} <- ${p.ppid}  ${p.name}  ${(p.cmd || '').replace(tmp, '<tmp>').slice(0, 110)}`);
  const treePids = new Set(tree.map((p) => p.pid));
  const backend = tree.find((p) => /backend[\\/]dist[\\/]main\.js/i.test(p.cmd || ''));
  ok(!!backend, `backend child process found (pid ${backend?.pid})`);
  ok(!tree.some((p) => /^(conhost|cmd|powershell|pwsh|node|wt|openconsole)\.exe$/i.test(p.name)), 'no conhost/cmd/powershell/node process in the tree');
  const w1 = wins().filter((w) => treePids.has(w.pid));
  console.log('visible top-level windows of the tree:'); for (const w of w1) console.log(`   pid ${w.pid} class ${w.cls} title "${w.title}"`);
  ok(w1.length > 0 && w1.every((w) => w.pid === appPid && w.cls === 'Chrome_WidgetWin_1'), 'only the AdsBrowser window(s) are visible; the backend and every other descendant have none');
  ok(!w1.some((w) => /ConsoleWindowClass|CASCADIA/.test(w.cls)), 'no console-class window');

  // 3. create a profile through the UI
  await page.getByRole('button', { name: /Add profile/ }).first().click();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('DesktopTest1');
  await page.getByRole('button', { name: /^(Create|Save)$/ }).click();
  const launchBtn = page.getByRole('button', { name: /Launch.*DesktopTest1/ });
  await launchBtn.waitFor({ timeout: 30000 });
  ok(true, 'profile created through the UI');

  // 4. launch: real browser process with the profile's user-data-dir
  await launchBtn.click();
  const udd = (p) => /chrome\.exe|msedge\.exe/i.test(p.name) && mine(p) && /--user-data-dir/i.test(p.cmd || '') && !/--type=/.test(p.cmd || '');
  const bp = await until(() => procs().find(udd), 90000, 'browser process with the profile user-data-dir');
  remember(descendants(appPid));
  ok(!!bp, `browser process started (pid ${bp.pid}: ${bp.name}) with user-data-dir inside the test data dir`);
  const w2 = wins().filter((w) => w.pid === bp.pid);
  ok(w2.length > 0, `browser has a visible window ("${w2[0]?.title ?? ''}")`);
  const stopBtn = page.getByRole('button', { name: /Stop.*DesktopTest1/ });
  await stopBtn.waitFor({ timeout: 30000 });

  // 5. stop
  await stopBtn.click();
  await until(() => !procs().some(udd), 60000, 'browser process to end after Stop');
  ok(true, 'Stop ended the browser process');
  await page.getByRole('button', { name: /Launch.*DesktopTest1/ }).waitFor({ timeout: 30000 });

  // 6. close with a running profile -> confirmation (auto-accepted by the test hook) -> everything gone
  await page.getByRole('button', { name: /Launch.*DesktopTest1/ }).click();
  await until(() => procs().find(udd), 90000, 'browser process (second launch)');
  const backendPid = backend.pid;
  const closed = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await Promise.race([closed, sleep(60000).then(() => { throw new Error('app did not exit after window close'); })]);
  ok(true, 'app exited after closing the window');
  const log = readFileSync(join(userDir, 'logs', 'desktop.log'), 'utf8');
  ok(/confirm-close running=1/.test(log), 'closing with a running profile showed the confirmation (running=1)');
  await sleep(1500);
  const left = survivors();
  ok(left.length === 0, `no backend/browser process of this test remains${left.length ? ': ' + left.map((p) => `${p.pid} ${p.name}`).join(', ') : ''}`);
  ok(!procs().some((p) => p.pid === backendPid && /backend/i.test(p.cmd || '')), 'backend pid is gone');
  ok(!log.includes(PASSWORD), 'password never appears in the log');
  ok(!/[0-9a-f]{64}/.test(log), 'no 64-hex secret (api key / ui token) in the log');

  // ---------- phase 2: the real unlock screen (create -> close -> wrong password -> right password) ----------
  console.log('phase 2: unlock screen');
  const d2 = join(tmp, 'data2'), u2 = join(tmp, 'user2'), PW2 = 'second-' + Math.random().toString(36).slice(2, 10);
  const env2 = { ...env, ABX_DATA_DIR: d2, ABX_USER_DATA_DIR: u2 };
  delete env2.ABX_DESKTOP_TEST_PASSWORD;
  const unlockPage = async (a) => until(() => a.windows().find((w) => /unlock\.html/.test(w.url())), 60000, 'unlock window');
  const mainPage = async (a) => until(() => a.windows().find((w) => /^http:\/\/127\.0\.0\.1:\d+\//.test(w.url())), 90000, 'main window');
  app = await _electron.launch({ executablePath: exe, env: env2, timeout: 60000 });
  let up = await unlockPage(app);
  await up.waitForFunction(() => document.getElementById('title').textContent !== 'AdsBrowser');
  ok((await up.textContent('#title')) === 'Create master password', 'first run shows "Create master password"');
  ok(await up.locator('#pw2').isVisible() && /cannot be recovered/.test(await up.textContent('#warn')), 'repeat field + "cannot be recovered" explanation shown');
  await up.fill('#pw', 'short'); await up.fill('#pw2', 'short'); await up.click('#go');
  ok(/at least 8/.test(await up.textContent('#err')), 'password shorter than 8 rejected');
  await up.fill('#pw', PW2); await up.fill('#pw2', PW2 + 'x'); await up.click('#go');
  ok(/do not match/.test(await up.textContent('#err')), 'mismatching repeat rejected');
  await up.fill('#pw', PW2); await up.fill('#pw2', PW2); await up.click('#go');
  let mp = await mainPage(app);
  await mp.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  ok(true, 'created the store with the typed password; dashboard shown');
  ok(existsSync(join(d2, 'store.db')), 'store.db created in ABX_DATA_DIR');
  let c2 = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await c2;
  ok(true, 'closed with no running profile: no confirmation needed, app exited');
  await sleep(1000);
  app = await _electron.launch({ executablePath: exe, env: env2, timeout: 60000 });
  up = await unlockPage(app);
  await up.waitForFunction(() => document.getElementById('title').textContent !== 'AdsBrowser');
  const t2 = await up.textContent('#title'); ok(t2 === 'Unlock AdsBrowser' && await up.locator('#pw2').isHidden(), `second run shows "Unlock" (title=${t2})`);
  await up.fill('#pw', 'definitely-wrong-pw'); await up.click('#go');
  await up.waitForSelector('#err:not([hidden])', { timeout: 60000 });
  ok(/Wrong master password/.test(await up.textContent('#err')), 'wrong password shows an error on the unlock screen');
  await until(async () => !(await up.locator('#go').isDisabled()), 20000, 'retry enabled');
  await up.fill('#pw', PW2); await up.click('#go');
  mp = await mainPage(app);
  await mp.waitForSelector('#app:not([hidden])', { timeout: 30000 });
  ok(true, 'retry with the right password opens the dashboard');
  c2 = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await c2;
  await sleep(1500);
  ok(survivors().length === 0, 'no process of phase 2 remains');
} catch (e) {
  ok(false, `exception: ${e.stack || e}`);
  if (process.env.ABX_TEST_SHOT) { try { await app.windows().find((w) => /127\.0\.0\.1/.test(w.url()))?.screenshot({ path: process.env.ABX_TEST_SHOT }); } catch { /* */ } }
} finally {
  try { await app?.close(); } catch { /* already gone */ }
  for (const p of survivors().sort((a, b) => b.pid - a.pid)) { try { execFileSync('taskkill', ['/PID', String(p.pid), '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* */ } }
  await sleep(800);
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}
console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
