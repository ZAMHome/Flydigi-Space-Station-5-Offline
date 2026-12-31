const { contextBridge, ipcRenderer } = require('electron');

// Report only when the root contains visible, meaningful UI. A wrapper node
// alone is not proof that React rendered the application.
window.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('web-root') || document.getElementById('root');
  if (!root) return;
  let reported = false;
  const report = () => {
    if (reported) return;
    try {
      const style = getComputedStyle(root);
      const rect = root.getBoundingClientRect();
      const visible = style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number(style.opacity) > 0 &&
        rect.width > 0 && rect.height > 0;
      const text = (root.innerText || '').replace(/\\s+/g, ' ').trim();
      const visual = root.querySelector('img, canvas, svg, video, iframe');
      if (!visible || (text.length < 2 && !visual)) return;
      reported = true;
      ipcRenderer.send('fdg-ui-mounted');
      observer.disconnect();
    } catch (_) {}
  };
  const observer = new MutationObserver(report);
  observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
  report();
  setTimeout(() => observer.disconnect(), 60000);
}, { once: true });

contextBridge.exposeInMainWorld('fdgWindow', {
  close: () => ipcRenderer.send('fdg-window-close'),
  launchEngine: () => ipcRenderer.invoke('fdg-launch-engine'),
  openExternal: (url) => ipcRenderer.invoke('fdg-open-external', url)
});
