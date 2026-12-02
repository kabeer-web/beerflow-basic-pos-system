const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("beerflowDesktop", {
  isDesktop: true,
  getPaths: () => ipcRenderer.invoke("pos:get-paths"),
  /** Permanently delete all app data (userData folder) and quit. */
  wipeAllData: () => ipcRenderer.invoke("pos:wipe-all-data"),
  showMessage: (title, message) => ipcRenderer.invoke("pos:show-message", title, message),
  /** Write a dated backup copy to disk (Documents + app data). Returns { ok, path }. */
  saveBackup: (json, fileName) => ipcRenderer.invoke("pos:save-backup", json, fileName),
  /** Receipt printing. Each call resolves { ok:true } or { ok:false, code, error } and never throws. */
  listPrinters: () => ipcRenderer.invoke("pos:list-printers"),
  printHtml: (payload) => ipcRenderer.invoke("pos:print-html", payload),
  printRawNetwork: (host, port, base64) => ipcRenderer.invoke("pos:print-raw-network", host, port, base64),
});
