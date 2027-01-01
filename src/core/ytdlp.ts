// yt-dlp integration (L1 analysis and main download engine). Never uses
// --cookies-from-browser: cookies are only ever supplied from NetScoop's own temp file
// written from its in-app session for the same site.
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { AppError, RetryableError, toAppError } from './errors';
import { runProcess } from './process';
import type { Candidate, PlaylistEntry, PlaylistInfo, Variant } from './types';
import { siteFromUrl } from './url';

export interface YtdlpFormat {
  format_id?: string;
  url?: string;
  ext?: string;
  container?: string;
  vcodec?: string;
  acodec?: string;
  width?: number;
  height?: number;
  fps?: number;
  tbr?: number;
  abr?: number;
  vbr?: number;
  filesize?: number;
  filesize_approx?: number;
  protocol?: string;
  video_ext?: string;
  audio_ext?: string;
  has_drm?: boolean;
  format_note?: string;
  language?: string | null;
  resolution?: string;
}

export interface YtdlpInfo {
  _type?: string;
  id?: string;
  title?: string;
  webpage_url?: string;
  url?: string;
  original_url?: string;
  extractor_key?: string;
  extractor?: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  is_live?: boolean;
  live_status?: string;
  has_drm?: boolean;
  formats?: YtdlpFormat[];
  entries?: Array<Partial<YtdlpInfo> | null>;
  playlist_count?: number;
  availability?: string;
}

export interface YtdlpPlaylistInfo {
  title?: string;
  site?: string;
  playlist: PlaylistInfo;
}

export interface YtdlpParsed {
  kind: 'video' | 'playlist' | 'none';
  candidate?: Candidate;
  playlist?: YtdlpPlaylistInfo;
  webpageUrl: string;
  title?: string;
  site?: string;
  author?: string;
  durationSec?: number;
  live: boolean;
  drmSignals: string[];
}

export function isPlaylistLikeUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const path = u.pathname.toLowerCase();
    if (/[?&]list=/.test(u.search) && !/\/watch/.test(path)) return true;
    if (/youtube\.com|youtu\.be/.test(host)) {
      if (path === '/playlist' || path === '/watch' && /[?&]list=/.test(u.search) && false) return true;
      if (/^\/(channel|c|user|@[^/]+|playlist|results|feed)\b/.test(path)) return true;
    }
    if (/\/(playlist|playlists|sets|album|albums|channel|channels|user|users|profile|tag|tags|search|series|show|shows)\b/.test(path)) return true;
    return false;
  } catch {
    return false;
  }
}

export interface AnalyzeArgsOptions {
  url: string;
  /** Flat playlist mode (no format extraction; up to --playlist-end entries). */
  flatPlaylist?: boolean;
  /** Extract a single video even if the URL carries playlist parameters. */
  noPlaylist?: boolean;
  cookieFile?: string;
  referer?: string;
  playlistEnd?: number;
  socketTimeoutSec?: number;
}

/** Build yt-dlp analysis args. Pure; unit tests assert no --cookies-from-browser appears. */
export function buildYtdlpAnalyzeArgs(options: AnalyzeArgsOptions): string[] {
  const args = ['--ignore-config', '--dump-single-json', '--skip-download', '--no-warnings'];
  if (options.flatPlaylist) {
    args.push('--flat-playlist', '--playlist-end', String(options.playlistEnd ?? 50));
  } else if (options.noPlaylist !== false) {
    args.push('--no-playlist');
  }
  args.push('--socket-timeout', String(options.socketTimeoutSec ?? 20), '--retries', '3');
  if (options.cookieFile) args.push('--cookies', options.cookieFile);
  if (options.referer) args.push('--referer', options.referer);
  args.push('--', options.url);
  return args;
}

const AUDIO_EXT_SET = new Set(['m4a', 'mp3', 'opus', 'ogg', 'oga', 'aac', 'flac', 'wav', 'webm']);
const SKIP_FORMAT_PROTOCOLS = new Set(['mhtml', 'storyboard']);
const SKIP_EXTS = new Set(['mhtml', 'json']);

function cleanCodec(codec: string | undefined): string | undefined {
  if (!codec || codec.toLowerCase() === 'none') return undefined;
  return codec;
}

function normalizeProtocol(protocol: string | undefined): string | undefined {
  if (!protocol) return undefined;
  const p = protocol.toLowerCase();
  if (p.includes('m3u8')) return 'hls';
  if (p.includes('dash')) return 'dash';
  if (p.startsWith('http')) return 'http';
  return p;
}

