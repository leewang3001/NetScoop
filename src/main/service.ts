// NetScoop orchestration service: input → analysis (L0–L3) → candidate decision → download →
// ffmpeg CPU stream-copy remux/merge → ffprobe verification → atomic move to the output dir.
// Pure Node (no Electron imports) so unit tests and the offline e2e harness can drive it.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, promises as fsp } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  analyzeUrl,
  type AnalysisDeps,
  type AnalyzeResult,
  type BrowserCaptureOptions,
  type BrowserCaptureResult,
} from '../core/analyze';
import { candidateSourceLabel, decide, selectVariant, variantLabel } from '../core/candidates';
import { downloadDirect, RateLimiter } from '../core/download';
import { AppError, ERROR_HINTS, errorMessage, isCanceled, jobErrorFrom, toAppError } from '../core/errors';
import { probeMedia, remuxToMp4, verifyMediaOrThrow } from '../core/ffmpeg';
import { downloadHls } from '../core/hls';
import { buildBaseName, cleanExtension, FileNameAllocator } from '../core/naming';
import {
  addPendingItems,
  clearPendingItems,
  MAX_PENDING_ITEMS,
  normalizePendingItems,
  pendingPersistItems,
  removePendingItem,
  takePendingBatch,
} from '../core/pending';
import { ConcurrencyLimiter } from '../core/queue';
import { redactUrl } from '../core/redact';
import { applySettingsPatch, defaultSettings, sanitizeSettings } from '../core/settings';
import {
  canTransition,
  isRedactedUrl,
  isTerminalState,
  normalizeLoadedJob,
  recoverJob,
  redactPersistedUrl,
  stripJobForPersistence,
  trimHistory,
} from '../core/state';
import type {
  AppSnapshot,
  BrowserLoginState,
  Candidate,
  HistoryEntry,
  IngestResult,
  Job,
  JobError,
  JobProgress,
  JobSource,
  JobState,
  OperationResult,
  PendingItem,
  PendingSource,
  ScoopFeedback,
  ScoopHotkeyState,
  ScoopResult,
  Settings,
  SettingsPatch,
  ToolStatus,
  Variant,
} from '../core/types';
import { assertPublicHttpUrl, extractUrls, hostnameOf, normalizeUrl, siteFromUrl } from '../core/url';
import { downloadWithYtdlp } from '../core/ytdlp';
import type { Logger } from './logger';
import { JsonStore } from './store';

const DATA_SCHEMA_VERSION = 1;
/** Hard cap for a whole analysis attempt: L0–L2 budget (30s) + embedded browser fallback (25s) + slack. */
const ANALYSIS_HARD_TIMEOUT_MS = 56_000;
const MAX_TERMINAL_JOBS = 200;
const PROGRESS_TOUCH_MS = 400;
const TEMP_DIR_NAME = '.NetScoop-tmp';

export type NotifyKind = 'completed' | 'failed' | 'needs_choice' | 'needs_login';

export interface NotifyEvent {
  kind: NotifyKind;
  job: Job;
}

/** Everything the Electron layer must provide to the service (keeps the service testable). */
export interface BrowserHooks {
  capture(url: string, options: BrowserCaptureOptions & { visible?: boolean }): Promise<BrowserCaptureResult>;
  openLogin(url: string): Promise<{ ok: boolean; message: string; finalUrl?: string }>;
  getCookieFileForUrl(url: string): Promise<string | undefined>;
  getMediaHeaders(url: string, referer?: string): Promise<Record<string, string>>;
  cookieDomains(): Promise<string[]>;
  clearSiteLogin(site: string): Promise<number>;
}

export interface ServiceTools {
  ytdlpPath: string;
  ffmpegPath: string;
  ffprobePath: string;
  clipwatchPath: string;
}

export interface ServiceOptions {
  dataDir: string;
  binDir: string;
  version: string;
  tools: ServiceTools;
  logger: Logger;
  browser?: BrowserHooks;
  getToolStatus: () => ToolStatus;
  getClipboardState: () => { active: boolean; watcher: 'clipwatch' | 'electron-poll' | 'off' };
  /** Current global scoop-hotkey registration state (Electron layer); reported in snapshots. */
  getScoopHotkeyState?: () => ScoopHotkeyState;
  onSettingsChanged?: (next: Settings, prev: Settings) => Promise<void> | void;
  onNotify?: (event: NotifyEvent) => void;
  homeDir?: string;
  isPackaged?: boolean;
  /** Test/e2e: force the output directory regardless of persisted settings. */
  outputDirOverride?: string;
  /** Test/e2e: allow loopback/private hosts (offline fixtures). Never enabled in production. */
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  analysisHardTimeoutMs?: number;
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 32) || 'x';
}

function isAudioOnlyVariant(v: Variant): boolean {
  if (v.audioOnly === true || v.kind === 'audio') return true;
  if (v.vcodec && /^none$/i.test(v.vcodec) && v.acodec) return true;
  const ext = (v.ext || '').toLowerCase();
  return !v.vcodec && !!v.acodec && ['mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wav'].includes(ext);
}

function extFromContentType(contentType: string | undefined): string | undefined {
  const ct = (contentType || '').split(';')[0].trim().toLowerCase();
  const map: Record<string, string> = {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-matroska': 'mkv',
    'video/mp2t': 'ts',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/opus': 'opus',
  };
  return map[ct];
}

function joinNotes(...parts: Array<string | undefined | null>): string | undefined {
  const merged = parts.filter((p): p is string => !!p && p.trim().length > 0);
  const unique = Array.from(new Set(merged));
  return unique.length > 0 ? unique.join('；') : undefined;
}

function normalizeCookieSite(domain: string): string {
  return domain.replace(/^\.+/, '').replace(/^www\./, '').toLowerCase().trim();
}

async function moveFileAtomic(from: string, to: string): Promise<void> {
  try {
    await fsp.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
      // Cross-volume (e.g. user changed output dir to another drive): copy then remove.
      await fsp.copyFile(from, to);
      await fsp.unlink(from);
      return;
    }
    throw err;
  }
}

export class NetScoopService extends EventEmitter {
  private settings: Settings;
  private jobs: Job[] = [];
  private history: HistoryEntry[] = [];
  private loginSites: BrowserLoginState[] = [];
  private pending: PendingItem[] = [];
  private lastScoop: ScoopFeedback | undefined;
  /** Single-flight guard: concurrent scoop calls share the same in-progress submit. */
  private scoopInFlight: Promise<ScoopResult> | null = null;

  private readonly store: JsonStore;
  private readonly logger: Logger;
  private readonly tools: ServiceTools;

  private readonly analysisLimiter: ConcurrencyLimiter;
  private readonly downloadLimiter: ConcurrencyLimiter;
  private readonly mergeLimiter: ConcurrencyLimiter;
  private readonly segmentLimiter: ConcurrencyLimiter;
  private readonly rateLimiter: RateLimiter;
  private readonly perHostLimiters = new Map<string, ConcurrencyLimiter>();
  private readonly fileAllocator: FileNameAllocator;

  private readonly controllers = new Map<string, AbortController>();
  private readonly analysisPending = new Set<string>();
  private readonly downloadPending = new Set<string>();
  private readonly progressTouchedAt = new Map<string, number>();

  private touchTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private closing = false;

