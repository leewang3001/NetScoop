// Built-in HLS VOD fallback downloader: master/media playlist parsing, per-segment
// concurrency, AES-128 decryption, retries and TS/fMP4 concatenation for ffmpeg -c copy.
import { createDecipheriv } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { AppError, RetryableError, toAppError } from './errors';
import {
  parseHls,
  parseHlsMediaPlaylist,
  type HlsAudioRendition,
  type HlsMasterVariant,
  type HlsMediaPlaylist,
} from './manifest';
import type { RateLimiter } from './download';
import { ConcurrencyLimiter } from './queue';
import { withRetry } from './retry';
import { safeFetch, type UrlPolicyOptions } from './url';
import type { QualityPreset, Variant } from './types';

export interface HlsFetchOptions {
  headers?: Record<string, string>;
  referer?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  retries?: number;
  timeoutMs?: number;
  /** Diagnostics/tests only (offline loopback fixtures). Never exposed in user settings. */
  allowLoopback?: boolean;
  /** Injectable DNS lookup for tests. */
  lookup?: UrlPolicyOptions['lookup'];
}

export interface HlsInspectResult {
  isMaster: boolean;
  live: boolean;
  drmSignals: string[];
  variants: Variant[];
  durationSec?: number;
  /** Verification caveat (e.g. which variants were actually checked / fallback used). */
  note?: string;
}

function buildHeaders(opts: HlsFetchOptions): Record<string, string> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.referer && !headers.Referer) headers.Referer = opts.referer;
  return headers;
}

const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 300 * 1024 * 1024;

function statusError(status: number, statusText: string): AppError {
  const suffix = statusText ? ` ${statusText}` : '';
  if (status === 404 || status === 410) return new AppError('E_NOT_FOUND', `资源不存在（HTTP ${status}${suffix}）`, { status });
  if (status === 401 || status === 403) {
    return new AppError(status === 401 ? 'E_LOGIN_REQUIRED' : 'E_AUTH_EXPIRED', `访问被拒绝（HTTP ${status}${suffix}）：可能需要登录或无权限`, { status });
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return new RetryableError(`服务暂时不可用（HTTP ${status}${suffix}）`, 'E_NETWORK', { status });
  }
  if (status === 451) return new AppError('E_GEO_BLOCKED', '内容因地区/法律限制不可用（HTTP 451）', { status });
  return new AppError('E_NETWORK', `请求失败（HTTP ${status}${suffix}）`, { status });
}

