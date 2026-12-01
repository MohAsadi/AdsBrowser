'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('abx', {
  init: () => ipcRenderer.invoke('abx:init'),
  unlock: (args) => ipcRenderer.invoke('abx:unlock', args),
  forget: () => ipcRenderer.invoke('abx:forget'),
  chooseEngine: () => ipcRenderer.invoke('abx:chooseEngine'),
});
