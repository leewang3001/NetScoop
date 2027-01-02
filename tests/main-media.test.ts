import { describe, expect, it } from 'vitest';
import { decide } from '../src/core/candidates';
import {
  classifyMainMedia,
  filterReasonLabel,
  hasAdHostToken,
  hasAdMediaKeyword,
} from '../src/core/main-media';
import { parseHtmlPage } from '../src/core/html';
import type { Candidate, Variant } from '../src/core/types';

const PAGE = 'https://video.example.com/watch/abc123';

function variant(id: string, patch: Partial<Variant> = {}): Variant {
  return { id, url: `https://cdn.example.com/${id}.mp4`, kind: 'video', ext: 'mp4', container: 'mp4', ...patch };
}

function candidate(id: string, variants: Variant[], patch: Partial<Candidate> = {}): Candidate {
  return {
    id,
    source: 'html',
    engine: 'direct',
    kind: 'video',
    pageUrl: PAGE,
    drm: false,
    drmSignals: [],
    confidence: 0.88,
    context: { referer: PAGE, session: 'analysis' },
    variants,
    ...patch,
  };
}

describe('ad host / keyword token helpers', () => {
  it('detects generic ad-network host tokens beyond the exact blocklist', () => {
    expect(hasAdHostToken('https://ads.example.net/video.mp4')).toBe(true);
    expect(hasAdHostToken('https://cdn.adnetwork-3.example.com/v.mp4')).toBe(true);
    expect(hasAdHostToken('https://promo.example.com/v.mp4')).toBe(true);
    expect(hasAdHostToken('https://tracker.example.com/pixel.mp4')).toBe(true);
    expect(hasAdHostToken('https://cdn.example.com/video.mp4')).toBe(false);
    expect(hasAdHostToken('https://download.example.com/v.mp4')).toBe(false);
  });

  it('detects ad/promo/recommend keywords in path or query without matching unrelated words', () => {
    expect(hasAdMediaKeyword('https://cdn.example.com/ads/preroll.mp4')).toBe(true);
    expect(hasAdMediaKeyword('https://cdn.example.com/media/recommended-01.mp4')).toBe(true);
    expect(hasAdMediaKeyword('https://cdn.example.com/v?type=sidebar')).toBe(true);
    expect(hasAdMediaKeyword('https://cdn.example.com/download/video.mp4')).toBe(false);
    expect(hasAdMediaKeyword('https://cdn.example.com/relatedly.mp4')).toBe(false);
    expect(hasAdMediaKeyword('https://cdn.example.com/notad.mp4')).toBe(false);
  });
});

