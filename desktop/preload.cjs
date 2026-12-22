const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lyricStageDesktop', {
  isDesktop: true,
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url),
  getInfo: () => ipcRenderer.invoke('desktop:get-info'),
  openDataDir: () => ipcRenderer.invoke('desktop:open-data-dir'),
  setLowEndMode: (enabled) => ipcRenderer.invoke('desktop:set-low-end-mode', Boolean(enabled)),
});
