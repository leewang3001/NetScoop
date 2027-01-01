import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  CLIPBOARD_DEBOUNCE_DEFAULT,
  CLIPBOARD_INTERVAL_DEFAULT,
  LIMITS,
  applySettingsPatch,
  defaultSettings,
  sanitizeSettings,
} from '../src/core/settings';

describe('settings', () => {
  it('ships safe defaults matching the approved design and user revisions', () => {
    const s = defaultSettings('C:\\Users\\tester');
    expect(s.outputDir).toBe(join('C:\\Users\\tester', 'Downloads', 'NetScoop'));
    expect(s.namingTemplate).toBe('{title}_{resolution}');
    expect(s.qualityPreset).toBe('max');
    expect(s.clipboardConsent).toBe(false);
    expect(s.clipboardEnabled).toBe(false);
    expect(s.clipboardIntervalMs).toBe(100);
    expect(CLIPBOARD_INTERVAL_DEFAULT).toBe(100);
    expect(CLIPBOARD_DEBOUNCE_DEFAULT).toBe(250);
    expect(s.autoDownload).toBe(true);
    expect(s.maxBatchUrls).toBe(20);
    expect(s.duplicateWindowMinutes).toBe(10);
    expect(s.analysisConcurrency).toBe(2);
    expect(s.downloadConcurrency).toBe(2);
    expect(s.perHostConcurrency).toBe(2);
    expect(s.segmentConcurrency).toBe(4);
    expect(s.mergeConcurrency).toBe(1);
    expect(s.historyLimit).toBeGreaterThanOrEqual(500);
    expect(s.historyLimit).toBeLessThanOrEqual(1000);
    expect(s.tempTtlHours).toBe(72);
    expect(s.embedBrowserFallback).toBe(true);
  });

  it('clamps out-of-range values', () => {
    expect(LIMITS.clipboardIntervalMs).toEqual([50, 2000]);
    const s = sanitizeSettings(
      {
        clipboardIntervalMs: 5,
        clipboardDebounceMs: 99999,
        maxBatchUrls: 500,
        analysisConcurrency: 99,
        downloadConcurrency: 0,
        perHostConcurrency: -1,
        segmentConcurrency: 100,
        mergeConcurrency: 4,
        historyLimit: 100000,
        tempTtlHours: 0,
        duplicateWindowMinutes: 0,
        rateLimitKBps: -5,
        qualityPreset: '8k' as never,
      },
      defaultSettings('C:\\Users\\tester'),
    );
    expect(s.clipboardIntervalMs).toBe(50);
    expect(s.clipboardDebounceMs).toBe(LIMITS.clipboardDebounceMs[1]);
    expect(s.maxBatchUrls).toBe(20);
    expect(s.analysisConcurrency).toBe(3);
    expect(s.downloadConcurrency).toBe(1);
    expect(s.perHostConcurrency).toBe(1);
    expect(s.segmentConcurrency).toBe(6);
    expect(s.mergeConcurrency).toBe(1);
    expect(s.historyLimit).toBe(1000);
    expect(s.tempTtlHours).toBe(1);
    expect(s.duplicateWindowMinutes).toBe(1);
    expect(s.rateLimitKBps).toBe(0);
    expect(s.qualityPreset).toBe('max');
  });

  it('requires explicit consent before clipboard listening can be enabled', () => {
    const base = defaultSettings('C:\\Users\\tester');
    const denied = applySettingsPatch(base, { clipboardEnabled: true });
    expect(denied.clipboardEnabled).toBe(false);
    const consented = applySettingsPatch(base, { clipboardConsent: true, clipboardEnabled: true });
    expect(consented.clipboardConsent).toBe(true);
    expect(consented.clipboardEnabled).toBe(true);
    const revoked = applySettingsPatch(consented, { clipboardConsent: false });
    expect(revoked.clipboardEnabled).toBe(false);
  });

  it('accepts allowed quality presets', () => {
    const base = defaultSettings('C:\\Users\\tester');
    for (const preset of ['max', '1080p', '720p', 'audio'] as const) {
      expect(applySettingsPatch(base, { qualityPreset: preset }).qualityPreset).toBe(preset);
    }
  });
});
