import { describe, expect, it } from 'vitest';
import { redactLogLine, redactSecrets, redactUrl } from '../src/core/redact';

describe('log redaction', () => {
  it('strips query strings, fragments and credentials from URLs', () => {
    expect(redactUrl('https://user:pass@example.com/video.mp4?token=secret&sig=abc#frag')).toBe(
      'https://example.com/video.mp4',
    );
    expect(redactUrl('not a url')).toBe('not a url');
  });

  it('masks cookies, bearers, tokens and signed URL queries in log lines', () => {
    const line =
      'GET https://cdn.example.com/a.m3u8?token=signed123&sig=zzz Cookie: sid=abc; auth=def Authorization: Bearer eyJhbGciOi.x.y';
    const { text, redacted } = redactLogLine(line);
    expect(redacted).toBe(true);
    expect(text).not.toContain('signed123');
    expect(text).not.toContain('zzz');
    expect(text).not.toContain('sid=abc');
    expect(text).not.toContain('eyJhbGciOi');
    expect(text).toContain('[REDACTED]');
    expect(text).toContain('https://cdn.example.com/a.m3u8');
  });

  it('masks key-value secrets', () => {
    const out = redactSecrets('password=hunter2 api_key=abc123 cookie="session=xyz"');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('session=xyz');
    expect(out).toContain('[REDACTED]');
  });

  it('leaves harmless content unchanged', () => {
    const { text, redacted } = redactLogLine('下载完成：https://example.com/v → file.mp4');
    expect(redacted).toBe(false);
    expect(text).toContain('下载完成');
  });
});
