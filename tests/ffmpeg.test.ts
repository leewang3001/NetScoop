import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRemuxArgs, probeMedia, verifyMediaOrThrow } from '../src/core/ffmpeg';
import type { runProcess } from '../src/core/process';

function fakeRun(stdout: string, code = 0, stderr = ''): typeof runProcess {
  return (async () => ({ code, stdout, stderr, canceled: false, timedOut: false })) as unknown as typeof runProcess;
}

describe('ffmpeg args are CPU-only stream copy', () => {
  it('uses -c copy, +faststart and never encoder/GPU/transcode flags', () => {
    const args = buildRemuxArgs(['C:\\tmp\\video.mp4'], 'C:\\tmp\\out.mp4');
    const joined = args.join(' ');
    expect(args).toContain('-c');
    expect(args[args.indexOf('-c') + 1]).toBe('copy');
    expect(joined).toContain('-movflags +faststart');
    expect(joined).not.toMatch(/libx264|libx265|nvenc|qsv|vaapi|amf|videotoolbox|-c:v\s+\w+|-c:a\s+\w+|-vf\b|-af\b|-crf\b|-preset\b|h264_nvenc|hevc_nvenc/i);
    expect(args.filter((a) => a === '-i')).toHaveLength(1);
    expect(args[args.length - 1]).toBe('C:\\tmp\\out.mp4');
  });

  it('merges video-only + audio-only inputs with stream copy and optional AAC bitstream filter', () => {
    const args = buildRemuxArgs(['v.mp4', 'a.m4a'], 'out.mp4', { tsSource: true });
    expect(args.filter((a) => a === '-i')).toHaveLength(2);
    expect(args).toContain('0:v:0?');
    expect(args).toContain('1:a:0?');
    expect(args.join(' ')).toContain('-bsf:a aac_adtstoasc');
    expect(args.join(' ')).toContain('-c copy');
  });
});

describe('ffprobe verification', () => {
  it('accepts a valid probed media file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'netscoop-ffmpeg-'));
    const file = join(dir, 'sample.mp4');
    await writeFile(file, Buffer.alloc(2048, 1));
    const stat = (await import('node:fs')).statSync(file);
    const json = {
      format: { duration: '12.5', size: String(stat.size), format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
      streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
        { codec_type: 'audio', codec_name: 'aac', channels: 2 },
      ],
    };
    const result = await probeMedia(file, { ffprobePath: 'ffprobe', run: fakeRun(JSON.stringify(json)) });
    expect(result.ok).toBe(true);
    expect(result.durationSec).toBeCloseTo(12.5);
    expect(result.hasVideo).toBe(true);
    expect(result.hasAudio).toBe(true);
    expect(result.streams).toHaveLength(2);
    await expect(verifyMediaOrThrow(file, { ffprobePath: 'ffprobe', run: fakeRun(JSON.stringify(json)) })).resolves.toMatchObject({
      ok: true,
    });
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects audio/video-less, zero-duration or size-mismatched outputs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'netscoop-ffmpeg-'));
    const file = join(dir, 'bad.mp4');
    await writeFile(file, Buffer.alloc(2048, 1));
    const noStreams = await probeMedia(file, {
      ffprobePath: 'ffprobe',
      run: fakeRun(JSON.stringify({ format: { duration: '10', size: '2048' }, streams: [{ codec_type: 'data' }] })),
    });
    expect(noStreams.ok).toBe(false);
    expect(noStreams.reason).toContain('音频/视频轨');
    const zeroDur = await probeMedia(file, {
      ffprobePath: 'ffprobe',
      run: fakeRun(JSON.stringify({ format: { duration: '0', size: '2048' }, streams: [{ codec_type: 'video' }] })),
    });
    expect(zeroDur.ok).toBe(false);
    const mismatch = await probeMedia(file, {
      ffprobePath: 'ffprobe',
      run: fakeRun(JSON.stringify({ format: { duration: '10', size: '999999' }, streams: [{ codec_type: 'video' }] })),
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toContain('不一致');
    await expect(
      verifyMediaOrThrow(file, { ffprobePath: 'ffprobe', run: fakeRun('', 1, 'Invalid data found') }),
    ).rejects.toMatchObject({ code: 'E_VERIFY_FAILED' });
    await rm(dir, { recursive: true, force: true });
  });

  it('treats ffprobe nonzero exit and malformed JSON as verification failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'netscoop-ffmpeg-'));
    const file = join(dir, 'x.mp4');
    await writeFile(file, 'abc');
    const bad = await probeMedia(file, { ffprobePath: 'ffprobe', run: fakeRun('not json') });
    expect(bad.ok).toBe(false);
    const failed = await probeMedia(file, { ffprobePath: 'ffprobe', run: fakeRun('', 1, 'Invalid data found when processing input') });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toContain('ffprobe');
    await rm(dir, { recursive: true, force: true });
  });
});
