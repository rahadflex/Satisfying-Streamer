const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  start: (cfg, test) => ipcRenderer.send('start', cfg, !!test),
  stop: () => ipcRenderer.send('stop'),
  onLog: cb => ipcRenderer.on('log', (_e, m) => cb(m)),
  onStatus: cb => ipcRenderer.on('status', (_e, s) => cb(s))
});
