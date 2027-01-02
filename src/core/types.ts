// Shared NetScoop domain types. Pure data — no Electron or Node-only imports so the
// renderer, preload and tests can all use them.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  at: number;
  level: LogLevel;
  message: string;
}

/** Quality policy. Default is `max` (highest available MP4) per user revision m01843 / m02054. */
export type QualityPreset = 'max' | '1080p' | '720p' | 'audio';

export const QUALITY_PRESET_LABELS: Record<QualityPreset, string> = {
  max: '最高画质 MP4（默认）',
  '1080p': '最高 1080p',
  '720p': '最高 720p',
  audio: '仅音频',
};

/** Container preference: `mp4` picks the best MP4 variant and only falls back when none exists. */
export type ContainerPreference = 'mp4' | 'any';

export interface Settings {
  schemaVersion: number;
  outputDir: string;
  namingTemplate: string;
  qualityPreset: QualityPreset;
  /** Default 'mp4': prefer the best MP4 variant even when a higher-resolution WebM/MKV exists. */
  containerPreference: ContainerPreference;
  /** First-run consent: clipboard monitoring is OFF until the user agrees. */
  clipboardConsent: boolean;
  clipboardEnabled: boolean;
  /** Default true: clipboard URLs append to the pending scoop list instead of analyzing immediately. */
  pendingListEnabled: boolean;
  showAllMedia: boolean;
  scoopHotkeyEnabled: boolean;
  scoopHotkey: string;
  clipboardIntervalMs: number;
  clipboardDebounceMs: number;
  autoDownload: boolean;
  duplicateWindowMinutes: number;
  maxBatchUrls: number;
  analysisConcurrency: number;
  downloadConcurrency: number;
  perHostConcurrency: number;
  segmentConcurrency: number;
  mergeConcurrency: number;
  /** 0 = unlimited. KB/s. */
  rateLimitKBps: number;
  historyLimit: number;
  tempTtlHours: number;
  embedBrowserFallback: boolean;
  ytdlpUpdateCheck: boolean;
  notifyOnComplete: boolean;
  notifyOnFailure: boolean;
  keepFailedTemp: boolean;
  maxQueue: number;
}

export type JobState =
  | 'queued'
  | 'analyzing'
  | 'needs_login'
  | 'needs_playback'
  | 'needs_choice'
  | 'ready'
  | 'downloading'
  | 'merging'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'canceled';

export type JobSource = 'clipboard' | 'manual' | 'batch' | 'scoop' | 'e2e';

export type CandidateSource = 'direct' | 'manifest' | 'yt-dlp' | 'html' | 'browser' | 'extension';

export type MediaKind = 'video' | 'audio' | 'image' | 'playlist' | 'unknown';

export type Engine = 'direct' | 'yt-dlp' | 'hls';

export interface Variant {
  id: string;
  /** Media URL. In-memory only: signed URLs must never be persisted. */
  url?: string;
  /** yt-dlp format id (in-memory). */
  formatId?: string;
  /** yt-dlp audio-only format id to pair with this video-only format (in-memory). */
  audioFormatId?: string;
  /**
   * HLS master playlists: URI of a separate audio rendition (EXT-X-MEDIA TYPE=AUDIO) that
   * must be downloaded and muxed with the video variant; the built-in HLS path downloads
   * and merges it via ffmpeg -c copy, and fails loudly if it cannot (never silent video).
   */
  audioUrl?: string;
  /** GROUP-ID of the audio rendition above (informational). */
  audioGroup?: string;
  kind: MediaKind;
  ext: string;
  container?: string;
  width?: number;
  height?: number;
  fps?: number;
  vcodec?: string;
  acodec?: string;
  tbrKbps?: number;
  filesizeBytes?: number;
  protocol?: string;
  audioOnly?: boolean;
  live?: boolean;
  drm?: boolean;
  drmSignals?: string[];
  note?: string;
}

export interface PlaylistEntry {
  index: number;
  title?: string;
  url?: string;
  durationSec?: number;
  id?: string;
}

export interface PlaylistInfo {
  id?: string;
  title?: string;
  site?: string;
  entries: PlaylistEntry[];
  truncated: boolean;
  total?: number;
}

export interface CandidateContext {
  referer?: string;
  /** Which cookie jar may be used: only NetScoop's own in-app `persist:analysis` session. */
  session?: 'analysis' | 'none';
  headers?: Record<string, string>;
}

export interface Candidate {
  id: string;
  source: CandidateSource;
  engine: Engine;
  kind: MediaKind;
  pageUrl: string;
  title?: string;
  site?: string;
  author?: string;
  durationSec?: number;
  drm: boolean;
  drmSignals: string[];
  /** 0..1 heuristic confidence. */
  confidence: number;
  context: CandidateContext;
  variants: Variant[];
  playlist?: PlaylistInfo;
  note?: string;
  /** Multi-signal main-media classification (see docs/MAIN_MEDIA_FILTERING.md). */
  mainSignals?: string[];
  /** Default true. False = filtered as ad/promo/recommended/embedded/unrelated audio. */
  main?: boolean;
  mainScore?: number;
  filterReasons?: string[];
}

