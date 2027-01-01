import { describe, expect, it } from 'vitest';
import {
  MAX_BATCH_URLS,
  assertPublicHttpUrl,
  classifyUrl,
  extractUrls,
  isPrivateIp,
  normalizeUrl,
  resolveHttpUrl,
  siteFromUrl,
} from '../src/core/url';

describe('extractUrls', () => {
  it('ignores text without URLs', () => {
    expect(extractUrls('hello world, just some prose').entries).toEqual([]);
    expect(extractUrls('').entries).toEqual([]);
  });

  it('extracts multiple URLs from mixed text and dedupes by normalized form', () => {
    const text = [
      '看这个 https://Example.com/watch?v=abc&utm_source=x 和',
      'https://example.com/watch?v=abc#t=10',
      '还有 https://example.com/watch?v=abc',
      '以及 http://other.test/video.mp4，完。',
    ].join('\n');
    const result = extractUrls(text);
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0].normalized).toBe('https://example.com/watch?v=abc');
    expect(result.entries[1].normalized).toBe('http://other.test/video.mp4');
    expect(result.truncated).toBe(0);
  });

  it('preserves meaningful query parameters and ordering', () => {
    expect(normalizeUrl('https://example.com/watch?b=2&utm_medium=z&a=1#frag')).toBe(
      'https://example.com/watch?a=1&b=2',
    );
    expect(normalizeUrl('https://example.com/path/?utm_source=a&si=b')).toBe('https://example.com/path');
  });

  it('accepts bare www links', () => {
    const r = extractUrls('www.example.com/video?id=7');
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0].url).toBe('https://www.example.com/video?id=7');
  });

  it('caps the batch at 20 URLs and reports truncation', () => {
    const urls = Array.from({ length: 25 }, (_, i) => `https://example.com/v/${i}`);
    const result = extractUrls(urls.join(' '));
    expect(MAX_BATCH_URLS).toBe(20);
    expect(result.entries).toHaveLength(20);
    expect(result.truncated).toBe(5);
  });

  it('honours a custom lower maxUrls', () => {
    const result = extractUrls('https://a.test/1 https://a.test/2 https://a.test/3', 2);
    expect(result.entries).toHaveLength(2);
    expect(result.truncated).toBe(1);
  });
});

describe('normalizeUrl / siteFromUrl / classifyUrl', () => {
  it('normalizes host casing, default ports, trailing slash and fragments', () => {
    expect(normalizeUrl('HTTPS://EXAMPLE.COM:443/a/?x=1#frag')).toBe('https://example.com/a?x=1');
  });

  it('derives site labels', () => {
    expect(siteFromUrl('https://www.youtube.com/watch?v=1')).toBe('youtube.com');
    expect(siteFromUrl('https://m.bilibili.com/video/BV1')).toBe('bilibili.com');
    expect(siteFromUrl('https://example.co.uk/x')).toBe('example.co.uk');
  });

  it('classifies direct, HLS and DASH URLs', () => {
    expect(classifyUrl('https://cdn.test/movie.mp4')).toEqual({ type: 'direct', kind: 'video', ext: 'mp4' });
    expect(classifyUrl('https://cdn.test/song.m4a')).toEqual({ type: 'direct', kind: 'audio', ext: 'm4a' });
    expect(classifyUrl('https://cdn.test/master.m3u8?token=x').type).toBe('hls');
    expect(classifyUrl('https://cdn.test/manifest.mpd').type).toBe('dash');
    expect(classifyUrl('https://example.com/watch?v=1').type).toBeNull();
  });
});

describe('assertPublicHttpUrl (SSRF guard)', () => {
  it('rejects non-http schemes and credentials', async () => {
    await expect(assertPublicHttpUrl('file:///C:/Windows/win.ini')).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
    await expect(assertPublicHttpUrl('ftp://example.com/x')).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
    await expect(assertPublicHttpUrl('https://user:pass@example.com/')).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
  });

  it('rejects loopback/private/link-local hostnames and IP literals', async () => {
    for (const url of [
      'http://localhost/x',
      'http://127.0.0.1/x',
      'http://10.0.0.1/x',
      'http://192.168.1.1/x',
      'http://172.16.0.1/x',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/x',
      'http://metadata.google.internal/x',
      'http://printer.local/x',
    ]) {
      await expect(assertPublicHttpUrl(url), url).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
    }
  });

  it('rejects hostnames resolving to private addresses', async () => {
    await expect(
      assertPublicHttpUrl('https://rebind.example/x', { lookup: async () => ['127.0.0.1'] }),
    ).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
  });

  it('accepts public hosts and loopback only when explicitly allowed', async () => {
    const ok = await assertPublicHttpUrl('https://example.com/v', { lookup: async () => ['93.184.216.34'] });
    expect(ok.hostname).toBe('example.com');
    await expect(assertPublicHttpUrl('http://127.0.0.1:8080/v')).rejects.toMatchObject({ code: 'E_URL_BLOCKED' });
    const loop = await assertPublicHttpUrl('http://127.0.0.1:8080/v', { allowLoopback: true });
    expect(loop.port).toBe('8080');
  });

  it('flags private IP ranges', () => {
    expect(isPrivateIp('127.0.0.1')).toBe(true);
    expect(isPrivateIp('10.1.2.3')).toBe(true);
    expect(isPrivateIp('172.20.0.1')).toBe(true);
    expect(isPrivateIp('192.168.0.1')).toBe(true);
    expect(isPrivateIp('169.254.1.1')).toBe(true);
    expect(isPrivateIp('100.64.0.1')).toBe(true);
    expect(isPrivateIp('::1')).toBe(true);
    expect(isPrivateIp('fd00::1')).toBe(true);
    expect(isPrivateIp('fe80::1')).toBe(true);
    expect(isPrivateIp('93.184.216.34')).toBe(false);
    expect(isPrivateIp('8.8.8.8')).toBe(false);
  });
});

describe('resolveHttpUrl', () => {
  it('resolves relative URLs and rejects dangerous schemes', () => {
    expect(resolveHttpUrl('https://example.com/watch/1', '/media/a.mp4')).toBe('https://example.com/media/a.mp4');
    expect(resolveHttpUrl('https://example.com/watch/1', 'data:video/mp4;base64,AAAA')).toBeNull();
    expect(resolveHttpUrl('https://example.com/watch/1', 'javascript:alert(1)')).toBeNull();
    expect(resolveHttpUrl('https://example.com/watch/1', 'blob:https://example.com/x')).toBeNull();
  });
});
