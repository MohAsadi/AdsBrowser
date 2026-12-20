'use strict';
// AdsBrowser desktop shell: unlock screen -> hidden backend child (ELECTRON_RUN_AS_NODE) -> native window on the local UI.
const { app, BrowserWindow, Menu, Tray, nativeImage, dialog, ipcMain, safeStorage, session, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Backend } = require('./backend.cjs');
const { Config, resolveEngine } = require('./config.cjs');
const { parseLaunchProfile } = require('./launch-arg.cjs');
const A = require('./api-access.cjs');
const { trayTemplate } = require('./tray.cjs');
const M = require('./move.cjs');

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
let trayIconOk = false, tray = null, trayTimer = null, trayRunning = 0, lastTrayTemplate = [], trayBalloonShown = false;
let cmdReady = false, pendingCommand = null, restarting = false, hideOnReady = false, testLoginItem = null;
const apiState = { error: '' };
// `--hidden` is what the Windows login item passes: start unlocked and minimised to the tray when a saved password allows it.
const START_HIDDEN = process.argv.includes('--hidden');
const keyStore = new A.KeyStore({ dir: userData, safeStorage });
let idleTimer = null;
// Per-profile shortcut: `--launch-profile=<uuid>` (first instance argv, or second-instance argv). Held until the backend is unlocked, then started once.
let pendingLaunch = parseLaunchProfile(process.argv);

// ---- Move to another PC: first-run restore (unlock screen) + the Settings panel's file bridge ----
const coreDist = PKG ? path.join(resDir, 'backend', 'dist') : path.join(__dirname, '..', '..', 'core', 'dist');
const moveTokens = new M.TokenStore();
const restoreH = M.makeRestoreHandler({
  dataDir, backendRunning: () => backend.running, tokens: moveTokens, log,
  loadRestore: () => import(require('node:url').pathToFileURL(path.join(coreDist, 'migrate', 'restore.js')).href),
});
const moveBridge = M.makeMoveBridge({
  tokens: moveTokens,
  backendInfo: () => (backend.running && backend.info ? { api: backend.info.api, apiKey: backend.info.apiKey } : null),
  showSave: (o) => dialog.showSaveDialog(mainWin && !mainWin.isDestroyed() ? mainWin : undefined, { title: 'Save the move file', defaultPath: path.join(app.getPath('documents'), o.defaultName), filters: [{ name: 'AdsBrowser move file', extensions: ['abxmove'] }] }),
  showOpen: () => dialog.showOpenDialog(mainWin && !mainWin.isDestroyed() ? mainWin : undefined, { title: 'Choose a move file', properties: ['openFile'], filters: [{ name: 'AdsBrowser move file', extensions: ['abxmove'] }, { name: 'All files', extensions: ['*'] }] }),
});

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

function openMain(info, opts = {}) {
  uiOrigin = new URL(info.ui).origin;
  const target = new URL(info.ui);
  target.hash = `token=${info.token}`;
  if (mainWin && !mainWin.isDestroyed()) { mainWin.loadURL(target.href); return; }
  hideOnReady = !!opts.hidden; // only a NEW window consumes this (ready-to-show fires once)
  mainWin = new BrowserWindow({
    width: 1280, height: 800, minWidth: 1000, minHeight: 640, title: 'AdsBrowser', icon: ICON, show: false,
    backgroundColor: '#12151c', webPreferences: { ...webPrefs(), preload: path.join(__dirname, 'preload-main.cjs') },
  });
  lockNav(mainWin.webContents, () => uiOrigin);
  // A real page load invalidates the page's command handler; same-document navigations (the UI scrubs the #token) do not.
  mainWin.webContents.on('did-start-navigation', (e, _url, inPlace, isMainFrame) => {
    const same = e.isSameDocument !== undefined ? e.isSameDocument : inPlace, main = e.isMainFrame !== undefined ? e.isMainFrame : isMainFrame;
    if (main && !same) cmdReady = false;
  });
  mainWin.on('page-title-updated', (e) => e.preventDefault());
  mainWin.once('ready-to-show', () => { if (hideOnReady) hideOnReady = false; else mainWin.show(); ensureTray(); runPendingLaunch(); if (unlockWin && !unlockWin.isDestroyed()) { replacing = true; unlockWin.close(); replacing = false; } });
  mainWin.on('close', onMainClose);
  mainWin.on('closed', () => { mainWin = null; clearInterval(idleTimer); destroyTray(); });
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
  const plan = apiPlan();
  log(`[desktop] starting backend engine=${engine.path ? engine.source : 'stock'} data=${dataDir} apiAccess=${plan ? 'fixed-port ' + plan.apiPort : 'off'}`);
  let info;
  try { info = await backend.start(pw, plan || {}); }
  catch (e) {
    if (!(plan && e.code === 'port_in_use')) throw e;
    // The fixed port is taken by another program: never block the unlock, run with random ports and say so in the panel.
    apiState.error = `Port ${plan.apiPort} is used by another program, so API access is off for now. Choose another port.`;
    log(`[desktop] api port ${plan.apiPort} in use; falling back to random ports`);
    info = await backend.start(pw, {});
  }
  password = pw;
  return info;
}

