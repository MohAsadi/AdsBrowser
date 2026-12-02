'use strict';
// AdsBrowser desktop shell: unlock screen -> hidden backend child (ELECTRON_RUN_AS_NODE) -> native window on the local UI.
const { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, session, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Backend } = require('./backend.cjs');
const { Config, resolveEngine } = require('./config.cjs');
const { parseLaunchProfile } = require('./launch-arg.cjs');

const PKG = app.isPackaged;
const exeDir = path.dirname(process.execPath);
const resDir = PKG ? process.resourcesPath : path.join(__dirname, '..');

// ---- paths (userData = %APPDATA%\AdsBrowser; ABX_USER_DATA_DIR only for tests) ----
app.setName('AdsBrowser');
const userData = process.env.ABX_USER_DATA_DIR ? path.resolve(process.env.ABX_USER_DATA_DIR) : path.join(app.getPath('appData'), 'AdsBrowser');
app.setPath('userData', userData);
const dataDir = path.resolve(process.env.ABX_DATA_DIR || path.join(userData, 'data'));
const logDir = path.join(userData, 'logs');

function insideTmp(p) {
  const t = path.resolve(os.tmpdir()).toLowerCase() + path.sep;
  return (path.resolve(p).toLowerCase() + path.sep).startsWith(t);
}
// Test hooks are honoured ONLY when the data dir is inside the OS temp dir.
const TEST = !!process.env.ABX_DATA_DIR && insideTmp(dataDir) && insideTmp(userData);
const TEST_PASSWORD = TEST ? process.env.ABX_DESKTOP_TEST_PASSWORD || '' : '';
const AUTO_CONFIRM = TEST && process.env.ABX_DESKTOP_AUTO_CONFIRM === '1';
const DEVTOOLS = process.env.ABX_DESKTOP_DEVTOOLS === '1';

// ---- logging (rolling, secrets are redacted by Backend before they get here) ----
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'desktop.log');
function log(line) {
  try {
    try { if (fs.statSync(logFile).size > 1_000_000) fs.renameSync(logFile, logFile + '.1'); } catch { /* none yet */ }
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  } catch { /* ignore */ }
}

let defaults = {};
try { defaults = JSON.parse(fs.readFileSync(path.join(__dirname, 'defaults.json'), 'utf8')); } catch { /* dev layout */ }
const cfg = new Config(userData, defaults);

const backendEntry = PKG ? path.join(resDir, 'backend', 'dist', 'main.js') : path.join(__dirname, '..', '..', 'core', 'dist', 'main.js');
let engine = resolveEngine({ cfg, env: process.env, exeDir });
const backend = new Backend({ entry: backendEntry, cwd: userData, dataDir, enginePath: engine.path, log, appExe: process.execPath, packaged: PKG });

const ICON = path.join(__dirname, 'icon.png');
const UNLOCK_URL = require('node:url').pathToFileURL(path.join(__dirname, 'unlock.html')).href;

let unlockWin = null, mainWin = null, password = '', uiOrigin = '', quitting = false, replacing = false, handlingCrash = false;
let idleTimer = null;
// Per-profile shortcut: `--launch-profile=<uuid>` (first instance argv, or second-instance argv). Held until the backend is unlocked, then started once.
let pendingLaunch = parseLaunchProfile(process.argv);

const storeExists = () => fs.existsSync(path.join(dataDir, 'store.db'));
const canRemember = () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } };
const savedPassword = () => {
  const b = cfg.get('savedPassword');
  if (!b || !canRemember()) return '';
  try { return safeStorage.decryptString(Buffer.from(b, 'base64')); } catch { return ''; }
};

// ---- hardening ----
function hardenSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] }, (d, cb) => {
    let host = '';
    try { host = new URL(d.url).hostname; } catch { /* */ }
    cb({ cancel: !(host === '127.0.0.1' || host === 'localhost' || host === '[::1]') });
  });
}

function lockNav(wc, allowOrigin) {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e, url) => {
    let ok = false;
    try { ok = allowOrigin() && new URL(url).origin === allowOrigin(); } catch { /* */ }
    if (!ok) e.preventDefault();
  });
  wc.on('will-attach-webview', (e) => e.preventDefault());
}

