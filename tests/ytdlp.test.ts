import { describe, expect, it } from 'vitest';
import {
  buildYtdlpAnalyzeArgs,
  buildYtdlpDownloadArgs,
  classifyYtdlpError,
  isPlaylistLikeUrl,
  parseYtdlpInfo,
} from '../src/core/ytdlp';

describe('yt-dlp argument builders', () => {
  it('never reads system browser cookies (no --cookies-from-browser)', () => {
    const analyze = buildYtdlpAnalyzeArgs({ url: 'https://example.com/v', cookieFile: 'C:\\tmp\\cookies.txt', referer: 'https://example.com/' });
    const download = buildYtdlpDownloadArgs({
      pageUrl: 'https://example.com/v',
      formatId: '137',
      audioFormatId: '140',
      workDir: 'C:\\tmp\\job',
      ffmpegPath: 'C:\\bin\\ffmpeg.exe',
      cookieFile: 'C:\\tmp\\cookies.txt',
      referer: 'https://example.com/',
      fragmentConcurrency: 4,
      rateLimitKBps: 500,
    });
    for (const args of [analyze, download]) {
      expect(args.join(' ')).not.toContain('--cookies-from-browser');
      expect(args.join(' ')).not.toContain('--browser');
    }
    expect(analyze).toContain('--cookies');
    expect(analyze.join(' ')).not.toContain('--cookies-from-browser');
  });

  it('analyze uses --dump-single-json --skip-download and playlist cap 50 for playlist URLs', () => {
    const single = buildYtdlpAnalyzeArgs({ url: 'https://example.com/watch?v=1' });
    expect(single).toContain('--ignore-config');
    expect(single).toContain('--dump-single-json');
    expect(single).toContain('--skip-download');
    expect(single).toContain('--no-playlist');
    expect(single[single.length - 2]).toBe('--');
    expect(single[single.length - 1]).toBe('https://example.com/watch?v=1');

    const flat = buildYtdlpAnalyzeArgs({ url: 'https://example.com/list?list=abc', flatPlaylist: true });
    expect(flat).toContain('--flat-playlist');
    expect(flat[flat.indexOf('--playlist-end') + 1]).toBe('50');
    expect(flat).not.toContain('--no-playlist');
  });

  it('download merges into mp4 via ffmpeg, uses format selector and never transcodes', () => {
    const args = buildYtdlpDownloadArgs({
      pageUrl: 'https://example.com/v',
      formatId: '137',
      audioFormatId: '140',
      workDir: 'C:\\work',
      ffmpegPath: 'C:\\bin\\ffmpeg.exe',
      fragmentConcurrency: 4,
      rateLimitKBps: 800,
    });
    const joined = args.join(' ');
    expect(args[args.indexOf('-f') + 1]).toBe('137+140');
    expect(joined).toContain('--merge-output-format mp4');
    expect(joined).toContain('--ffmpeg-location C:\\bin');
    expect(joined).toContain('--no-playlist');
    expect(joined).toContain('--concurrent-fragments 4');
    expect(joined).toContain('--limit-rate 800K');
    expect(joined).not.toMatch(/--recode-video|--remux-video|--audio-format|--extract-audio/);
  });

  it('detects playlist-like URLs', () => {
    expect(isPlaylistLikeUrl('https://www.youtube.com/playlist?list=PL123')).toBe(true);
    expect(isPlaylistLikeUrl('https://www.youtube.com/watch?v=abc&list=PL123')).toBe(false);
    expect(isPlaylistLikeUrl('https://www.youtube.com/watch?v=abc')).toBe(false);
  });
});