/** Fixed port + persistent key when "API access" is on and the OS keystore works; null otherwise (random ports/key per launch). */
function apiPlan() {
  apiState.error = '';
  const a = cfg.get('apiAccess');
  if (!a || a.enabled !== true) return null;
  if (!keyStore.available) { apiState.error = 'Windows encrypted storage (DPAPI) is unavailable, so API access is off.'; return null; }
  let apiKey = keyStore.get();
  if (!apiKey) { try { apiKey = keyStore.create(); log('[desktop] api key created'); } catch (e) { apiState.error = 'Could not store the API key: ' + e.message; return null; } }
  let apiPort = A.DEFAULT_PORT;
  try { apiPort = A.validatePort(a.port); } catch { /* default */ }
  return { apiPort, apiKey };
}

backend.on('exit', async ({ expected }) => {
  // A backend that never became ready reports through the rejection of start(), not through this watchdog.
  if (expected || quitting || handlingCrash || !password || !backend.info) return;
  handlingCrash = true;
  log('[desktop] backend crashed');
  const parent = mainWin && !mainWin.isDestroyed() && mainWin.isVisible() ? mainWin : undefined;
  let r;
  if (AUTO_CONFIRM) { log('[desktop] crash dialog skipped (test hook auto-answers Restart)'); r = { response: 0 }; }
  else {
    r = await dialog.showMessageBox(parent, {
      type: 'error', buttons: ['Restart backend', 'Quit'], defaultId: 0, cancelId: 1, title: 'AdsBrowser',
      message: 'The AdsBrowser backend stopped unexpectedly.', detail: `See ${logFile}`,
    });
  }
  handlingCrash = false;
  if (r.response === 1 || !password) { quitting = true; app.quit(); return; }
  try { openMain(await startBackend(password), { hidden: !!(mainWin && !mainWin.isDestroyed() && !mainWin.isVisible()) }); }
  catch (e) { await dialog.showErrorBox('AdsBrowser', `Restart failed: ${e.message}`); quitting = true; app.quit(); }
});

async function shutdownAndQuit() {
  if (quitting && backend.running === false) { app.exit(0); return; }
  quitting = true;
  destroyTray();
  await backend.stop(15000);
  app.exit(0);
}

async function onMainClose(e) {
  if (quitting) return;
  e.preventDefault();
  if (cfg.get('keepInTray') === true && tray && !tray.isDestroyed()) { hideToTray(); return; }
  if (await confirmStopRunning(mainWin, 'closing')) shutdownAndQuit();
}

/** Real quit (window close with keep-in-tray off, File > Quit, tray Quit): asks about running profiles first. */
async function quitApp() {
  if (quitting) return;
  const visible = mainWin && !mainWin.isDestroyed() && mainWin.isVisible() ? mainWin : null;
  if (backend.running && !(await confirmStopRunning(visible, 'quitting'))) return;
  shutdownAndQuit();
}

