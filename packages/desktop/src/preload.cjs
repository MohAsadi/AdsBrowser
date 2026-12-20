'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('abx', {
  init: () => ipcRenderer.invoke('abx:init'),
  unlock: (args) => ipcRenderer.invoke('abx:unlock', args),
  forget: () => ipcRenderer.invoke('abx:forget'),
  chooseEngine: () => ipcRenderer.invoke('abx:chooseEngine'),
  restorePick: () => ipcRenderer.invoke('abx:restorePick'),
  restoreRun: (args) => ipcRenderer.invoke('abx:restoreRun', args),
  onRestoreProgress: (fn) => { if (typeof fn === 'function') ipcRenderer.on('abx:restoreProgress', (_e, p) => { try { fn(p); } catch { /* page */ } }); },
});