  constructor(private readonly opts: ServiceOptions) {
    super();
    this.store = new JsonStore(opts.dataDir);
    this.logger = opts.logger;
    this.tools = opts.tools;
    this.settings = defaultSettings(opts.homeDir ?? homedir());
    this.analysisLimiter = new ConcurrencyLimiter(this.settings.analysisConcurrency);
    this.downloadLimiter = new ConcurrencyLimiter(this.settings.downloadConcurrency);
    this.mergeLimiter = new ConcurrencyLimiter(this.settings.mergeConcurrency);
    this.segmentLimiter = new ConcurrencyLimiter(this.settings.segmentConcurrency);
    this.rateLimiter = new RateLimiter({ bytesPerSec: this.settings.rateLimitKBps * 1024 });
    this.fileAllocator = new FileNameAllocator((p) => existsSync(p));
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  // ------------------------------------------------------------------ init / load

  async init(): Promise<void> {
    const base = defaultSettings(this.opts.homeDir ?? homedir());
    const rawSettings = this.store.read<Partial<Settings>>('settings.json');
    this.settings = sanitizeSettings(rawSettings, base);
    if (this.opts.outputDirOverride) this.settings.outputDir = this.opts.outputDirOverride;
    this.applyLimits();

    const rawJobs = this.store.read<{ jobs?: unknown[] }>('jobs.json');
    const loaded: Job[] = [];
    for (const raw of Array.isArray(rawJobs?.jobs) ? rawJobs.jobs : []) {
      const job = normalizeLoadedJob(raw as Partial<Job>);
      if (!job) continue;
      const recovery = recoverJob(job, this.now());
      if (recovery.changed) recovery.job.updatedAt = this.now();
      // Persisted URLs keep non-sensitive query parameters (e.g. ?v=) so a queued job can be
      // re-analysed after a restart. If sensitive parameters were redacted (token/sig/key/...),
      // replaying the URL would fail — tell the user to paste the original link again instead
      // of retrying a broken URL.
      if (recovery.job.state === 'queued' && isRedactedUrl(recovery.job.url)) {
        recovery.job.state = 'failed';
        recovery.job.candidates = [];
        recovery.job.selectedCandidateId = undefined;
        recovery.job.selectedVariantId = undefined;
        recovery.job.error = {
          code: 'E_INTERNAL',
          message: '该链接含敏感参数（token/sig/key 等），重启后已脱敏保存，无法自动恢复',
          hint: '请重新粘贴原始链接（含完整参数）后再处理。',
          retryable: false,
        };
        recovery.job.notice = '重启后原链接的敏感参数已脱敏，无法自动重试；请重新粘贴原始链接';
        recovery.job.updatedAt = this.now();
      }
      loaded.push(recovery.job);
    }
    this.jobs = loaded;

    const rawHistory = this.store.read<{ entries?: HistoryEntry[] }>('history.json');
    this.history = trimHistory(Array.isArray(rawHistory?.entries) ? rawHistory.entries : [], this.settings.historyLimit);

    const rawLogin = this.store.read<{ sites?: BrowserLoginState[] }>('login-sites.json');
    this.loginSites = Array.isArray(rawLogin?.sites)
      ? rawLogin.sites.filter((s): s is BrowserLoginState => !!s && typeof s.site === 'string')
      : [];

    const rawPending = this.store.read<{ items?: unknown }>('pending.json');
    this.pending = normalizePendingItems(rawPending?.items);

    if (this.opts.browser) {
      try {
        await this.refreshLoginSites();
      } catch (err) {
        this.logger.warn(`读取应用内登录站点失败：${errorMessage(err)}`);
      }
    }
    await this.cleanupTemps();
    this.trimJobList();
    this.persistAll();

    this.cleanupTimer = setInterval(() => {
      void this.cleanupTemps().then(() => this.trimJobList());
    }, 60 * 60 * 1000);
    this.cleanupTimer.unref?.();

    for (const job of this.jobs) {
      if (job.state === 'queued') this.enqueueAnalysis(job.id);
    }
    this.logger.info(`NetScoop 服务已启动（${this.opts.version}），恢复任务 ${this.jobs.length} 个，历史 ${this.history.length} 条`);
    this.emitChange();
  }

  private applyLimits(): void {
    this.analysisLimiter.setLimit(this.settings.analysisConcurrency);
    this.downloadLimiter.setLimit(this.settings.downloadConcurrency);
    this.mergeLimiter.setLimit(this.settings.mergeConcurrency);
    this.segmentLimiter.setLimit(this.settings.segmentConcurrency);
    this.rateLimiter.setLimitKBps(this.settings.rateLimitKBps);
    for (const limiter of this.perHostLimiters.values()) limiter.setLimit(this.settings.perHostConcurrency);
  }

  private perHostLimiter(url: string): ConcurrencyLimiter {
    const host = hostnameOf(url) || 'unknown';
    let limiter = this.perHostLimiters.get(host);
    if (!limiter) {
      limiter = new ConcurrencyLimiter(this.settings.perHostConcurrency);
      this.perHostLimiters.set(host, limiter);
    }
    return limiter;
  }

  // ------------------------------------------------------------------ persistence / change events

  private persistAll(): void {
    try {
      this.store.write('settings.json', this.settings);
    } catch (err) {
      this.logger.error(`保存设置失败：${errorMessage(err)}`);
    }
    this.persistJobsAndHistory();
    this.persistPending();
    try {
      this.store.write('login-sites.json', { schemaVersion: DATA_SCHEMA_VERSION, sites: this.loginSites });
    } catch (err) {
      this.logger.warn(`保存登录站点失败：${errorMessage(err)}`);
    }
  }

  /** Write the pending scoop list; URLs are redacted so secrets never reach disk. */
  private persistPending(): void {
    try {
      this.store.write('pending.json', {
        schemaVersion: DATA_SCHEMA_VERSION,
        items: pendingPersistItems(this.pending),
      });
    } catch (err) {
      this.logger.error(`保存待扫货列表失败：${errorMessage(err)}`);
    }
  }

  private persistJobsAndHistory(): void {
    try {
      this.store.write('jobs.json', {
        schemaVersion: DATA_SCHEMA_VERSION,
        jobs: this.jobs.map(stripJobForPersistence),
      });
    } catch (err) {
      this.logger.error(`保存任务失败：${errorMessage(err)}`);
    }
    try {
      this.store.write('history.json', { schemaVersion: DATA_SCHEMA_VERSION, entries: this.history });
    } catch (err) {
      this.logger.error(`保存历史失败：${errorMessage(err)}`);
    }
  }

  private emitChange(): void {
    this.emit('change');
  }

  /** Debounced change + persist: progress ticks coalesce to at most one flush per ~120ms. */
  private touch(immediate = false): void {
    if (immediate) {
      if (this.touchTimer) {
        clearTimeout(this.touchTimer);
        this.touchTimer = null;
      }
      this.persistJobsAndHistory();
      this.emitChange();
      return;
    }
    if (this.touchTimer) return;
    this.touchTimer = setTimeout(() => {
      this.touchTimer = null;
      this.persistJobsAndHistory();
      this.emitChange();
    }, 120);
    this.touchTimer.unref?.();
  }

  getSnapshot(): AppSnapshot {
    const clip = this.opts.getClipboardState();
    return {
      version: this.opts.version,
      dataDir: this.opts.dataDir,
      binDir: this.opts.binDir,
      outputDir: this.settings.outputDir,
      settings: { ...this.settings },
      jobs: this.jobs.map(stripJobForPersistence),
      history: this.history.map((h) => ({ ...h })),
      logs: this.logger.list(),
      tools: this.opts.getToolStatus(),
      loginSites: this.loginSites.map((s) => ({ ...s })),
      isPackaged: !!this.opts.isPackaged,
      clipboardActive: clip.active,
      clipboardWatcher: clip.watcher,
      queuedCount: this.jobs.filter((j) => j.state === 'queued').length,
      pending: this.pending.map((p) => ({
        ...p,
        url: redactPersistedUrl(p.url),
        normalizedUrl: redactPersistedUrl(p.normalizedUrl),
      })),
      pendingCount: this.pending.length,
      scoopHotkey: this.opts.getScoopHotkeyState
        ? this.opts.getScoopHotkeyState()
        : { accelerator: this.settings.scoopHotkey, enabled: this.settings.scoopHotkeyEnabled, registered: false },
      lastScoop: this.lastScoop ? { ...this.lastScoop } : undefined,
    };
  }

  private findJob(jobId: string): Job | undefined {
    return this.jobs.find((j) => j.id === jobId);
  }

  private findSelected(job: Job): { candidate: Candidate; variant: Variant } | null {
    const candidate = job.candidates.find((c) => c.id === job.selectedCandidateId);
    if (!candidate) return null;
    const variant = candidate.variants.find((v) => v.id === job.selectedVariantId);
    if (!variant) return null;
    return { candidate, variant };
  }

  private trimJobList(): void {
    const active = this.jobs.filter((j) => !isTerminalState(j.state));
    const terminal = this.jobs.filter((j) => isTerminalState(j.state));
    if (terminal.length <= MAX_TERMINAL_JOBS) return;
    const keepIds = new Set(
      [...active, ...terminal.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TERMINAL_JOBS)].map((j) => j.id),
    );
    this.jobs = this.jobs.filter((j) => keepIds.has(j.id));
  }

  private notify(kind: NotifyKind, job: Job): void {
    if (!this.opts.onNotify) return;
    try {
      this.opts.onNotify({ kind, job: stripJobForPersistence(job) });
    } catch (err) {
      this.logger.warn(`通知回调失败：${errorMessage(err)}`);
    }
  }

  private go(job: Job, next: JobState): void {
    if (!canTransition(job.state, next)) {
      this.logger.warn(`状态转换不在允许表内：${job.state} → ${next}（仍按流程继续）`);
    }
    job.state = next;
    job.updatedAt = this.now();
  }

  // ------------------------------------------------------------------ settings