// ---- tray ----
function hideToTray() {
  if (mainWin && !mainWin.isDestroyed()) mainWin.hide();
  if (!trayBalloonShown && tray && !tray.isDestroyed()) {
    trayBalloonShown = true;
    try { tray.displayBalloon({ title: 'AdsBrowser is still running', content: 'It keeps running in the tray. Use the tray icon to open or quit it.' }); } catch { /* not supported */ }
  }
}
function showMain() {
  const w = mainWin && !mainWin.isDestroyed() ? mainWin : unlockWin;
  if (w && !w.isDestroyed()) { if (w.isMinimized()) w.restore(); w.show(); w.focus(); }
}
function sendCommand(name) {
  if (!A.isCommand(name)) return;
  pendingCommand = { name, at: Date.now() };
  flushCommand();
}
function flushCommand() {
  if (!pendingCommand || !cmdReady || !mainWin || mainWin.isDestroyed() || mainWin.webContents.isLoading()) return;
  const c = pendingCommand; pendingCommand = null;
  if (Date.now() - c.at < 30000) mainWin.webContents.send('abx:command', c.name);
}
const trayHandlers = {
  show: () => showMain(),
  newProfile: () => { showMain(); sendCommand('new-profile'); },
  lock: () => lockApp(),
  quit: () => quitApp(),
};
function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  lastTrayTemplate = trayTemplate({ running: trayRunning, handlers: trayHandlers });
  tray.setContextMenu(Menu.buildFromTemplate(lastTrayTemplate));
}
function ensureTray() {
  if (tray && !tray.isDestroyed()) return;
  try {
    let img = nativeImage.createFromPath(path.join(__dirname, 'icon.ico'));
    if (img.isEmpty()) img = nativeImage.createFromPath(ICON);
    trayIconOk = !img.isEmpty();
    tray = new Tray(img);
    tray.setToolTip('AdsBrowser');
    tray.on('click', () => showMain());
    tray.on('double-click', () => showMain());
  } catch (e) { tray = null; log('[desktop] tray unavailable: ' + e.message); return; }
  trayRunning = 0;
  refreshTrayMenu();
  const tick = async () => {
    if (!tray || tray.isDestroyed() || !backend.running) return;
    const n = await backend.runningProfiles();
    if (n !== trayRunning) { trayRunning = n; refreshTrayMenu(); }
  };
  clearInterval(trayTimer);
  trayTimer = setInterval(tick, 5000);
  tick();
}
function destroyTray() {
  clearInterval(trayTimer); trayTimer = null;
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null; lastTrayTemplate = []; trayBalloonShown = false;
}

async function lockApp() {
  if (backend.running && !(await confirmStopRunning(mainWin, 'locking'))) return;
  await backend.stop(15000);
  password = '';
  destroyTray();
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
  return { mode: storeExists() ? 'unlock' : 'create', canRestore: restoreH.canRestore(), canRemember: canRemember(), hasSaved: saved, noEngine: !engine.path, autoUnlock: auto, ...extra };
}
ipcMain.handle('abx:init', (ev) => (fromUnlock(ev) ? initInfo() : null));
ipcMain.handle('abx:forget', (ev) => { if (fromUnlock(ev)) cfg.set('savedPassword', null); return true; });
ipcMain.handle('abx:chooseEngine', async (ev) => { if (!fromUnlock(ev)) return null; await chooseEngine(unlockWin); return initInfo(); });
ipcMain.handle('abx:restorePick', async (ev) => {
  if (!fromUnlock(ev)) return { ok: false, code: 'forbidden', message: 'Unexpected caller.' };
  if (!restoreH.canRestore()) return { ok: false, code: 'target-not-empty', message: 'Restore is only available on a fresh installation.' };
  try {
    // TEST-ONLY: the native dialog cannot be driven by the test; honoured only when the data dir is inside the OS temp dir (TEST).
    const forced = TEST ? process.env.ABX_TEST_MOVE_FILE : '';
    let file = '';
    if (forced) file = path.resolve(forced);
    else {
      const r = await dialog.showOpenDialog(unlockWin, { title: 'Choose a move file', properties: ['openFile'], filters: [{ name: 'AdsBrowser move file', extensions: ['abxmove'] }, { name: 'All files', extensions: ['*'] }] });
      if (r.canceled || !r.filePaths[0]) return { ok: true, chosen: false };
      file = path.resolve(r.filePaths[0]);
    }
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return { ok: false, code: 'not-found', message: 'The file was not found.' };
    return { ok: true, chosen: true, token: moveTokens.put(file), name: path.basename(file), size: st.size };
  } catch { return { ok: false, code: 'error', message: 'Could not open the file.' }; }
});
ipcMain.handle('abx:restoreRun', async (ev, args) => {
  if (!fromUnlock(ev)) return { ok: false, code: 'forbidden', message: 'Unexpected caller.' };
  const a = args && typeof args === 'object' ? args : {};
  try {
    const data = await restoreH.run({ token: a.token, passphrase: a.passphrase, onProgress: (p) => { if (unlockWin && !unlockWin.isDestroyed()) unlockWin.webContents.send('abx:restoreProgress', p); } });
    return { ok: true, data, info: initInfo() };
  } catch (e) { return { ok: false, code: e && e.code ? e.code : 'error', message: e && e.message ? e.message : 'Restore failed.' }; }
});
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

