const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('api', {
  getSettings: () => ipcRenderer.invoke('get-settings'),
  pickFiles: () => ipcRenderer.invoke('pick-files'),
  pathForFile: file => webUtils.getPathForFile(file),
  openStudio: () => ipcRenderer.send('open-studio'),
  showLog: () => ipcRenderer.send('show-log'),
  ytStatus: (id, secret) => ipcRenderer.invoke('yt-status', id, secret),
  ytLogin: (id, secret) => ipcRenderer.invoke('yt-login', id, secret),
  ytLogout: () => ipcRenderer.invoke('yt-logout'),
  chatSend: text => ipcRenderer.invoke('chat-send', text),
  start: (cfg, kind) => ipcRenderer.send('start', cfg, kind),
  stop: () => ipcRenderer.send('stop'),
  onLog: cb => ipcRenderer.on('log', (_e, m) => cb(m)),
  onStatus: cb => ipcRenderer.on('status', (_e, s) => cb(s)),
  onTimer: cb => ipcRenderer.on('timer', (_e, t) => cb(t)),
  onPreview: cb => ipcRenderer.on('preview', (_e, d) => cb(d)),
  onNowPlaying: cb => ipcRenderer.on('now-playing', (_e, n) => cb(n)),
  onViewers: cb => ipcRenderer.on('viewers', (_e, v) => cb(v)),
  onChat: cb => ipcRenderer.on('chat', (_e, m) => cb(m)),
  onUploadProgress: cb => ipcRenderer.on('upload-progress', (_e, p) => cb(p))
});