const webPrefs = () => ({
  contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
  allowRunningInsecureContent: false, devTools: DEVTOOLS, spellcheck: false,
});

// ---- windows ----
function showUnlock(extra = {}) {
  if (unlockWin && !unlockWin.isDestroyed()) { unlockWin.show(); unlockWin.focus(); return; }
  initExtra = extra;
  unlockWin = new BrowserWindow({
    width: 480, height: 640, minWidth: 440, minHeight: 560, title: 'AdsBrowser', icon: ICON, show: false, autoHideMenuBar: true,
    backgroundColor: '#12151c', webPreferences: { ...webPrefs(), preload: path.join(__dirname, 'preload.cjs') },
  });
  lockNav(unlockWin.webContents, () => null);
  unlockWin.on('page-title-updated', (e) => e.preventDefault());
  unlockWin.once('ready-to-show', () => unlockWin.show());
  unlockWin.on('closed', () => { unlockWin = null; if (!mainWin && !replacing && !quitting) app.quit(); });
  unlockWin.loadURL(UNLOCK_URL);
}
let initExtra = {};

async function runPendingLaunch() {
  const id = pendingLaunch;
  if (!id || !backend.info) return;
  pendingLaunch = null;
  try {
    const res = await fetch(new URL('api/profiles/' + id + '/start', backend.info.ui), { method: 'POST', headers: { 'x-abx-session': backend.info.token, 'content-type': 'application/json' }, body: '{}' });
    log('[desktop] launch-profile ' + id.slice(0, 8) + ' -> HTTP ' + res.status);
    if (res.status === 423) dialog.showErrorBox('AdsBrowser', 'That profile is password protected. Open it from the manager to enter its password.');
    else if (!res.ok) dialog.showErrorBox('AdsBrowser', 'Could not start the profile from the shortcut (HTTP ' + res.status + ').');
  } catch (e) { log('[desktop] launch-profile failed: ' + e.message); }
}

function openMain(info) {
  uiOrigin = new URL(info.ui).origin;
  const target = new URL(info.ui);
  target.hash = `token=${info.token}`;
  if (mainWin && !mainWin.isDestroyed()) { mainWin.loadURL(target.href); return; }
  mainWin = new BrowserWindow({
    width: 1280, height: 800, minWidth: 1000, minHeight: 640, title: 'AdsBrowser', icon: ICON, show: false,
    backgroundColor: '#12151c', webPreferences: webPrefs(),
  });
  lockNav(mainWin.webContents, () => uiOrigin);
  mainWin.on('page-title-updated', (e) => e.preventDefault());
  mainWin.once('ready-to-show', () => { mainWin.show(); runPendingLaunch(); if (unlockWin && !unlockWin.isDestroyed()) { replacing = true; unlockWin.close(); replacing = false; } });
  mainWin.on('close', onMainClose);
  mainWin.on('closed', () => { mainWin = null; clearInterval(idleTimer); });
  mainWin.loadURL(target.href);
  // The UI drops its session token after 15 min idle and would then ask for it; re-supply it from here (desktop has no typed token).
  clearInterval(idleTimer);
  idleTimer = setInterval(async () => {
    if (!mainWin || mainWin.isDestroyed() || !backend.info) return;
    try {
      const prompting = await mainWin.webContents.executeJavaScript("(()=>{const l=document.getElementById('login');return !!l&&!l.hidden})()");
      if (prompting) { const t = new URL(backend.info.ui); t.hash = `token=${backend.info.token}`; mainWin.loadURL(t.href); }
    } catch { /* page navigating */ }
  }, 5000);
}

async function confirmStopRunning(parent, verb) {
  const n = await backend.runningProfiles();
  if (n === 0) return true;
  log(`[desktop] confirm-close running=${n}`);
  if (AUTO_CONFIRM) { log('[desktop] confirm auto-accepted (test)'); return true; }
  const msg = n > 0 ? `${n} profile${n === 1 ? ' is' : 's are'} running; ${verb} stops ${n === 1 ? 'it' : 'them'}.` : `Running profiles could not be counted; ${verb} stops any that are running.`;
  const r = await dialog.showMessageBox(parent && !parent.isDestroyed() ? parent : undefined, {
    type: 'warning', buttons: ['Cancel', 'Close and stop'], defaultId: 0, cancelId: 0, title: 'AdsBrowser', message: msg,
  });
  return r.response === 1;
}

