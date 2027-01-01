// ffmpeg remux/merge (CPU-only stream copy — `-c copy`, never transcode or use GPU
// encoders) and ffprobe validation.
import { promises as fs } from 'node:fs';
import { AppError, toAppError } from './errors';
import { runProcess } from './process';

export interface RemuxOptions {
  inputs: string[];
  outputPath: string;
  ffmpegPath: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Add aac_adtstoasc when the source is MPEG-TS (HLS) so AAC lands correctly in MP4. */
  tsSource?: boolean;
  /** Test-only hook. */
  run?: typeof runProcess;
}

export interface RemuxResult {
  outputPath: string;
  log: string;
}

/**
 * Build ffmpeg arguments for stream-copy remuxing/merging to MP4 with faststart.
 * Pure function so unit tests can assert there are no encoder/GPU/transcode flags.
 */
export function buildRemuxArgs(inputs: string[], outputPath: string, options: { tsSource?: boolean } = {}): string[] {
  const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error'];
  for (const input of inputs) args.push('-i', input);
  if (inputs.length >= 2) {
    // First input: video track; second input: audio track (yt-dlp video-only + audio-only).
    args.push('-map', '0:v:0?', '-map', '1:a:0?');
  } else {
    args.push('-map', '0:v:0?', '-map', '0:a:0?');
  }
  args.push('-c', 'copy');
  args.push('-map_metadata', '0');
  if (options.tsSource) args.push('-bsf:a', 'aac_adtstoasc');
  args.push('-movflags', '+faststart', '-f', 'mp4', outputPath);
  return args;
}

/**
 * Remux (single input) or merge (video + audio inputs) into an MP4 using stream copy only.
 * Throws E_FFMPEG_FAILED with the tail of ffmpeg stderr on failure; E_CANCELED on abort.
 */
export async function remuxToMp4(options: RemuxOptions): Promise<RemuxResult> {
  if (options.inputs.length === 0) throw new AppError('E_FFMPEG_FAILED', '没有可合成的输入文件');
  const args = buildRemuxArgs(options.inputs, options.outputPath, { tsSource: options.tsSource });
  const run = options.run ?? runProcess;
  let result;
  try {
    result = await run(options.ffmpegPath, args, {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 15 * 60_000,
    });
  } catch (err) {
    throw new AppError('E_FFMPEG_FAILED', `无法启动 ffmpeg：${err instanceof Error ? err.message : String(err)}`);
  }
  if (result.canceled) throw new AppError('E_CANCELED', '任务已取消');
  if (result.timedOut) throw new AppError('E_FFMPEG_FAILED', 'ffmpeg 合成超时（15 分钟）');
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-8).join('\n');
    throw new AppError('E_FFMPEG_FAILED', `ffmpeg 合成失败（退出码 ${result.code}）：${tail || '无错误输出'}`);
  }
  try {
    const stat = await fs.stat(options.outputPath);
    if (stat.size === 0) throw new Error('empty output');
  } catch {
    throw new AppError('E_FFMPEG_FAILED', 'ffmpeg 返回成功但没有生成输出文件');
  }
  return { outputPath: options.outputPath, log: (result.stderr || '').slice(-2000) };
}

export interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  channels?: number;
}

export interface ProbeResult {
  ok: boolean;
  reason?: string;
  durationSec: number;
  sizeBytes: number;
  hasVideo: boolean;
  hasAudio: boolean;
  streams: ProbeStream[];
  formatName?: string;
}

export interface ProbeOptions {
  ffprobePath: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  run?: typeof runProcess;
}

/**
 * Verify a produced media file with ffprobe: at least one valid audio/video stream,
 * duration > 0 and on-disk size matching the container (when reported).
 */
export async function probeMedia(filePath: string, options: ProbeOptions): Promise<ProbeResult> {
  const run = options.run ?? runProcess;
  let result;
  try {
    result = await run(options.ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath], {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 60_000,
    });
  } catch (err) {
    return { ok: false, reason: `无法启动 ffprobe：${err instanceof Error ? err.message : String(err)}`, durationSec: 0, sizeBytes: 0, hasVideo: false, hasAudio: false, streams: [] };
  }
  if (result.canceled) throw new AppError('E_CANCELED', '任务已取消');
  if (result.timedOut) return { ok: false, reason: 'ffprobe 校验超时', durationSec: 0, sizeBytes: 0, hasVideo: false, hasAudio: false, streams: [] };
  if (result.code !== 0) {
    const tail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-4).join(' ');
    return { ok: false, reason: `ffprobe 无法读取文件：${tail || `退出码 ${result.code}`}`, durationSec: 0, sizeBytes: 0, hasVideo: false, hasAudio: false, streams: [] };
  }
  let parsed: { format?: { duration?: string; size?: string; format_name?: string }; streams?: ProbeStream[] };
  try {
    parsed = JSON.parse(result.stdout) as typeof parsed;
  } catch {
    return { ok: false, reason: 'ffprobe 输出不是有效 JSON', durationSec: 0, sizeBytes: 0, hasVideo: false, hasAudio: false, streams: [] };
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const mediaStreams = streams.filter((s) => s.codec_type === 'video' || s.codec_type === 'audio');
  const hasVideo = streams.some((s) => s.codec_type === 'video');
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const formatDuration = Number(parsed.format?.duration);
  const streamDuration = Math.max(0, ...streams.map((s) => Number(s.duration) || 0));
  const durationSec = Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : streamDuration;
  let sizeBytes = 0;
  try {
    sizeBytes = (await fs.stat(filePath)).size;
  } catch {
    sizeBytes = 0;
  }
  const formatSize = parsed.format?.size !== undefined ? Number(parsed.format.size) : undefined;
  let reason: string | undefined;
  if (mediaStreams.length === 0) reason = '输出文件没有有效的音频/视频轨';
  else if (!(durationSec > 0.05)) reason = `输出文件时长无效（${durationSec}）`;
  else if (sizeBytes <= 0) reason = '输出文件为空';
  else if (formatSize !== undefined && Number.isFinite(formatSize) && Math.abs(formatSize - sizeBytes) > Math.max(1024, sizeBytes * 0.01)) {
    reason = `容器报告的大小（${formatSize}）与磁盘大小（${sizeBytes}）不一致`;
  }
  return {
    ok: !reason,
    reason,
    durationSec,
    sizeBytes,
    hasVideo,
    hasAudio,
    streams: mediaStreams,
    formatName: parsed.format?.format_name,
  };
}

/** Throws E_VERIFY_FAILED when the probe result is not valid. */
export async function verifyMediaOrThrow(filePath: string, options: ProbeOptions): Promise<ProbeResult> {
  const probe = await probeMedia(filePath, options);
  if (!probe.ok) {
    throw new AppError('E_VERIFY_FAILED', `ffprobe 校验未通过：${probe.reason ?? '未知原因'}`);
  }
  return probe;
}

export { toAppError };
