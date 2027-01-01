import { describe, expect, it } from 'vitest';
import {
  decide,
  detectDrmSignals,
  refineCandidates,
  selectVariant,
  variantLabel,
} from '../src/core/candidates';
import type { Candidate, Variant } from '../src/core/types';

function variant(id: string, patch: Partial<Variant> = {}): Variant {
  return { id, url: `https://cdn.example.com/${id}.mp4`, kind: 'video', ext: 'mp4', container: 'mp4', ...patch };
}

function candidate(id: string, variants: Variant[], patch: Partial<Candidate> = {}): Candidate {
  return {
    id,
    source: 'yt-dlp',
    engine: 'yt-dlp',
    kind: 'video',
    pageUrl: 'https://example.com/watch/1',
    drm: false,
    drmSignals: [],
    confidence: 0.9,
    context: { referer: 'https://example.com/watch/1', session: 'analysis' },
    variants,
    ...patch,
  };
}

describe('DRM detection', () => {
  it('detects common DRM signals', () => {
    expect(detectDrmSignals('https://example.com/x.mp4')).toEqual([]);
    expect(detectDrmSignals('https://cdn.example.com/widevine/license')).not.toEqual([]);
    expect(detectDrmSignals('<ContentProtection value="PlayReady"/>')).not.toEqual([]);
    expect(detectDrmSignals('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"')).not.toEqual([]);
    expect(detectDrmSignals('#EXT-X-SESSION-KEY:METHOD=AES-128,URI="k"')).not.toEqual([]);
    expect(detectDrmSignals('"has_drm": true')).not.toEqual([]);
    expect(detectDrmSignals('#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key.bin"')).toEqual([]);
  });
});

describe('selectVariant quality policy', () => {
  it('defaults to the highest available quality (max), not capped at 1080p', () => {
    const c = candidate('c1', [
      variant('v720', { height: 720, tbrKbps: 2500 }),
      variant('v2160', { height: 2160, tbrKbps: 18000 }),
      variant('v1080', { height: 1080, tbrKbps: 5000 }),
    ]);
    expect(selectVariant(c, 'max')?.variant.id).toBe('v2160');
  });

  it('prefers MP4/H.264/AAC among equal resolutions', () => {
    const c = candidate('c1', [
      variant('webm-vp9', { height: 1080, ext: 'webm', container: 'webm', vcodec: 'vp9', acodec: 'opus' }),
      variant('mp4-hevc', { height: 1080, ext: 'mp4', container: 'mp4', vcodec: 'hevc', acodec: 'aac' }),
      variant('mp4-avc-aac', { height: 1080, ext: 'mp4', container: 'mp4', vcodec: 'avc1.640028', acodec: 'mp4a.40.2' }),
      variant('mp4-avc-opus', { height: 1080, ext: 'mp4', container: 'mp4', vcodec: 'h264', acodec: 'opus' }),
    ]);
    expect(selectVariant(c, 'max')?.variant.id).toBe('mp4-avc-aac');
  });

  it('respects the 1080p and 720p caps', () => {
    const c = candidate('c1', [
      variant('v2160', { height: 2160 }),
      variant('v1080', { height: 1080 }),
      variant('v720', { height: 720 }),
      variant('v480', { height: 480 }),
    ]);
    expect(selectVariant(c, '1080p')?.variant.id).toBe('v1080');
    expect(selectVariant(c, '720p')?.variant.id).toBe('v720');
  });

  it('falls back to the lowest available higher resolution when the cap cannot be met, with a note', () => {
    const c = candidate('c1', [variant('v2160', { height: 2160 }), variant('v1440', { height: 1440 })]);
    const sel = selectVariant(c, '1080p');
    expect(sel?.variant.id).toBe('v1440');
    expect(sel?.onlyHigher).toBe(true);
    expect(sel?.note).toContain('高于');
  });

  it('audio preset selects an audio-only variant when present', () => {
    const c = candidate('c1', [
      variant('v1080', { height: 1080, acodec: 'aac' }),
      variant('a128', { kind: 'audio', audioOnly: true, ext: 'm4a', container: 'm4a', acodec: 'aac', tbrKbps: 128 }),
      variant('a64', { kind: 'audio', audioOnly: true, ext: 'mp3', container: 'mp3', acodec: 'mp3', tbrKbps: 64 }),
    ]);
    const sel = selectVariant(c, 'audio');
    expect(sel?.variant.id).toBe('a128');
    expect(sel?.noAudioOnly).toBe(false);
  });

  it('audio preset falls back to best muxed file with an explanatory note (no transcoding)', () => {
    const c = candidate('c1', [variant('v1080', { height: 1080, acodec: 'aac', vcodec: 'avc1' })]);
    const sel = selectVariant(c, 'audio');
    expect(sel?.variant.id).toBe('v1080');
    expect(sel?.noAudioOnly).toBe(true);
    expect(sel?.note).toContain('不转码');
  });

  it('drops empty candidates and sorts by confidence', () => {
    const list = refineCandidates([
      candidate('low', [variant('v1', { height: 1080 })], { confidence: 0.5 }),
      candidate('empty', []),
      candidate('high', [variant('v1', { height: 720 })], { confidence: 0.95 }),
    ]);
    expect(list.map((c) => c.id)).toEqual(['high', 'low']);
  });
});

