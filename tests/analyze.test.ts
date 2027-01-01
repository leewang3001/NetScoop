import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeUrl, isKnownSite, usableCandidateCount, type AnalysisDeps, type BrowserCaptureResult } from '../src/core/analyze';
import { decide, selectVariant } from '../src/core/candidates';

let server: Server;
let base = '';
let root = '';
let browserCalls = 0;

const MEDIA_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:4.0,
seg0.ts
#EXTINF:4.0,
seg1.ts
#EXTINF:4.0,
seg2.ts
#EXT-X-ENDLIST
`;

const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
media-720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
media-1080.m3u8
`;

const DRM_MPD = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period><AdaptationSet mimeType="video/mp4">
    <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
    <Representation id="1" bandwidth="1000" width="1280" height="720"/>
  </AdaptationSet></Period>
</MPD>`;

const PAGE = `<!doctype html><html><head><title>Demo Page</title>
<meta property="og:video" content="/media/og.mp4"></head>
<body><video src="/media/clip.mp4" poster="/p.jpg"></video></body></html>`;

const PAGE_DRM = `<!doctype html><html><head><title>Protected</title></head>
<body><video src="/media/clip.mp4"></video>
<script>navigator.requestMediaKeySystemAccess("com.widevine.alpha", []);</script></body></html>`;

const PAGE_DRM_WORDS = `<!doctype html><html><head><title>Wordy</title></head>
<body><video src="/media/clip.mp4"></video>
<script>var license = "https://license.example.com/widevine"; var drm = {licenseUrl: "x", encryptedMedia: true};</script></body></html>`;

const PAGE_EMPTY = `<!doctype html><html><head><title>Nothing</title></head><body><p>no media here</p></body></html>`;

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string | number> = {}): void {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(body);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'netscoop-analyze-'));
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;
    if (p === '/direct.mp4') {
      send(res, 200, 'video/mp4', Buffer.alloc(300 * 1024, 1), { 'Content-Length': 300 * 1024 });
      return;
    }
    if (p === '/master.m3u8') {
      send(res, 200, 'application/vnd.apple.mpegurl', MASTER);
      return;
    }
    if (p === '/media-720.m3u8' || p === '/media-1080.m3u8') {
      send(res, 200, 'application/vnd.apple.mpegurl', MEDIA_PLAYLIST);
      return;
    }
    if (p === '/drm.mpd') {
      send(res, 200, 'application/dash+xml', DRM_MPD);
      return;
    }
    if (p === '/page.php') {
      send(res, 200, 'text/html; charset=utf-8', PAGE);
      return;
    }
    if (p === '/drm-words.php') {
      send(res, 200, 'text/html', PAGE_DRM_WORDS);
      return;
    }
    if (p === '/drm.php') {
      send(res, 200, 'text/html; charset=utf-8', PAGE_DRM);
      return;
    }
    if (p === '/empty.php') {
      send(res, 200, 'text/html; charset=utf-8', PAGE_EMPTY);
      return;
    }
    send(res, 404, 'text/plain', 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

function deps(overrides: Partial<AnalysisDeps> = {}): AnalysisDeps {
  return {
    ytdlpPath: join(root, 'missing-yt-dlp.exe'),
    allowLoopback: true,
    // Fake DNS: every hostname resolves to a public address (no network in unit tests).
    lookup: async () => ['93.184.216.34'],
    ...overrides,
  };
}

async function analyze(path: string, overrides: Partial<AnalysisDeps> = {}, embedBrowserFallback = false) {
  return analyzeUrl({
    url: `${base}${path}`,
    preset: 'max',
    embedBrowserFallback,
    deps: deps(overrides),
  });
}

describe('analyzeUrl', () => {
  it('L0: detects a direct media URL', async () => {
    const r = await analyze('/direct.mp4');
    expect(r.error).toBeUndefined();
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0];
    expect(c.id).toBe('direct-1');
    expect(c.engine).toBe('direct');
    expect(c.source).toBe('direct');
    expect(c.variants[0].url).toBe(`${base}/direct.mp4`);
    expect(r.layersTried).toContain('L0');
    expect(r.layersTried).not.toContain('L1');
  });

  it('L0: parses HLS master playlists into selectable variants respecting the preset', async () => {
    const r = await analyze('/master.m3u8');
    expect(r.error).toBeUndefined();
    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0];
    expect(c.source).toBe('manifest');
    expect(c.engine).toBe('hls');
    expect(c.variants.map((v) => v.height).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([720, 1080]);
    expect(c.variants.every((v) => v.protocol === 'hls')).toBe(true);
    expect(selectVariant(c, 'max')?.variant.height).toBe(1080);
    expect(selectVariant(c, '1080p')?.variant.height).toBe(1080);
    expect(selectVariant(c, '720p')?.variant.height).toBe(720);
    expect(decide(r.candidates, 'max').action).toBe('auto');
  });

  it('L0: flags DRM DASH manifests and rejects them', async () => {
    const r = await analyze('/drm.mpd');
    expect(r.drmSignals.length).toBeGreaterThan(0);
    const c = r.candidates.find((x) => x.id === 'dash-1');
    expect(c?.drm).toBe(true);
    expect(decide(r.candidates, 'max').action).toBe('drm');
  });

  it('L2: extracts video/og:video candidates from static HTML when L1 is unavailable', async () => {
    const r = await analyze('/page.php');
    expect(r.error).toBeUndefined();
    expect(r.title).toBe('Demo Page');
    const primary = r.candidates.find((c) => c.id === 'html-primary');
    expect(primary?.source).toBe('html');
    expect(primary?.variants.map((v) => v.url).sort()).toEqual([
      `${base}/media/clip.mp4`,
      `${base}/media/og.mp4`,
    ]);
    expect(r.layersTried).toContain('L1');
    expect(r.layersTried).toContain('L2');
    expect(r.layersTried).not.toContain('L3');
    expect(usableCandidateCount(r.candidates)).toBe(1);
    expect(decide(r.candidates, 'max').action).toBe('auto');
  });

  it('L2: flags strong DRM signals (EME requestMediaKeySystemAccess) found in the page', async () => {
    const r = await analyze('/drm.php');
    expect(r.drmSignals.length).toBeGreaterThan(0);
    expect(r.candidates.every((c) => c.drm)).toBe(true);
    expect(decide(r.candidates, 'max').action).toBe('drm');
  });

  it('L2: weak DRM keywords alone do not reject plaintext media candidates', async () => {
    const r = await analyze('/drm-words.php');
    expect(r.drmSignals).toEqual([]);
    expect(r.candidates.length).toBeGreaterThan(0);
    expect(r.candidates.every((c) => !c.drm)).toBe(true);
    expect(r.note).toContain('疑似 DRM 关键词');
    expect(decide(r.candidates, 'max').action).toBe('auto');
  });

  it('L3: falls back to the embedded browser capture when static analysis finds nothing', async () => {
    browserCalls = 0;
    const capture: BrowserCaptureResult = {
      found: true,
      loginRequired: false,
      captcha: false,
      media: [{ url: 'https://cdn.example.org/captured.mp4', kind: 'direct', source: 'webRequest' }],
      drmSignals: [],
      finalUrl: `${base}/empty.php`,
    };
    const r = await analyze('/empty.php', {
      browserCapture: async () => {
        browserCalls += 1;
        return capture;
      },
    }, true);
    expect(browserCalls).toBe(1);
    expect(r.browserUsed).toBe(true);
    expect(r.layersTried).toContain('L3');
    const c = r.candidates.find((x) => x.id === 'browser-1');
    expect(c?.source).toBe('browser');
    expect(c?.variants[0].url).toBe('https://cdn.example.org/captured.mp4');
    expect(r.error).toBeUndefined();
  });

  it('does not call the browser fallback when disabled', async () => {
    browserCalls = 0;
    const r = await analyze('/empty.php', {
      browserCapture: async () => {
        browserCalls += 1;
        return { found: false, loginRequired: false, captcha: false, media: [], drmSignals: [], finalUrl: base };
      },
    }, false);
    expect(browserCalls).toBe(0);
    // With no yt-dlp binary present L1 fails; without the browser fallback the page has no media.
    expect(['E_NO_MEDIA', 'E_YTDLP_FAILED']).toContain(r.error?.code);
    expect(r.candidates).toHaveLength(0);
  });

  it('reports login/captcha from the embedded browser as needs-login, not as a crash', async () => {
    const r = await analyze('/empty.php', {
      browserCapture: async () => ({
        found: false,
        loginRequired: true,
        captcha: false,
        media: [],
        drmSignals: [],
        finalUrl: `${base}/empty.php`,
      }),
    }, true);
    expect(r.error?.code).toBe('E_LOGIN_REQUIRED');
    expect(r.loginRequired).toBe(true);
  });

  it('blocks loopback URLs unless explicitly allowed (SSRF policy)', async () => {
    await expect(
      analyzeUrl({
        url: `${base}/direct.mp4`,
        preset: 'max',
        embedBrowserFallback: false,
        deps: { ytdlpPath: join(root, 'missing.exe') },
      }),
    ).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
  });

  it('recognises known sites', () => {
    expect(isKnownSite('https://www.youtube.com/watch?v=x')).toBe(true);
    expect(isKnownSite('https://x.com/user/status/1')).toBe(true);
    expect(isKnownSite('https://random-blog.example.org/post')).toBe(false);
  });
});
