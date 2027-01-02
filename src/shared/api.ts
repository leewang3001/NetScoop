// IPC contract shared by main, preload and renderer. Pure types/constants — no Electron imports.
import type { AppSnapshot, IngestResult, JobSource, OperationResult, PendingSource, ScoopResult, SettingsPatch } from '../core/types';

export const IPC = {
  getSnapshot: 'netscoop:get-snapshot',
  snapshot: 'netscoop:snapshot',
  ingest: 'netscoop:ingest',
  updateSettings: 'netscoop:update-settings',
  choose: 'netscoop:choose',
  startJob: 'netscoop:start-job',
  retryJob: 'netscoop:retry-job',
  cancelJob: 'netscoop:cancel-job',
  removeJob: 'netscoop:remove-job',
  openLogin: 'netscoop:open-login',
  clearLogin: 'netscoop:clear-login',
  clearHistory: 'netscoop:clear-history',
  cleanup: 'netscoop:cleanup',
  checkYtdlpUpdate: 'netscoop:check-ytdlp-update',
  chooseOutputDir: 'netscoop:choose-output-dir',
  getClipboardText: 'netscoop:get-clipboard-text',
  openExternal: 'netscoop:open-external',
  openPath: 'netscoop:open-path',
  showItemInFolder: 'netscoop:show-item-in-folder',
  openOutputDir: 'netscoop:open-output-dir',
  openDataDir: 'netscoop:open-data-dir',
  openBinDir: 'netscoop:open-bin-dir',
  quitApp: 'netscoop:quit-app',
  pendingAdd: 'netscoop:pending-add',
  pendingRemove: 'netscoop:pending-remove',
  pendingClear: 'netscoop:pending-clear',
  scoop: 'netscoop:scoop',
} as const;

export interface PendingAddPayload {
  text: string;
  source?: PendingSource;
}

export interface IngestPayload {
  text: string;
  source?: JobSource;
}

export interface ChoosePayload {
  jobId: string;
  candidateId: string;
  variantId: string;
}

export interface LoginPayload {
  url: string;
  jobId?: string;
}

export interface PickDirResult {
  ok: boolean;
  path?: string;
  message?: string;
}

export interface NetScoopApi {
  getSnapshot(): Promise<AppSnapshot>;
  /** Subscribe to pushed snapshots; returns an unsubscribe function. */
  onSnapshot(callback: (snapshot: AppSnapshot) => void): () => void;
  ingest(payload: IngestPayload): Promise<IngestResult>;
  updateSettings(patch: SettingsPatch): Promise<OperationResult>;
  choose(payload: ChoosePayload): Promise<OperationResult>;
  startJob(jobId: string): Promise<OperationResult>;
  retryJob(jobId: string): Promise<OperationResult>;
  cancelJob(jobId: string): Promise<OperationResult>;
  removeJob(jobId: string): Promise<OperationResult>;
  openLogin(payload: LoginPayload): Promise<OperationResult>;
  clearLogin(site: string): Promise<OperationResult>;
  clearHistory(): Promise<OperationResult>;
  cleanup(): Promise<OperationResult>;
  checkYtdlpUpdate(force?: boolean): Promise<OperationResult>;
  chooseOutputDir(): Promise<PickDirResult>;
  getClipboardText(): Promise<string>;
  openExternal(url: string): Promise<OperationResult>;
  openPath(path: string): Promise<OperationResult>;
  showItemInFolder(path: string): Promise<OperationResult>;
  openOutputDir(): Promise<OperationResult>;
  openDataDir(): Promise<OperationResult>;
  openBinDir(): Promise<OperationResult>;
  quitApp(): Promise<OperationResult>;
  addPending(payload: PendingAddPayload): Promise<IngestResult>;
  removePending(id: string): Promise<OperationResult>;
  clearPending(): Promise<OperationResult>;
  scoopPending(): Promise<ScoopResult>;
}
