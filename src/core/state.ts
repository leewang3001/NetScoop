// Job state machine rules, startup recovery after crash/close, and persistence stripping
// (signed media URLs, format ids and cookie headers are never written to disk).
import { redactUrl } from './redact';
import type { Candidate, HistoryEntry, Job, JobError, JobState } from './types';

export const TERMINAL_STATES: ReadonlySet<JobState> = new Set(['completed', 'failed', 'canceled']);
export const ACTIVE_STATES: ReadonlySet<JobState> = new Set(['queued', 'analyzing', 'ready', 'downloading', 'merging', 'verifying']);
export const WAITING_STATES: ReadonlySet<JobState> = new Set(['needs_login', 'needs_playback', 'needs_choice']);

export function isTerminalState(state: JobState): boolean {
  return TERMINAL_STATES.has(state);
}

/** Allowed forward transitions. Tests assert the state machine invariants. */
export const ALLOWED_TRANSITIONS: Record<JobState, JobState[]> = {
  queued: ['analyzing', 'canceled', 'failed', 'queued'],
  analyzing: ['needs_login', 'needs_playback', 'needs_choice', 'ready', 'downloading', 'failed', 'canceled', 'queued'],
  needs_login: ['analyzing', 'queued', 'downloading', 'ready', 'canceled', 'failed'],
  needs_playback: ['analyzing', 'queued', 'downloading', 'ready', 'canceled', 'failed'],
  needs_choice: ['downloading', 'ready', 'analyzing', 'queued', 'canceled', 'failed'],
  ready: ['downloading', 'queued', 'analyzing', 'canceled', 'failed'],
  downloading: ['merging', 'verifying', 'completed', 'failed', 'canceled', 'ready'],
  merging: ['verifying', 'failed', 'canceled', 'completed'],
  verifying: ['completed', 'failed', 'canceled'],
  completed: ['queued'],
  failed: ['queued'],
  canceled: ['queued'],
};

export function canTransition(from: JobState, to: JobState): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface RecoveryResult {
  job: Job;
  /** Job should be re-queued for analysis (and download if autoDownload and it was ready). */
  requeue: boolean;
  changed: boolean;
}

/**
 * Startup recovery:
 * - analyzing → queued (re-analyze; no partial analysis state is meaningful)
 * - downloading/merging/verifying → failed (temp files retained; job can be retried)
 * - queued/ready/needs_* → queued (candidate URLs are never persisted, so candidates are
 *   re-analyzed after restart; attempt keeps the original source/force flags)
 * - completed/failed/canceled → untouched
 */
export function recoverJob(job: Job, now: number = Date.now()): RecoveryResult {
  const result: Job = { ...job };
  switch (job.state) {
    case 'analyzing':
    case 'queued':
      result.state = 'queued';
      result.error = undefined;
      result.progress = undefined;
      result.notice = job.state === 'analyzing' ? '应用在分析时退出，已重新排队' : job.notice;
      result.updatedAt = now;
      return { job: result, requeue: true, changed: true };
    case 'downloading':
    case 'merging':
    case 'verifying': {
      const error: JobError = {
        code: 'E_INTERNAL',
        message: `应用在${job.state === 'downloading' ? '下载' : job.state === 'merging' ? '合成' : '校验'}过程中退出，任务已中断`,
        hint: '临时文件已保留，可在任务上点“重试”重新分析并下载。',
        retryable: true,
      };
      result.state = 'failed';
      result.error = error;
      result.progress = undefined;
      result.updatedAt = now;
      return { job: result, requeue: false, changed: true };
    }
    case 'ready':
    case 'needs_login':
    case 'needs_playback':
    case 'needs_choice':
      // Candidate URLs/format ids are in-memory only, so after a restart the job must be
      // analyzed again before it can download.
      result.state = 'queued';
      result.candidates = [];
      result.selectedCandidateId = undefined;
      result.selectedVariantId = undefined;
      result.autoSelected = undefined;
      result.needsChoiceReason = undefined;
      result.error = undefined;
      result.progress = undefined;
      result.notice = '应用已重启，需重新分析候选';
      result.updatedAt = now;
      return { job: result, requeue: true, changed: true };
    default:
      return { job: result, requeue: false, changed: false };
  }
}

/**
 * Query keys whose values are credentials/signatures and must never be written to disk.
 * Matching is key-based, so non-sensitive parameters (e.g. YouTube's `?v=`) are kept and
 * the page URL stays restorable after a restart.
 */
const SENSITIVE_QUERY_SUBSTR_RE = /token|sig|signature|secret|password|passwd|pwd|auth|credential|expires?|^exp$|session|cookie|policy|nonce|^key$|^sk$|^sign$|^hdnts$|^hdnea$|^hdntl$|^mh$|^mh_sec$|^ossaccesskeyid$|^ak$|^api_key$|apikey/i;
const SENSITIVE_QUERY_PREFIX_RE = /^(?:x-amz-|x-goog-|x-oss-)/i;