  async updateSettings(patch: SettingsPatch): Promise<OperationResult> {
    const prev = this.settings;
    let next = applySettingsPatch(prev, patch);
    if (this.opts.outputDirOverride) next = { ...next, outputDir: this.opts.outputDirOverride };
    if (patch.outputDir !== undefined) {
      const raw = String(patch.outputDir ?? '').trim();
      if (!raw) return { ok: false, message: '输出目录不能为空' };
      try {
        await fsp.mkdir(raw, { recursive: true });
      } catch (err) {
        return { ok: false, message: `无法创建输出目录：${errorMessage(err)}` };
      }
    }
    const wantsClipboard = patch.clipboardEnabled === true;
    this.settings = next;
    this.applyLimits();
    if (this.history.length > this.settings.historyLimit) {
      this.history = trimHistory(this.history, this.settings.historyLimit);
    }
    try {
      this.store.write('settings.json', this.settings);
    } catch (err) {
      this.logger.error(`保存设置失败：${errorMessage(err)}`);
      return { ok: false, message: `保存设置失败：${errorMessage(err)}` };
    }
    const changed: string[] = [];
    for (const key of Object.keys(patch) as Array<keyof SettingsPatch>) {
      if (patch[key] !== undefined && (prev as unknown as Record<string, unknown>)[key] !== (this.settings as unknown as Record<string, unknown>)[key]) {
        changed.push(key);
      }
    }
    if (changed.length > 0) this.logger.info(`设置已更新：${changed.join(', ')}`);
    this.touch(true);
    if (this.opts.onSettingsChanged) {
      try {
        await this.opts.onSettingsChanged(this.settings, prev);
      } catch (err) {
        this.logger.warn(`应用设置回调失败：${errorMessage(err)}`);
      }
    }
    let message = '设置已保存';
    if (wantsClipboard && !this.settings.clipboardConsent) {
      message = '已保存，但剪贴板监听需要先勾选“同意监听剪贴板”才能开启';
    } else if (wantsClipboard && this.settings.clipboardEnabled && !prev.clipboardEnabled) {
      message = '设置已保存，剪贴板监听已开启';
    } else if (patch.clipboardEnabled === false && prev.clipboardEnabled) {
      message = '设置已保存，剪贴板监听已关闭';
    }
    return { ok: true, message };
  }

  // ------------------------------------------------------------------ input (clipboard / manual / batch)

  async ingestUrls(
    text: string,
    source: JobSource,
    options: { fromClipboardSeq?: number; force?: boolean } = {},
  ): Promise<IngestResult> {
    const now = this.now();
    const maxUrls = Math.max(1, Math.min(20, this.settings.maxBatchUrls || 20));
    let extracted: { entries: Array<{ url: string; normalized: string }>; truncated: number };
    try {
      extracted = extractUrls(text ?? '', maxUrls);
    } catch (err) {
      return { ok: false, message: `无法解析输入：${errorMessage(err)}`, accepted: 0, rejected: [], truncated: 0, jobIds: [] };
    }
    const rejected: IngestResult['rejected'] = [];
    const jobIds: string[] = [];
    if (extracted.entries.length === 0) {
      return {
        ok: false,
        message: '没有找到可识别的 http(s) 链接',
        accepted: 0,
        rejected,
        truncated: extracted.truncated,
        jobIds,
      };
    }
    const activeCount = this.jobs.filter((j) => !isTerminalState(j.state)).length;
    if (activeCount >= this.settings.maxQueue) {
      for (const entry of extracted.entries) {
        rejected.push({ url: redactUrl(entry.url), reason: `任务队列已满（上限 ${this.settings.maxQueue} 个未完成任务）` });
      }
      return {
        ok: false,
        message: `任务队列已满（${this.settings.maxQueue} 个未完成任务），请等待现有任务完成后再试`,
        accepted: 0,
        rejected,
        truncated: extracted.truncated,
        jobIds,
      };
    }

    const seen = new Set<string>();
    for (const entry of extracted.entries) {
      const normalized = entry.normalized || normalizeUrl(entry.url);
      if (seen.has(normalized)) {
        rejected.push({ url: redactUrl(entry.url), reason: '同一批中重复的链接，已去重' });
        continue;
      }
      seen.add(normalized);
      try {
        await assertPublicHttpUrl(entry.url, { allowLoopback: this.opts.allowLoopback });
      } catch (err) {
        rejected.push({ url: redactUrl(entry.url), reason: errorMessage(err) });
        continue;
      }
      const dupActive = this.jobs.find((j) => j.normalizedUrl === normalized && !isTerminalState(j.state));
      if (dupActive) {
        rejected.push({ url: redactUrl(entry.url), reason: '相同链接已在任务列表中处理中，已忽略重复触发' });
        continue;
      }
      if (activeCount + jobIds.length >= this.settings.maxQueue) {
        rejected.push({ url: redactUrl(entry.url), reason: `任务队列已满（上限 ${this.settings.maxQueue} 个未完成任务）` });
        continue;
      }
      const job: Job = {
        id: randomUUID(),
        generation: 0,
        url: entry.url,
        normalizedUrl: normalized,
        source,
        state: 'queued',
        createdAt: now,
        updatedAt: now,
        site: siteFromUrl(entry.url),
        candidates: [],
        fromClipboardSeq: options.fromClipboardSeq,
        force: options.force,
      };
      const duplicateWindowMs = this.settings.duplicateWindowMinutes * 60_000;
      const recent = this.jobs.find(
        (j) => j.normalizedUrl === normalized && j.state === 'completed' && now - j.updatedAt <= duplicateWindowMs,
      );
      if (recent) {
        job.notice = `近期（${this.settings.duplicateWindowMinutes} 分钟内）已下载过同一链接，仍按要求重新处理（不弹确认框）`;
      }
      this.jobs.unshift(job);
      jobIds.push(job.id);
      this.enqueueAnalysis(job.id);
    }

    const parts: string[] = [];
    if (jobIds.length > 0) parts.push(`已加入 ${jobIds.length} 个任务，正在分析`);
    if (rejected.length > 0) parts.push(`${rejected.length} 个链接被忽略`);
    if (extracted.truncated > 0) parts.push(`超出单批上限 ${maxUrls} 个，已截断 ${extracted.truncated} 个`);
    const message = parts.join('；') || '没有新增任务';
    if (jobIds.length > 0) {
      this.logger.info(
        `输入（${source}）：新增 ${jobIds.length} 个任务${rejected.length ? `，忽略 ${rejected.length} 个` : ''}${extracted.truncated ? `，截断 ${extracted.truncated} 个` : ''}`,
      );
    }
    this.touch(true);
    return { ok: jobIds.length > 0, message, accepted: jobIds.length, rejected, truncated: extracted.truncated, jobIds };
  }

  // ------------------------------------------------------------------ pending "scoop" list

  /**
   * Append URLs to the pending scoop list (no analysis/download yet). De-duplicates within the
   * batch and against the list, validates URLs (SSRF guard) and keeps them until a scoop.
   */
  async addPendingUrls(
    text: string,
    source: PendingSource,
    options: { fromClipboardSeq?: number } = {},
  ): Promise<IngestResult> {
    const now = this.now();
    const maxUrls = MAX_PENDING_ITEMS;
    let extracted: { entries: Array<{ url: string; normalized: string }>; truncated: number };
    try {
      extracted = extractUrls(text ?? '', maxUrls);
    } catch (err) {
      return { ok: false, message: `无法解析输入：${errorMessage(err)}`, accepted: 0, rejected: [], truncated: 0, jobIds: [] };
    }
    if (extracted.entries.length === 0) {
      return { ok: false, message: '没有找到可识别的 http(s) 链接', accepted: 0, rejected: [], truncated: 0, jobIds: [] };
    }
    const rejected: IngestResult['rejected'] = [];
    const inputs: Array<{ url: string; normalizedUrl: string; source: PendingSource; fromClipboardSeq?: number }> = [];
    const seen = new Set<string>();
    for (const entry of extracted.entries) {
      const normalized = entry.normalized || normalizeUrl(entry.url);
      if (seen.has(normalized)) {
        rejected.push({ url: redactUrl(entry.url), reason: '同一批中重复的链接，已去重' });
        continue;
      }
      seen.add(normalized);
      try {
        await assertPublicHttpUrl(entry.url, { allowLoopback: this.opts.allowLoopback });
      } catch (err) {
        rejected.push({ url: redactUrl(entry.url), reason: errorMessage(err) });
        continue;
      }
      inputs.push({
        url: entry.url,
        normalizedUrl: normalized,
        source,
        ...(options.fromClipboardSeq !== undefined ? { fromClipboardSeq: options.fromClipboardSeq } : {}),
      });
    }
    const result = addPendingItems(this.pending, inputs, { now: () => now, idGen: () => randomUUID(), maxTotal: MAX_PENDING_ITEMS });
    this.pending = result.items;
    for (const r of result.rejected) rejected.push({ url: redactUrl(r.url), reason: r.reason });
    this.persistPending();

    const perBatch = Math.max(1, Math.min(20, this.settings.maxBatchUrls || 20));
    const parts: string[] = [];
    if (result.added > 0) parts.push(`已加入待扫货列表 ${result.added} 个（当前 ${this.pending.length} 个）`);
    if (rejected.length > 0) {
      const reasons = [...new Set(rejected.map((r) => r.reason))];
      parts.push(
        `${rejected.length} 个链接被忽略（${reasons.slice(0, 2).join('；')}${reasons.length > 2 ? ' 等' : ''}）`,
      );
    }
    if (extracted.truncated > 0) parts.push(`超出待扫货列表上限 ${maxUrls} 个，已忽略 ${extracted.truncated} 个`);
    if (this.pending.length > perBatch) {
      parts.push(`列表中共有 ${this.pending.length} 个，扫货每次最多提交 ${perBatch} 个，其余留待下次`);
    }
    const message = parts.join('；') || '没有新增待扫货链接';
    if (result.added > 0) {
      this.logger.info(
        `待扫货（${source}）：新增 ${result.added} 个，忽略 ${rejected.length} 个${extracted.truncated ? `，超限 ${extracted.truncated} 个` : ''}（当前 ${this.pending.length} 个）`,
      );
    } else {
      this.logger.warn(`待扫货（${source}）：未新增（忽略 ${rejected.length} 个）${extracted.truncated ? `，超限 ${extracted.truncated} 个` : ''}`);
    }
    this.touch(true);
    return { ok: result.added > 0, message, accepted: result.added, rejected, truncated: extracted.truncated, jobIds: [] };
  }

