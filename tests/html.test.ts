import { describe, expect, it } from 'vitest';
import { parseHtmlPage } from '../src/core/html';

const PAGE = 'https://example.com/watch/abc';

describe('parseHtmlPage (L2 static HTML)', () => {
  it('finds <video>/<source> and og:video variants in the primary candidate', () => {
    const html = `
      <html><head>
        <title>示例视频</title>
        <meta property="og:video" content="https://cdn.example.com/main.mp4">
      </head><body>
        <video controls src="/media/video-720.mp4" poster="/p.jpg">
          <source src="/media/video-1080.mp4" type="video/mp4">
          <source src="/media/video-720.webm" type="video/webm">
        </video>
      </body></html>`;
    const result = parseHtmlPage(html, PAGE);
    expect(result.title).toBe('示例视频');
    expect(result.site).toBe('example.com');
    const primary = result.candidates.find((c) => c.id === 'html-primary');
    expect(primary).toBeDefined();
    expect(primary?.source).toBe('html');
    expect(primary?.confidence).toBeCloseTo(0.88);
    const urls = primary?.variants.map((v) => v.url) ?? [];
    expect(urls).toContain('https://cdn.example.com/main.mp4');
    expect(urls).toContain('https://example.com/media/video-1080.mp4');
    expect(urls).toContain('https://example.com/media/video-720.webm');
    expect(primary?.drm).toBe(false);
  });

  it('finds twitter:player:stream and data-src lazy sources', () => {
    const html = `
      <meta name="twitter:player:stream" content="https://cdn.example.com/twitter.mp4">
      <video data-src="https://cdn.example.com/lazy.mp4"></video>`;
    const result = parseHtmlPage(html, PAGE);
    const urls = result.candidates.flatMap((c) => c.variants.map((v) => v.url));
    expect(urls).toContain('https://cdn.example.com/twitter.mp4');
    expect(urls).toContain('https://cdn.example.com/lazy.mp4');
  });

  it('finds JSON-LD VideoObject contentUrl as a separate lower-confidence candidate', () => {
    const html = `
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"VideoObject","name":"LD 视频","contentUrl":"https://cdn.example.com/ld.mp4"}
      </script>`;
    const result = parseHtmlPage(html, PAGE);
    const ld = result.candidates.find((c) => c.note === 'JSON-LD');
    expect(ld).toBeDefined();
    expect(ld?.confidence).toBeCloseTo(0.7);
    expect(ld?.variants[0].url).toBe('https://cdn.example.com/ld.mp4');
  });

  it('finds inline media config URLs (escaped and quoted)', () => {
    const html = `
      <script>
        window.playerConfig = {"hls":"https:\\/\\/cdn.example.com\\/inline\\/master.m3u8","mp4":"\\u002Fmedia\\u002Finline.mp4"};
      </script>`;
    const result = parseHtmlPage(html, PAGE);
    const urls = result.candidates.flatMap((c) => c.variants.map((v) => v.url ?? ''));
    expect(urls).toContain('https://cdn.example.com/inline/master.m3u8');
    expect(urls).toContain('https://example.com/media/inline.mp4');
    const inline = result.candidates.find((c) => c.note === '内联媒体配置');
    expect(inline?.confidence).toBeCloseTo(0.55);
    expect(result.playlistUrls).toContain('https://cdn.example.com/inline/master.m3u8');
  });

  it('recognises audio pages', () => {
    const html = `<audio src="https://cdn.example.com/song.m4a"></audio>`;
    const result = parseHtmlPage(html, PAGE);
    const primary = result.candidates[0];
    expect(primary.kind).toBe('audio');
    expect(primary.variants[0].kind).toBe('audio');
    expect(primary.variants[0].ext).toBe('m4a');
  });

  it('flags strong DRM signals (EME key system) and marks every candidate as protected', () => {
    const html = `
      <script>navigator.requestMediaKeySystemAccess("com.widevine.alpha", [{initDataTypes:["cenc"]}]);</script>
      <video src="https://cdn.example.com/drm.mp4"></video>`;
    const result = parseHtmlPage(html, PAGE);
    expect(result.drmSignals.length).toBeGreaterThan(0);
    expect(result.candidates.length).toBeGreaterThan(0);
    expect(result.candidates.every((c) => c.drm)).toBe(true);
    expect(result.drmHints).toEqual([]);
  });

  it('does not reject plaintext media when the page only mentions weak DRM words', () => {
    const html = `
      <script src="https://cdn.example.com/widevine-player.js"></script>
      <script>var cfg = {licenseUrl: "https://license.example.com/x", encryptedMedia: true};</script>
      <video src="https://cdn.example.com/clip.mp4"></video>`;
    const result = parseHtmlPage(html, PAGE);
    // Weak keywords are informational hints only.
    expect(result.drmSignals).toEqual([]);
    expect(result.drmHints.length).toBeGreaterThan(0);
    expect(result.candidates.length).toBeGreaterThan(0);
    expect(result.candidates.every((c) => !c.drm)).toBe(true);
    expect(result.candidates[0].variants.length).toBeGreaterThan(0);
  });

  it('returns no candidates for a page without media', () => {
    const result = parseHtmlPage('<html><body><p>纯文本页面</p></body></html>', PAGE);
    expect(result.candidates).toEqual([]);
  });

  it('ignores images and javascript/blob URLs', () => {
    const html = `<img src="/a.jpg"><video src="blob:https://example.com/123"></video><a href="javascript:void(0)">x</a>`;
    const result = parseHtmlPage(html, PAGE);
    const urls = result.candidates.flatMap((c) => c.variants.map((v) => v.url ?? ''));
    expect(urls).toEqual([]);
  });

  it('keeps video main media primary and splits a page <audio> stream into a separate lower-confidence candidate', () => {
    const html = `
      <html><body>
        <video src="/media/main.mp4"><source src="/media/main-720.webm" type="video/webm"></video>
        <audio src="/media/bgm.mp3"></audio>
      </body></html>`;
    const result = parseHtmlPage(html, PAGE);
    const primary = result.candidates.find((c) => c.id === 'html-primary')!;
    expect(primary.kind).toBe('video');
    expect(primary.variants.map((v) => v.url)).toEqual(['https://example.com/media/main.mp4', 'https://example.com/media/main-720.webm']);
    expect(primary.mainSignals).toContain('html-video-tag');
    const audioCand = result.candidates.find((c) => c.id === 'html-audio-1')!;
    expect(audioCand.kind).toBe('audio');
    expect(audioCand.confidence).toBeCloseTo(0.55);
    expect(audioCand.note).toBe('页面 audio 标签');
    expect(audioCand.variants[0].url).toBe('https://example.com/media/bgm.mp3');
    expect(audioCand.variants[0].ext).toBe('mp3');
    expect(audioCand.mainSignals).toEqual(['html-audio-tag']);
  });

  it('marks og:video candidates and iframe-hosted embedded media with the right signals', () => {
    const html = `
      <html><head><meta property="og:video" content="https://example.com/media/og-main.mp4"></head>
      <body>
        <iframe src="https://ads.example.net/embed/frame.html"></iframe>
        <iframe src="https://player.other.example/embed/1.html"></iframe>
        <script>
          window.cfg = {
            "ad": "https://ads.example.net/pre-roll.mp4",
            "embed": "https://player.other.example/embed/clip.mp4"
          };
        </script>
      </body></html>`;
    const result = parseHtmlPage(html, PAGE);
    const primary = result.candidates.find((c) => c.id === 'html-primary')!;
    expect(primary.mainSignals).toContain('og-video');
    const ad = result.candidates.find((c) => c.variants.some((v) => v.url === 'https://ads.example.net/pre-roll.mp4'))!;
    expect(ad.mainSignals).toContain('iframe-ad');
    expect(ad.mainSignals).toContain('inline-config');
    const embed = result.candidates.find((c) => c.variants.some((v) => v.url === 'https://player.other.example/embed/clip.mp4'))!;
    expect(embed.mainSignals).toContain('iframe-third-party');
  });

  it('tags JSON-LD and inline-config candidates with main signals', () => {
    const html = `
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"VideoObject","name":"LD 视频","contentUrl":"https://cdn.example.com/ld.mp4"}
      </script>
      <script>window.playerConfig = {"mp4":"/media/inline.mp4"};</script>`;
    const result = parseHtmlPage(html, PAGE);
    const ld = result.candidates.find((c) => c.note === 'JSON-LD')!;
    expect(ld.mainSignals).toContain('json-ld');
    const inline = result.candidates.find((c) => c.note === '内联媒体配置')!;
    expect(inline.mainSignals).toContain('inline-config');
  });
});
