import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_NAMING_TEMPLATE,
  FileNameAllocator,
  MAX_BASE_NAME_LENGTH,
  buildBaseName,
  buildFileName,
  cleanExtension,
  resolutionLabel,
  sanitizeFileComponent,
} from '../src/core/naming';

describe('naming', () => {
  it('uses the default template {title}_{resolution}.{ext}', () => {
    expect(DEFAULT_NAMING_TEMPLATE).toBe('{title}_{resolution}');
    expect(
      buildFileName(DEFAULT_NAMING_TEMPLATE, {
        title: '我的视频',
        site: 'example.com',
        id: 'abc12345',
        height: 1080,
        audioOnly: false,
        ext: 'mp4',
      }),
    ).toBe('我的视频_1080p.mp4');
  });

  it('supports all documented tokens', () => {
    const base = buildBaseName('{site}-{id}-{height}-{date}-{title}', {
      title: 'T',
      site: 'youtube.com',
      id: 'xyz',
      height: 720,
      audioOnly: false,
      ext: 'mp4',
      date: new Date(2026, 0, 2),
    });
    expect(base).toBe('youtube.com-xyz-720-20260102-T');
  });

  it('uses audio label for audio-only files and generic video when unknown', () => {
    expect(resolutionLabel({ audioOnly: true })).toBe('audio');
    expect(resolutionLabel({ audioOnly: false })).toBe('video');
    expect(buildFileName(DEFAULT_NAMING_TEMPLATE, { title: 'Song', height: 0, audioOnly: true, ext: 'm4a' })).toBe('Song_audio.m4a');
  });

  it('sanitizes Windows-invalid characters, trailing dots/spaces and reserved names', () => {
    expect(sanitizeFileComponent('a<b>c:d"e/f\\g|h?i*j')).not.toMatch(/[<>:"/\\|?*]/);
    expect(sanitizeFileComponent('name...   ')).toBe('name');
    expect(sanitizeFileComponent('CON')).toBe('_CON');
    expect(sanitizeFileComponent('   ')).toBe('video');
    expect(sanitizeFileComponent('x'.repeat(200)).length).toBeLessThanOrEqual(MAX_BASE_NAME_LENGTH);
  });

  it('cleans extensions', () => {
    expect(cleanExtension('MP4')).toBe('mp4');
    expect(cleanExtension('.m4a')).toBe('m4a');
    expect(cleanExtension('')).toBe('bin');
    expect(cleanExtension('../evil')).not.toContain('/');
  });

  it('allocates -2/-3 names on collision and never overwrites', () => {
    const existing = new Set<string>();
    const exists = (p: string) => existing.has(p.toLowerCase());
    const alloc = new FileNameAllocator(exists);
    const dir = 'C:\\out';
    const first = alloc.allocate(dir, 'video_1080p', 'mp4');
    expect(first).toBe(join(dir, 'video_1080p.mp4'));
    existing.add(first.toLowerCase());
    const second = alloc.allocate(dir, 'video_1080p', 'mp4');
    expect(second).toBe(join(dir, 'video_1080p-2.mp4'));
    existing.add(second.toLowerCase());
    const third = alloc.allocate(dir, 'video_1080p', 'mp4');
    expect(third).toBe(join(dir, 'video_1080p-3.mp4'));
    alloc.release(third);
    expect(alloc.isReserved(third)).toBe(false);
    expect(existsSync(join(dir, 'nope'))).toBe(false);
  });
});