function audioScore(f: YtdlpFormat): number {
  const acodec = (f.acodec ?? '').toLowerCase();
  const ext = (f.ext ?? '').toLowerCase();
  let score = 0;
  if (acodec.includes('mp4a') || acodec.includes('aac') || ext === 'm4a') score += 100;
  else if (acodec.includes('opus') || ext === 'opus' || ext === 'webm') score += 50;
  else if (acodec.includes('mp3') || ext === 'mp3') score += 30;
  score += Math.min(f.abr ?? f.tbr ?? 0, 2000) / 100;
  if ((f.filesize ?? f.filesize_approx ?? 0) > 0) score += 1;
  return score;
}

function isAudioOnlyFormat(f: YtdlpFormat): boolean {
  if (cleanCodec(f.vcodec) !== undefined) return false;
  if (cleanCodec(f.acodec) !== undefined) return true;
  // HLS separate audio renditions (EXT-X-MEDIA TYPE=AUDIO) reported by yt-dlp carry
  // `vcodec: "none"`, `video_ext: "none"`, `resolution: "audio only"` and no acodec.
  if ((f.video_ext ?? '').toLowerCase() === 'none' && (f.audio_ext ?? f.ext ?? '') !== '') return true;
  if ((f.resolution ?? '').toLowerCase() === 'audio only') return true;
  return false;
}

function isVideoOnlyFormat(f: YtdlpFormat): boolean {
  return cleanCodec(f.vcodec) !== undefined && cleanCodec(f.acodec) === undefined;
}

function playlistFromInfo(info: YtdlpInfo, requestedUrl: string): YtdlpPlaylistInfo | null {
  const rawEntries = Array.isArray(info.entries) ? info.entries : [];
  const entries: PlaylistEntry[] = [];
  let index = 0;
  for (const entry of rawEntries) {
    if (!entry) continue;
    index += 1;
    if (entries.length >= 50) break;
    const url = typeof entry.webpage_url === 'string'
      ? entry.webpage_url
      : typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url)
        ? entry.url
        : undefined;
    entries.push({
      index,
      title: typeof entry.title === 'string' ? entry.title : undefined,
      url,
      durationSec: typeof entry.duration === 'number' ? entry.duration : undefined,
      id: typeof entry.id === 'string' ? entry.id : undefined,
    });
  }
  const total = typeof info.playlist_count === 'number' ? info.playlist_count : undefined;
  const truncated = (total !== undefined && total > entries.length) || (total === undefined && rawEntries.length >= 50);
  const playlist: PlaylistInfo = {
    id: typeof info.id === 'string' ? info.id : undefined,
    title: typeof info.title === 'string' ? info.title : undefined,
    site: siteFromUrl(requestedUrl),
    entries,
    truncated,
    total,
  };
  return { title: playlist.title, site: playlist.site, playlist };
}

/**
 * Convert yt-dlp info JSON into a NetScoop candidate (video/audio formats, playlist entries,
 * DRM/live flags). Playlist candidates carry entries only (read-only, ≤50, never auto-expanded).
 */