// ---- backend lifecycle ----
async function startBackend(pw) {
  engine = resolveEngine({ cfg, env: process.env, exeDir });
  backend.o.enginePath = engine.path;
  log(`[desktop] starting backend engine=${engine.path ? engine.source : 'stock'} data=${dataDir}`);
  const info = await backend.start(pw);
  password = pw;
  return info;
}

backend.on('exit', async ({ expected }) => {
  if (expected || quitting || handlingCrash) return;
  handlingCrash = true;
  log('[desktop] backend crashed');
  const parent = mainWin && !mainWin.isDestroyed() ? mainWin : undefined;
  const r = await dialog.showMessageBox(parent, {
    type: 'error', buttons: ['Restart backend', 'Quit'], defaultId: 0, cancelId: 1, title: 'AdsBrowser',
    message: 'The AdsBrowser backend stopped unexpectedly.', detail: `See ${logFile}`,
  });
  handlingCrash = false;
  if (r.response === 1 || !password) { quitting = true; app.quit(); return; }
  try { openMain(await startBackend(password)); }
  catch (e) { await dialog.showErrorBox('AdsBrowser', `Restart failed: ${e.message}`); quitting = true; app.quit(); }
});

async function shutdownAndQuit() {
  if (quitting && backend.running === false) { app.exit(0); return; }
  quitting = true;
  await backend.stop(15000);
  app.exit(0);
}

async function onMainClose(e) {
  if (quitting) return;
  e.preventDefault();
  if (await confirmStopRunning(mainWin, 'closing')) shutdownAndQuit();
}

async function lockApp() {
  if (backend.running && !(await confirmStopRunning(mainWin, 'locking'))) return;
  await backend.stop(15000);
  password = '';
  showUnlock();
  if (mainWin && !mainWin.isDestroyed()) { mainWin.removeListener('close', onMainClose); mainWin.close(); }
}

async function restartBackend() {
  if (!password) return lockApp();
  if (backend.running && !(await confirmStopRunning(mainWin, 'restarting'))) return;
  await backend.stop(15000);
  try { openMain(await startBackend(password)); }
  catch (e) { await lockApp(); initExtra = { error: e.message }; }
}

// ---- IPC (unlock screen only) ----
function fromUnlock(ev) { return unlockWin && !unlockWin.isDestroyed() && ev.sender === unlockWin.webContents && ev.senderFrame.url === UNLOCK_URL; }
function initInfo() {
  const saved = !!cfg.get('savedPassword') && canRemember();
  const extra = initExtra; initExtra = {};
  const auto = !extra.error && !backend.running && (TEST_PASSWORD ? true : (storeExists() && saved && !!savedPassword()));
  return { mode: storeExists() ? 'unlock' : 'create', canRemember: canRemember(), hasSaved: saved, noEngine: !engine.path, autoUnlock: auto, ...extra };
}
ipcMain.handle('abx:init', (ev) => (fromUnlock(ev) ? initInfo() : null));
ipcMain.handle('abx:forget', (ev) => { if (fromUnlock(ev)) cfg.set('savedPassword', null); return true; });
ipcMain.handle('abx:chooseEngine', async (ev) => { if (!fromUnlock(ev)) return null; await chooseEngine(unlockWin); return initInfo(); });
ipcMain.handle('abx:unlock', async (ev, args) => {
  if (!fromUnlock(ev)) return { ok: false, code: 'unknown', message: 'Unexpected caller.' };
  const create = !storeExists();
  let pw = args && typeof args.password === 'string' ? args.password : '';
  if (args && args.auto) pw = TEST_PASSWORD || savedPassword();
  if (!pw) return { ok: false, code: 'wrong_password', message: 'Enter your master password.' };
  if (create && pw.length < 8) return { ok: false, code: 'bad_config', message: 'Use at least 8 characters.' };
  try {
    const info = await startBackend(pw);
    if (args && args.remember && canRemember() && !args.auto) cfg.set('savedPassword', safeStorage.encryptString(pw).toString('base64'));
    openMain(info);
    return { ok: true };
  } catch (e) {
    log(`[desktop] unlock failed code=${e.code}`);
    if (args && args.auto && !TEST_PASSWORD && e.code === 'wrong_password') cfg.set('savedPassword', null); // stale saved password
    return { ok: false, code: e.code || 'unknown', message: e.message };
  }
});