export interface JobError {
  code: string;
  message: string;
  hint: string;
  retryable: boolean;
}

export interface JobProgress {
  receivedBytes: number;
  totalBytes?: number;
  percent?: number;
  speedBps?: number;
  etaSec?: number;
}

export interface Job {
  id: string;
  generation: number;
  url: string;
  normalizedUrl: string;
  source: JobSource;
  state: JobState;
  createdAt: number;
  updatedAt: number;
  site?: string;
  title?: string;
  candidates: Candidate[];
  selectedCandidateId?: string;
  selectedVariantId?: string;
  autoSelected?: boolean;
  needsChoiceReason?: string;
  duplicatePrompt?: boolean;
  progress?: JobProgress;
  outputPath?: string;
  bytes?: number;
  durationSec?: number;
  engine?: Engine;
  error?: JobError;
  notice?: string;
  browserUsed?: boolean;
  fromClipboardSeq?: number;
  force?: boolean;
  /** Number of non-main candidates hidden from the default view. */
  filteredCount?: number;
  /** True when submitted by the explicit scoop action (auto-downloads even if autoDownload is off). */
  scoop?: boolean;
}

export interface HistoryEntry {
  id: string;
  jobId: string;
  url: string;
  site?: string;
  title?: string;
  outputPath?: string;
  bytes?: number;
  durationSec?: number;
  quality?: string;
  engine?: Engine;
  source?: string;
  state: JobState;
  at: number;
  error?: string;
  errorCode?: string;
}

export interface BrowserLoginState {
  site: string;
  lastLoginAt?: number;
}

export interface AppSnapshot {
  version: string;
  dataDir: string;
  binDir: string;
  outputDir: string;
  settings: Settings;
  jobs: Job[];
  history: HistoryEntry[];
  logs: LogEntry[];
  tools: ToolStatus;
  loginSites: BrowserLoginState[];
  isPackaged: boolean;
  clipboardActive: boolean;
  clipboardWatcher: 'clipwatch' | 'electron-poll' | 'off';
  queuedCount: number;
  pending: PendingItem[];
  pendingCount: number;
  scoopHotkey: ScoopHotkeyState;
  lastScoop?: ScoopFeedback;
}

export type PendingSource = 'clipboard' | 'manual' | 'batch' | 'scoop';

export interface PendingItem {
  id: string;
  url: string;
  normalizedUrl: string;
  addedAt: number;
  source: PendingSource;
  fromClipboardSeq?: number;
}

export interface ScoopHotkeyState {
  accelerator: string;
  enabled: boolean;
  registered: boolean;
  error?: string;
}

export interface ScoopFeedback {
  at: number;
  ok: boolean;
  message: string;
}

export interface ScoopResult extends OperationResult {
  submitted: number;
  remaining: number;
  jobIds: string[];
  rejected: Array<{ url: string; reason: string }>;
}

export interface ToolStatus {
  ytdlp: { path: string; version: string; ok: boolean };
  ffmpeg: { path: string; version: string; ok: boolean };
  ffprobe: { path: string; ok: boolean };
  clipwatch: { path: string; ok: boolean };
}

export interface OperationResult {
  ok: boolean;
  message: string;
}

export interface IngestResult {
  ok: boolean;
  message: string;
  accepted: number;
  rejected: Array<{ url: string; reason: string }>;
  truncated: number;
  jobIds: string[];
}

export interface SettingsPatch {
  outputDir?: string;
  namingTemplate?: string;
  qualityPreset?: QualityPreset;
  containerPreference?: ContainerPreference;
  pendingListEnabled?: boolean;
  showAllMedia?: boolean;
  scoopHotkeyEnabled?: boolean;
  scoopHotkey?: string;
  clipboardEnabled?: boolean;
  clipboardConsent?: boolean;
  clipboardIntervalMs?: number;
  clipboardDebounceMs?: number;
  autoDownload?: boolean;
  duplicateWindowMinutes?: number;
  maxBatchUrls?: number;
  analysisConcurrency?: number;
  downloadConcurrency?: number;
  perHostConcurrency?: number;
  segmentConcurrency?: number;
  mergeConcurrency?: number;
  rateLimitKBps?: number;
  historyLimit?: number;
  tempTtlHours?: number;
  embedBrowserFallback?: boolean;
  ytdlpUpdateCheck?: boolean;
  notifyOnComplete?: boolean;
  notifyOnFailure?: boolean;
  keepFailedTemp?: boolean;
}