  removePending(id: string): OperationResult {
    const before = this.pending.length;
    this.pending = removePendingItem(this.pending, id);
    if (this.pending.length === before) return { ok: false, message: '待扫货项不存在或已处理' };
    this.persistPending();
    this.logger.info(`待扫货：移除 1 个（剩余 ${this.pending.length} 个）`);
    this.touch(true);
    return { ok: true, message: `已移除待扫货项（剩余 ${this.pending.length} 个）` };
  }

  clearPending(): OperationResult {
    const n = this.pending.length;
    if (n === 0) return { ok: false, message: '待扫货列表已为空' };
    this.pending = clearPendingItems();
    this.persistPending();
    this.logger.info(`待扫货：已清空 ${n} 个`);
    this.touch(true);
    return { ok: true, message: `已清空待扫货列表（${n} 个）` };
  }

  /**
   * Exclusive "scoop" submit: take up to 20 pending URLs, create + start jobs (analysis, main
   * media filtering, download). Consumed items leave the list; unconsumed/over-limit stay for
   * the next scoop. Explicit scoop auto-downloads the chosen main candidate even when
   * autoDownload is off; multi-candidate/login states still stop per the state machine.
   * One bad item never blocks the others and this never throws.
   * Concurrent calls are serialized: a second call while a submit is in flight returns the same
   * promise (it never re-consumes the list or revives consumed items).
   */
  scoopPending(): Promise<ScoopResult> {
    if (this.scoopInFlight) return this.scoopInFlight;
    const run = this.runScoop().finally(() => {
      if (this.scoopInFlight === run) this.scoopInFlight = null;
    });
    this.scoopInFlight = run;
    return run;
  }

  private async runScoop(): Promise<ScoopResult> {
    const now = this.now();
    const empty = { submitted: 0, remaining: this.pending.length, jobIds: [] as string[], rejected: [] as Array<{ url: string; reason: string }> };
    if (this.closing) {
      const message = '应用正在退出，未执行扫货';
      return { ok: false, message, ...empty };
    }
    if (this.pending.length === 0) {
      const message = '待扫货列表为空：请先复制链接，或使用“加入待扫货”';
      this.lastScoop = { at: now, ok: false, message };
      this.logger.info(`扫货：${message}`);
      this.touch(true);
      return { ok: false, message, ...empty };
    }
    const limit = Math.max(1, Math.min(20, this.settings.maxBatchUrls || 20));
    const { batch, remaining } = takePendingBatch(this.pending, limit);
    // Atomically consume the batch up front and persist: items added concurrently while this
    // scoop awaits URL validation land in this.pending (the remainder) and are never overwritten
    // by a stale pre-batch snapshot. Rejected items that should stay are prepended at the end.
    this.pending = remaining;
    this.persistPending();
    const rejected: Array<{ url: string; reason: string }> = [];
    const jobIds: string[] = [];
    const kept: PendingItem[] = [];
    let activeCount = this.jobs.filter((j) => !isTerminalState(j.state)).length;
    for (const item of batch) {
      if (isRedactedUrl(item.url)) {
        rejected.push({ url: redactUrl(item.url), reason: '链接含敏感参数，重启后已脱敏，请重新复制原始链接' });
        continue;
      }
      let normalized: string;
      try {
        normalized = item.normalizedUrl || normalizeUrl(item.url);
        await assertPublicHttpUrl(item.url, { allowLoopback: this.opts.allowLoopback });
      } catch (err) {
        rejected.push({ url: redactUrl(item.url), reason: errorMessage(err) });
        continue;
      }
      const dupActive = this.jobs.find((j) => j.normalizedUrl === normalized && !isTerminalState(j.state));
      if (dupActive) {
        rejected.push({ url: redactUrl(item.url), reason: '相同链接已在任务列表中处理中，已忽略重复触发' });
        kept.push(item);
        continue;
      }
      if (activeCount >= this.settings.maxQueue) {
        rejected.push({ url: redactUrl(item.url), reason: `任务队列已满（上限 ${this.settings.maxQueue} 个未完成任务）` });
        kept.push(item);
        continue;
      }
      const job: Job = {
        id: randomUUID(),
        generation: 0,
        url: item.url,
        normalizedUrl: normalized,
        source: 'scoop',
        scoop: true,
        state: 'queued',
        createdAt: now,
        updatedAt: now,
        site: siteFromUrl(item.url),
        candidates: [],
        fromClipboardSeq: item.fromClipboardSeq,
      };
      const duplicateWindowMs = this.settings.duplicateWindowMinutes * 60_000;
      const recent = this.jobs.find(
        (j) => j.normalizedUrl === normalized && j.state === 'completed' && now - j.updatedAt <= duplicateWindowMs,
      );
      if (recent) {
        job.notice = `近期（${this.settings.duplicateWindowMinutes} 分钟内）已下载过同一链接，仍按要求重新处理（不弹确认框）`;
      }
      this.jobs.unshift(job);
      activeCount += 1;
      jobIds.push(job.id);
      this.enqueueAnalysis(job.id);
    }
    // Prepend retryable items ahead of whatever is currently pending (remaining + any URLs added
    // concurrently during this scoop); never drop concurrent additions.
    this.pending = [...kept, ...this.pending];
    this.persistPending();

    const parts: string[] = [];
    if (jobIds.length > 0) parts.push(`扫货：已提交 ${jobIds.length} 个任务`);
    else parts.push('扫货未提交任何任务');
    if (rejected.length > 0) parts.push(`${rejected.length} 个未提交`);
    if (this.pending.length > 0) parts.push(`待扫货列表剩余 ${this.pending.length} 个`);
    let message = parts.join('；');
    if (rejected.length > 0) {
      message += `（${rejected[0].reason}${rejected.length > 1 ? ' 等' : ''}）`;
    }
    this.lastScoop = { at: now, ok: jobIds.length > 0, message };
    if (jobIds.length > 0) {
      this.logger.info(
        `扫货：提交 ${jobIds.length} 个任务，待扫货剩余 ${this.pending.length} 个${rejected.length ? `，未提交 ${rejected.length} 个` : ''}`,
      );
    } else {
      this.logger.warn(`扫货：未提交任务（${message}）`);
    }
    this.touch(true);
    return { ok: jobIds.length > 0, message, submitted: jobIds.length, remaining: this.pending.length, jobIds, rejected };
  }

  // ------------------------------------------------------------------ analysis scheduling

  private enqueueAnalysis(jobId: string): void {
    if (this.closing) return;
    const job = this.findJob(jobId);
    if (!job || job.state !== 'queued') return;
    if (this.analysisPending.has(jobId) || this.controllers.has(jobId)) return;
    const generation = job.generation;
    this.analysisPending.add(jobId);
    void this.analysisLimiter
      .run(async () => {
        this.analysisPending.delete(jobId);
        const current = this.findJob(jobId);
        if (!current || current.generation !== generation || current.state !== 'queued') return;
        await this.runAnalysis(jobId);
      })
      .catch((err) => {
        this.analysisPending.delete(jobId);
        this.logger.error(`分析调度失败：${errorMessage(err)}`);
      });
  }

  private pumpQueue(): void {
    if (this.closing) return;
    for (const job of this.jobs) {
      if (job.state === 'queued' && !this.analysisPending.has(job.id) && !this.controllers.has(job.id)) {
        this.enqueueAnalysis(job.id);
      }
    }
  }

  private analysisDeps(cookieFiles: string[]): AnalysisDeps {
    const deps: AnalysisDeps = {
      ytdlpPath: this.tools.ytdlpPath,
      fetchImpl: this.opts.fetchImpl,
      allowLoopback: this.opts.allowLoopback,
      getCookieFile: (url) => this.browserCookieFile(url, cookieFiles),
      getMediaHeaders: async (url, referer) => {
        try {
          return this.opts.browser ? await this.opts.browser.getMediaHeaders(url, referer) : {};
        } catch (err) {
          this.logger.warn(`读取媒体请求头失败：${errorMessage(err)}`);
          return {};
        }
      },
    };
    if (this.opts.browser) {
      const browser = this.opts.browser;
      deps.browserCapture = (url, options) => browser.capture(url, { ...options, visible: false });
    }
    return deps;
  }

