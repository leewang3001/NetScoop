import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeUrl } from '../src/core/analyze';
import { downloadDirect } from '../src/core/download';
import { downloadHls } from '../src/core/hls';
import { safeFetch } from '../src/core/url';

// Fake DNS resolution: every hostname resolves to a public address. This lets tests
// exercise redirect/media URL validation without touching the network.
const PUBLIC_LOOKUP = async (): Promise<string[]> => ['93.184.216.34'];

describe('SSRF: safeFetch redirects', () => {
  it('rejects a redirect from a public URL to a loopback address', async () => {
    const mockFetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/x' } })) as unknown as typeof fetch;
    await expect(
      safeFetch(mockFetch, 'https://public.example/video.mp4', {}, { lookup: PUBLIC_LOOKUP }),
    ).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
  });

  it('rejects a redirect to a private address', async () => {
    const mockFetch = (async () =>
      new Response(null, { status: 301, headers: { location: 'http://10.0.0.8/x' } })) as unknown as typeof fetch;
    await expect(
      safeFetch(mockFetch, 'https://public.example/a', {}, { lookup: PUBLIC_LOOKUP }),
    ).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
  });

  it('rejects redirect chains longer than maxRedirects', async () => {
    const mockFetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'https://public.example/b' } })) as unknown as typeof fetch;
    await expect(
      safeFetch(mockFetch, 'https://public.example/a', {}, { lookup: PUBLIC_LOOKUP, maxRedirects: 2 }),
    ).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
  });

  it('strips Cookie/Authorization headers when a redirect crosses hosts', async () => {
    const seen: Array<{ url: string; cookie?: string; auth?: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url: u, cookie: headers.Cookie ?? headers.cookie, auth: headers.Authorization ?? headers.authorization });
      if (u.startsWith('https://public.example')) {
        return new Response(null, { status: 302, headers: { location: 'https://other.example/v.mp4' } });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    const result = await safeFetch(
      mockFetch,
      'https://public.example/a',
      { headers: { Cookie: 'sid=1', Authorization: 'Bearer x', 'X-A': '1' } },
      { lookup: PUBLIC_LOOKUP },
    );
    expect(result.redirects).toBe(1);
    expect(result.finalUrl).toBe('https://other.example/v.mp4');
    expect(seen).toHaveLength(2);
    expect(seen[1].cookie).toBeUndefined();
    expect(seen[1].auth).toBeUndefined();
  });

  it('keeps Cookie/Authorization headers on same-host redirects', async () => {
    const seen: Array<{ cookie?: string; auth?: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ cookie: headers.Cookie ?? headers.cookie, auth: headers.Authorization ?? headers.authorization });
      if (String(input).endsWith('/a')) {
        return new Response(null, { status: 302, headers: { location: 'https://public.example/b' } });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    await safeFetch(mockFetch, 'https://public.example/a', { headers: { Cookie: 'sid=1', Authorization: 'Bearer x' } }, { lookup: PUBLIC_LOOKUP });
    expect(seen[1].cookie).toBe('sid=1');
    expect(seen[1].auth).toBe('Bearer x');
  });
});