export function parseYtdlpInfo(info: YtdlpInfo, requestedUrl: string): YtdlpParsed {
  const webpageUrl = typeof info.webpage_url === 'string' && info.webpage_url ? info.webpage_url : requestedUrl;
  const site = (typeof info.extractor_key === 'string' && info.extractor_key ? info.extractor_key.toLowerCase().replace(/_/g, '') : '') || siteFromUrl(webpageUrl);
  const title = typeof info.title === 'string' ? info.title : undefined;
  const live = info.is_live === true || info.live_status === 'is_live' || info.live_status === 'is_upcoming';

  if (info._type === 'playlist' || (Array.isArray(info.entries) && !info.formats?.length)) {
    const playlistInfo = playlistFromInfo(info, webpageUrl);
    if (!playlistInfo) return { kind: 'none', webpageUrl, title, site, live: false, drmSignals: [] };
    const candidate: Candidate = {
      id: 'ytdlp-playlist-1',
      source: 'yt-dlp',
      engine: 'yt-dlp',
      kind: 'playlist',
      pageUrl: webpageUrl,
      title: playlistInfo.title ?? title,
      site: site || playlistInfo.site,
      drm: false,
      drmSignals: [],
      confidence: 0.9,
      context: { referer: webpageUrl, session: 'analysis' },
      variants: [],
      playlist: playlistInfo.playlist,
      note: '播放列表（只读展示，不整批展开）',
    };
    return { kind: 'playlist', candidate, playlist: playlistInfo, webpageUrl, title: playlistInfo.title ?? title, site, live: false, drmSignals: [] };
  }

  const formats = Array.isArray(info.formats) ? info.formats : [];
  const usableFormats = formats.filter((f) => typeof f.format_id === 'string' && f.format_id !== '');
  const topDrm = info.has_drm === true;
  const drmSignals: string[] = [];
  if (topDrm) drmSignals.push('ytdlp-has-drm');

  // Best audio-only format for pairing with video-only formats.
  const audioFormats = usableFormats.filter((f) => isAudioOnlyFormat(f) && !f.has_drm && !isSkippedFormat(f));
  const bestAudio = audioFormats.length > 0 ? [...audioFormats].sort((a, b) => audioScore(b) - audioScore(a))[0] : undefined;

  const variants: Variant[] = [];
  let index = 0;
  for (const f of usableFormats) {
    if (isSkippedFormat(f)) continue;
    const audioOnly = isAudioOnlyFormat(f);
    const videoOnly = isVideoOnlyFormat(f);
    const vcodec = cleanCodec(f.vcodec);
    const acodec = cleanCodec(f.acodec);
    if (!audioOnly && !videoOnly && (!vcodec || !acodec)) continue;
    const protocol = normalizeProtocol(f.protocol);
    const ext = (audioOnly ? f.ext ?? f.audio_ext ?? 'm4a' : 'mp4').toLowerCase();
    const container = (f.container ?? (audioOnly ? f.ext ?? f.audio_ext : f.video_ext ?? f.ext) ?? 'mp4').toLowerCase();
    index += 1;
    const formatDrm = f.has_drm === true;
    variants.push({
      id: `ytdlp-${index}`,
      formatId: f.format_id,
      audioFormatId: videoOnly ? bestAudio?.format_id : undefined,
      kind: audioOnly ? 'audio' : 'video',
      ext: audioOnly ? (AUDIO_EXT_SET.has(ext) ? ext : 'm4a') : 'mp4',
      container,
      width: typeof f.width === 'number' ? f.width : undefined,
      height: typeof f.height === 'number' ? f.height : undefined,
      fps: typeof f.fps === 'number' ? f.fps : undefined,
      vcodec,
      acodec,
      tbrKbps: typeof f.tbr === 'number' ? f.tbr : undefined,
      filesizeBytes: typeof f.filesize === 'number' ? f.filesize : typeof f.filesize_approx === 'number' ? f.filesize_approx : undefined,
      protocol,
      audioOnly,
      live,
      drm: formatDrm,
      drmSignals: formatDrm ? ['ytdlp-format-drm'] : undefined,
      note: videoOnly && !bestAudio ? '该格式没有音轨（站点未提供可配对的音频）' : undefined,
    });
    if (formatDrm) drmSignals.push('ytdlp-format-drm');
  }

  if (variants.length === 0) {
    return { kind: 'none', webpageUrl, title, site, author: info.uploader ?? info.channel, durationSec: info.duration, live, drmSignals };
  }
  const drm = topDrm || variants.every((v) => v.drm);
  if (drm && !topDrm) {
    for (const v of variants) v.drm = true;
  }
  const allAudio = variants.every((v) => v.audioOnly);
  const candidate: Candidate = {
    id: 'ytdlp-1',
    source: 'yt-dlp',
    engine: 'yt-dlp',
    kind: allAudio ? 'audio' : 'video',
    pageUrl: webpageUrl,
    title,
    site,
    author: typeof info.uploader === 'string' ? info.uploader : typeof info.channel === 'string' ? info.channel : undefined,
    durationSec: typeof info.duration === 'number' ? info.duration : undefined,
    drm,
    drmSignals: Array.from(new Set(drmSignals)),
    confidence: live ? 0 : 0.9,
    context: { referer: webpageUrl, session: 'analysis' },
    variants,
  };
  return {
    kind: 'video',
    candidate,
    webpageUrl,
    title,
    site,
    author: candidate.author,
    durationSec: candidate.durationSec,
    live,
    drmSignals: candidate.drmSignals,
  };
}

function isSkippedFormat(f: YtdlpFormat): boolean {
  const protocol = (f.protocol ?? '').toLowerCase();
  const ext = (f.ext ?? '').toLowerCase();
  return SKIP_FORMAT_PROTOCOLS.has(protocol) || SKIP_EXTS.has(ext);
}