async function fetchBufferOnce(url: string, opts: HlsFetchOptions, maxBytes: number, label: string): Promise<Buffer> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = (): void => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      throw new AppError('E_CANCELED', '任务已取消');
    }
    opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    let res: Response;
    try {
      // Manual redirects: each hop is re-validated as a public http(s) URL (SSRF guard).
      const fetched = await safeFetch(
        fetchImpl,
        url,
        { method: 'GET', headers: buildHeaders(opts), signal: controller.signal },
        { allowLoopback: opts.allowLoopback, lookup: opts.lookup, maxRedirects: 5 },
      );
      res = fetched.response;
    } catch (err) {
      // URL policy rejections and cancellation must surface as-is (never retried).
      if (err instanceof AppError) throw err;
      if (opts.signal?.aborted) throw new AppError('E_CANCELED', '任务已取消');
      if (controller.signal.aborted) throw new RetryableError(`${label}超时`, 'E_TIMEOUT');
      throw new RetryableError(`${label}网络请求失败：${err instanceof Error ? err.message : String(err)}`, 'E_NETWORK');
    }
    if (!res.ok) throw statusError(res.status, res.statusText);
    const lenHeader = res.headers.get('content-length');
    if (lenHeader && Number(lenHeader) > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new AppError('E_UNSUPPORTED', `${label}过大（${lenHeader} 字节），已拒绝`);
    }
    if (!res.body) return Buffer.alloc(0);
    const reader = (res.body as unknown as WebReadableStream<Uint8Array>).getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new AppError('E_UNSUPPORTED', `${label}过大（超过 ${maxBytes} 字节），已拒绝`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (err) {
      if (opts.signal?.aborted) throw new AppError('E_CANCELED', '任务已取消');
      if (err instanceof AppError) throw err;
      if (controller.signal.aborted) throw new RetryableError(`${label}读取超时`, 'E_TIMEOUT');
      throw new RetryableError(`${label}连接中断：${err instanceof Error ? err.message : String(err)}`, 'E_NETWORK');
    }
    const buf = Buffer.concat(chunks, total);
    if (lenHeader && Number.isFinite(Number(lenHeader)) && buf.byteLength < Number(lenHeader)) {
      throw new RetryableError(`${label}传输不完整（${buf.byteLength}/${lenHeader}）`, 'E_NETWORK');
    }
    return buf;
  } catch (err) {
    if (opts.signal?.aborted) throw new AppError('E_CANCELED', '任务已取消');
    throw toAppError(err);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

async function fetchBufferWithRetry(url: string, opts: HlsFetchOptions, maxBytes: number, label: string): Promise<Buffer> {
  return withRetry(() => fetchBufferOnce(url, opts, maxBytes, label), {
    retries: opts.retries ?? 3,
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    shouldRetry: (err) => err instanceof AppError && err.retryable && err.code !== 'E_CANCELED',
  });
}

async function fetchText(url: string, opts: HlsFetchOptions, label: string): Promise<string> {
  const buf = await fetchBufferWithRetry(url, opts, MAX_PLAYLIST_BYTES, label);
  return buf.toString('utf8');
}

function sortVariantsByPreference(variants: HlsMasterVariant[], preset?: QualityPreset): HlsMasterVariant[] {
  const cap = preset === '1080p' ? 1080 : preset === '720p' ? 720 : undefined;
  const byQuality = (a: HlsMasterVariant, b: HlsMasterVariant): number =>
    (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  if (cap) {
    const under = variants.filter((v) => (v.height ?? 0) > 0 && (v.height ?? 0) <= cap).sort(byQuality);
    const above = variants.filter((v) => !((v.height ?? 0) > 0 && (v.height ?? 0) <= cap)).sort(byQuality);
    return [...under, ...above];
  }
  return [...variants].sort(byQuality);
}

function pickMasterVariant(variants: HlsMasterVariant[], preset?: QualityPreset): HlsMasterVariant | null {
  return sortVariantsByPreference(variants, preset)[0] ?? null;
}

/**
 * Find the separate audio rendition for a master variant's AUDIO group. Prefers the
 * DEFAULT=YES rendition, then the first one that has a URI. Returns null when audio is
 * muxed in the variant (no AUDIO group or no matching rendition).
 */
function findAudioRendition(renditions: HlsAudioRendition[] | undefined, group: string | undefined): HlsAudioRendition | null {
  if (!renditions || !renditions.length) return null;
  const matching = group ? renditions.filter((r) => r.group === group) : [];
  if (!matching.length) return null;
  const preferred = matching.find((r) => r.default && r.uri) ?? matching.find((r) => r.uri) ?? null;
  return preferred;
}

function isFmp4Playlist(media: HlsMediaPlaylist, baseUrl: string): boolean {
  if (media.mapUrl) return true;
  const first = media.segments[0]?.url ?? '';
  if (/\.(m4s|mp4|m4v)(?:$|[?#])/i.test(first)) return true;
  try {
    const ext = (new URL(baseUrl).pathname.split('.').pop() ?? '').toLowerCase();
    return ext === 'mp4' || ext === 'm4s';
  } catch {
    return false;
  }
}

function variantFromMaster(
  v: HlsMasterVariant,
  index: number,
  drm: boolean,
  drmSignals: string[],
  audio?: { uri?: string; group?: string } | null,
): Variant {
  let vcodec: string | undefined;
  let acodec: string | undefined;
  if (v.codecs) {
    const codecs = v.codecs.split(',').map((c) => c.trim());
    const videoCodec = codecs.find((c) => /^(avc|hvc|hev|vp0?9|av01|mp4v)/i.test(c));
    const audioCodec = codecs.find((c) => /^(mp4a|ac-3|ec-3|opus|flac|mp3)/i.test(c));
    vcodec = videoCodec;
    acodec = audioCodec;
  }
  return {
    id: `hls-master-${index + 1}`,
    url: v.url,
    kind: 'video',
    ext: 'mp4',
    container: 'mp4',
    width: v.width,
    height: v.height,
    vcodec,
    acodec,
    tbrKbps: v.bandwidth ? Math.round(v.bandwidth / 1000) : undefined,
    protocol: 'hls',
    audioOnly: false,
    audioUrl: audio?.uri,
    audioGroup: audio?.uri ? audio.group ?? v.audio : undefined,
    note: audio?.uri ? '独立音轨（EXT-X-MEDIA）将在下载时合并' : undefined,
    drm,
    drmSignals: drm ? drmSignals : undefined,
  };
}

/**
 * Inspect an HLS URL for analysis: returns candidate variants (no segment download) and
 * rejects DRM/live at the candidate level. A master playlist is expanded into its variants.
 */
export async function inspectHls(url: string, opts: HlsFetchOptions & { preset?: QualityPreset } = {}): Promise<HlsInspectResult> {
  const text = await fetchText(url, opts, 'HLS 清单');
  const parsed = parseHls(text, url);
  if (parsed.isMaster && parsed.variants && parsed.variants.length > 0) {
    const masterDrm = parsed.drmSignals;
    const ordered = sortVariantsByPreference(parsed.variants, opts.preset);
    const drmSignals = new Set<string>(masterDrm);
    const notes: string[] = [];
    let live = false;
    let durationSec: number | undefined;
    let verified: HlsMasterVariant | null = null;
    let lastError: unknown = null;
    for (const candidate of ordered) {
      try {
        const mediaText = await fetchText(candidate.url, opts, 'HLS 媒体清单');
        const media = parseHlsMediaPlaylist(mediaText, candidate.url, masterDrm);
        live = media.live;
        durationSec = media.durationSec;
        for (const s of media.drmSignals) drmSignals.add(s);
        verified = candidate;
        break;
      } catch (err) {
        if (opts.signal?.aborted || (err instanceof AppError && err.code === 'E_CANCELED')) throw err;
        lastError = err;
      }
    }
    if (!verified) {
      // 所有变体清单都取不到：仍返回主清单信息，但明确标注未逐一核验（DRM 仅依据
      // 主清单 CODECS/SESSION-KEY 判定），并把错误提示交给上层。
      const signals = Array.from(drmSignals);
      const drm = signals.length > 0;
      const variants = ordered.map((v, i) =>
        variantFromMaster(v, i, drm, signals, findAudioRendition(parsed.audioRenditions, v.audio)),
      );
      const reason = lastError instanceof Error ? lastError.message : String(lastError ?? '未知错误');
      return {
        isMaster: true,
        live: false,
        drmSignals: signals,
        variants,
        note: `无法获取任何变体的媒体清单（${reason}）；仅依据主清单 CODECS/SESSION-KEY 判定，变体未逐一核验`,
      };
    }
    if (verified !== ordered[0]) {
      const label = verified.height ? `${verified.height}p` : verified.url;
      notes.push(`首选清晰度清单获取失败，已回退到 ${label} 变体`);
    }
    if (ordered.length > 1) notes.push(`仅核验主清单与选中变体（${ordered.length} 个变体中未逐一核验其余 ${ordered.length - 1} 个）`);
    const drm = drmSignals.size > 0;
    const signals = Array.from(drmSignals);
    // Keep the manifest's original variant order; the verified-variant caveat is in `note`.
    const variants = parsed.variants.map((v, i) =>
      variantFromMaster(v, i, drm, signals, findAudioRendition(parsed.audioRenditions, v.audio)),
    );
    return { isMaster: true, live, drmSignals: signals, variants, durationSec, note: notes.length ? notes.join('；') : undefined };
  }
  const media = parsed.media;
  if (!media) {
    throw new AppError('E_NO_MEDIA', 'HLS 清单为空或格式无法识别');
  }
  const drm = media.drmSignals.length > 0;
  const variant: Variant = {
    id: 'hls-1',
    url,
    kind: 'video',
    ext: 'mp4',
    container: 'mp4',
    protocol: 'hls',
    live: media.live,
    drm,
    drmSignals: drm ? media.drmSignals : undefined,
  };
  return { isMaster: false, live: media.live, drmSignals: media.drmSignals, variants: [variant], durationSec: media.durationSec };
}

export interface HlsDownloadOptions extends HlsFetchOptions {
  /** Playlist URL (master or media). Usually a candidate variant URL. */
  url: string;
  workDir: string;
  onProgress?: (info: { receivedBytes: number; doneSegments: number; totalSegments: number }) => void;
  rateLimiter?: RateLimiter;
  segmentLimiter?: ConcurrencyLimiter;
  preset?: QualityPreset;
}

export interface HlsDownloadResult {
  /** Concatenated media file for the remux step. */
  outputPath: string;
  container: 'ts' | 'mp4';
  durationSec: number;
  segments: number;
  bytes: number;
  drmSignals: string[];
  /**
   * When the master playlist declares a separate audio rendition (EXT-X-MEDIA TYPE=AUDIO
   * with URI), the audio file is downloaded too and must be muxed with the video by
   * ffmpeg -c copy. Missing audio is never silently dropped: download errors abort.
   */
  audioOutputPath?: string;
  audioContainer?: 'ts' | 'mp4';
  audioSegments?: number;
}

function validateHlsKeys(media: HlsMediaPlaylist): void {
  for (const key of media.keys) {
    if ((key.method ?? '').toUpperCase() !== 'AES-128') {
      throw new AppError('E_UNSUPPORTED_DRM', `不支持的 HLS 加密方式（${key.method}）`);
    }
    if (!key.uri) throw new AppError('E_UNSUPPORTED_DRM', 'HLS 加密缺少密钥地址');
  }
}

function ivForSegment(keyIv: string | undefined, sequence: number): Buffer {
  if (keyIv) {
    const hex = keyIv.replace(/^0x/i, '');
    const padded = hex.padStart(32, '0').slice(-32);
    return Buffer.from(padded, 'hex');
  }
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(sequence >>> 0, 12);
  return iv;
}

function decryptAes128(data: Buffer, key: Buffer, iv: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/**
 * Download an HLS VOD stream to a single concatenated file in `workDir`. Rejects DRM
 * (SAMPLE-AES/SESSION-KEY), live playlists and unsupported key methods before downloading.
 */
export async function downloadHls(options: HlsDownloadOptions): Promise<HlsDownloadResult> {
  const throwIfAborted = (): void => {
    if (options.signal?.aborted) throw new AppError('E_CANCELED', '任务已取消');
  };
  throwIfAborted();
  const firstText = await fetchText(options.url, options, 'HLS 清单');
  const parsed = parseHls(firstText, options.url);
  let mediaPlaylist: HlsMediaPlaylist;
  let drmSignals: string[] = [];
  let mediaBase = options.url;
  let audioRendition: HlsAudioRendition | null = null;

  if (parsed.isMaster && parsed.variants && parsed.variants.length > 0) {
    if (parsed.drmSignals.length > 0) drmSignals = parsed.drmSignals;
    // Try the preferred variant first; if its media playlist cannot be fetched, fall back
    // to the other master variants in preference order.
    const ordered = sortVariantsByPreference(parsed.variants, options.preset);
    let chosen: HlsMasterVariant | null = null;
    let mediaText = '';
    let lastError: unknown = null;
    for (const candidate of ordered) {
      try {
        mediaText = await fetchText(candidate.url, options, 'HLS 媒体清单');
        chosen = candidate;
        break;
      } catch (err) {
        if (options.signal?.aborted || (err instanceof AppError && err.code === 'E_CANCELED')) throw err;
        lastError = err;
      }
    }
    if (!chosen) throw toAppError(lastError ?? new AppError('E_NO_MEDIA', 'HLS 主清单没有可用变体'));
    mediaBase = chosen.url;
    mediaPlaylist = parseHlsMediaPlaylist(mediaText, chosen.url, drmSignals);
    drmSignals = Array.from(new Set([...drmSignals, ...mediaPlaylist.drmSignals]));
    audioRendition = findAudioRendition(parsed.audioRenditions, chosen.audio);
  } else if (parsed.media) {
    mediaPlaylist = parsed.media;
    drmSignals = mediaPlaylist.drmSignals;
  } else {
    throw new AppError('E_NO_MEDIA', 'HLS 清单无法识别');
  }

  if (drmSignals.length > 0) {
    throw new AppError('E_UNSUPPORTED_DRM', `该 HLS 流受保护（${drmSignals.join(', ')}），网兜不会绕过 DRM`);
  }
  if (mediaPlaylist.live) {
    throw new AppError('E_UNSUPPORTED', '不支持直播 HLS 流（清单未结束），仅支持 VOD');
  }
  if (mediaPlaylist.segments.length === 0) {
    throw new AppError('E_NO_MEDIA', 'HLS 清单中没有分段');
  }
  validateHlsKeys(mediaPlaylist);

  // Separate audio rendition (EXT-X-MEDIA TYPE=AUDIO with URI): download it too; if it
  // cannot be fetched/decrypted/merged we fail loudly instead of producing a silent video.
  let audioPlaylist: HlsMediaPlaylist | null = null;
  let audioBase: string | null = null;
  if (audioRendition?.uri) {
    try {
      const audioText = await fetchText(audioRendition.uri, options, 'HLS 独立音轨清单');
      audioBase = audioRendition.uri;
      audioPlaylist = parseHlsMediaPlaylist(audioText, audioRendition.uri, drmSignals);
    } catch (err) {
      if (
        options.signal?.aborted ||
        (err instanceof AppError && (err.code === 'E_CANCELED' || err.code === 'E_URL_BLOCKED' || err.code === 'E_UNSUPPORTED_DRM'))
      ) {
        throw err;
      }
      throw new AppError(
        'E_NO_MEDIA',
        `HLS 独立音轨（EXT-X-MEDIA）清单获取失败：${err instanceof Error ? err.message : String(err)}；已中止，避免生成无音轨视频`,
      );
    }
    const audioDrm = Array.from(new Set([...drmSignals, ...audioPlaylist.drmSignals]));
    if (audioDrm.length > 0) {
      throw new AppError('E_UNSUPPORTED_DRM', `该 HLS 流的独立音轨受保护（${audioDrm.join(', ')}），网兜不会绕过 DRM`);
    }
    if (audioPlaylist.live) throw new AppError('E_UNSUPPORTED', 'HLS 独立音轨为直播流（清单未结束），仅支持 VOD');
    if (audioPlaylist.segments.length === 0) {
      throw new AppError('E_NO_MEDIA', 'HLS 独立音轨清单中没有分段，无法合并音频；已中止，避免生成无音轨视频');
    }
    validateHlsKeys(audioPlaylist);
  }

  const hlsDir = join(options.workDir, 'hls');
  await fs.mkdir(hlsDir, { recursive: true });
  const segmentConcurrency = Math.max(1, options.segmentLimiter?.currentLimit ?? 4);
  const limiter = options.segmentLimiter ?? new ConcurrencyLimiter(segmentConcurrency);
  const keyCache = new Map<string, Buffer>();
  const getKey = async (uri: string): Promise<Buffer> => {
    const cached = keyCache.get(uri);
    if (cached) return cached;
    const key = await fetchBufferWithRetry(uri, options, 64 * 1024, 'HLS 密钥');
    if (key.length !== 16) throw new AppError('E_UNSUPPORTED_DRM', `HLS AES-128 密钥长度异常（${key.length} 字节）`);
    keyCache.set(uri, key);
    return key;
  };

  const downloadOne = async (
    media: HlsMediaPlaylist,
    base: string,
    label: 'main' | 'audio',
    progress?: (receivedBytes: number, done: number, total: number) => void,
  ): Promise<{ outPath: string; bytes: number; container: 'ts' | 'mp4'; count: number }> => {
    const fmp4 = isFmp4Playlist(media, base);
    const segExt = fmp4 ? 'm4s' : 'ts';
    const filePrefix = `${label}-`;
    const segLabel = label === 'audio' ? 'HLS 音轨分段' : 'HLS 分段';
    const writtenMaps = new Set<string>();
    const totalSegments = media.segments.length;
    let doneSegments = 0;
    let completedBytes = 0;
    let firstError: unknown = null;
    let effectiveConcurrency = 0;

    const downloadSegment = async (index: number): Promise<void> => {
      throwIfAborted();
      const seg = media.segments[index];
      let data = await fetchBufferWithRetry(seg.url, options, MAX_SEGMENT_BYTES, `${segLabel} ${index + 1}`);
      if (seg.key && seg.key.method.toUpperCase() === 'AES-128' && seg.key.uri) {
        const key = await getKey(seg.key.uri);
        const iv = ivForSegment(seg.key.iv, seg.sequence);
        try {
          data = decryptAes128(data, key, iv);
        } catch {
          throw new AppError('E_UNSUPPORTED_DRM', `${segLabel} ${index + 1} 解密失败（可能为不支持的加密方式）`);
        }
      }
      if (options.rateLimiter) await options.rateLimiter.consume(data.byteLength);
      throwIfAborted();
      await fs.writeFile(join(hlsDir, `${filePrefix}seg-${String(index).padStart(6, '0')}.${segExt}`), data);
      // Init segment (EXT-X-MAP) goes before the first segment that references it.
      if (seg.mapUrl && !writtenMaps.has(seg.mapUrl)) {
        throwIfAborted();
        const initData = await fetchBufferWithRetry(seg.mapUrl, options, MAX_SEGMENT_BYTES, 'HLS 初始化分段');
        await fs.writeFile(join(hlsDir, `${filePrefix}init-${String(index).padStart(6, '0')}.${segExt}`), initData);
        writtenMaps.add(seg.mapUrl);
      }
      doneSegments += 1;
      completedBytes += data.byteLength;
      progress?.(completedBytes, doneSegments, totalSegments);
    };

    // Parallel workers. On first failure, remaining workers stop scheduling new work.
    const queue: number[] = media.segments.map((_, i) => i);
    const worker = async (): Promise<void> => {
      for (;;) {
        if (firstError) return;
        const index = queue.shift();
        if (index === undefined) return;
        try {
          await limiter.run(() => downloadSegment(index));
        } catch (err) {
          if (!firstError) firstError = err;
          return;
        }
      }
    };
    const workerCount = Math.min(segmentConcurrency, totalSegments);
    effectiveConcurrency = workerCount;
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    throwIfAborted();
    if (firstError) throw toAppError(firstError);
    void effectiveConcurrency;

    // Concatenate segments (and init maps) in playlist order into one file.
    const outPath = join(hlsDir, `${label}-combined.${fmp4 ? 'mp4' : 'ts'}`);
    const out = createWriteStream(outPath);
    let bytes = 0;
    try {
      let currentMap: string | null = null;
      for (let i = 0; i < media.segments.length; i += 1) {
        const seg = media.segments[i];
        throwIfAborted();
        if (seg.mapUrl && seg.mapUrl !== currentMap) {
          const initName = `${filePrefix}init-${String(i).padStart(6, '0')}.${segExt}`;
          const initData = await fs.readFile(join(hlsDir, initName));
          if (!out.write(initData)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
          bytes += initData.byteLength;
          currentMap = seg.mapUrl;
        }
        const data = await fs.readFile(join(hlsDir, `${filePrefix}seg-${String(i).padStart(6, '0')}.${segExt}`));
        if (!out.write(data)) await new Promise<void>((resolve) => out.once('drain', () => resolve()));
        bytes += data.byteLength;
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    } catch (err) {
      out.destroy();
      throw toAppError(err);
    }
    return { outPath, bytes, container: fmp4 ? 'mp4' : 'ts', count: totalSegments };
  };

  const mainResult = await downloadOne(mediaPlaylist, mediaBase, 'main', (receivedBytes, doneSegments, totalSegments) => {
    options.onProgress?.({ receivedBytes, doneSegments, totalSegments });
  });

  let audioOutputPath: string | undefined;
  let audioContainer: 'ts' | 'mp4' | undefined;
  let audioSegments: number | undefined;
  if (audioPlaylist && audioBase) {
    try {
      const audioResult = await downloadOne(audioPlaylist, audioBase, 'audio', (receivedBytes, done, total) => {
        options.onProgress?.({
          receivedBytes: mainResult.bytes + receivedBytes,
          doneSegments: mainResult.count + done,
          totalSegments: mainResult.count + total,
        });
      });
      audioOutputPath = audioResult.outPath;
      audioContainer = audioResult.container;
      audioSegments = audioResult.count;
    } catch (err) {
      if (
        options.signal?.aborted ||
        (err instanceof AppError && (err.code === 'E_CANCELED' || err.code === 'E_URL_BLOCKED' || err.code === 'E_UNSUPPORTED_DRM'))
      ) {
        throw err;
      }
      throw new AppError(
        'E_NO_MEDIA',
        `HLS 独立音轨（EXT-X-MEDIA）下载失败：${err instanceof Error ? err.message : String(err)}；已中止，避免生成无音轨视频`,
      );
    }
  }

  return {
    outputPath: mainResult.outPath,
    container: mainResult.container,
    durationSec: mediaPlaylist.durationSec,
    segments: mainResult.count,
    bytes: mainResult.bytes,
    drmSignals,
    audioOutputPath,
    audioContainer,
    audioSegments,
  };
}