describe('SSRF: downloader media URLs', () => {
  it('downloadDirect refuses a public URL that redirects to loopback', async () => {
    const mockFetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/x.mp4' } })) as unknown as typeof fetch;
    await expect(
      downloadDirect({
        url: 'https://public.example/x.mp4',
        partPath: join(tmpdir(), `netscoop-ssrf-${Date.now()}.part`),
        fetchImpl: mockFetch,
        lookup: PUBLIC_LOOKUP,
      }),
    ).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
  });

  it('HLS downloader rejects private segment / key / EXT-X-MAP URLs', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'netscoop-ssrf-hls-'));
    try {
      const makePlaylist = (extra: string): string =>
        `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n${extra}#EXTINF:4.0,\nhttp://10.0.0.9/seg0.ts\n#EXT-X-ENDLIST\n`;
      const makeFetch = (text: string): typeof fetch =>
        (async (input: RequestInfo | URL) => {
          const u = String(input);
          if (u.includes('playlist.m3u8')) {
            return new Response(text, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
          }
          return new Response(new Uint8Array(4), { status: 200, headers: { 'content-type': 'video/mp2t' } });
        }) as unknown as typeof fetch;
      const cases = [
        '',
        '#EXT-X-KEY:METHOD=AES-128,URI="http://10.0.0.9/key.bin"\n',
        '#EXT-X-MAP:URI="http://10.0.0.9/init.mp4"\n',
      ];
      for (const extra of cases) {
        await expect(
          downloadHls({
            url: 'https://cdn.example.com/playlist.m3u8',
            workDir,
            fetchImpl: makeFetch(makePlaylist(extra)),
            retries: 0,
            lookup: PUBLIC_LOOKUP,
          }),
        ).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

describe('SSRF: HTML-discovered media URLs', () => {
  const analyzePage = async (html: string) => {
    const mockFetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('page.php')) {
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } });
    }) as unknown as typeof fetch;
    return analyzeUrl({
      url: 'http://127.0.0.1:9/page.php',
      preset: 'max',
      embedBrowserFallback: false,
      deps: {
        ytdlpPath: join(tmpdir(), 'netscoop-no-such-ytdlp.exe'),
        fetchImpl: mockFetch,
        allowLoopback: true,
        lookup: PUBLIC_LOOKUP,
      },
    });
  };

  it('drops private media URLs found in HTML but keeps plaintext public media', async () => {
    const html = `<!doctype html><html><head><title>Mixed Page</title></head><body>
      <video src="http://10.0.0.5/private.mp4"></video>
      <source src="https://cdn.example.com/ok.mp4" type="video/mp4">
    </body></html>`;
    const result = await analyzePage(html);
    const urls = result.candidates.flatMap((c) => c.variants.map((v) => v.url ?? ''));
    expect(urls).toContain('https://cdn.example.com/ok.mp4');
    expect(urls.some((u) => u.includes('10.0.0.5'))).toBe(false);
    expect(result.note).toContain('已忽略');
    expect(result.candidates.length).toBeGreaterThan(0);
  });

  it('returns no candidates when HTML only exposes private media URLs', async () => {
    // Only non-loopback private addresses: loopback is allowed solely for offline e2e fixtures
    // (allowLoopback), so a private LAN address must still be rejected in that mode.
    const html = `<!doctype html><html><head><title>Private Only</title></head><body>
      <video src="http://10.0.0.5/secret.mp4"></video>
      <source src="http://192.168.1.10/lan.mp4" type="video/mp4">
    </body></html>`;
    const result = await analyzePage(html);
    expect(result.candidates).toEqual([]);
    expect(result.error).toBeDefined();
    expect(result.note).toContain('已忽略');
  });

  it('rejects private URLs returned by the embedded browser capture', async () => {
    const mockFetch = (async () =>
      new Response('<html><body>nothing</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    const result = await analyzeUrl({
      url: 'http://127.0.0.1:9/empty.php',
      preset: 'max',
      embedBrowserFallback: true,
      deps: {
        ytdlpPath: join(tmpdir(), 'netscoop-no-such-ytdlp.exe'),
        fetchImpl: mockFetch,
        allowLoopback: true,
        lookup: PUBLIC_LOOKUP,
        browserCapture: async () => ({
          found: true,
          loginRequired: false,
          captcha: false,
          media: [
            { url: 'http://10.0.0.7/captured.mp4', kind: 'direct', source: 'webRequest' },
            { url: 'https://cdn.example.com/captured.mp4', kind: 'direct', source: 'webRequest' },
          ],
          drmSignals: [],
          finalUrl: 'http://127.0.0.1:9/empty.php',
        }),
      },
    });
    const urls = result.candidates.flatMap((c) => c.variants.map((v) => v.url ?? ''));
    expect(urls).toContain('https://cdn.example.com/captured.mp4');
    expect(urls.some((u) => u.includes('10.0.0.7'))).toBe(false);
    expect(result.note).toContain('已忽略');
  });
});