describe('decide', () => {
  it('auto-selects a single high-confidence main media candidate', () => {
    const result = decide([candidate('c1', [variant('v720', { height: 720 }), variant('v1080', { height: 1080 })])], 'max');
    expect(result.action).toBe('auto');
    if (result.action === 'auto') {
      expect(result.candidate.id).toBe('c1');
      expect(result.selection.variant.id).toBe('v1080');
    }
  });

  it('asks for a choice when multiple usable candidates exist (no login precondition)', () => {
    const result = decide(
      [
        candidate('c1', [variant('v1080', { height: 1080 })], { confidence: 0.92 }),
        candidate('c2', [variant('v720', { height: 720 })], { confidence: 0.6, source: 'html', engine: 'direct' }),
      ],
      'max',
    );
    expect(result.action).toBe('choice');
    if (result.action === 'choice') {
      expect(result.candidates.length).toBeGreaterThanOrEqual(2);
      expect(result.reason).toContain('候选');
    }
  });

  it('asks for a choice when the single candidate has low confidence', () => {
    const result = decide([candidate('c1', [variant('v720', { height: 720 })], { confidence: 0.4 })], 'max');
    expect(result.action).toBe('choice');
  });

  it('rejects DRM-protected candidates instead of selecting them', () => {
    const result = decide(
      [
        candidate('c1', [variant('v1080', { height: 1080, drm: true })], {
          drm: true,
          drmSignals: ['widevine'],
        }),
      ],
      'max',
    );
    expect(result.action).toBe('drm');
    if (result.action === 'drm') expect(result.signals).toContain('widevine');
  });

  it('shows playlists read-only as a choice, never auto-expanded', () => {
    const playlist = candidate(
      'p1',
      [],
      {
        kind: 'playlist',
        playlist: {
          entries: [{ index: 1, title: '第一集', url: 'https://example.com/v/1' }],
          truncated: false,
          total: 1,
        },
      },
    );
    const result = decide([playlist], 'max');
    expect(result.action).toBe('choice');
    if (result.action === 'choice') expect(result.reason).toContain('播放列表');
  });

  it('returns none for empty input', () => {
    expect(decide([], 'max').action).toBe('none');
  });

  it('ignores live variants and non-media candidates', () => {
    const result = decide(
      [
        candidate('live', [variant('v1', { height: 1080, live: true })]),
        candidate('img', [variant('v2', { kind: 'image', ext: 'jpg' })], { kind: 'image' }),
      ],
      'max',
    );
    expect(result.action).toBe('none');
  });
});

describe('variantLabel', () => {
  it('produces a readable label', () => {
    const label = variantLabel(variant('v1', { height: 1080, ext: 'mp4', vcodec: 'avc1', acodec: 'aac', tbrKbps: 4500 }));
    expect(label).toContain('1080p');
    expect(label).toContain('MP4');
    expect(label).toContain('4500');
  });
});
