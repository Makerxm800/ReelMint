'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('reelmint', {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (next) => ipcRenderer.invoke('settings:set', next),
  listSources: () => ipcRenderer.invoke('sources:list'),
  prepareRecord: (id) => ipcRenderer.invoke('record:prepare', id),
  recordState: (r) => ipcRenderer.invoke('record:state', r),
  saveRecording: (buf) => ipcRenderer.invoke('record:save', buf),
  listLibrary: () => ipcRenderer.invoke('library:list'),
  deleteLibrary: (p) => ipcRenderer.invoke('library:delete', p),
  showInFolder: (p) => ipcRenderer.invoke('shell:show', p),
  openExternal: (u) => ipcRenderer.invoke('shell:open-external', u),
  openVideoDialog: () => ipcRenderer.invoke('dialog:open-video'),
  saveFolderDialog: () => ipcRenderer.invoke('dialog:save-folder'),
  exportRun: (opts) => ipcRenderer.invoke('export:run', opts),
  exportCancel: () => ipcRenderer.invoke('export:cancel'),
  probe: (p) => ipcRenderer.invoke('video:probe', p),
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  downloadUpdate: () => ipcRenderer.invoke('updates:download'),
  cancelUpdate: () => ipcRenderer.invoke('updates:cancel'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  windowControl: (a) => ipcRenderer.invoke('window:control', a),
  on: (channel, fn) => {
    const allowed = ['export:progress', 'hotkey-toggle-record', 'hotkey-failed', 'stop-and-close', 'window-state', 'updates:progress', 'updates:available'];
    if (allowed.includes(channel)) ipcRenderer.on(channel, (_e, data) => fn(data));
  },
});
