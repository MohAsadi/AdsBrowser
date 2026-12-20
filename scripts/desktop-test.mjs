// End-to-end test of the PACKAGED desktop app (npm run desktop:build first):  node scripts/desktop-test.mjs
// Uses a throwaway data dir + userData dir in the OS temp dir and a throwaway password (never the real %APPDATA%\AdsBrowser).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
const ps = (f) => { const o = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(scripts, f)], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 }).trim(); const j = o ? JSON.parse(o.replace(/[\u0000-\u001f\u007f]/g, ' ')) : []; /* other programs' command lines may contain control characters */ return Array.isArray(j) ? j : [j]; };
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
  page.on('pageerror', (err) => ok(false, `page error: ${err.message}`));
  await page.waitForSelector('#app:not([hidden])', { timeout: 60000 });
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
  await page.getByRole('button', { name: /Stop.*DesktopTest1/ }).waitFor({ timeout: 60000 }); // backend has registered it as running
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
  await mp.waitForSelector('#app:not([hidden])', { timeout: 60000 });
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
  ok(await up.locator('#restore-link').isHidden(), 'restore link is NOT offered when a store already exists');
  await up.fill('#pw', 'definitely-wrong-pw'); await up.click('#go');
  await up.waitForSelector('#err:not([hidden])', { timeout: 60000 });
  ok(/Wrong master password/.test(await up.textContent('#err')), 'wrong password shows an error on the unlock screen');
  await until(async () => !(await up.locator('#go').isDisabled()), 20000, 'retry enabled');
  await up.fill('#pw', PW2); await up.click('#go');
  mp = await mainPage(app);
  await mp.waitForSelector('#app:not([hidden])', { timeout: 60000 });
  ok(true, 'retry with the right password opens the dashboard');
  c2 = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await c2;
  await sleep(1500);
  ok(survivors().length === 0, 'no process of phase 2 remains');

  // ---------- helpers for phases 3-5 (each phase has its own throwaway data + userData dir inside the temp dir) ----------
  const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const holdPort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => res({ port: s.address().port, close: () => new Promise((r) => s.close(r)) })); });
  const mkEnv = (n) => ({ ...env, ABX_DATA_DIR: join(tmp, 'data' + n), ABX_USER_DATA_DIR: join(tmp, 'user' + n) });
  const launch = async (e, args = []) => {
    const a = await _electron.launch({ executablePath: exe, env: e, args, timeout: 60000 });
    app = a; // the finally block closes whichever app is current
    const pid = await until(() => procs().find((p) => p.ppid === a.process().pid && /^AdsBrowser\.exe$/i.test(p.name))?.pid, 30000, 'app process');
    remember(descendants(pid));
    const page = await until(async () => a.windows().find((w) => /^http:\/\/127\.0\.0\.1:\d+\//.test(w.url())), 90000, 'main window');
    page.on('pageerror', (err) => ok(false, `page error: ${err.message}`));
    await page.waitForSelector('#app', { state: 'attached', timeout: 60000 });
    return { app: a, pid, page };
  };
  const br = (page, fn, arg) => page.evaluate(([f, a]) => window.abxDesktop[f](a), [fn, arg]);
  const originOf = (u) => new URL(u).origin;
  // After a backend restart the window is reloaded on a new origin; wait for the dashboard there.
  const reloaded = async (page, oldUrl) => until(async () => {
    try { return originOf(page.url()) !== originOf(oldUrl) && (await page.evaluate(() => !!window.abxDesktop && !document.getElementById('app').hidden)); } catch { return false; }
  }, 90000, 'window reloaded on the restarted backend');
  const status = async (url, key) => { try { return (await fetch(`${url}/v1/status`, { headers: key ? { authorization: `Bearer ${key}` } : {} })).status; } catch { return 'ECONNREFUSED'; } };
  const logOf = (n) => readFileSync(join(tmp, 'user' + n, 'logs', 'desktop.log'), 'utf8');
  const count = (re, s) => (s.match(re) || []).length;
  const udd3 = (p) => /chrome\.exe|msedge\.exe/i.test(p.name) && mine(p) && /--user-data-dir/i.test(p.cmd || '') && !/--type=/.test(p.cmd || '');

  // ---------- phase 3: API access (CLI / MCP / REST reach the desktop backend) ----------
  console.log('phase 3: API access');
  let L = await launch(mkEnv(3));
  let pg = L.page;
  const info = async (reveal) => { const r = await br(pg, 'getApiInfo', reveal ? { reveal: true } : undefined); if (!r.ok) throw new Error('getApiInfo: ' + JSON.stringify(r)); return r.data; };
  ok(await pg.evaluate(() => typeof window.abxDesktop === 'object' && window.abxDesktop.isDesktop === true && Object.isFrozen(window.abxDesktop)), 'window.abxDesktop bridge is present (frozen) in the main window');
  ok((await pg.evaluate(() => Object.keys(window.abxDesktop).sort().join(','))) === 'getApiInfo,getShell,isDesktop,moveChooseOpen,moveChooseSave,moveCleanup,moveFinishExport,moveStageImport,onCommand,openDataDir,openLogs,rotateApiKey,setApiAccess,setShell', 'bridge exposes exactly the agreed narrow surface (no require/process/ipcRenderer)');
  ok(await pg.evaluate(() => typeof window.require === 'undefined' && typeof window.process === 'undefined' && typeof window.ipcRenderer === 'undefined'), 'no node/electron globals leak into the page (sandbox + contextIsolation)');
  let i0 = await info(false);
  ok(i0.available === true && i0.enabled === false && i0.active === false && !('key' in i0) && !('url' in i0), 'default: API access OFF, no URL/key exposed, encrypted storage available');
  const r1 = await br(pg, 'setApiAccess', { enabled: true, port: 80 });
  const r2 = await br(pg, 'setApiAccess', { enabled: true, port: 50400, evil: 1 });
  const r3 = await br(pg, 'setApiAccess', 'yes');
  const r4 = await br(pg, 'setShell', { launchAtStartup: 'x' });
  ok([r1, r2, r3, r4].every((r) => r.ok === false && r.code === 'bad_args'), 'main process rejects out-of-range port / unknown field / wrong type / bad setShell argument (bad_args)');
  ok((await info(false)).enabled === false, 'rejected calls changed nothing');

  // enable through the real UI (Settings > Developer)
  const port3 = await freePort();
  await pg.click('#btn-settings');
  await pg.waitForSelector('#dev-api-toggle', { timeout: 15000 });
  ok(await pg.locator('legend', { hasText: 'Developer' }).isVisible() && !(await pg.locator('#dev-api-toggle').isChecked()), 'Settings > Developer panel shows the toggle, unchecked');
  ok((await pg.locator('[data-testid=api-url]').count()) === 0 && (await pg.locator('[data-testid=api-key]').count()) === 0, 'no URL / key shown while API access is off');
  const urlBefore = pg.url();
  await pg.fill('#dev-api-port', String(port3));
  await pg.click('#dev-api-toggle');
  await pg.getByRole('button', { name: 'Turn on' }).click();
  await reloaded(pg, urlBefore);
  const i1 = await info(true);
  ok(i1.enabled && i1.active && i1.port === port3 && i1.url === `http://127.0.0.1:${port3}`, `enabling restarted only the backend on the fixed port ${port3}`);
  const KEY1 = i1.key;
  ok(/^[0-9a-f]{64}$/.test(KEY1), 'persistent API key is 32 random bytes (64 hex)');
  ok((await status(i1.url, KEY1)) === 200, 'GET /v1/status with the Bearer key -> 200');
  ok((await status(i1.url, null)) === 401, 'GET /v1/status without a key -> 401');
  ok((await status(i1.url, 'f'.repeat(64))) === 401, 'GET /v1/status with a wrong key -> 401');
  const hostRes = await new Promise((res) => { const rq = http.request({ host: '127.0.0.1', port: port3, path: '/v1/status', headers: { host: 'evil.example', authorization: `Bearer ${KEY1}` } }, (r) => { r.resume(); res(r.statusCode); }); rq.on('error', () => res('err')); rq.end(); });
  const originRes = (await fetch(`${i1.url}/v1/status`, { headers: { authorization: `Bearer ${KEY1}`, origin: 'http://evil.example' } })).status;
  ok(hostRes === 403 && originRes === 403, 'loopback protections intact: foreign Host header and Origin are refused (403) even with the key');
  const keyFile = join(tmp, 'user3', 'api-key.enc');
  ok(existsSync(keyFile) && !readFileSync(keyFile).toString('latin1').includes(KEY1) && !readFileSync(join(tmp, 'user3', 'config.json'), 'utf8').includes(KEY1), 'key is stored encrypted (api-key.enc) and appears in neither that file nor config.json');
  ok(JSON.parse(readFileSync(join(tmp, 'user3', 'config.json'), 'utf8')).apiAccess.enabled === true, 'setting persisted (apiAccess.enabled)');

  // panel contents in the live UI
  await pg.click('#btn-settings');
  await pg.waitForSelector('[data-testid=api-url]', { timeout: 15000 });
  ok((await pg.textContent('[data-testid=api-url]')) === i1.url, 'panel shows the base URL');
  const masked = await pg.textContent('[data-testid=api-key]');
  ok(!masked.includes(KEY1.slice(0, 32)) && masked.endsWith(KEY1.slice(-4)), 'key is masked in the panel (only the last 4 characters)');
  const pre = await pg.locator('.dev-pre').allTextContents();
  ok(pre.length === 3 && pre.every((x) => !x.includes(KEY1.slice(0, 32))) && /status/.test(pre[0]) && /mcpServers/.test(pre[1]) && /curl/.test(pre[2]), 'three snippets (CLI, MCP JSON, curl) are shown with the key masked');
  await pg.getByRole('button', { name: 'Reveal' }).click();
  await pg.locator('dialog.ask').getByRole('button', { name: 'Reveal' }).click();
  await until(async () => (await pg.textContent('[data-testid=api-key]')) === KEY1, 8000, 'revealed key');
  ok(true, 'Reveal asks for confirmation, then shows the key');
  // copy the CLI snippet through the real Copy button and read the OS clipboard from the main process
  await L.app.evaluate(({ clipboard }) => clipboard.writeText('(empty)'));
  await pg.locator('.dev-snip').nth(0).getByRole('button', { name: 'Copy' }).click();
  const clip = await until(async () => { const c = await L.app.evaluate(({ clipboard }) => clipboard.readText()); return c !== '(empty)' ? c : ''; }, 8000, 'clipboard');
  ok(clip.includes(KEY1) && clip.includes(`ABX_API_URL='${i1.url}'`) && /status$/.test(clip), 'Copy puts the full CLI snippet (real key) on the clipboard');
  const cliPath = /node '([^']+)' status$/.exec(clip)?.[1];
  ok(!!cliPath && existsSync(cliPath), `CLI path in the snippet exists (${cliPath ? cliPath.replace(root, '<repo>') : '?'})`);
  // run the copied snippet's command for real: `abx status`
  const cli = spawnSync(process.execPath, [cliPath, 'status'], { env: { ...process.env, ABX_API_URL: i1.url, ABX_API_KEY: KEY1 }, encoding: 'utf8', timeout: 30000 });
  ok(cli.status === 0 && /ok|engine/i.test(cli.stdout), `CLI "status" against the desktop backend succeeds (exit ${cli.status}): ${(cli.stdout || cli.stderr).trim().slice(0, 80)}`);
  const cliBad = spawnSync(process.execPath, [cliPath, 'status'], { env: { ...process.env, ABX_API_URL: i1.url, ABX_API_KEY: 'f'.repeat(64) }, encoding: 'utf8', timeout: 30000 });
  ok(cliBad.status !== 0, 'CLI with a wrong key fails');
  // MCP: the copied config launches a server that answers initialize + tools/list over stdio
  const mcpCfg = JSON.parse((await br(pg, 'getApiInfo', { reveal: true })).data.snippets.mcp).mcpServers.adsbrowser;
  const mcpRes = await new Promise((resolve) => {
    const c = spawn(process.execPath, mcpCfg.args, { env: { ...process.env, ...mcpCfg.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = ''; const got = {}; const done = (v) => { clearTimeout(t); try { c.kill(); } catch { /* */ } resolve(v); };
    const t = setTimeout(() => done({ timeout: true, buf }), 20000);
    c.stdout.on('data', (d) => { buf += d; for (const l of buf.split('\n')) { try { const j = JSON.parse(l); if (j.id) got[j.id] = j; } catch { /* partial */ } } if (got[1] && !got.sent2) { got.sent2 = 1; c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n'); } if (got[2]) done(got); });
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'desktop-test', version: '0' } } }) + '\n');
  });
  ok(!!mcpRes[1]?.result && Array.isArray(mcpRes[2]?.result?.tools) && mcpRes[2].result.tools.length > 5, `MCP server from the copied config connects and lists tools (${mcpRes[2]?.result?.tools?.length ?? 'none'} tools)`);

  // the fixed port + the SAME key survive a full app restart
  let c3 = new Promise((r) => L.app.process().once('exit', r));
  await L.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await c3; await sleep(1500);
  ok((await status(i1.url, KEY1)) === 'ECONNREFUSED', 'after quitting the app the API port is closed');
  L = await launch(mkEnv(3)); pg = L.page;
  const i2 = await info(true);
  ok(i2.active && i2.port === port3 && i2.key === KEY1, 'relaunch: same fixed port and same persistent key (restored from encrypted storage)');
  ok((await status(i2.url, KEY1)) === 200, 'old key still works after the app restarted');

  // port in use is refused with the state unchanged
  const hog = await holdPort();
  const rb = await br(pg, 'setApiAccess', { enabled: true, port: hog.port });
  ok(rb.ok === false && rb.code === 'port_in_use', 'choosing a port that is in use is refused (port_in_use)');
  await hog.close();
  ok((await info(false)).port === port3 && (await status(i2.url, KEY1)) === 200, 'refused change left the running API untouched');

  // rotate: old key dies, new key works, same port
  const urlR = pg.url();
  const rr = await br(pg, 'rotateApiKey');
  ok(rr.ok === true, 'rotateApiKey accepted');
  await reloaded(pg, urlR);
  remember(descendants(L.pid));
  const i3 = await info(true);
  ok(i3.key !== KEY1 && /^[0-9a-f]{64}$/.test(i3.key) && i3.port === port3, 'rotation produced a new key on the same port');
  ok((await status(i3.url, KEY1)) === 401 && (await status(i3.url, i3.key)) === 200, 'old key is rejected (401), new key works (200)');

  // run a profile THROUGH the API, then disabling must warn (running=1) and stop it with the backend
  const mk = await (await fetch(`${i3.url}/v1/profiles`, { method: 'POST', headers: { authorization: `Bearer ${i3.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'ApiProfile', fingerprint: { seed: 4242, os: 'windows' } }) })).json();
  if (!mk.id) throw new Error('REST profile create failed: ' + JSON.stringify(mk).slice(0, 200));
  const st = await fetch(`${i3.url}/v1/profiles/${mk.id}/start`, { method: 'POST', headers: { authorization: `Bearer ${i3.key}`, 'content-type': 'application/json' }, body: '{}' });
  ok(st.status === 200, `profile created and started through the REST API (HTTP ${st.status})`);
  await until(() => procs().find(udd3), 90000, 'API-started browser');
  const before = count(/confirm-close running=1/g, logOf(3));
  const urlD = pg.url();
  const rd = await br(pg, 'setApiAccess', { enabled: false });
  ok(rd.ok === true, 'disable accepted (running profile confirmed by the test hook)');
  ok(count(/confirm-close running=1/g, logOf(3)) === before + 1, 'with a profile running, the shell asked for confirmation (running=1) before restarting the backend');
  await reloaded(pg, urlD);
  ok(!procs().some(udd3), 'the running profile was stopped with the backend');
  ok((await status(i3.url, i3.key)) === 'ECONNREFUSED', 'after disabling, the fixed API port is closed');
  const i4 = await info(true);
  ok(i4.enabled === false && i4.active === false && !i4.key, 'disabled: no URL/key exposed again; random ports/key per launch');
  const log3 = logOf(3);
  ok(!log3.includes(KEY1) && !log3.includes(i3.key) && !log3.includes(PASSWORD) && !/[0-9a-f]{64}/.test(log3), 'neither API key nor password nor any 64-hex secret appears in the desktop log');
  c3 = new Promise((r) => L.app.process().once('exit', r));
  await L.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await c3; await sleep(1500);
  ok(survivors().length === 0, 'no process of phase 3 remains');

  // ---------- phase 4: tray, keep-in-tray, startup, watchdog ----------
  console.log('phase 4: tray / lifecycle');
  L = await launch(mkEnv(4)); pg = L.page;
  ok(await L.app.evaluate(() => globalThis.__abxTest.hasTray()), 'Tray object exists after unlock');
  ok(await L.app.evaluate(() => globalThis.__abxTest.trayIconOk()), 'tray icon image loaded (non-empty nativeImage)');
  const labels = async () => (await L.app.evaluate(() => globalThis.__abxTest.trayTemplate())).filter((i) => i.type !== 'separator').map((i) => i.label);
  ok(JSON.stringify(await labels()) === JSON.stringify(['Show AdsBrowser', 'No running profiles', 'New profile…', 'Lock app', 'Quit']), `tray menu template: ${JSON.stringify(await labels())}`);
  const sh0 = (await br(pg, 'getShell')).data;
  ok(sh0.keepInTray === false && sh0.launchAtStartup === false && sh0.trayAvailable === true, 'defaults: keep-in-tray OFF, launch-at-startup OFF');
  // default (OFF): the window close quits is covered by phases 1-3. Now ON:
  ok((await br(pg, 'setShell', { keepInTray: true })).data.keepInTray === true, 'keep-in-tray enabled');
  const bpid = await L.app.evaluate(() => globalThis.__abxTest.backendPid());
  await L.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await sleep(1500);
  ok((await L.app.evaluate(() => globalThis.__abxTest.mainVisible())) === false && !wins().some((w) => w.pid === L.pid && w.title === 'AdsBrowser'), 'closing the window hides it (no visible AdsBrowser window)');
  ok(procs().some((p) => p.pid === L.pid) && procs().some((p) => p.pid === bpid && /backend/i.test(p.cmd || '')), 'app and backend keep running while hidden in the tray');
  await L.app.evaluate(() => globalThis.__abxTest.trayClick('show')); await sleep(800);
  ok(await L.app.evaluate(() => globalThis.__abxTest.mainVisible()), 'tray "Show AdsBrowser" restores the window');
  await L.app.evaluate(() => globalThis.__abxTest.trayClick('newProfile'));
  await pg.waitForFunction(() => document.getElementById('dlg-create').open, null, { timeout: 15000 });
  ok(true, 'tray "New profile..." focuses the window and opens the create dialog (bridge command)');
  await pg.evaluate(() => document.getElementById('dlg-create').close());
  const lsi = (await br(pg, 'setShell', { launchAtStartup: true })).data;
  ok(lsi.launchAtStartup === true && (await L.app.evaluate(() => globalThis.__abxTest.loginItem())) === true, 'launch-at-startup toggle recorded (test hook; the real Windows Run key is never touched in tests)');
  await br(pg, 'setShell', { launchAtStartup: false });

  // watchdog: kill ONLY the backend pid -> restart dialog path (auto-answered in test mode) -> new backend, window back
  const url4 = pg.url();
  execFileSync('taskkill', ['/PID', String(bpid), '/F'], { windowsHide: true, stdio: 'ignore' });
  await until(() => /backend crashed/.test(logOf(4)), 20000, 'crash detected');
  await reloaded(pg, url4);
  const bpid2 = await L.app.evaluate(() => globalThis.__abxTest.backendPid());
  remember(descendants(L.pid));
  ok(/crash dialog skipped/.test(logOf(4)) && bpid2 !== bpid && procs().some((p) => p.pid === bpid2 && /backend/i.test(p.cmd || '')) && !procs().some((p) => p.pid === bpid && /backend/i.test(p.cmd || '')) && procs().some((p) => p.pid === L.pid), `killing only the backend (pid ${bpid}) -> watchdog took the restart path (dialog auto-answered by the test hook, not displayed), restarted it (pid ${bpid2}), app pid ${L.pid} unchanged`);

  // tray: running count refreshes; Quit asks about running profiles
  await pg.getByRole('button', { name: /Add profile/ }).first().click();
  await pg.getByRole('textbox', { name: 'Name', exact: true }).fill('TrayTest');
  await pg.getByRole('button', { name: /^(Create|Save)$/ }).click();
  await pg.getByRole('button', { name: /Launch.*TrayTest/ }).click();
  await until(() => procs().find(udd3), 90000, 'browser for the tray test');
  await until(async () => (await labels())[1] === '1 running profile', 20000, 'tray count refresh');
  ok(true, 'tray label refreshed to "1 running profile"');
  const q0 = count(/confirm-close running=1/g, logOf(4));
  const gone4 = new Promise((r) => L.app.process().once('exit', r));
  await L.app.evaluate(() => { globalThis.__abxTest.trayClick('quit'); });
  await Promise.race([gone4, sleep(60000).then(() => { throw new Error('app did not exit after tray Quit'); })]);
  ok(count(/confirm-close running=1/g, logOf(4)) === q0 + 1, 'tray Quit asked about the running profile (running=1) like the window close');
  await sleep(1500);
  ok(survivors().length === 0, 'tray Quit stopped the browser + backend: no process of phase 4 remains');

  // login-item start: --hidden unlocks silently and stays in the tray
  console.log('phase 5: hidden start + orphan prevention');
  L = await launch(mkEnv(4), ['--hidden']); pg = L.page;
  ok(!(await L.app.evaluate(() => globalThis.__abxTest.mainVisible())) && (await L.app.evaluate(() => globalThis.__abxTest.hasTray())) && /started hidden/.test(logOf(4)), '"--hidden" start (login item): unlocked silently, window hidden, tray present');
  ok(!wins().some((w) => w.pid === L.pid && w.title === 'AdsBrowser'), 'no visible AdsBrowser window after the hidden start');
  await L.app.evaluate(() => globalThis.__abxTest.trayClick('show')); await sleep(800);
  ok(await L.app.evaluate(() => globalThis.__abxTest.mainVisible()), 'tray Show reveals the hidden-start window');

  // lifecycle: the shell dies abruptly (taskkill of ONLY its pid) -> the backend must exit by itself (stdin closed)
  const bpid3 = await L.app.evaluate(() => globalThis.__abxTest.backendPid());
  remember(descendants(L.pid));
  execFileSync('taskkill', ['/PID', String(L.pid), '/F'], { windowsHide: true, stdio: 'ignore' });
  const t0 = Date.now();
  await until(() => !procs().some((p) => p.pid === L.pid), 15000, 'shell gone');
  await until(() => !procs().some((p) => p.pid === bpid3 && /backend/i.test(p.cmd || '')), 30000, 'backend exits by itself');
  ok(true, `shell killed (pid ${L.pid}); the orphaned backend (pid ${bpid3}) exited by itself ${((Date.now() - t0) / 1000).toFixed(1)}s later (stdin closed)`);
  try { await L.app.close(); } catch { /* already gone */ }
  await sleep(1500);
  ok(survivors().length === 0, 'no process of phase 5 remains');

  // ---------- phase 6: restore from a move file on the first-run unlock screen ----------
  console.log('phase 6: restore from a move file');
  const core = pathToFileURL(join(root, 'packages', 'core', 'dist')).href + '/';
  const { ProfileStore } = await import(core + 'store/profileStore.js');
  const { exportMoveFile } = await import(core + 'migrate/export.js');
  const { PENDING_SECRETS_LABEL } = await import(core + 'migrate/pendingSecrets.js');
  const { plainDataIO } = await import(core + 'vault/index.js');
  const PW6 = 'original-' + Math.random().toString(36).slice(2, 10), PASS6 = 'move passphrase ' + Math.random().toString(36).slice(2, 10);
  const srcDir = join(tmp, 'src6'), moveFile = join(tmp, 'bundle6.abxmove');
  const srcStore = await ProfileStore.open(srcDir, PW6);
  const sp = srcStore.create({ name: 'MovedProfile', tags: [], fingerprint: { seed: 5, os: 'windows' } });
  mkdirSync(join(srcStore.userDataDir(sp.id), 'Default'), { recursive: true });
  writeFileSync(join(srcStore.userDataDir(sp.id), 'Default', 'Preferences'), '{"moved":true}');
  const sio = plainDataIO((id) => srcStore.userDataDir(id));
  const fakeAdapter = { collect: async () => ({ cookies: [{ name: 'sid', value: 'v', domain: '.example.com', path: '/', httpOnly: true, secure: true }], passwords: [], warnings: [], stats: { cookies: 1, passwords: 0, skippedCookies: 0, skippedPasswords: 0 } }), apply: async () => ({ cookies: 0, passwords: 0, warnings: [] }), describe: async () => ({}) };
  await exportMoveFile({
    appVersion: '0.0.1', dataDir: srcDir, scratchDir: join(srcDir, 'exports'), profiles: srcStore.list(), allProfiles: true, isBusy: () => false,
    snapshotStore: (d) => srcStore.snapshotTo(d), withData: (id, fn) => sio.read(id, fn), isVaulted: () => false, engineOf: async () => ({}),
    adapter: fakeAdapter, flushState: () => {}, pendingKey: srcStore.deriveSubKey(PENDING_SECRETS_LABEL),
    portable: () => ({ accounts: [], templates: [], workflows: [], schedules: [], proxyLibrary: [], folders: [], tagColors: {}, statusColors: {}, views: [], statuses: [], extensions: [] }),
  }, { passphrase: PASS6, outFile: moveFile });
  srcStore.close();
  ok(existsSync(moveFile), 'test bundle (.abxmove) created from a throwaway store with the core dist');

  const d6 = join(tmp, 'data6'), u6 = join(tmp, 'user6');
  const env6 = { ...env, ABX_DATA_DIR: d6, ABX_USER_DATA_DIR: u6, ABX_TEST_MOVE_FILE: moveFile };
  delete env6.ABX_DESKTOP_TEST_PASSWORD;
  app = await _electron.launch({ executablePath: exe, env: env6, timeout: 60000 });
  up = await unlockPage(app);
  await up.waitForFunction(() => document.getElementById('title').textContent !== 'AdsBrowser');
  ok((await up.textContent('#title')) === 'Create master password' && await up.locator('#restore-link').isVisible(), 'fresh data dir: first-run screen offers "Restore from a move file..."');
  await up.click('#restore-link');
  await up.waitForSelector('#restore-form:not([hidden])', { timeout: 15000 });
  ok((await up.textContent('#restore-file')) === 'bundle6.abxmove', 'chosen file name shown (test hook replaced the native dialog)');
  await up.fill('#rpass', 'not the passphrase'); await up.click('#rgo');
  await up.waitForSelector('#rerr:not([hidden])', { timeout: 60000 });
  ok(/wrong passphrase, or the file is damaged/.test(await up.textContent('#rerr')) && !existsSync(join(d6, 'store.db')), 'wrong passphrase: one generic error, nothing restored');
  await until(async () => !(await up.locator('#rgo').isDisabled()), 20000, 'restore retry enabled');
  await up.fill('#rpass', PASS6); await up.click('#rgo');
  await up.waitForSelector('#rdone:not([hidden])', { timeout: 120000 });
  ok(/1 profile\(s\) restored/.test(await up.textContent('#rsum')) && /ORIGINAL master password/.test(await up.textContent('#rdone')), 'restore done: summary + "type your ORIGINAL master password"');
  ok(/remembered master password/.test(await up.textContent('#rnotes')) && /API key/.test(await up.textContent('#rnotes')), 'notes state what is not carried (remembered password, API key)');
  ok(existsSync(join(d6, 'store.db')) && existsSync(join(d6, 'pending-secrets.bin')) && !readFileSync(join(d6, 'pending-secrets.bin')).includes('COOKIE'), 'store.db and the encrypted pending-secrets.bin are in the data dir');
  await up.click('#rback');
  await up.waitForFunction(() => document.getElementById('title').textContent === 'Unlock AdsBrowser');
  ok(await up.locator('#restore-link').isHidden(), 'after restoring, the restore link is gone (store exists)');
  const wrongOrig = 'wrong-' + PW6;
  await up.fill('#pw', wrongOrig); await up.click('#go');
  await up.waitForSelector('#err:not([hidden])', { timeout: 60000 });
  ok(/Wrong master password/.test(await up.textContent('#err')), 'a different master password does not open the restored store');
  await until(async () => !(await up.locator('#go').isDisabled()), 20000, 'unlock retry enabled');
  await up.fill('#pw', PW6); await up.click('#go');
  mp = await mainPage(app);
  await mp.waitForSelector('#app:not([hidden])', { timeout: 60000 });
  const listed = await until(async () => mp.getByText('MovedProfile').first().isVisible().catch(() => false), 60000, 'restored profile listed');
  ok(listed, 'ORIGINAL master password opens the restored store; the restored profile is listed in the dashboard');
  const log6 = readFileSync(join(u6, 'logs', 'desktop.log'), 'utf8');
  ok(/restore ok profiles=1/.test(log6) && !log6.includes(PASS6) && !log6.includes(PW6), 'log records the restore without any passphrase / password');
  c2 = new Promise((r) => app.process().once('exit', r));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await c2; await sleep(1500);
  ok(survivors().length === 0, 'no process of phase 6 remains');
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
