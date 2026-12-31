const { contextBridge, ipcRenderer } = require('electron');

// Report actual React-root mounting to the main process. The native startup
// watchdog can then distinguish a loaded document from a rendered interface.
window.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('root');
  if (!root) return;
  let reported = false;
  const report = () => {
    if (reported || !root.childElementCount) return;
    reported = true;
    ipcRenderer.send('fdg-ui-mounted');
  };
  report();
  const observer = new MutationObserver(report);
  observer.observe(root, { childList: true, subtree: true });
  setTimeout(() => observer.disconnect(), 30000);
}, { once: true });

contextBridge.exposeInMainWorld('fdgWindow', {
  close: () => ipcRenderer.send('fdg-window-close'),
  launchEngine: () => ipcRenderer.invoke('fdg-launch-engine'),
  openExternal: (url) => ipcRenderer.invoke('fdg-open-external', url)
});
