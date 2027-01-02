// Settings defaults and sanitisation. All persistence/clamping rules live here so the
// main process, renderer and tests agree on valid ranges.
import { join } from 'node:path';
import { DEFAULT_SCOOP_HOTKEY, normalizeScoopHotkey } from './hotkey';
import type { ContainerPreference, QualityPreset, Settings, SettingsPatch } from './types';

export const SETTINGS_SCHEMA_VERSION = 1;
export const CLIPBOARD_INTERVAL_MIN = 50;
export const CLIPBOARD_INTERVAL_MAX = 2000;
export const CLIPBOARD_INTERVAL_DEFAULT = 100;
export const CLIPBOARD_DEBOUNCE_MIN = 50;
export const CLIPBOARD_DEBOUNCE_MAX = 1000;
export const CLIPBOARD_DEBOUNCE_DEFAULT = 250;

export const QUALITY_PRESETS: QualityPreset[] = ['max', '1080p', '720p', 'audio'];

export const LIMITS = {
  clipboardIntervalMs: [CLIPBOARD_INTERVAL_MIN, CLIPBOARD_INTERVAL_MAX] as const,
  clipboardDebounceMs: [CLIPBOARD_DEBOUNCE_MIN, CLIPBOARD_DEBOUNCE_MAX] as const,
  duplicateWindowMinutes: [1, 60] as const,
  maxBatchUrls: [1, 20] as const,
  analysisConcurrency: [1, 3] as const,
  downloadConcurrency: [1, 4] as const,
  perHostConcurrency: [1, 4] as const,
  segmentConcurrency: [1, 6] as const,
  mergeConcurrency: [1, 1] as const,
  rateLimitKBps: [0, 10_000_000] as const,
  historyLimit: [500, 1000] as const,
  tempTtlHours: [1, 24 * 30] as const,
  maxQueue: [10, 100] as const,
};

function clampInt(value: unknown, fallback: number, range: readonly [number, number]): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  return Math.min(range[1], Math.max(range[0], rounded));
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function defaultSettings(homedir: string): Settings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    outputDir: join(homedir, 'Downloads', 'NetScoop'),
    namingTemplate: '{title}_{resolution}',
    // User revision m01843 (2): highest available by default; no implicit 1080p cap.
    qualityPreset: 'max',
    // User revision m02054: highest-quality MP4 by default; non-MP4 only as a fallback.
    containerPreference: 'mp4',
    // First-run consent: clipboard monitoring stays off until the user explicitly agrees.
    clipboardConsent: false,
    clipboardEnabled: false,
    pendingListEnabled: true,
    showAllMedia: false,
    scoopHotkeyEnabled: true,
    scoopHotkey: DEFAULT_SCOOP_HOTKEY,
    clipboardIntervalMs: 100,
    clipboardDebounceMs: CLIPBOARD_DEBOUNCE_DEFAULT,
    autoDownload: true,
    duplicateWindowMinutes: 10,
    maxBatchUrls: 20,
    analysisConcurrency: 2,
    downloadConcurrency: 2,
    perHostConcurrency: 2,
    segmentConcurrency: 4,
    mergeConcurrency: 1,
    rateLimitKBps: 0,
    historyLimit: 800,
    tempTtlHours: 72,
    embedBrowserFallback: true,
    ytdlpUpdateCheck: true,
    notifyOnComplete: true,
    notifyOnFailure: true,
    keepFailedTemp: true,
    maxQueue: 100,
  };
}