async function chooseEngine(parent) {
  const r = await dialog.showOpenDialog(parent && !parent.isDestroyed() ? parent : undefined, {
    title: 'Choose engine (chrome.exe)', properties: ['openFile'], filters: [{ name: 'chrome.exe', extensions: ['exe'] }],
  });
  if (r.canceled || !r.filePaths[0]) return;
  cfg.set('enginePath', r.filePaths[0]);
  engine = resolveEngine({ cfg, env: process.env, exeDir });
  log(`[desktop] engine set (${engine.source})`);
  if (backend.running) dialog.showMessageBox(parent, { type: 'info', message: 'Engine saved. Use File > Restart backend to apply it.' });
}

// ---- menu ----
function buildMenu() {
  const readmes = [path.join(resDir, 'README.md'), path.join(__dirname, '..', '..', '..', 'README.md')];
  const view = [{ role: 'reload' }, { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }];
  if (DEVTOOLS) view.push({ type: 'separator' }, { role: 'toggleDevTools' });
  return Menu.buildFromTemplate([
    { label: 'File', submenu: [
      { label: 'Lock', click: () => lockApp() },
      { label: 'Restart backend', click: () => restartBackend() },
      { label: 'Choose engine (chrome.exe)...', click: () => chooseEngine(BrowserWindow.getFocusedWindow()) },
      { label: 'Forget saved password', click: () => cfg.set('savedPassword', null) },
      { type: 'separator' },
      { label: 'Quit', accelerator: 'Alt+F4', click: async () => { if (mainWin && !mainWin.isDestroyed()) mainWin.close(); else { quitting = true; await backend.stop(15000); app.exit(0); } } },
    ] },
    { label: 'View', submenu: view },
    { label: 'Help', submenu: [
      { label: 'About AdsBrowser', click: () => dialog.showMessageBox(BrowserWindow.getFocusedWindow() || undefined, {
        type: 'info', title: 'About AdsBrowser', message: `AdsBrowser ${app.getVersion()}`,
        detail: `Electron ${process.versions.electron}\nData: ${dataDir}\nEngine: ${engine.path || 'none (stock Chrome/Edge, no fingerprint spoofing)'}`,
      }) },
      { label: 'Show README location', click: () => { const p = readmes.find((x) => fs.existsSync(x)); if (p) shell.showItemInFolder(p); else dialog.showMessageBox({ type: 'info', message: 'README.md not found next to this installation.' }); } },
      { label: 'Show log folder', click: () => shell.openPath(logDir) },
    ] },
  ]);
}

// ---- start ----
if (!app.requestSingleInstanceLock()) { app.exit(0); }
else {
  app.on('second-instance', (_e, argv) => {
    const id = parseLaunchProfile(argv);
    if (id) { pendingLaunch = id; if (mainWin && !mainWin.isDestroyed() && backend.info) runPendingLaunch(); }
    const w = mainWin && !mainWin.isDestroyed() ? mainWin : unlockWin;
    if (w && !w.isDestroyed()) { if (w.isMinimized()) w.restore(); w.show(); w.focus(); }
  });
  app.on('before-quit', (e) => {
    if (!quitting && backend.running) { e.preventDefault(); quitting = true; backend.stop(15000).finally(() => app.exit(0)); }
  });
  app.on('window-all-closed', () => { if (!quitting && !replacing) app.quit(); });
  app.whenReady().then(() => {
    hardenSession();
    Menu.setApplicationMenu(buildMenu());
    showUnlock();
  });
}
