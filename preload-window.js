const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fdgWindow', {
  close: () => ipcRenderer.send('fdg-window-close'),
  launchEngine: () => ipcRenderer.invoke('fdg-launch-engine'),
  openExternal: (url) => ipcRenderer.invoke('fdg-open-external', url)
});