// ---- IPC (main window only: window.abxDesktop, see preload-main.cjs). Every argument is validated by api-access.cjs. ----
function fromMain(ev) {
  try {
    return !!mainWin && !mainWin.isDestroyed() && !!uiOrigin && ev.sender === mainWin.webContents && ev.senderFrame === ev.sender.mainFrame && new URL(ev.senderFrame.url).origin === uiOrigin;
  } catch { return false; }
}
const fail = (code, message) => Object.assign(new Error(message), { code });
function handleMain(channel, fn) {
  ipcMain.handle(channel, async (ev, args) => {
    if (!fromMain(ev)) return { ok: false, code: 'forbidden', message: 'Unexpected caller.' };
    try { return { ok: true, data: await fn(args) }; }
    catch (e) { return { ok: false, code: e && e.code ? e.code : 'error', message: e && e.message ? e.message : 'Failed' }; }
  });
}
function apiInfo(reveal) {
  const a = cfg.get('apiAccess') || {};
  let port = A.DEFAULT_PORT; try { port = A.validatePort(a.port); } catch { /* default */ }
  const available = keyStore.available;
  const active = !!(backend.running && backend.info && backend.info.fixedPort);
  const out = {
    available, reason: available ? '' : 'Windows encrypted storage (DPAPI) is not available on this PC, so a persistent key cannot be kept safely.',
    enabled: a.enabled === true, active, port, defaultPort: A.DEFAULT_PORT, error: apiState.error, hasKey: keyStore.exists,
  };
  if (active) {
    const key = backend.info.apiKey;
    out.url = backend.info.api;
    out.keyMasked = A.maskKey(key);
    const base = PKG ? path.join(resDir, 'backend') : path.join(resDir, '..', 'core');
    out.snippets = A.buildSnippets({ url: out.url, key: reveal ? key : out.keyMasked, cliPath: path.resolve(base, 'dist', 'cli', 'bin.js'), mcpPath: path.resolve(base, 'dist', 'mcp', 'bin.js') });
    if (reveal) out.key = key;
  }
  return out;
}
/** Stops ONLY the backend (profiles stop with it), applies `apply()`, starts it again and reloads the window. */
async function restartWith(apply, revert) {
  if (restarting) throw fail('busy', 'The backend is already restarting.');
  if (!password) throw fail('locked', 'The app is locked.');
  restarting = true;
  try {
    await backend.stop(15000);
    apply();
    let info;
    try { info = await startBackend(password); }
    catch (e) {
      log('[desktop] restart failed (' + e.message + '); reverting');
      revert();
      try { info = await startBackend(password); }
      catch (e2) { setTimeout(() => { lockApp(); initExtra = { error: e2.message }; }, 50); throw fail('restart_failed', e2.message); }
      setTimeout(() => openMain(info), 100);
      throw fail('restart_failed', e.message);
    }
    setTimeout(() => openMain(info), 100); // after the IPC reply: the page is replaced (new origin)
  } finally { restarting = false; }
}
handleMain('abx:getApiInfo', (args) => apiInfo(A.parseGetApiInfo(args).reveal));
handleMain('abx:setApiAccess', async (args) => {
  const a = A.parseSetApiAccess(args);
  const cur = cfg.get('apiAccess') || {};
  let curPort = A.DEFAULT_PORT; try { curPort = A.validatePort(cur.port); } catch { /* default */ }
  const port = a.port !== undefined ? a.port : curPort;
  if (a.enabled) {
    if (!keyStore.available) throw fail('unavailable', 'Windows encrypted storage (DPAPI) is not available on this PC.');
    const alreadyOnIt = backend.info && backend.info.fixedPort && Number(new URL(backend.info.api).port) === port;
    if (!alreadyOnIt && !(await A.checkPortFree(port))) throw fail('port_in_use', `Port ${port} is already used by another program.`);
  }
  if ((cur.enabled === true) === a.enabled && (!a.enabled || (curPort === port && apiInfo(false).active))) return apiInfo(false); // nothing to do
  if (!(await confirmStopRunning(mainWin, 'restarting the backend'))) throw fail('cancelled', 'Cancelled.');
  const prev = cfg.get('apiAccess');
  await restartWith(() => { if (a.enabled) keyStore.ensure(); cfg.set('apiAccess', { enabled: a.enabled, port }); }, () => cfg.set('apiAccess', prev));
  return apiInfo(false);
});
handleMain('abx:rotateApiKey', async () => {
  if (!keyStore.available) throw fail('unavailable', 'Windows encrypted storage (DPAPI) is not available on this PC.');
  if ((cfg.get('apiAccess') || {}).enabled !== true) throw fail('disabled', 'Turn API access on first.');
  if (!(await confirmStopRunning(mainWin, 'restarting the backend'))) throw fail('cancelled', 'Cancelled.');
  await restartWith(() => { keyStore.create(); }, () => { /* the key file is replaced atomically; nothing to undo */ });
  return apiInfo(false);
});
handleMain('abx:openLogs', async () => { await shell.openPath(logDir); return true; });
handleMain('abx:openDataDir', async () => { await shell.openPath(dataDir); return true; });
function loginItemOn() {
  if (TEST || !PKG) return testLoginItem === true;
  try { return app.getLoginItemSettings({ path: process.execPath, args: ['--hidden'] }).openAtLogin === true; } catch { return false; }
}
function shellInfo() {
  const supported = PKG || TEST;
  return {
    keepInTray: cfg.get('keepInTray') === true, launchAtStartup: supported && loginItemOn(), trayAvailable: !!tray && !tray.isDestroyed(),
    startupSupported: supported, startupReason: supported ? '' : 'Only available in the installed app.',
  };
}
handleMain('abx:getShell', () => shellInfo());
handleMain('abx:setShell', (args) => {
  const s = A.parseSetShell(args);
  if (s.launchAtStartup !== undefined && !(PKG || TEST)) throw fail('unsupported', 'Only available in the installed app.');
  if (s.keepInTray !== undefined) cfg.set('keepInTray', s.keepInTray);
  if (s.launchAtStartup !== undefined) {
    cfg.set('launchAtStartup', s.launchAtStartup);
    // Tests never touch the Windows Run key.
    if (TEST) testLoginItem = s.launchAtStartup;
    else app.setLoginItemSettings({ openAtLogin: s.launchAtStartup, path: process.execPath, args: s.launchAtStartup ? ['--hidden'] : [] });
    log('[desktop] launch at startup ' + (s.launchAtStartup ? 'on' : 'off'));
  }
  return shellInfo();
});
handleMain('abx:moveChooseSave', () => moveBridge.chooseSave());
handleMain('abx:moveFinishExport', (args) => moveBridge.finishExport(args));
handleMain('abx:moveChooseOpen', () => moveBridge.chooseOpen());
handleMain('abx:moveStageImport', (args) => moveBridge.stageImport(args));
handleMain('abx:moveCleanup', (args) => moveBridge.cleanup(args));
ipcMain.on('abx:command-ready', (ev) => { if (fromMain(ev)) { cmdReady = true; flushCommand(); } });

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
      { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => quitApp() },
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
  app.whenReady().then(async () => {
    hardenSession();
    Menu.setApplicationMenu(buildMenu());
    if (TEST) {
      // Test-only inspection/control surface (exists only when the data dir is inside the OS temp dir).
      globalThis.__abxTest = {
        hasTray: () => !!tray && !tray.isDestroyed(), trayIconOk: () => trayIconOk,
        trayTemplate: () => lastTrayTemplate.map((i) => ({ id: i.id, label: i.label, enabled: i.enabled !== false, type: i.type || 'normal' })),
        trayClick: (id) => { const h = trayHandlers[id]; if (h) return h(); throw new Error('no such tray item ' + id); },
        loginItem: () => testLoginItem, backendPid: () => backend.pid, mainVisible: () => !!mainWin && !mainWin.isDestroyed() && mainWin.isVisible(),
        quitting: () => quitting,
      };
    }
    // Windows login item (`--hidden`): unlock silently with the remembered password and stay in the tray.
    if (START_HIDDEN && storeExists() && (TEST_PASSWORD || (cfg.get('savedPassword') && canRemember() && savedPassword()))) {
      try { const pw = TEST_PASSWORD || savedPassword(); openMain(await startBackend(pw), { hidden: true }); log('[desktop] started hidden (login item)'); return; }
      catch (e) { log('[desktop] hidden start failed: ' + e.message); }
    }
    showUnlock();
  });
}