/**
 * Persistable form of a user-facing URL: strip the fragment and userinfo, and redact
 * only the values of sensitive query parameters. Used for jobs.json so a queued job
 * such as `watch?v=abc` can still be re-analysed after restart, while signatures/tokens
 * never hit the disk.
 */
export function redactPersistedUrl(raw: string): string {
  if (!raw) return raw;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return redactUrl(raw);
  }
  parsed.hash = '';
  if (parsed.username || parsed.password) {
    parsed.username = '';
    parsed.password = '';
  }
  const pairs: string[] = [];
  for (const [key, value] of parsed.searchParams) {
    const sensitive = SENSITIVE_QUERY_PREFIX_RE.test(key) || SENSITIVE_QUERY_SUBSTR_RE.test(key);
    pairs.push(sensitive ? `${encodeURIComponent(key)}=REDACTED` : `${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  parsed.search = pairs.length > 0 ? `?${pairs.join('&')}` : '';
  return parsed.toString();
}

/** True when a persisted URL had sensitive parameters redacted and cannot be replayed as-is. */
export function isRedactedUrl(raw: string): boolean {
  return /[?&][^=&#]+=REDACTED(?:&|#|$)/.test(raw);
}

/** Strip volatile secrets from candidates before they are written to jobs.json / history. */
export function stripCandidateForPersistence(candidate: Candidate): Candidate {
  return {
    ...candidate,
    pageUrl: redactUrl(candidate.pageUrl),
    context: {
      ...candidate.context,
      referer: candidate.context.referer ? redactUrl(candidate.context.referer) : undefined,
      headers: undefined,
    },
    variants: candidate.variants.map((v) => ({
      ...v,
      url: undefined,
      formatId: undefined,
      audioFormatId: undefined,
      drmSignals: v.drmSignals,
    })),
    playlist: candidate.playlist
      ? {
          ...candidate.playlist,
          entries: candidate.playlist.entries.map((e) => ({ ...e, url: e.url ? redactUrl(e.url) : undefined })),
        }
      : undefined,
  };
}

/**
 * Prepare a job for disk / renderer snapshots: candidates keep metadata (source/format/quality/
 * DRM/confidence/context) but no media URLs, format ids or headers. The input URL keeps its
 * non-sensitive query parameters (e.g. `?v=`) so the job can be re-analysed after a restart;
 * sensitive parameters (token/sig/key/expires/...) are replaced with REDACTED. The in-memory
 * job keeps the full URL so retry/re-analysis works during this session.
 */
export function stripJobForPersistence(job: Job): Job {
  return {
    ...job,
    url: redactPersistedUrl(job.url),
    normalizedUrl: redactPersistedUrl(job.normalizedUrl),
    candidates: job.candidates.map(stripCandidateForPersistence),
  };
}

/** Trim history to the configured limit (500–1000), keeping newest first. */
export function trimHistory(history: HistoryEntry[], limit: number): HistoryEntry[] {
  const max = Math.max(1, Math.min(10000, Math.floor(limit)));
  return history.length <= max ? history : history.slice(0, max);
}

/** Fill in defaults for loaded jobs from older/partial files. */
export function normalizeLoadedJob(raw: Partial<Job>): Job | null {
  if (!raw || typeof raw.id !== 'string' || typeof raw.url !== 'string') return null;
  return {
    id: raw.id,
    generation: typeof raw.generation === 'number' ? raw.generation : 0,
    url: raw.url,
    normalizedUrl: typeof raw.normalizedUrl === 'string' ? raw.normalizedUrl : raw.url,
    source: raw.source ?? 'manual',
    state: raw.state ?? 'queued',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : Date.now(),
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    site: raw.site,
    title: raw.title,
    candidates: Array.isArray(raw.candidates) ? raw.candidates : [],
    selectedCandidateId: raw.selectedCandidateId,
    selectedVariantId: raw.selectedVariantId,
    autoSelected: raw.autoSelected,
    needsChoiceReason: raw.needsChoiceReason,
    duplicatePrompt: raw.duplicatePrompt,
    progress: undefined,
    outputPath: raw.outputPath,
    bytes: raw.bytes,
    durationSec: raw.durationSec,
    engine: raw.engine,
    error: raw.error,
    notice: raw.notice,
    browserUsed: raw.browserUsed,
    fromClipboardSeq: raw.fromClipboardSeq,
    force: raw.force,
    filteredCount: typeof raw.filteredCount === 'number' ? raw.filteredCount : undefined,
    scoop: raw.scoop === true ? true : undefined,
  };
}