/** Classify yt-dlp failures into NetScoop error codes with readable messages. */
export function classifyYtdlpError(stderr: string, exitCode: number | null): AppError {
  const text = (stderr ?? '').trim();
  const lastLine = text.split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? '';
  const message = lastLine.replace(/^ERROR:\s*/i, '').slice(0, 300) || `yt-dlp 退出码 ${exitCode}`;
  if (/Unsupported URL/i.test(text)) {
    return new AppError('E_UNSUPPORTED', `yt-dlp 不支持该链接：${message}`);
  }
  if (/DRM|digital rights/i.test(text)) {
    return new AppError('E_UNSUPPORTED_DRM', `内容受 DRM 保护：${message}`);
  }
  if (/Sign in to confirm|login required|Please sign in|Private video|members-only|Join this channel|requires authentication|This video is available to this channel's members/i.test(text)) {
    return new AppError('E_LOGIN_REQUIRED', `需要登录：${message}`);
  }
  if (/not available in your country|geo.?restrict|blocked it in your country/i.test(text)) {
    return new AppError('E_GEO_BLOCKED', `内容受地区限制：${message}`);
  }
  if (/404: Not Found|HTTP Error 404|Video unavailable|has been removed|does not exist/i.test(text)) {
    return new AppError('E_NOT_FOUND', `内容不存在或已删除：${message}`);
  }
  if (/HTTP Error 403|Forbidden/i.test(text)) {
    return new AppError('E_AUTH_EXPIRED', `访问被拒绝（可能需要登录）：${message}`);
  }
  if (/timed? ?out|Timeout/i.test(text)) {
    return new RetryableError(`yt-dlp 请求超时：${message}`, 'E_TIMEOUT');
  }
  if (/HTTP Error 429|Too Many Requests|rate.?limit/i.test(text)) {
    return new RetryableError(`请求过于频繁：${message}`, 'E_NETWORK');
  }
  if (/Unable to download webpage|Failed to resolve|Name or service not known|getaddrinfo|Connection (reset|refused)|Network is unreachable|Temporary failure/i.test(text)) {
    return new RetryableError(`网络请求失败：${message}`, 'E_NETWORK');
  }
  return new AppError('E_YTDLP_FAILED', message);
}

export interface YtdlpAnalyzeOptions {
  ytdlpPath: string;
  url: string;
  flatPlaylist?: boolean;
  noPlaylist?: boolean;
  cookieFile?: string;
  referer?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  run?: typeof runProcess;
}

export interface YtdlpAnalyzeResult extends YtdlpParsed {
  raw?: string;
  stderr?: string;
}