describe('classifyMainMedia: default main video only', () => {
  it('keeps the main video and filters inline ad/promo media and a standalone MP3', () => {
    const html = `
      <html><head><title>主视频标题</title></head><body>
        <video src="/media/main-video.mp4"></video>
        <audio src="https://cdn.example.com/bgm.mp3"></audio>
        <script>
          window.ads = {"ad":"https://ads.example.net/banner.mp4","promo":"https://cdn.example.com/recommendations/sidebar.mp4"};
        </script>
      </body></html>`;
    const parsed = parseHtmlPage(html, PAGE);
    const marked = classifyMainMedia(parsed.candidates, { pageUrl: PAGE, pageTitle: parsed.title });
    const primary = marked.candidates.find((c) => c.id === 'html-primary')!;
    expect(primary.main).toBe(true);
    expect(primary.mainSignals).toContain('html-video-tag');
    expect(primary.filterReasons).toEqual([]);
    const audio = marked.candidates.find((c) => c.id === 'html-audio-1')!;
    expect(audio.main).toBe(false);
    expect(audio.filterReasons).toContain('unrelated-audio');
    const inline = marked.candidates.find((c) => c.id.startsWith('html-inline-c-'))!;
    expect(inline.main).toBe(false);
    expect(inline.filterReasons?.length ?? 0).toBeGreaterThan(0);
    expect(inline.filterReasons).toContain('ad-keyword');
    expect(marked.filteredCount).toBeGreaterThanOrEqual(2);
    expect(marked.mainCount).toBe(1);
    // Filtering only marks candidates; nothing is deleted.
    expect(marked.candidates).toHaveLength(parsed.candidates.length);
    // The primary stays auto-selected; filtered candidates do not block auto-download.
    const d = decide(marked.candidates, 'max', { containerPreference: 'mp4' });
    expect(d.action).toBe('auto');
    if (d.action === 'auto') expect(d.candidate.id).toBe('html-primary');
  });

  it('filters iframe-ad / third-party embedded candidates and keeps the page video', () => {
    const html = `
      <html><head><title>iframe 页面</title></head><body>
        <video src="/media/main.mp4"></video>
        <iframe src="https://ads.example.net/frame.html"></iframe>
        <script>window.cfg = {"adVideo":"https://ads.example.net/ad-banner.mp4"};</script>
      </body></html>`;
    const parsed = parseHtmlPage(html, PAGE);
    const marked = classifyMainMedia(parsed.candidates, { pageUrl: PAGE, pageTitle: parsed.title });
    const primary = marked.candidates.find((c) => c.id === 'html-primary')!;
    expect(primary.main).toBe(true);
    const inline = marked.candidates.find((c) => c.id.startsWith('html-inline-c-'))!;
    expect(inline.main).toBe(false);
    expect(inline.mainSignals).toContain('iframe-ad');
    expect(inline.filterReasons).toContain('iframe-ad');
    expect(inline.filterReasons).not.toContain('unrelated-audio');
    const d = decide(marked.candidates, 'max', { containerPreference: 'mp4' });
    expect(d.action).toBe('auto');
  });

  it('filters a third-party iframe embedded video flagged by browser capture', () => {
    const c1 = candidate('browser-main', [variant('vmain')], {
      source: 'browser',
      confidence: 0.72,
      pageUrl: 'https://cdn.example.com/current/page-abc123.mp4',
      mainSignals: ['browser-capture', 'dom-main-document'],
    });
    const c2 = candidate('browser-frame', [variant('vframe')], {
      source: 'browser',
      confidence: 0.72,
      pageUrl: 'https://player.other-site.com/embed/xyz.mp4',
      mainSignals: ['browser-capture', 'third-party-frame'],
    });
    const marked = classifyMainMedia([c1, c2], { pageUrl: PAGE, pageTitle: '主视频标题' });
    expect(marked.candidates.find((c) => c.id === 'browser-main')!.main).toBe(true);
    expect(marked.candidates.find((c) => c.id === 'browser-frame')!.main).toBe(false);
    expect(marked.candidates.find((c) => c.id === 'browser-frame')!.filterReasons).toContain('iframe-embedded');
    // Browser-capture candidates only carry 0.72 confidence, so the single main candidate still
    // waits at candidate selection (never auto-downloads an ad/embedded frame).
    expect(decide(marked.candidates, 'max').action).toBe('choice');
  });

  it('filters cross-origin ad-host candidates and third-party initiators', () => {
    const main = candidate('main', [variant('vmain')]);
    const ad = candidate('ad', [variant('vad', { url: 'https://ads.adnetwork.example.com/ad.mp4' })], {
      pageUrl: 'https://ads.adnetwork.example.com/ad.mp4',
      confidence: 0.88,
    });
    const initiator = candidate('init', [variant('vinit', { url: 'https://cdn.example.com/init.mp4' })], {
      mainSignals: ['third-party-initiator'],
    });
    const marked = classifyMainMedia([main, ad, initiator], { pageUrl: 'https://cdn.example.com/init.mp4', pageTitle: '主视频标题' });
    const byId = Object.fromEntries(marked.candidates.map((c) => [c.id, c]));
    expect(byId.main.main).toBe(true);
    expect(byId.ad.main).toBe(false);
    expect(byId.ad.filterReasons).toContain('ad-host');
    expect(byId.init.main).toBe(false);
    expect(byId.init.filterReasons).toContain('third-party');
  });

  it('never deletes a sole low-confidence main video (uncertain → stays selectable, no ads auto-picked)', () => {
    const c = candidate('only', [variant('v1', { height: 720 })], { confidence: 0.4, mainSignals: [] });
    const marked = classifyMainMedia([c], { pageUrl: 'https://unrelated.example.org/p/1', pageTitle: '' });
    expect(marked.candidates).toHaveLength(1);
    expect(marked.candidates[0].main).toBe(true);
    expect(marked.filteredCount).toBe(0);
    // Low confidence still stops auto-download at candidate choice.
    expect(decide(marked.candidates, 'max').action).toBe('choice');
  });

  it('keeps a sole audio page as main (audio-only pages are legitimate)', () => {
    const html = `<html><body><audio src="https://cdn.example.com/song.m4a"></audio></body></html>`;
    const parsed = parseHtmlPage(html, PAGE);
    const marked = classifyMainMedia(parsed.candidates, { pageUrl: PAGE });
    expect(marked.candidates[0].main).toBe(true);
    expect(marked.filteredCount).toBe(0);
    expect(decide(marked.candidates, 'audio').action).toBe('auto');
  });

  it('sends all-filtered pages to candidate choice instead of auto-downloading ads', () => {
    const html = `
      <html><head><title>疑似广告</title></head><body>
        <script>window.cfg = {"a":"https://ads.example.net/preroll.mp4","b":"https://cdn.example.com/recommended.mp4"};</script>
      </body></html>`;
    const parsed = parseHtmlPage(html, PAGE);
    const marked = classifyMainMedia(parsed.candidates, { pageUrl: PAGE, pageTitle: parsed.title });
    expect(marked.candidates.length).toBeGreaterThan(0);
    expect(marked.candidates.every((c) => c.main === false)).toBe(true);
    expect(marked.filteredCount).toBe(marked.candidates.length);
    const d = decide(marked.candidates, 'max');
    expect(d.action).toBe('choice');
    if (d.action === 'choice') expect(d.reason).toContain('已默认过滤');
  });

  it('keeps multiple plausible main candidates (multi-candidate page) as main and asks for a choice', () => {
    const a = candidate('a', [variant('va')], { confidence: 0.88, mainSignals: ['html-video-tag'] });
    const b = candidate('b', [variant('vb')], { confidence: 0.88, mainSignals: ['html-video-tag', 'html-video-tag'] });
    const marked = classifyMainMedia([a, b], { pageUrl: PAGE, pageTitle: '主视频标题' });
    expect(marked.candidates.every((c) => c.main === true)).toBe(true);
    expect(marked.filteredCount).toBe(0);
    expect(decide(marked.candidates, 'max').action).toBe('choice');
  });

  it('does not auto-download a low-confidence third-party candidate when no main media is identifiable', () => {
    const noisy = candidate('noisy', [variant('vnoisy', { url: 'https://widget.other.example/widget.mp4' })], {
      pageUrl: 'https://widget.other.example/widget.mp4',
      confidence: 0.35,
      mainSignals: ['inline-config'],
    });
    const marked = classifyMainMedia([noisy], { pageUrl: PAGE, pageTitle: '主视频标题' });
    // Not hard-filtered (no ad keyword/host), so it stays the best candidate but low confidence
    // makes decide() stop at candidate selection instead of auto-downloading.
    expect(marked.candidates[0].main).toBe(true);
    expect(marked.candidates[0].filterReasons).toEqual([]);
    const d = decide(marked.candidates, 'max');
    expect(d.action).toBe('choice');
  });

  it('direct URL candidates are never filtered by URL keywords', () => {
    const c = candidate('direct-1', [variant('v1')], {
      source: 'direct',
      pageUrl: 'https://cdn.example.com/ads/trailer.mp4',
      mainSignals: ['direct-url'],
    });
    const marked = classifyMainMedia([c], { pageUrl: c.pageUrl });
    expect(marked.candidates[0].main).toBe(true);
    expect(marked.filteredCount).toBe(0);
  });

  it('playlist candidates stay main and are reported read-only by decide', () => {
    const p = candidate('playlist-1', [], {
      kind: 'playlist',
      confidence: 0.9,
      playlist: { entries: [{ index: 1, title: '一', url: 'https://example.com/v/1' }], truncated: false, total: 1 },
    });
    const marked = classifyMainMedia([p], { pageUrl: PAGE });
    expect(marked.candidates[0].main).toBe(true);
    expect(marked.filteredCount).toBe(0);
    expect(decide(marked.candidates, 'max').action).toBe('choice');
  });

  it('provides readable labels for filter reasons', () => {
    expect(filterReasonLabel('ad-host')).toContain('广告');
    expect(filterReasonLabel('iframe-embedded')).toContain('iframe');
    expect(filterReasonLabel('unrelated-audio')).toContain('音频');
    expect(filterReasonLabel('low-confidence')).toContain('置信度');
    expect(filterReasonLabel('something-else')).toBe('something-else');
  });
});
