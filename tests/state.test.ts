import { describe, expect, it } from 'vitest';
import {
  ALLOWED_TRANSITIONS,
  canTransition,
  isRedactedUrl,
  normalizeLoadedJob,
  recoverJob,
  redactPersistedUrl,
  stripJobForPersistence,
  trimHistory,
} from '../src/core/state';
import type { HistoryEntry, Job } from '../src/core/types';
import { canTransition as can } from '../src/core/state';

function baseJob(patch: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    generation: 0,
    url: 'https://example.com/watch?v=secret',
    normalizedUrl: 'https://example.com/watch?v=secret',
    source: 'manual',
    state: 'queued',
    createdAt: 1000,
    updatedAt: 1000,
    candidates: [
      {
        id: 'c1',
        source: 'html',
        engine: 'direct',
        kind: 'video',
        pageUrl: 'https://example.com/watch?token=signed',
        drm: false,
        drmSignals: [],
        confidence: 0.9,
        context: { referer: 'https://example.com/page?token=signed', headers: { Cookie: 'a=b' }, session: 'analysis' },
        variants: [
          { id: 'v1', kind: 'video', ext: 'mp4', url: 'https://cdn.example.com/v.mp4?sig=abc', formatId: '137' },
        ],
        playlist: { entries: [{ index: 1, title: 'e', url: 'https://cdn.example.com/e?token=x' }], truncated: false },
      },
    ],
    ...patch,
  };
}

describe('state machine', () => {
  it('allows the documented happy path', () => {
    const path: Job['state'][] = ['queued', 'analyzing', 'ready', 'downloading', 'merging', 'verifying', 'completed'];
    for (let i = 0; i < path.length - 1; i++) {
      expect(canTransition(path[i], path[i + 1]), `${path[i]}→${path[i + 1]}`).toBe(true);
    }
  });

  it('allows waiting states and cancellation', () => {
    expect(canTransition('analyzing', 'needs_choice')).toBe(true);
    expect(canTransition('analyzing', 'needs_login')).toBe(true);
    expect(canTransition('downloading', 'canceled')).toBe(true);
    expect(canTransition('verifying', 'failed')).toBe(true);
    expect(canTransition('needs_choice', 'downloading')).toBe(true);
    expect(canTransition('needs_login', 'analyzing')).toBe(true);
  });

  it('rejects illegal jumps', () => {
    expect(canTransition('completed', 'downloading')).toBe(false);
    expect(canTransition('failed', 'completed')).toBe(false);
    expect(canTransition('queued', 'verifying')).toBe(false);
    expect(canTransition('canceled', 'downloading')).toBe(false);
    expect(Object.keys(ALLOWED_TRANSITIONS).length).toBeGreaterThan(5);
    expect(can('downloading', 'merging')).toBe(true);
  });
});

describe('startup recovery', () => {
  it('requeues interrupted analysis and keeps waiting jobs but clears transient selections', () => {
    const analyzing = recoverJob(baseJob({ state: 'analyzing' }), 2000);
    expect(analyzing.job.state).toBe('queued');
    expect(analyzing.requeue).toBe(true);
    expect(analyzing.job.notice).toContain('重新排队');

    const choice = recoverJob(baseJob({ state: 'needs_choice', selectedCandidateId: 'c1', autoSelected: false }), 2000);
    expect(choice.job.state).toBe('queued');
    expect(choice.job.candidates).toEqual([]);
    expect(choice.job.selectedCandidateId).toBeUndefined();
    expect(choice.job.notice).toContain('重新分析');
    expect(choice.requeue).toBe(true);
  });

  it('fails interrupted downloads and retains temp files for retry', () => {
    for (const state of ['downloading', 'merging', 'verifying'] as const) {
      const rec = recoverJob(baseJob({ state, progress: { receivedBytes: 10 } }), 2000);
      expect(rec.job.state).toBe('failed');
      expect(rec.job.error?.code).toBe('E_INTERNAL');
      expect(rec.job.error?.retryable).toBe(true);
      expect(rec.job.error?.message).toContain('中断');
      expect(rec.requeue).toBe(false);
    }
  });

  it('leaves terminal jobs untouched', () => {
    for (const state of ['completed', 'failed', 'canceled'] as const) {
      const rec = recoverJob(baseJob({ state }), 2000);
      expect(rec.job.state).toBe(state);
      expect(rec.changed).toBe(false);
    }
  });
});

