'use strict';
// Preload of the MAIN window (the AdsBrowser UI). Sandbox + contextIsolation stay on; only this narrow, argument-validated surface is exposed.
// Everything is re-validated in the main process (main.cjs): this file only forwards.
const { contextBridge, ipcRenderer } = require('electron');

const COMMANDS = ['new-profile'];
let listener = null;
ipcRenderer.on('abx:command', (_e, name) => {
  if (typeof name === 'string' && COMMANDS.includes(name) && listener) { try { listener(name); } catch { /* page handler failed */ } }
});

contextBridge.exposeInMainWorld('abxDesktop', Object.freeze({
  isDesktop: true,
  getApiInfo: (opts) => ipcRenderer.invoke('abx:getApiInfo', opts === undefined ? null : opts),
  setApiAccess: (args) => ipcRenderer.invoke('abx:setApiAccess', args),
  rotateApiKey: () => ipcRenderer.invoke('abx:rotateApiKey'),
  openLogs: () => ipcRenderer.invoke('abx:openLogs'),
  moveChooseSave: () => ipcRenderer.invoke('abx:moveChooseSave'),
  moveFinishExport: (args) => ipcRenderer.invoke('abx:moveFinishExport', args),
  moveChooseOpen: () => ipcRenderer.invoke('abx:moveChooseOpen'),
  moveStageImport: (args) => ipcRenderer.invoke('abx:moveStageImport', args),
  moveCleanup: (args) => ipcRenderer.invoke('abx:moveCleanup', args),
  openDataDir: () => ipcRenderer.invoke('abx:openDataDir'),
  getShell: () => ipcRenderer.invoke('abx:getShell'),
  setShell: (args) => ipcRenderer.invoke('abx:setShell', args),
  /** Registers the single handler for shell-initiated commands (currently only 'new-profile'); tells the shell the page is ready. */
  onCommand: (fn) => { if (typeof fn === 'function') { listener = fn; ipcRenderer.send('abx:command-ready'); } },
}));
