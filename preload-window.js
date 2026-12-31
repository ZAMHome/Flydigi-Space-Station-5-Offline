const { contextBridge, ipcRenderer } = require('electron');

// Confirm startup from the actual application mount, not the empty HTML shell.
window.addEventListener('DOMContentLoaded', () => {
  let reported = false;
  const report = () => {
    if (reported) return;
    try {
      const shell = document.getElementById('root');
      const app = document.getElementById('web-root') || shell;
      if (!shell || !app) return;
      const style = getComputedStyle(app);
      const rect = app.getBoundingClientRect();
      const visible = style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number(style.opacity) > 0 &&
        rect.width > 0 && rect.height > 0;
      const text = (app.innerText || app.textContent || '').replace(/\s+/g, ' ').trim();
      const visual = app.querySelector('img, canvas, svg, video, iframe');
      if (!visible || (text.length < 2 && !visual)) return;
      reported = true;
      ipcRenderer.send('fdg-ui-mounted');
      observer.disconnect();
      clearInterval(poll);
    } catch (_) {}
  };
  const observer = new MutationObserver(report);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
  const poll = setInterval(report, 250);
  report();
  setTimeout(() => { observer.disconnect(); clearInterval(poll); }, 60000);
}, { once: true });

contextBridge.exposeInMainWorld('fdgWindow', {
  close: () => ipcRenderer.send('fdg-window-close'),
  launchEngine: () => ipcRenderer.invoke('fdg-launch-engine'),
  openExternal: (url) => ipcRenderer.invoke('fdg-open-external', url)
});