/** Normalise untrusted persisted/patched settings against the defaults and allowed ranges. */
export function sanitizeSettings(raw: unknown, base: Settings): Settings {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pick = <K extends keyof Settings>(key: K): unknown => (key in input ? input[key] : undefined);
  const outputDirRaw = typeof pick('outputDir') === 'string' ? String(pick('outputDir')).trim() : '';
  const outputDir = outputDirRaw ? outputDirRaw : base.outputDir;
  const templateRaw = typeof pick('namingTemplate') === 'string' ? String(pick('namingTemplate')).trim() : '';
  const namingTemplate = templateRaw ? templateRaw.slice(0, 120) : base.namingTemplate;
  const quality = pick('qualityPreset');
  const qualityPreset: QualityPreset = QUALITY_PRESETS.includes(quality as QualityPreset) ? (quality as QualityPreset) : base.qualityPreset;
  const clipboardConsent = asBool(pick('clipboardConsent'), base.clipboardConsent);
  const clipboardEnabled = clipboardConsent && asBool(pick('clipboardEnabled'), base.clipboardEnabled);
  const containerRaw = pick('containerPreference');
  const containerPreference: ContainerPreference = containerRaw === 'any' || containerRaw === 'mp4' ? containerRaw : base.containerPreference;
  const hotkeyRaw = pick('scoopHotkey');
  // Empty string is an explicit "disable" (same as unchecking the toggle); an invalid
  // accelerator keeps the previous valid value instead of silently breaking the hotkey.
  const scoopHotkey =
    typeof hotkeyRaw === 'string'
      ? hotkeyRaw.trim() === ''
        ? ''
        : (normalizeScoopHotkey(hotkeyRaw) ?? base.scoopHotkey)
      : base.scoopHotkey;
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    outputDir,
    namingTemplate,
    qualityPreset,
    containerPreference,
    clipboardConsent,
    clipboardEnabled,
    pendingListEnabled: asBool(pick('pendingListEnabled'), base.pendingListEnabled),
    showAllMedia: asBool(pick('showAllMedia'), base.showAllMedia),
    scoopHotkeyEnabled: asBool(pick('scoopHotkeyEnabled'), base.scoopHotkeyEnabled),
    scoopHotkey,
    clipboardIntervalMs: clampInt(pick('clipboardIntervalMs'), base.clipboardIntervalMs, LIMITS.clipboardIntervalMs),
    clipboardDebounceMs: clampInt(pick('clipboardDebounceMs'), base.clipboardDebounceMs, LIMITS.clipboardDebounceMs),
    autoDownload: asBool(pick('autoDownload'), base.autoDownload),
    duplicateWindowMinutes: clampInt(pick('duplicateWindowMinutes'), base.duplicateWindowMinutes, LIMITS.duplicateWindowMinutes),
    maxBatchUrls: clampInt(pick('maxBatchUrls'), base.maxBatchUrls, LIMITS.maxBatchUrls),
    analysisConcurrency: clampInt(pick('analysisConcurrency'), base.analysisConcurrency, LIMITS.analysisConcurrency),
    downloadConcurrency: clampInt(pick('downloadConcurrency'), base.downloadConcurrency, LIMITS.downloadConcurrency),
    perHostConcurrency: clampInt(pick('perHostConcurrency'), base.perHostConcurrency, LIMITS.perHostConcurrency),
    segmentConcurrency: clampInt(pick('segmentConcurrency'), base.segmentConcurrency, LIMITS.segmentConcurrency),
    mergeConcurrency: clampInt(pick('mergeConcurrency'), base.mergeConcurrency, LIMITS.mergeConcurrency),
    rateLimitKBps: clampInt(pick('rateLimitKBps'), base.rateLimitKBps, LIMITS.rateLimitKBps),
    historyLimit: clampInt(pick('historyLimit'), base.historyLimit, LIMITS.historyLimit),
    tempTtlHours: clampInt(pick('tempTtlHours'), base.tempTtlHours, LIMITS.tempTtlHours),
    embedBrowserFallback: asBool(pick('embedBrowserFallback'), base.embedBrowserFallback),
    ytdlpUpdateCheck: asBool(pick('ytdlpUpdateCheck'), base.ytdlpUpdateCheck),
    notifyOnComplete: asBool(pick('notifyOnComplete'), base.notifyOnComplete),
    notifyOnFailure: asBool(pick('notifyOnFailure'), base.notifyOnFailure),
    keepFailedTemp: asBool(pick('keepFailedTemp'), base.keepFailedTemp),
    maxQueue: clampInt(pick('maxQueue'), base.maxQueue, LIMITS.maxQueue),
  };
}

export function applySettingsPatch(current: Settings, patch: SettingsPatch): Settings {
  const merged = { ...current, ...patch } as Settings;
  return sanitizeSettings(merged, current);
}