describe('persistence stripping', () => {
  it('never persists signed media URLs, format ids, headers or playlist URLs', () => {
    const stripped = stripJobForPersistence(baseJob());
    const c = stripped.candidates[0];
    expect(c.pageUrl).not.toContain('token');
    expect(c.pageUrl).not.toContain('?');
    expect(c.context.headers).toBeUndefined();
    expect(c.context.referer).not.toContain('token');
    expect(c.variants[0].url).toBeUndefined();
    expect(c.variants[0].formatId).toBeUndefined();
    expect(c.variants[0].id).toBe('v1');
    expect(c.playlist?.entries[0].url).not.toContain('token');
    expect(stripped.url).toContain('example.com');
  });

  it('redacts only sensitive query values and keeps restorable page URLs such as ?v=', () => {
    expect(redactPersistedUrl('https://www.youtube.com/watch?v=abc123&list=PL1&t=42')).toBe(
      'https://www.youtube.com/watch?v=abc123&list=PL1&t=42',
    );
    const redacted = redactPersistedUrl(
      'https://example.com/page?v=keep1&token=SECRET&sig=abc&expires=123&key=k&X-Amz-Signature=zz',
    );
    expect(redacted).toContain('v=keep1');
    expect(redacted).toContain('token=REDACTED');
    expect(redacted).toContain('sig=REDACTED');
    expect(redacted).toContain('expires=REDACTED');
    expect(redacted).toContain('key=REDACTED');
    expect(redacted).toContain('X-Amz-Signature=REDACTED');
    expect(redacted).not.toContain('SECRET');
    // fragment and credentials are always stripped
    expect(redactPersistedUrl('https://user:pass@example.com/a?v=1#frag')).toBe('https://example.com/a?v=1');
    expect(isRedactedUrl('https://example.com/a?token=REDACTED&v=1')).toBe(true);
    expect(isRedactedUrl('https://example.com/a?v=1')).toBe(false);
    // persisted job keeps ?v= but never the token value
    const stripped = stripJobForPersistence(
      baseJob({ url: 'https://www.youtube.com/watch?v=xyz&token=SECRET', normalizedUrl: 'https://www.youtube.com/watch?v=xyz&token=SECRET' }),
    );
    expect(stripped.url).toBe('https://www.youtube.com/watch?v=xyz&token=REDACTED');
    expect(stripped.normalizedUrl).not.toContain('SECRET');
  });

  it('keeps the new scoop/main-media metadata through normalization and persistence stripping', () => {
    const job = baseJob({
      source: 'scoop',
      scoop: true,
      state: 'ready',
      filteredCount: 2,
      candidates: [
        {
          ...baseJob().candidates[0],
          main: false,
          mainSignals: ['json-ld'],
          mainScore: 0.61,
          filterReasons: ['ad-keyword'],
        },
      ],
    });
    const stripped = stripJobForPersistence(job);
    expect(stripped.scoop).toBe(true);
    expect(stripped.filteredCount).toBe(2);
    expect(stripped.source).toBe('scoop');
    const c = stripped.candidates[0];
    expect(c.main).toBe(false);
    expect(c.mainSignals).toEqual(['json-ld']);
    expect(c.mainScore).toBe(0.61);
    expect(c.filterReasons).toEqual(['ad-keyword']);
    expect(c.variants[0].url).toBeUndefined();
    // normalizeLoadedJob keeps the new job fields when loading jobs.json after a restart.
    const loaded = normalizeLoadedJob(JSON.parse(JSON.stringify(stripped)) as Partial<Job>);
    expect(loaded).not.toBeNull();
    expect(loaded!.scoop).toBe(true);
    expect(loaded!.filteredCount).toBe(2);
    // Older files without the fields normalize to undefined instead of failing.
    const legacy = normalizeLoadedJob({ ...stripped, scoop: undefined, filteredCount: undefined } as Partial<Job>);
    expect(legacy!.scoop).toBeUndefined();
    expect(legacy!.filteredCount).toBeUndefined();
  });

  it('trims history to the configured limit, keeping the newest entries', () => {
    // History is stored newest-first.
    const items: HistoryEntry[] = Array.from({ length: 10 }, (_, i) => ({
      id: `h${i}`,
      jobId: `j${i}`,
      url: `https://example.com/${i}`,
      state: 'completed' as const,
      at: 9 - i,
    }));
    const trimmed = trimHistory(items, 5);
    expect(trimmed).toHaveLength(5);
    expect(trimmed[0].at).toBe(9);
    expect(trimmed[4].at).toBe(5);
  });
});
