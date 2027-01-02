// Preload: exposes a narrow, typed API to the renderer. No Node or Electron objects leak.
import { contextBridge, ipcRenderer } from 'electron';
import { IPC, type NetScoopApi } from '../shared/api';

const api: NetScoopApi = {
  getSnapshot: () => ipcRenderer.invoke(IPC.getSnapshot),
  onSnapshot: (callback) => {
    const listener = (_event: unknown, snapshot: Parameters<typeof callback>[0]): void => callback(snapshot);
    ipcRenderer.on(IPC.snapshot, listener);
    return () => {
      ipcRenderer.removeListener(IPC.snapshot, listener);
    };
  },
  ingest: (payload) => ipcRenderer.invoke(IPC.ingest, payload),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  choose: (payload) => ipcRenderer.invoke(IPC.choose, payload),
  startJob: (jobId) => ipcRenderer.invoke(IPC.startJob, jobId),
  retryJob: (jobId) => ipcRenderer.invoke(IPC.retryJob, jobId),
  cancelJob: (jobId) => ipcRenderer.invoke(IPC.cancelJob, jobId),
  removeJob: (jobId) => ipcRenderer.invoke(IPC.removeJob, jobId),
  openLogin: (payload) => ipcRenderer.invoke(IPC.openLogin, payload),
  clearLogin: (site) => ipcRenderer.invoke(IPC.clearLogin, site),
  clearHistory: () => ipcRenderer.invoke(IPC.clearHistory),
  cleanup: () => ipcRenderer.invoke(IPC.cleanup),
  checkYtdlpUpdate: (force) => ipcRenderer.invoke(IPC.checkYtdlpUpdate, !!force),
  chooseOutputDir: () => ipcRenderer.invoke(IPC.chooseOutputDir),
  getClipboardText: () => ipcRenderer.invoke(IPC.getClipboardText),
  openExternal: (url) => ipcRenderer.invoke(IPC.openExternal, url),
  openPath: (path) => ipcRenderer.invoke(IPC.openPath, path),
  showItemInFolder: (path) => ipcRenderer.invoke(IPC.showItemInFolder, path),
  openOutputDir: () => ipcRenderer.invoke(IPC.openOutputDir),
  openDataDir: () => ipcRenderer.invoke(IPC.openDataDir),
  openBinDir: () => ipcRenderer.invoke(IPC.openBinDir),
  quitApp: () => ipcRenderer.invoke(IPC.quitApp),
  addPending: (payload) => ipcRenderer.invoke(IPC.pendingAdd, payload),
  removePending: (id) => ipcRenderer.invoke(IPC.pendingRemove, id),
  clearPending: () => ipcRenderer.invoke(IPC.pendingClear),
  scoopPending: () => ipcRenderer.invoke(IPC.scoop),
};

contextBridge.exposeInMainWorld('netscoop', api);