/** Run yt-dlp extraction (no download). Throws AppError with classified code. */
export async function analyzeWithYtdlp(options: YtdlpAnalyzeOptions): Promise<YtdlpAnalyzeResult> {
  const args = buildYtdlpAnalyzeArgs({
    url: options.url,
    flatPlaylist: options.flatPlaylist,
    noPlaylist: options.noPlaylist,
    cookieFile: options.cookieFile,
    referer: options.referer,
    playlistEnd: 50,
  });
  const run = options.run ?? runProcess;
  let result;
  try {
    result = await run(options.ytdlpPath, args, {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 30_000,
      maxCapture: 32 * 1024 * 1024,
    });
  } catch (err) {
    throw new AppError('E_YTDLP_FAILED', `无法启动 yt-dlp：${err instanceof Error ? err.message : String(err)}`);
  }
  if (result.canceled) throw new AppError('E_CANCELED', '任务已取消');
  if (result.timedOut) throw new AppError('E_ANALYSIS_TIMEOUT', '分析超时（30 秒）');
  if (result.code !== 0) throw classifyYtdlpError(result.stderr, result.code);
  try {
    const info = JSON.parse(result.stdout.trim()) as YtdlpInfo;
    const parsed = parseYtdlpInfo(info, options.url);
    return { ...parsed, stderr: result.stderr };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('E_YTDLP_FAILED', `无法解析 yt-dlp 输出：${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface YtdlpDownloadArgsOptions {
  pageUrl: string;
  formatId: string;
  audioFormatId?: string;
  workDir: string;
  ffmpegPath: string;
  cookieFile?: string;
  referer?: string;
  fragmentConcurrency?: number;
  rateLimitKBps?: number;
  socketTimeoutSec?: number;
}

/** Build yt-dlp download args. Pure; never --cookies-from-browser. */
export function buildYtdlpDownloadArgs(options: YtdlpDownloadArgsOptions): string[] {
  const selector = options.audioFormatId ? `${options.formatId}+${options.audioFormatId}` : options.formatId;
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--no-warnings',
    '--newline',
    '--retries',
    '3',
    '--fragment-retries',
    '3',
    '--socket-timeout',
    String(options.socketTimeoutSec ?? 30),
    '--concurrent-fragments',
    String(Math.max(1, options.fragmentConcurrency ?? 4)),
    '--ffmpeg-location',
    dirname(options.ffmpegPath),
    '--merge-output-format',
    'mp4',
    '--progress-template',
    'download:NS_PROGRESS %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.fragment_index)s %(progress.fragment_count)s',
    '-f',
    selector,
    '-o',
    join(options.workDir, 'dl.%(ext)s'),
  ];
  if (options.rateLimitKBps && options.rateLimitKBps > 0) args.push('--limit-rate', `${Math.round(options.rateLimitKBps)}K`);
  if (options.cookieFile) args.push('--cookies', options.cookieFile);
  if (options.referer) args.push('--referer', options.referer);
  args.push('--', options.pageUrl);
  return args;
}

export interface YtdlpProgress {
  receivedBytes?: number;
  totalBytes?: number;
  percent?: number;
  speedBps?: number;
}

export interface YtdlpDownloadOptions extends YtdlpDownloadArgsOptions {
  ytdlpPath: string;
  signal?: AbortSignal;
  onProgress?: (info: YtdlpProgress) => void;
  timeoutMs?: number;
}

export interface YtdlpDownloadResult {
  outputPath: string;
  bytes: number;
  ext: string;
}

function parseProgressLine(line: string): YtdlpProgress | null {
  const m = /NS_PROGRESS\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/.exec(line);
  if (!m) return null;
  const num = (v: string): number | undefined => {
    if (!v || v === 'NA' || v === 'None') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const received = num(m[1]);
  const total = num(m[2]) ?? num(m[3]);
  const speed = num(m[4]);
  const percent = received !== undefined && total !== undefined && total > 0 ? Math.min(100, (received / total) * 100) : undefined;
  return { receivedBytes: received, totalBytes: total, speedBps: speed, percent };
}

/**
 * Download one selected format with yt-dlp into workDir as `dl.<ext>`; merges video+audio
 * with stream copy via ffmpeg and `--merge-output-format mp4`.
 */
export async function downloadWithYtdlp(options: YtdlpDownloadOptions): Promise<YtdlpDownloadResult> {
  await fs.mkdir(options.workDir, { recursive: true });
  const args = buildYtdlpDownloadArgs(options);
  let parsedProgress: YtdlpProgress | null = null;
  let result;
  try {
    result = await runProcess(options.ytdlpPath, args, {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 6 * 3600_000,
      onLine: (line) => {
        const p = parseProgressLine(line);
        if (p) {
          parsedProgress = p;
          options.onProgress?.(p);
        }
      },
    });
  } catch (err) {
    throw new AppError('E_YTDLP_FAILED', `无法启动 yt-dlp：${err instanceof Error ? err.message : String(err)}`);
  }
  if (result.canceled) throw new AppError('E_CANCELED', '任务已取消');
  if (result.timedOut) throw new AppError('E_YTDLP_FAILED', 'yt-dlp 下载超时');
  if (result.code !== 0) {
    const err = classifyYtdlpError(result.stderr || result.stdout, result.code);
    throw err;
  }
  void parsedProgress;
  const files = await fs.readdir(options.workDir);
  const candidates = files.filter((f) => /^dl\.[a-z0-9]+$/i.test(f));
  if (candidates.length === 0) {
    throw new AppError('E_YTDLP_FAILED', 'yt-dlp 返回成功但没有找到输出文件');
  }
  // Prefer mp4/mkv/m4a; ignore leftover fragments.
  const preferred = candidates.sort((a, b) => {
    const rank = (f: string): number => (f.endsWith('.mp4') ? 0 : f.endsWith('.m4a') ? 1 : f.endsWith('.mkv') ? 2 : 3);
    return rank(a) - rank(b);
  })[0];
  const outputPath = join(options.workDir, preferred);
  const ext = preferred.split('.').pop()?.toLowerCase() ?? 'mp4';
  const stat = await fs.stat(outputPath);
  if (stat.size === 0) throw new AppError('E_YTDLP_FAILED', 'yt-dlp 输出了空文件');
  return { outputPath, bytes: stat.size, ext };
}

export { toAppError };