  private async runAnalysis(jobId: string): Promise<void> {
    const job = this.findJob(jobId);
    if (!job) return;
    const generation = job.generation;
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    let timedOut = false;
    const hardTimeout = this.opts.analysisHardTimeoutMs ?? ANALYSIS_HARD_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, hardTimeout);
    timer.unref?.();

    this.go(job, 'analyzing');
    job.error = undefined;
    job.progress = undefined;
    // Keep any ingest-time notice (e.g. "recently downloaded, reprocessing") until the
    // analysis result is merged in applyAnalysisResult; retryJob clears stale notices.
    job.candidates = [];
    job.selectedCandidateId = undefined;
    job.selectedVariantId = undefined;
    job.autoSelected = undefined;
    job.needsChoiceReason = undefined;
    job.filteredCount = undefined;
    const cookieFiles: string[] = [];
    this.logger.info(`开始分析 ${redactUrl(job.url)}（任务 ${job.id.slice(0, 8)}）`);
    this.touch();

    try {
      const result = await analyzeUrl({
        url: job.url,
        preset: this.settings.qualityPreset,
        embedBrowserFallback: this.settings.embedBrowserFallback,
        signal: controller.signal,
        deps: this.analysisDeps(cookieFiles),
        timeouts: { htmlMs: 10_000, ytdlpMs: 28_000, browserMs: 25_000 },
      });
      if (this.controllers.get(jobId) !== controller || job.generation !== generation) return;
      if (job.state !== 'analyzing') return;
      this.applyAnalysisResult(job, result);
    } catch (err) {
      if (this.controllers.get(jobId) !== controller || job.generation !== generation) return;
      if (job.state !== 'analyzing') return;
      if (isCanceled(err)) return;
      let error: JobError;
      if (timedOut) {
        error = jobErrorFrom(new AppError('E_ANALYSIS_TIMEOUT', `分析超时（硬上限 ${Math.round(hardTimeout / 1000)} 秒）`, { retryable: true }));
      } else {
        error = jobErrorFrom(toAppError(err));
      }
      this.failJob(job, error);
    } finally {
      clearTimeout(timer);
      if (this.controllers.get(jobId) === controller) this.controllers.delete(jobId);
      for (const file of cookieFiles) {
        try {
          await fsp.rm(file, { force: true });
        } catch {
          /* best effort: temp cookie file */
        }
      }
      this.pumpQueue();
    }
  }

  private applyAnalysisResult(job: Job, result: AnalyzeResult): void {
    const now = this.now();
    job.title = result.title ?? job.title;
    job.site = result.site ?? job.site;
    job.browserUsed = result.browserUsed;
    job.candidates = result.candidates;
    job.progress = undefined;
    job.filteredCount = result.filteredCount ?? 0;

    const decision = decide(result.candidates, this.settings.qualityPreset, {
      containerPreference: this.settings.containerPreference,
    });
    if (decision.action === 'drm') {
      const signals = decision.signals.length > 0 ? decision.signals.join(', ') : '受保护媒体';
      this.failJob(
        job,
        jobErrorFrom(
          new AppError('E_UNSUPPORTED_DRM', `内容受 DRM 保护（${signals}），已拒绝；网兜不会绕过 DRM`, {
            hint: ERROR_HINTS.E_UNSUPPORTED_DRM,
          }),
        ),
      );
      return;
    }
    if (decision.action === 'none') {
      if (result.loginRequired || result.captcha) {
        this.toNeedsLogin(
          job,
          result.error ??
            jobErrorFrom(
              new AppError(
                'E_LOGIN_REQUIRED',
                result.captcha ? '页面要求验证码，需要你在应用内浏览器中完成验证' : '页面需要登录，请先在应用内登录后重试',
              ),
            ),
        );
        return;
      }
      if (result.error && (result.error.code === 'E_LOGIN_REQUIRED' || result.error.code === 'E_AUTH_EXPIRED')) {
        this.toNeedsLogin(job, result.error);
        return;
      }
      this.failJob(job, result.error ?? jobErrorFrom(new AppError('E_NO_MEDIA', '这个页面没有找到可下载的媒体')));
      return;
    }
    if (decision.action === 'auto') {
      const priorNotice = job.notice;
      this.applySelection(job, decision.candidate, decision.selection.variant.id, true, decision.selection.note);
      job.state = 'ready';
      job.updatedAt = now;
      job.error = undefined;
      job.notice = joinNotes(priorNotice, decision.selection.note, result.note);
      this.logger.info(
        `分析命中：${candidateSourceLabel(decision.candidate.source)}，自动选择 ${variantLabel(decision.selection.variant)}`,
      );
      // An explicit scoop is a commit to download: even with autoDownload off, the chosen main
      // video starts downloading. Multi-candidate/login states still stop and ask the user.
      if (this.settings.autoDownload || job.scoop) {
        this.enqueueDownload(job.id);
      } else {
        job.notice = joinNotes(job.notice, '自动下载已关闭，请点击“开始下载”');
        this.touch();
      }
      return;
    }
    // Multi-candidate / low-confidence: never block on login, just present the choices.
    job.state = 'needs_choice';
    job.updatedAt = now;
    job.error = undefined;
    job.selectedCandidateId = undefined;
    job.selectedVariantId = undefined;
    job.autoSelected = false;
    job.needsChoiceReason = decision.reason;
    job.notice = joinNotes(job.notice, result.note);
    this.logger.info(`分析完成：${decision.candidates.length} 个候选，等待选择（${decision.reason}）`);
    this.touch(true);
    this.notify('needs_choice', job);
  }

  private applySelection(job: Job, candidate: Candidate, variantId: string, auto: boolean, note?: string): void {
    job.selectedCandidateId = candidate.id;
    job.selectedVariantId = variantId;
    job.autoSelected = auto;
    job.engine = candidate.engine;
    job.needsChoiceReason = undefined;
    job.notice = note;
    job.updatedAt = this.now();
  }

  private toNeedsLogin(job: Job, error: JobError): void {
    job.state = 'needs_login';
    job.updatedAt = this.now();
    job.error = error;
    job.progress = undefined;
    job.notice =
      '可选：在任务上点“应用内登录”完成登录后重试（验证码同理）；登录只保存在 NetScoop 自己的浏览器分区，不读取系统浏览器 Cookie。';
    this.touch(true);
    this.logger.info(`需要登录：${redactUrl(job.url)}（${error.message}）`);
    this.notify('needs_login', job);
  }

  private failJob(job: Job, error: JobError): void {
    job.state = 'failed';
    job.error = error;
    job.progress = undefined;
    job.updatedAt = this.now();
    this.addHistory(job);
    if (!this.settings.keepFailedTemp) void this.removeTemp(job.id);
    this.touch(true);
    this.logger.warn(`任务失败：${redactUrl(job.url)} — ${error.code} ${error.message}`);
    this.notify('failed', job);
  }

  private addHistory(job: Job): void {
    const selected = this.findSelected(job);
    const variant = selected?.variant;
    const quality = variant
      ? isAudioOnlyVariant(variant)
        ? 'audio'
        : variant.height
          ? `${variant.height}p`
          : undefined
      : undefined;
    const entry: HistoryEntry = {
      id: randomUUID(),
      jobId: job.id,
      url: redactUrl(job.url),
      site: job.site,
      title: job.title,
      outputPath: job.outputPath,
      bytes: job.bytes,
      durationSec: job.durationSec,
      quality,
      engine: job.engine,
      source: job.source,
      state: job.state,
      at: this.now(),
      error: job.error?.message,
      errorCode: job.error?.code,
    };
    this.history = trimHistory([entry, ...this.history.filter((h) => h.jobId !== job.id)], this.settings.historyLimit);
  }

  // ------------------------------------------------------------------ login / site sessions

  private async refreshLoginSites(): Promise<void> {
    const browser = this.opts.browser;
    if (!browser) return;
    const domains = await browser.cookieDomains();
    const normalized = new Set<string>();
    for (const d of domains) {
      const site = normalizeCookieSite(d);
      if (site) normalized.add(site);
    }
    const prev = new Map(this.loginSites.map((s) => [s.site, s]));
    const next: BrowserLoginState[] = [];
    for (const site of normalized) {
      next.push({ site, lastLoginAt: prev.get(site)?.lastLoginAt });
      prev.delete(site);
    }
    for (const [site, state] of prev) {
      const hasCookie = domains.some((d) => {
        const domain = normalizeCookieSite(d);
        return domain === site || domain.endsWith(`.${site}`);
      });
      if (hasCookie) next.push(state);
    }
    next.sort((a, b) => a.site.localeCompare(b.site));
    this.loginSites = next;
    try {
      this.store.write('login-sites.json', { schemaVersion: DATA_SCHEMA_VERSION, sites: this.loginSites });
    } catch (err) {
      this.logger.warn(`保存登录站点失败：${errorMessage(err)}`);
    }
    this.touch();
  }

  async openLogin(url: string, jobId?: string): Promise<OperationResult> {
    const browser = this.opts.browser;
    if (!browser) return { ok: false, message: '内嵌浏览器不可用（无界面模式或未初始化）' };
    const target = (url || '').trim() || (jobId ? this.findJob(jobId)?.url : undefined);
    if (!target) return { ok: false, message: '缺少要打开的地址' };
    try {
      const res = await browser.openLogin(target);
      if (!res.ok) return { ok: false, message: res.message || '应用内浏览器打开失败' };
      await this.refreshLoginSites().catch(() => undefined);
      const site = siteFromUrl(res.finalUrl || target);
      const existing = this.loginSites.find((s) => s.site === site);
      if (existing) {
        existing.lastLoginAt = this.now();
        try {
          this.store.write('login-sites.json', { schemaVersion: DATA_SCHEMA_VERSION, sites: this.loginSites });
        } catch {
          /* best effort */
        }
      }
      let requeued = 0;
      for (const job of this.jobs) {
        if (jobId && job.id === jobId) {
          if (job.state === 'needs_login' || job.state === 'needs_playback') {
            this.requeueForLogin(job);
            requeued += 1;
          }
          continue;
        }
        if (job.state === 'needs_login' && siteFromUrl(job.url) === site) {
          this.requeueForLogin(job);
          requeued += 1;
        }
      }
      this.touch(true);
      return { ok: true, message: `${res.message}${requeued ? `；已重新分析 ${requeued} 个任务` : ''}` };
    } catch (err) {
      return { ok: false, message: `打开应用内浏览器失败：${errorMessage(err)}` };
    }
  }

  private requeueForLogin(job: Job): void {
    job.generation += 1;
    this.go(job, 'queued');
    job.error = undefined;
    job.candidates = [];
    job.selectedCandidateId = undefined;
    job.selectedVariantId = undefined;
    job.autoSelected = undefined;
    job.progress = undefined;
    job.notice = '已登录，正在重新分析';
    this.enqueueAnalysis(job.id);
  }

  async clearLogin(site: string): Promise<OperationResult> {
    const browser = this.opts.browser;
    if (!browser) return { ok: false, message: '内嵌浏览器不可用' };
    const target = String(site ?? '').trim();
    if (!target) return { ok: false, message: '缺少站点' };
    try {
      const count = await browser.clearSiteLogin(target);
      await this.refreshLoginSites();
      this.logger.info(`已清除站点 ${target} 的应用内登录会话（${count} 条 Cookie）`);
      return { ok: true, message: `已清除 ${target} 的应用内登录会话` };
    } catch (err) {
      return { ok: false, message: `清除失败：${errorMessage(err)}` };
    }
  }

  // ------------------------------------------------------------------ job actions

  async choose(jobId: string, candidateId: string, variantId: string): Promise<OperationResult> {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, message: '任务不存在' };
    if (!['needs_choice', 'ready', 'needs_login', 'needs_playback'].includes(job.state)) {
      return { ok: false, message: '当前任务状态不能选择候选' };
    }
    const candidate = job.candidates.find((c) => c.id === candidateId);
    if (!candidate) return { ok: false, message: '候选不存在，请点击“重试”重新分析' };
    if (candidate.kind === 'playlist') {
      return { ok: false, message: '播放列表仅只读展示，不整批展开；请复制其中单个条目的链接后再处理' };
    }
    if (candidate.drm) return { ok: false, message: '受 DRM 保护的媒体不受支持，网兜不会绕过' };
    const variant = candidate.variants.find((v) => v.id === variantId);
    if (!variant) return { ok: false, message: '所选格式不存在，请重新分析' };
    if (variant.drm) return { ok: false, message: '受 DRM 保护的媒体不受支持，网兜不会绕过' };
    if (variant.live) return { ok: false, message: '不支持直播流（仅支持已结束的 VOD 内容）' };
    const preset = this.settings.qualityPreset;
    const audioOnly = isAudioOnlyVariant(variant);
    if (preset === 'audio' && !audioOnly) {
      return { ok: false, message: '当前画质设置为“仅音频”，请选择纯音频格式（或到设置中改为其它画质）' };
    }
    if ((preset === '1080p' || preset === '720p') && variant.height && variant.height > Number(preset.slice(0, -1))) {
      return {
        ok: false,
        message: `当前画质设置限制为最高 ${preset}，请选择不超过 ${preset} 的格式；如需更高清晰度请在设置中改为“最高可用”`,
      };
    }
    if (candidate.main === false) {
      this.logger.info(`已手动选择被过滤的非主媒体（任务 ${job.id.slice(0, 8)}，${candidate.id}）`);
    }
    if (this.settings.autoDownload) {
      this.applySelection(job, candidate, variant.id, false, undefined);
      job.state = 'ready';
      job.error = undefined;
      this.enqueueDownload(jobId);
      return { ok: true, message: `已选择 ${variantLabel(variant)}，开始下载` };
    }
    // Keep the task card consistent with the IPC result when auto-download is off.
    const notice = `已选择 ${variantLabel(variant)}；自动下载已关闭，请点击“开始下载”`;
    this.applySelection(job, candidate, variant.id, false, notice);
    job.state = 'ready';
    job.error = undefined;
    this.touch();
    return { ok: true, message: notice };
  }

  async startJob(jobId: string): Promise<OperationResult> {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, message: '任务不存在' };
    switch (job.state) {
      case 'ready':
      case 'needs_choice': {
        if (!job.selectedCandidateId || !job.selectedVariantId) return { ok: false, message: '请先选择要下载的候选或格式' };
        this.enqueueDownload(jobId);
        return { ok: true, message: '开始下载' };
      }
      case 'failed':
      case 'canceled':
      case 'needs_login':
      case 'needs_playback':
        return this.retryJob(jobId);
      case 'queued':
        return { ok: true, message: '任务已在队列中' };
      default:
        return { ok: true, message: '任务正在处理中' };
    }
  }

  async retryJob(jobId: string): Promise<OperationResult> {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, message: '任务不存在' };
    if (job.state === 'completed') return { ok: false, message: '任务已完成；如需再次下载，请重新粘贴链接' };
    if (['queued', 'analyzing', 'downloading', 'merging', 'verifying'].includes(job.state)) {
      return { ok: false, message: '任务正在处理中，请先取消再重试' };
    }
    job.generation += 1;
    job.state = 'queued';
    job.updatedAt = this.now();
    job.candidates = [];
    job.selectedCandidateId = undefined;
    job.selectedVariantId = undefined;
    job.autoSelected = undefined;
    job.needsChoiceReason = undefined;
    job.error = undefined;
    job.progress = undefined;
    job.bytes = undefined;
    job.durationSec = undefined;
    job.outputPath = undefined;
    job.notice = undefined;
    job.browserUsed = undefined;
    this.progressTouchedAt.delete(jobId);
    this.logger.info(`重新排队分析：${redactUrl(job.url)}（任务 ${job.id.slice(0, 8)}）`);
    this.touch(true);
    this.enqueueAnalysis(jobId);
    return { ok: true, message: '已重新排队分析' };
  }

  async cancelJob(jobId: string): Promise<OperationResult> {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, message: '任务不存在' };
    if (isTerminalState(job.state)) return { ok: false, message: '任务已结束' };
    const controller = this.controllers.get(job.id);
    if (controller) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
    job.state = 'canceled';
    job.error = undefined;
    job.progress = undefined;
    job.updatedAt = this.now();
    job.notice = '已取消';
    this.progressTouchedAt.delete(job.id);
    this.logger.info(`已取消任务 ${job.id.slice(0, 8)}`);
    this.touch(true);
    return { ok: true, message: '已取消' };
  }

  async removeJob(jobId: string): Promise<OperationResult> {
    const job = this.findJob(jobId);
    if (!job) return { ok: false, message: '任务不存在' };
    const controller = this.controllers.get(job.id);
    if (controller) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
      this.controllers.delete(job.id);
    }
    this.analysisPending.delete(job.id);
    this.downloadPending.delete(job.id);
    this.progressTouchedAt.delete(job.id);
    this.jobs = this.jobs.filter((j) => j.id !== jobId);
    await this.removeTemp(jobId);
    this.touch(true);
    return { ok: true, message: '任务已从列表移除' };
  }

  async clearHistory(): Promise<OperationResult> {
    this.history = [];
    this.touch(true);
    this.logger.info('已清空下载历史');
    return { ok: true, message: '已清空下载历史' };
  }

  async cleanupNow(): Promise<OperationResult> {
    await this.cleanupTemps();
    this.trimJobList();
    if (this.history.length > this.settings.historyLimit) this.history = trimHistory(this.history, this.settings.historyLimit);
    this.touch(true);
    return { ok: true, message: '已清理过期的临时文件与历史记录' };
  }

  // ------------------------------------------------------------------ download / merge / verify / finalize

  private enqueueDownload(jobId: string): void {
    const job = this.findJob(jobId);
    if (!job) return;
    if (job.state !== 'ready' && job.state !== 'needs_choice') return;
    if (!job.selectedCandidateId || !job.selectedVariantId) return;
    // Note: do NOT bail out on `controllers.has(jobId)` here — during auto-download the
    // analysis controller is still registered until runAnalysis's finally block runs. The
    // job state transition below (ready → downloading) is the authoritative in-progress guard;
    // runDownload replaces the controller entry with its own and runAnalysis only deletes the
    // entry when it still points to the analysis controller.
    if (this.downloadPending.has(jobId)) return;
    const generation = job.generation;
    this.downloadPending.add(jobId);
    this.go(job, 'downloading');
    job.error = undefined;
    job.progress = { receivedBytes: 0 };
    job.outputPath = undefined;
    job.bytes = undefined;
    job.durationSec = undefined;
    this.touch();
    void this.downloadLimiter
      .run(async () => {
        this.downloadPending.delete(jobId);
        const current = this.findJob(jobId);
        if (!current || current.generation !== generation || current.state !== 'downloading') return;
        await this.runDownload(jobId);
      })
      .catch((err) => {
        this.downloadPending.delete(jobId);
        this.logger.error(`下载调度失败：${errorMessage(err)}`);
      });
  }

  private reportProgress(job: Job, progress: JobProgress): void {
    const percent =
      progress.percent ??
      (progress.totalBytes && progress.totalBytes > 0
        ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 1000) / 10)
        : undefined);
    job.progress = {
      receivedBytes: progress.receivedBytes,
      totalBytes: progress.totalBytes,
      percent,
      speedBps: progress.speedBps,
      etaSec: progress.etaSec,
    };
    job.updatedAt = this.now();
    const t = this.now();
    const last = this.progressTouchedAt.get(job.id) ?? 0;
    if (t - last >= PROGRESS_TOUCH_MS) {
      this.progressTouchedAt.set(job.id, t);
      this.touch();
    }
  }

  private async ensureDiskSpace(dir: string, expectedBytes: number | undefined): Promise<void> {
    const need =
      expectedBytes && expectedBytes > 0 ? Math.max(1024 ** 3, Math.ceil(expectedBytes * 1.5)) : 1024 ** 3;
    try {
      const st = await fsp.statfs(dir);
      const free = Number(st.bavail) * Number(st.bsize);
      if (Number.isFinite(free) && free < need) {
        throw new AppError(
          'E_DISK_FULL',
          `磁盘可用空间不足：需要约 ${Math.ceil(need / 1024 / 1024)} MB（${expectedBytes ? `文件预估 ${Math.ceil(expectedBytes / 1024 / 1024)} MB` : '文件大小未知'}），当前可用 ${Math.floor(free / 1024 / 1024)} MB`,
          { hint: '请清理磁盘空间，或在设置中更换输出目录后重试。' },
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      // statfs unavailable on this platform/filesystem: skip the pre-check.
    }
  }

  private async headersFor(url: string, referer: string | undefined, pageUrl: string): Promise<Record<string, string>> {
    let headers: Record<string, string> = {};
    if (this.opts.browser) {
      try {
        headers = await this.opts.browser.getMediaHeaders(url, referer);
      } catch (err) {
        this.logger.warn(`读取媒体请求头失败：${errorMessage(err)}`);
        headers = {};
      }
    }
    if (hostnameOf(url) !== hostnameOf(pageUrl)) {
      // Never forward cookies to third-party hosts (e.g. CDN) even from our own in-app session.
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'cookie') delete headers[key];
      }
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
      headers['User-Agent'] = `NetScoop/${this.opts.version}`;
    }
    if (referer && !Object.keys(headers).some((k) => k.toLowerCase() === 'referer')) headers.Referer = referer;
    return headers;
  }

  private async browserCookieFile(url: string, record: string[]): Promise<string | undefined> {
    if (!this.opts.browser) return undefined;
    try {
      const file = await this.opts.browser.getCookieFileForUrl(url);
      if (file) record.push(file);
      return file;
    } catch (err) {
      this.logger.warn(`读取应用内会话 Cookie 失败：${errorMessage(err)}`);
      return undefined;
    }
  }

  private tempDirFor(jobId: string): string {
    return join(this.settings.outputDir, TEMP_DIR_NAME, jobId);
  }

  private async removeTemp(jobId: string): Promise<void> {
    try {
      await fsp.rm(this.tempDirFor(jobId), { recursive: true, force: true });
    } catch (err) {
      this.logger.warn(`清理临时目录失败：${errorMessage(err)}`);
    }
  }

  private async cleanupTemps(): Promise<void> {
    const root = join(this.settings.outputDir, TEMP_DIR_NAME);
    let entries: string[];
    try {
      entries = await fsp.readdir(root);
    } catch {
      return;
    }
    const ttlMs = this.settings.tempTtlHours * 3600_000;
    const cutoff = Date.now() - ttlMs;
    for (const name of entries) {
      const full = join(root, name);
      try {
        const st = await fsp.stat(full);
        if (st.isDirectory()) {
          const job = this.jobs.find((j) => j.id === name);
          if (!job) {
            await fsp.rm(full, { recursive: true, force: true });
            continue;
          }
          if (job.state === 'completed') {
            await fsp.rm(full, { recursive: true, force: true });
            continue;
          }
          if (isTerminalState(job.state) && st.mtimeMs < cutoff) {
            await fsp.rm(full, { recursive: true, force: true });
          }
        } else if (st.mtimeMs < cutoff) {
          await fsp.rm(full, { force: true });
        }
      } catch {
        /* ignore a racing/vanished temp entry */
      }
    }
  }

  private async runDownload(jobId: string): Promise<void> {
    const job = this.findJob(jobId);
    if (!job) return;
    const generation = job.generation;
    const selected = this.findSelected(job);
    if (!selected) {
      if (job.state === 'downloading') {
        this.failJob(
          job,
          jobErrorFrom(
            new AppError('E_INTERNAL', '候选信息已失效（可能是应用重启后恢复的任务），请点击“重试”重新分析', {
              hint: '请点击“重试”重新分析该链接。',
            }),
          ),
        );
      }
      return;
    }
    const { candidate, variant } = selected;
    if (candidate.drm || variant.drm) {
      this.failJob(job, jobErrorFrom(new AppError('E_UNSUPPORTED_DRM', '受 DRM 保护的媒体不受支持，已拒绝')));
      return;
    }
    if (variant.live) {
      this.failJob(job, jobErrorFrom(new AppError('E_UNSUPPORTED', '不支持直播流（仅支持已结束的 VOD 内容）')));
      return;
    }

    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    const signal = controller.signal;
    const workDir = this.tempDirFor(jobId);
    const cookieFiles: string[] = [];

    try {
      await fsp.mkdir(workDir, { recursive: true });
      await fsp.mkdir(this.settings.outputDir, { recursive: true });
      await this.ensureDiskSpace(this.settings.outputDir, variant.filesizeBytes);
      job.progress = { receivedBytes: 0 };
      job.updatedAt = this.now();
      job.error = undefined;
      this.touch();

      const referer = candidate.context.referer ?? job.url;
      const report = (p: JobProgress) => this.reportProgress(job, p);
      let downloadedPath: string;
      let sourceExt: string;
      let tsSource = false;
      let durationHint: number | undefined = candidate.durationSec;
      // Separate HLS audio rendition (EXT-X-MEDIA TYPE=AUDIO): downloaded separately and
      // muxed by ffmpeg -c copy. If audio cannot be downloaded/merged we fail loudly.
      let audioTrackPath: string | undefined;
      let audioTrackTs = false;

      if (candidate.engine === 'yt-dlp') {
        if (!variant.formatId) {
          throw new AppError('E_INTERNAL', '该候选缺少 yt-dlp 格式编号（应用重启后恢复的任务需重新分析）', {
            hint: '请点击“重试”重新分析该链接。',
          });
        }
        const cookieFile = await this.browserCookieFile(job.url, cookieFiles);
        const res = await downloadWithYtdlp({
          ytdlpPath: this.tools.ytdlpPath,
          pageUrl: candidate.pageUrl || job.url,
          formatId: variant.formatId,
          audioFormatId: variant.audioFormatId,
          workDir,
          ffmpegPath: this.tools.ffmpegPath,
          cookieFile,
          referer,
          fragmentConcurrency: this.settings.segmentConcurrency,
          rateLimitKBps: this.settings.rateLimitKBps,
          signal,
          onProgress: (p) =>
            report({
              receivedBytes: p.receivedBytes ?? 0,
              totalBytes: p.totalBytes,
              percent: p.percent,
              speedBps: p.speedBps,
            }),
        });
        downloadedPath = res.outputPath;
        sourceExt = res.ext;
      } else if (candidate.engine === 'hls') {
        if (!variant.url) {
          throw new AppError('E_INTERNAL', '该候选缺少 HLS 地址（应用重启后恢复的任务需重新分析）', {
            hint: '请点击“重试”重新分析该链接。',
          });
        }
        const headers = await this.headersFor(variant.url, referer, job.url);
        const res = await downloadHls({
          url: variant.url,
          workDir,
          preset: this.settings.qualityPreset,
          headers,
          referer,
          signal,
          fetchImpl: this.opts.fetchImpl,
          allowLoopback: this.opts.allowLoopback,
          rateLimiter: this.rateLimiter,
          segmentLimiter: this.segmentLimiter,
          onProgress: (info) =>
            report({
              receivedBytes: info.receivedBytes,
              percent:
                info.totalSegments > 0 ? Math.round((info.doneSegments / info.totalSegments) * 1000) / 10 : undefined,
            }),
        });
        downloadedPath = res.outputPath;
        sourceExt = res.container;
        tsSource = res.container === 'ts';
        if (res.durationSec > 0) durationHint = res.durationSec;
        if (res.audioOutputPath) {
          // The playlist URL was a master playlist; downloadHls already fetched the audio rendition.
          audioTrackPath = res.audioOutputPath;
          audioTrackTs = res.audioContainer === 'ts';
        }
        if (audioTrackPath && audioTrackTs) tsSource = true;
        // Master variants point at the video media playlist; the audio rendition (EXT-X-MEDIA)
        // was declared on the master, so download it separately. Never silently drop audio.
        if (!audioTrackPath && variant.audioUrl) {
          try {
            const audioHeaders = await this.headersFor(variant.audioUrl, referer, job.url);
            const audioDl = await downloadHls({
              url: variant.audioUrl,
              workDir: join(workDir, 'audio-track'),
              headers: audioHeaders,
              referer,
              signal,
              fetchImpl: this.opts.fetchImpl,
              allowLoopback: this.opts.allowLoopback,
              rateLimiter: this.rateLimiter,
              segmentLimiter: this.segmentLimiter,
            });
            audioTrackPath = audioDl.outputPath;
            audioTrackTs = audioDl.container === 'ts';
            if (audioTrackTs) tsSource = true;
            if (audioDl.durationSec > 0) durationHint = durationHint ?? audioDl.durationSec;
          } catch (err) {
            if (isCanceled(err) || this.closing) throw err;
            throw new AppError(
              'E_NO_MEDIA',
              `HLS 独立音轨（EXT-X-MEDIA）下载失败：${errorMessage(err)}；已中止，避免生成无音轨视频`,
              { hint: '可重试；若持续失败，可尝试使用 yt-dlp 支持的页面链接。' },
            );
          }
        }
      } else {
        if (!variant.url) {
          throw new AppError('E_INTERNAL', '该候选缺少直链地址（应用重启后恢复的任务需重新分析）', {
            hint: '请点击“重试”重新分析该链接。',
          });
        }
        const headers = await this.headersFor(variant.url, referer, job.url);
        const ext = cleanExtension(variant.ext || 'mp4');
        // Stable per-candidate/variant part name so a retry resumes the same .part with Range.
        const partPath = join(workDir, `dl-${safeFileName(candidate.id)}-${safeFileName(variant.id)}.${ext}.part`);
        const res = await downloadDirect({
          url: variant.url,
          partPath,
          headers,
          referer,
          signal,
          fetchImpl: this.opts.fetchImpl,
          allowLoopback: this.opts.allowLoopback,
          rateLimiter: this.rateLimiter,
          perHostLimiter: this.perHostLimiter(variant.url),
          onProgress: (p) => report({ receivedBytes: p.receivedBytes, totalBytes: p.totalBytes, percent: p.percent }),
        });
        downloadedPath = res.partPath;
        sourceExt = variant.ext || extFromContentType(res.contentType) || 'mp4';
      }

      if (job.generation !== generation || job.state !== 'downloading') return;

      // ---- merge / remux with ffmpeg (CPU-only stream copy, never transcode) ----
      const audioOnly = isAudioOnlyVariant(variant);
      let finalPath: string;
      let finalExt: string;
      let remuxNotice: string | undefined;
      if (audioOnly) {
        finalPath = downloadedPath;
        finalExt = cleanExtension(sourceExt || variant.ext || 'm4a');
      } else {
        this.go(job, 'merging');
        job.progress = { receivedBytes: job.progress?.receivedBytes ?? 0 };
        this.touch();
        const mergedPath = join(workDir, `merged-${generation}.mp4`);
        const useMergeLimiter = candidate.engine !== 'direct';
        const doRemux = async (): Promise<void> => {
          await remuxToMp4({
            inputs: audioTrackPath ? [downloadedPath, audioTrackPath] : [downloadedPath],
            outputPath: mergedPath,
            ffmpegPath: this.tools.ffmpegPath,
            signal,
            tsSource: tsSource || sourceExt === 'ts' || audioTrackTs,
          });
        };
        try {
          if (useMergeLimiter) await this.mergeLimiter.run(doRemux);
          else await doRemux();
          finalPath = mergedPath;
          finalExt = 'mp4';
        } catch (err) {
          if (isCanceled(err) || this.closing) throw err;
          // With a separate audio track, falling back to the video-only file would silently
          // drop the audio — so fail loudly instead of "completing" a silent video.
          if (audioTrackPath) throw err;
          const probe = await probeMedia(downloadedPath, { ffprobePath: this.tools.ffprobePath, signal }).catch(
            () => null,
          );
          if (!probe || !probe.ok) throw err;
          finalPath = downloadedPath;
          finalExt = cleanExtension(sourceExt || variant.ext || 'mp4');
          remuxNotice = 'ffmpeg 流复制重封装失败，已保留校验通过的原始文件（未转码）';
          this.logger.warn(`重封装失败，回退为原始文件：${errorMessage(err)}`);
        }
      }
      if (job.generation !== generation || ['canceled', 'failed'].includes(job.state)) return;

      // ---- ffprobe verification ----
      this.go(job, 'verifying');
      job.progress = { receivedBytes: job.progress?.receivedBytes ?? 0 };
      this.touch();
      const probe = await verifyMediaOrThrow(finalPath, { ffprobePath: this.tools.ffprobePath, signal });
      const probeDuration = probe.durationSec;

      // ---- final name allocation + atomic move into the output dir ----
      const title = job.title || candidate.title || 'video';
      const base = buildBaseName(this.settings.namingTemplate, {
        title,
        site: job.site || candidate.site,
        id: job.id.slice(0, 8),
        height: variant.height,
        width: variant.width,
        audioOnly,
        ext: finalExt,
        date: new Date(this.now()),
      });
      await fsp.mkdir(this.settings.outputDir, { recursive: true });
      const target = this.fileAllocator.allocate(this.settings.outputDir, base, finalExt);
      try {
        await moveFileAtomic(finalPath, target);
      } catch (err) {
        this.fileAllocator.release(target);
        throw err;
      }
      const size = (await fsp.stat(target)).size;

      job.outputPath = target;
      job.bytes = size;
      job.durationSec = probeDuration > 0 ? probeDuration : (durationHint ?? 0);
      job.state = 'completed';
      job.updatedAt = this.now();
      job.error = undefined;
      job.progress = { receivedBytes: size, totalBytes: size, percent: 100 };
      job.notice = joinNotes(job.notice, remuxNotice);
      this.addHistory(job);
      this.logger.info(`下载完成：${redactUrl(job.url)} → ${target}（${size} 字节，${job.durationSec.toFixed(1)} 秒）`);
      this.progressTouchedAt.delete(job.id);
      this.touch(true);
      this.notify('completed', job);
      await this.removeTemp(jobId);
    } catch (err) {
      if (this.controllers.get(jobId) !== controller) return;
      if (this.closing) return;
      if (job.state === 'canceled') return;
      if (isCanceled(err)) return;
      if (job.state === 'downloading' || job.state === 'merging' || job.state === 'verifying') {
        this.failJob(job, jobErrorFrom(toAppError(err)));
      }
    } finally {
      if (this.controllers.get(jobId) === controller) this.controllers.delete(jobId);
      for (const file of cookieFiles) {
        try {
          await fsp.rm(file, { force: true });
        } catch {
          /* best effort */
        }
      }
      this.progressTouchedAt.delete(jobId);
      this.pumpQueue();
    }
  }

  // ------------------------------------------------------------------ lifecycle / tests

  /** Resolves when no analysis/download work is in flight (waiting-for-choice/ready jobs don't count). */
  async waitForIdle(timeoutMs = 60_000): Promise<void> {
    const start = Date.now();
    for (;;) {
      const busy =
        this.controllers.size > 0 ||
        this.analysisPending.size > 0 ||
        this.downloadPending.size > 0 ||
        this.jobs.some(
          (j) => j.state === 'analyzing' || j.state === 'downloading' || j.state === 'merging' || j.state === 'verifying',
        );
      if (!busy) return;
      if (Date.now() - start >= timeoutMs) throw new Error('等待任务空闲超时');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const controller of this.controllers.values()) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
    // Give abort handlers a brief moment to kill child processes (yt-dlp/ffmpeg trees).
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (this.touchTimer) {
      clearTimeout(this.touchTimer);
      this.touchTimer = null;
    }
    this.persistAll();
  }
}