describe('parseYtdlpInfo', () => {
  const info = {
    _type: 'video',
    id: 'abc',
    title: '测试视频',
    webpage_url: 'https://example.com/watch?v=abc',
    extractor_key: 'Example',
    uploader: '作者',
    duration: 123.4,
    formats: [
      { format_id: '140', ext: 'm4a', acodec: 'mp4a.40.2', vcodec: 'none', abr: 128, protocol: 'https' },
      { format_id: '137', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', height: 1080, width: 1920, tbr: 4500, protocol: 'https', video_ext: 'mp4' },
      { format_id: '22', ext: 'mp4', vcodec: 'avc1.64001f', acodec: 'mp4a.40.2', height: 720, width: 1280, tbr: 2000, protocol: 'https' },
      { format_id: 'sb0', ext: 'mhtml', vcodec: 'none', acodec: 'none', protocol: 'mhtml' },
    ],
  };

  it('converts yt-dlp formats into variants with best matching audio', () => {
    const parsed = parseYtdlpInfo(info, 'https://example.com/watch?v=abc');
    expect(parsed.kind).toBe('video');
    const c = parsed.candidate!;
    expect(c.pageUrl).toBe('https://example.com/watch?v=abc');
    expect(c.title).toBe('测试视频');
    expect(c.author).toBe('作者');
    expect(c.durationSec).toBeCloseTo(123.4);
    expect(c.confidence).toBeGreaterThanOrEqual(0.8);
    expect(c.engine).toBe('yt-dlp');
    expect(c.variants.length).toBe(3);
    const v1080 = c.variants.find((v) => v.height === 1080)!;
    expect(v1080.formatId).toBe('137');
    expect(v1080.audioFormatId).toBe('140');
    expect(v1080.ext).toBe('mp4');
    const audio = c.variants.find((v) => v.audioOnly)!;
    expect(audio.ext).toBe('m4a');
    expect(audio.kind).toBe('audio');
    expect(c.variants.some((v) => v.formatId === 'sb0')).toBe(false);
  });

  it('pairs HLS EXT-X-MEDIA separate audio renditions (no acodec field) with video-only formats', () => {
    const parsed = parseYtdlpInfo(
      {
        title: 'master',
        webpage_url: 'https://example.com/master.m3u8',
        formats: [
          // Real yt-dlp output for an EXT-X-MEDIA TYPE=AUDIO rendition: no acodec, video_ext "none".
          { format_id: 'aud-Chinese', ext: 'mp4', vcodec: 'none', video_ext: 'none', audio_ext: 'mp4', resolution: 'audio only', protocol: 'm3u8_native' },
          { format_id: '2000', ext: 'mp4', vcodec: 'avc1.4d401f', acodec: 'none', height: 720, protocol: 'm3u8_native' },
        ],
      },
      'https://example.com/master.m3u8',
    );
    const c = parsed.candidate!;
    expect(c.variants).toHaveLength(2);
    const audio = c.variants.find((v) => v.formatId === 'aud-Chinese')!;
    expect(audio.audioOnly).toBe(true);
    expect(audio.kind).toBe('audio');
    const video = c.variants.find((v) => v.formatId === '2000')!;
    expect(video.audioFormatId).toBe('aud-Chinese');
  });

  it('flags DRM formats and all-DRM videos', () => {
    const drm = parseYtdlpInfo(
      {
        title: 'DRM',
        webpage_url: 'https://example.com/drm',
        formats: [{ format_id: '1', ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a', has_drm: true, height: 1080 }],
      },
      'https://example.com/drm',
    );
    expect(drm.candidate?.drm).toBe(true);
    expect(drm.drmSignals.length).toBeGreaterThan(0);
  });

  it('treats playlists as read-only entries capped at 50 without formats', () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({
      id: `e${i}`,
      title: `第 ${i + 1} 集`,
      url: `https://example.com/v/${i}`,
    }));
    const parsed = parseYtdlpInfo(
      { _type: 'playlist', title: '合集', webpage_url: 'https://example.com/list', entries, playlist_count: 60 },
      'https://example.com/list',
    );
    expect(parsed.kind).toBe('playlist');
    const c = parsed.candidate!;
    expect(c.kind).toBe('playlist');
    expect(c.variants).toEqual([]);
    expect(c.playlist?.entries.length).toBeLessThanOrEqual(50);
    expect(c.playlist?.truncated).toBe(true);
    expect(c.playlist?.total).toBe(60);
  });

  it('returns none when no usable formats exist', () => {
    const parsed = parseYtdlpInfo({ title: 'x', webpage_url: 'https://example.com/x', formats: [] }, 'https://example.com/x');
    expect(parsed.kind).toBe('none');
    expect(parsed.candidate).toBeUndefined();
  });

  it('marks live streams so they are never auto-downloaded', () => {
    const parsed = parseYtdlpInfo(
      {
        title: '直播',
        is_live: true,
        webpage_url: 'https://example.com/live',
        formats: [{ format_id: '1', ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a', height: 1080 }],
      },
      'https://example.com/live',
    );
    expect(parsed.live).toBe(true);
    expect(parsed.candidate?.confidence).toBe(0);
    expect(parsed.candidate?.variants.every((v) => v.live)).toBe(true);
  });
});

describe('classifyYtdlpError', () => {
  it('maps common yt-dlp failures to readable error codes', () => {
    expect(classifyYtdlpError('ERROR: Unsupported URL: https://x', 1).code).toBe('E_UNSUPPORTED');
    expect(classifyYtdlpError('ERROR: This video is DRM protected', 1).code).toBe('E_UNSUPPORTED_DRM');
    expect(classifyYtdlpError('ERROR: Private video. Sign in if you have been granted access', 1).code).toBe('E_LOGIN_REQUIRED');
    expect(classifyYtdlpError('ERROR: Video unavailable. This content is not available in your country', 1).code).toBe('E_GEO_BLOCKED');
    expect(classifyYtdlpError('ERROR: HTTP Error 404: Not Found', 1).code).toBe('E_NOT_FOUND');
    expect(classifyYtdlpError('ERROR: HTTP Error 403: Forbidden', 1).code).toBe('E_AUTH_EXPIRED');
    const rate = classifyYtdlpError('ERROR: HTTP Error 429: Too Many Requests', 1);
    expect(rate.code).toBe('E_NETWORK');
    expect(rate.retryable).toBe(true);
    const unknown = classifyYtdlpError('ERROR: something odd happened', 2);
    expect(unknown.code).toBe('E_YTDLP_FAILED');
    expect(unknown.message).toContain('something odd happened');
  });
});
