// Layered media analysis: L0 direct/manifest, L1 yt-dlp, L2 static HTML, L3 embedded
// Chromium fallback (via injected browserCapture). Unknown sites race L1 and L2 in
// parallel and stop at the first definitive result; known sites try L1 first.
import { AppError, RetryableError, isCanceled, jobErrorFrom, toAppError } from './errors';
import { detectDrmSignals, isUsableCandidate, refineCandidates } from './candidates';
import { classifyMainMedia, hasAdHostToken, hasAdMediaKeyword } from './main-media';
import { parseHtmlPage } from './html';
import { parseMpd } from './manifest';
import { inspectHls } from './hls';
import { analyzeWithYtdlp, isPlaylistLikeUrl, type YtdlpParsed } from './ytdlp';
import type { Candidate, JobError, LogLevel, MediaKind, PlaylistInfo, QualityPreset, Variant } from './types';
import { assertPublicHttpUrl, classifyUrl, hostnameOf, normalizeUrl, resolveHttpUrl, safeFetch, siteFromUrl, VIDEO_EXTS } from './url';

export type AnalysisLayer = 'L0' | 'L1' | 'L2' | 'L3';

/** Well-known sites where yt-dlp has a dedicated extractor (tried first). */
export const KNOWN_SITE_SUFFIXES: string[] = [
  'youtube.com', 'youtu.be', 'twitter.com', 'x.com', 'vimeo.com', 'tiktok.com', 'douyin.com', 'iesdouyin.com',
  'bilibili.com', 'b23.tv', 'instagram.com', 'facebook.com', 'fb.watch', 'twitch.tv', 'reddit.com', 'soundcloud.com',
  'dailymotion.com', 'nicovideo.jp', 'youku.com', 'iqiyi.com', 'v.qq.com', 'weibo.com', 'weibo.cn', 'acfun.cn',
  'xigua.com', 'ixigua.com', 'ixigua.com', 'pinterest.com', 'ted.com', 'bandcamp.com', 'streamable.com', 'rumble.com',
  'odysee.com', 'ok.ru', 'vk.com', 'snapchat.com', 'linkedin.com', 'threads.net', 'tumblr.com', 'imgur.com', 'giphy.com',
  'archive.org', 'bbc.co.uk', 'bbc.com', 'cnn.com', 'espn.com', 'dailymail.co.uk', 'nytimes.com', 'washingtonpost.com',
  'theguardian.com', 'nbcnews.com', 'abcnews.go.com', 'cbsnews.com', 'foxnews.com', 'twitch.tv', 'kick.com', 'zoom.us',
  'ted.com', 'udemy.com', 'coursera.org', 'skillshare.com', 'masterclass.com', 'pornhub.com', 'xvideos.com', 'xhamster.com',
];

export function isKnownSite(url: string): boolean {
  const host = hostnameOf(url);
  if (!host) return false;
  return KNOWN_SITE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export interface BrowserCaptureOptions {
  signal: AbortSignal;
  timeoutMs: number;
}

export interface BrowserCapturedMedia {
  url: string;
  kind?: 'hls' | 'dash' | 'direct' | 'audio';
  contentType?: string;
  source: 'webRequest' | 'dom' | 'cdp';
  /** Frame/initiator context of the captured request (main-media filtering signals). */
  frameUrl?: string;
  initiatorOrigin?: string;
  referrer?: string;
}

export interface BrowserCaptureResult {
  found: boolean;
  loginRequired: boolean;
  captcha: boolean;
  media: BrowserCapturedMedia[];
  title?: string;
  drmSignals: string[];
  finalUrl: string;
  note?: string;
}

export interface AnalysisDeps {
  ytdlpPath: string;
  fetchImpl?: typeof fetch;
  /** Cookie file written from NetScoop's own in-app session for this URL (never system browser). */
  getCookieFile?: (url: string) => Promise<string | undefined>;
  /** Request headers (Referer/Cookie/User-Agent) from the in-app session for a media URL. */
  getMediaHeaders?: (url: string, referer?: string) => Promise<Record<string, string>>;
  /** Embedded Chromium capture (L3). */
  browserCapture?: (url: string, opts: BrowserCaptureOptions) => Promise<BrowserCaptureResult>;
  /** Test/e2e hook allowing loopback fixture servers. Never enabled in production. */
  allowLoopback?: boolean;
  /** Injectable DNS lookup for tests (see UrlPolicyOptions). */
  lookup?: (hostname: string) => Promise<string[]>;
  log?: (message: string, level?: LogLevel) => void;
}

export interface AnalyzeOptions {
  url: string;
  preset: QualityPreset;
  embedBrowserFallback: boolean;
  signal?: AbortSignal;
  deps: AnalysisDeps;
  timeouts?: { htmlMs?: number; browserMs?: number; ytdlpMs?: number };
}

export interface AnalyzeResult {
  url: string;
  normalizedUrl: string;
  title?: string;
  site?: string;
  candidates: Candidate[];
  drmSignals: string[];
  playlist?: PlaylistInfo;
  layersTried: AnalysisLayer[];
  browserUsed: boolean;
  embeddedBrowserAvailable: boolean;
  loginRequired: boolean;
  captcha: boolean;
  error?: JobError;
  note?: string;
  /** Number of candidates classified as non-main (ads/recommended/embedded/standalone audio). */
  filteredCount?: number;
}

interface LayerOutcome {
  layer: AnalysisLayer;
  candidates: Candidate[];
  drmSignals: string[];
  title?: string;
  playlist?: PlaylistInfo;
  loginRequired?: boolean;
  captcha?: boolean;
  browserAvailable?: boolean;
  note?: string;
  error?: AppError;
}

function emptyOutcome(layer: AnalysisLayer): LayerOutcome {
  return { layer, candidates: [], drmSignals: [] };
}

function isDefinitive(o: LayerOutcome): boolean {
  return o.candidates.length > 0 || o.drmSignals.length > 0;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AppError('E_CANCELED', '任务已取消');
}

function statusFromHtml(status: number, statusText: string): AppError {
  const suffix = statusText ? ` ${statusText}` : '';
  if (status === 401 || status === 403) {
    return new AppError(status === 401 ? 'E_LOGIN_REQUIRED' : 'E_AUTH_EXPIRED', `页面访问被拒绝（HTTP ${status}${suffix}）`, { status });
  }
  if (status === 404 || status === 410) return new AppError('E_NOT_FOUND', `页面不存在（HTTP ${status}）`, { status });
  if (status === 429 || status >= 500) return new RetryableError(`页面暂时不可用（HTTP ${status}${suffix}）`, 'E_NETWORK', { status });
  return new AppError('E_NO_MEDIA', `页面返回 HTTP ${status}${suffix}`, { status });
}

function combineSignals(a: AbortSignal | undefined, b: AbortSignal): AbortSignal {
  return a ? AbortSignal.any([a, b]) : b;
}

const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_HTML_HOPS = 5;

/**
 * Fetch an HTML page with manual redirects (≤5 hops, each re-validated against SSRF),
 * a 10s timeout and a 5MB body cap.
 */
async function fetchHtml(url: string, deps: AnalysisDeps, timeoutMs: number, outer?: AbortSignal): Promise<{ html: string; finalUrl: string } | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let current = url;
  for (let hop = 0; hop <= MAX_HTML_HOPS; hop += 1) {
    throwIfAborted(outer);
    await assertPublicHttpUrl(current, { allowLoopback: deps.allowLoopback, lookup: deps.lookup });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
    const signal = combineSignals(outer, controller.signal);
    try {
      const res = await fetchImpl(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        signal,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        await res.body?.cancel().catch(() => undefined);
        if (hop === MAX_HTML_HOPS) return null;
        const next = resolveHttpUrl(current, res.headers.get('location') ?? '');
        if (!next) return null;
        current = next;
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw statusFromHtml(res.status, res.statusText);
      }
      const ct = (res.headers.get('content-type') ?? '').toLowerCase();
      if (ct && !/text\/html|application\/xhtml|text\/plain|application\/xml|text\/plain/.test(ct)) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!res.body) return { html: '', finalUrl: current };
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_HTML_BYTES) {
          await reader.cancel().catch(() => undefined);
          break; // Parse what we have; HTML is truncated at 5MB by design.
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return { html: Buffer.concat(chunks, total).toString('utf8'), finalUrl: current };
    } catch (err) {
      if (outer?.aborted) throw new AppError('E_CANCELED', '任务已取消');
      if (err instanceof AppError) throw err;
      if (controller.signal.aborted) throw new RetryableError('页面请求超时（10 秒）', 'E_TIMEOUT');
      throw new RetryableError(`页面请求失败：${err instanceof Error ? err.message : String(err)}`, 'E_NETWORK');
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

async function headProbe(url: string, deps: AnalysisDeps, signal?: AbortSignal): Promise<{ ok: boolean; contentType?: string; sizeBytes?: number }> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), 8000);
  try {
    // Manual redirects: every hop is re-validated as a public http(s) URL (SSRF guard).
    const fetched = await safeFetch(
      fetchImpl,
      url,
      { method: 'HEAD', headers: { Accept: '*/*' }, signal: combineSignals(signal, controller.signal) },
      { allowLoopback: deps.allowLoopback, lookup: deps.lookup, maxRedirects: 5 },
    );
    const res = fetched.response;
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) return { ok: false };
    const ct = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const len = res.headers.get('content-length');
    return { ok: true, contentType: ct, sizeBytes: len && Number.isFinite(Number(len)) ? Number(len) : undefined };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

function directCandidate(url: string, kind: MediaKind, ext: string, confidence: number, extra: { sizeBytes?: number; note?: string } = {}): Candidate {
  const variant: Variant = {
    id: 'direct-v1',
    url,
    kind,
    ext,
    container: ext,
    protocol: 'http',
    audioOnly: kind === 'audio',
    filesizeBytes: extra.sizeBytes,
  };
  return {
    id: 'direct-1',
    source: 'direct',
    engine: 'direct',
    kind,
    pageUrl: url,
    site: siteFromUrl(url),
    drm: false,
    drmSignals: [],
    confidence,
    context: { referer: url, session: 'none' },
    variants: [variant],
    note: extra.note,
    mainSignals: ['direct-url'],
  };
}

/** L0: direct media link, HLS manifest, or DASH manifest. */
async function runL0(url: string, options: AnalyzeOptions): Promise<LayerOutcome> {
  const outcome = emptyOutcome('L0');
  const cls = classifyUrl(url);
  const fetchImpl = options.deps.fetchImpl ?? fetch;
  if (cls.type === 'direct' && cls.ext) {
    const probe = await headProbe(url, options.deps, options.signal);
    if (probe.ok && probe.contentType && /^text\/html|^application\/json/.test(probe.contentType)) {
      // URL looks like media by extension but the server returns a page (hotlink protection).
      outcome.note = '直链返回网页，继续尝试其它分析层';
      return outcome;
    }
    const confidence = probe.ok && probe.contentType && /^(video\/|audio\/|application\/octet-stream|binary\/octet-stream)/.test(probe.contentType) ? 0.95 : 0.82;
    outcome.candidates.push(directCandidate(url, cls.kind === 'audio' ? 'audio' : 'video', cls.ext, confidence, { sizeBytes: probe.sizeBytes }));
    return outcome;
  }
  if (cls.type === 'hls') {
    // HLS URLs are handled in analyzeUrl: yt-dlp (L1) first, built-in HLS as fallback.
    return outcome;
  }
  if (cls.type === 'dash') {
    // Parse the MPD for DRM/live signals; unencrypted DASH is delegated to yt-dlp best-effort.
    let manifestText: string | null = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('timeout')), 10_000);
      try {
        const fetched = await safeFetch(
          fetchImpl,
          url,
          { method: 'GET', signal: combineSignals(options.signal, controller.signal) },
          { allowLoopback: options.deps.allowLoopback, lookup: options.deps.lookup, maxRedirects: 5 },
        );
        const res = fetched.response;
        if (res.ok && res.body) {
          const text = await res.text();
          manifestText = text.slice(0, 2 * 1024 * 1024);
        }
        await res.body?.cancel().catch(() => undefined);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (err instanceof AppError && (err.code === 'E_URL_BLOCKED' || err.code === 'E_CANCELED')) throw err;
      manifestText = null;
    }
    if (manifestText) {
      const mpd = parseMpd(manifestText);
      if (mpd.drmSignals.length > 0) {
        outcome.drmSignals = mpd.drmSignals;
        outcome.candidates.push({
          id: 'dash-1',
          source: 'manifest',
          engine: 'yt-dlp',
          kind: 'video',
          pageUrl: url,
          site: siteFromUrl(url),
          drm: true,
          drmSignals: mpd.drmSignals,
          confidence: 0.9,
          context: { referer: url, session: 'none' },
          variants: [],
          note: 'DASH 清单带 DRM 保护标记，已拒绝',
        });
        return outcome;
      }
      if (mpd.live) throw new AppError('E_UNSUPPORTED', '不支持直播 DASH 流，仅支持 VOD');
      outcome.note = '未加密 DASH 由 yt-dlp 尽力处理';
    }
    return outcome;
  }
  return outcome;
}

/**
 * Built-in HLS inspection used as a fallback after yt-dlp (L1) failed or is unavailable.
 * Only for direct .m3u8 URLs; supports master/media VOD playlists and notes EXT-X-MEDIA
 * separate audio renditions (merged at download time via ffmpeg -c copy).
 */
async function runL0Hls(url: string, options: AnalyzeOptions): Promise<LayerOutcome> {
  const outcome = emptyOutcome('L0');
  const fetchImpl = options.deps.fetchImpl ?? fetch;
  const headers = (await options.deps.getMediaHeaders?.(url, url).catch(() => undefined)) ?? undefined;
  const fetchWithHeaders: typeof fetch | undefined = headers
    ? ((input, init) => fetchImpl(input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...headers } })) as typeof fetch
    : undefined;
  const inspected = await inspectHls(url, {
    preset: options.preset,
    signal: options.signal,
    fetchImpl: fetchWithHeaders ?? fetchImpl,
    retries: 2,
    timeoutMs: 20_000,
    allowLoopback: options.deps.allowLoopback,
    lookup: options.deps.lookup,
  });
  if (inspected.live) {
    throw new AppError('E_UNSUPPORTED', '不支持直播 HLS 流，仅支持 VOD');
  }
  const drm = inspected.drmSignals.length > 0;
  outcome.drmSignals = inspected.drmSignals;
  outcome.note = ['内置 HLS 兜底（yt-dlp 不可用或失败）', inspected.note].filter(Boolean).join('；');
  outcome.candidates.push({
    id: 'hls-1',
    source: 'manifest',
    engine: 'hls',
    kind: 'video',
    pageUrl: url,
    site: siteFromUrl(url),
    durationSec: inspected.durationSec,
    drm,
    drmSignals: inspected.drmSignals,
    confidence: drm ? 0.9 : 0.92,
    context: { referer: url, session: 'none' },
    variants: inspected.variants,
    note: outcome.note,
    mainSignals: ['hls-manifest'],
  });
  return outcome;
}

async function runYtdlpLayer(url: string, options: AnalyzeOptions): Promise<{ parsed?: YtdlpParsed; error?: AppError }> {
  const cookieFile = await options.deps.getCookieFile?.(url).catch(() => undefined);
  const flat = isPlaylistLikeUrl(url);
  try {
    const parsed = await analyzeWithYtdlp({
      ytdlpPath: options.deps.ytdlpPath,
      url,
      flatPlaylist: flat,
      noPlaylist: !flat,
      cookieFile,
      referer: url,
      signal: options.signal,
      timeoutMs: options.timeouts?.ytdlpMs ?? 28_000,
    });
    return { parsed };
  } catch (err) {
    if (isCanceled(err)) throw err;
    const app = toAppError(err);
    return { error: app };
  }
}

async function runL1(url: string, options: AnalyzeOptions): Promise<LayerOutcome> {
  const outcome = emptyOutcome('L1');
  const { parsed, error } = await runYtdlpLayer(url, options);
  options.deps.log?.('L1 yt-dlp 分析完成', 'debug');
  if (error) {
    outcome.error = error;
    return outcome;
  }
  if (!parsed) return outcome;
  if (parsed.live) {
    outcome.error = new AppError('E_UNSUPPORTED', '不支持直播内容');
    return outcome;
  }
  if (parsed.kind === 'playlist' && parsed.candidate) {
    outcome.candidates.push(parsed.candidate);
    outcome.playlist = parsed.candidate.playlist;
    outcome.title = parsed.title;
    return outcome;
  }
  if (parsed.kind !== 'video' || !parsed.candidate) return outcome;
  // yt-dlp analyzed the current URL itself: its video entry is the page's main entry.
  parsed.candidate.mainSignals = Array.from(new Set([...(parsed.candidate.mainSignals ?? []), 'ytdlp-main-entry']));
  if (parsed.candidate.drm) {
    outcome.drmSignals = parsed.candidate.drmSignals.length > 0 ? parsed.candidate.drmSignals : ['drm'];
    outcome.candidates.push(parsed.candidate);
    outcome.title = parsed.title;
    return outcome;
  }
  if (parsed.candidate.variants.length === 0) return outcome;
  outcome.candidates.push(parsed.candidate);
  outcome.title = parsed.title;
  return outcome;
}

/** A media URL is allowed only if it passes the public http(s) URL policy (SSRF guard). */
async function isAllowedMediaUrl(url: string, allowLoopback: boolean | undefined, lookup?: (hostname: string) => Promise<string[]>): Promise<boolean> {
  try {
    await assertPublicHttpUrl(url, { allowLoopback, lookup });
    return true;
  } catch {
    return false;
  }
}

async function runL2(url: string, options: AnalyzeOptions): Promise<LayerOutcome> {
  const outcome = emptyOutcome('L2');
  const fetched = await fetchHtml(url, options.deps, options.timeouts?.htmlMs ?? 10_000, options.signal);
  if (!fetched) return outcome;
  const parsed = parseHtmlPage(fetched.html, fetched.finalUrl);
  options.deps.log?.('L2 静态 HTML 解析完成', 'debug');
  outcome.title = parsed.title;
  outcome.drmSignals = parsed.drmSignals;
  if (parsed.drmHints.length > 0) {
    outcome.note = `页面含疑似 DRM 关键词（${parsed.drmHints.join(', ')}），但未发现明确的 DRM 配置；已按明文媒体候选处理`;
  }
  if (parsed.candidates.length === 0) return outcome;
  // Normalize candidate pageUrl to the original input URL; keep referer as the final page URL.
  // Media URLs discovered in HTML must pass the same public-URL policy as the page itself.
  let rejected = 0;
  const keptCandidates: Candidate[] = [];
  for (const c of parsed.candidates) {
    c.pageUrl = url;
    if (!c.context.referer) c.context.referer = fetched.finalUrl;
    if (c.variants.some((v) => v.url)) {
      const kept: Variant[] = [];
      for (const v of c.variants) {
        if (v.url && !(await isAllowedMediaUrl(v.url, options.deps.allowLoopback, options.deps.lookup))) {
          rejected += 1;
          continue;
        }
        kept.push(v);
      }
      c.variants = kept;
    }
    if (c.variants.length === 0 && !c.playlist && !c.drm) continue;
    keptCandidates.push(c);
  }
  outcome.candidates = keptCandidates;
  if (rejected > 0) outcome.note = `已忽略 ${rejected} 个非公网/非法媒体地址`;
  return outcome;
}

function variantKindFromMedia(m: BrowserCapturedMedia, url: string): { kind: MediaKind; ext: string; type: 'hls' | 'dash' | 'direct' } {
  const cls = classifyUrl(url);
  if (m.kind === 'hls' || cls.type === 'hls') return { kind: 'video', ext: 'mp4', type: 'hls' };
  if (m.kind === 'dash' || cls.type === 'dash') return { kind: 'video', ext: 'mp4', type: 'dash' };
  const ct = (m.contentType ?? '').toLowerCase();
  if (ct.startsWith('audio/') || m.kind === 'audio') {
    const ext = ct.includes('mpeg') ? 'mp3' : ct.includes('mp4') || ct.includes('m4a') ? 'm4a' : ct.includes('wav') ? 'wav' : ct.includes('ogg') ? 'ogg' : 'm4a';
    return { kind: 'audio', ext, type: 'direct' };
  }
  const ext = cls.ext && cls.ext !== 'ts' ? cls.ext : ct.includes('webm') ? 'webm' : ct.includes('quicktime') ? 'mov' : 'mp4';
  return { kind: 'video', ext, type: 'direct' };
}

/**
 * Signals describing where a browser-captured media request came from: main-document DOM,
 * third-party iframe, or an ad-ish third-party initiator.
 */
function browserMediaSignals(m: BrowserCapturedMedia, pageUrl: string): string[] {
  const signals = ['browser-capture'];
  if (m.source === 'dom') signals.push('dom-main-document');
  let pageHost: string | undefined;
  try {
    pageHost = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    pageHost = undefined;
  }
  if (m.frameUrl) {
    try {
      const frameHost = new URL(m.frameUrl).hostname.toLowerCase();
      if (pageHost && frameHost !== pageHost) signals.push('third-party-frame');
    } catch {
      // ignore malformed frame URL
    }
  }
  if (m.initiatorOrigin) {
    try {
      const initiator = new URL(m.initiatorOrigin);
      const initiatorHost = initiator.hostname.toLowerCase();
      if (pageHost && initiatorHost !== pageHost && (hasAdHostToken(m.initiatorOrigin) || hasAdMediaKeyword(m.initiatorOrigin))) {
        signals.push('third-party-initiator');
      }
    } catch {
      // ignore malformed initiator
    }
  }
  if (m.referrer) {
    try {
      const refHost = new URL(m.referrer).hostname.toLowerCase();
      if (pageHost && refHost !== pageHost && (hasAdHostToken(m.referrer) || hasAdMediaKeyword(m.referrer))) {
        signals.push('third-party-initiator');
      }
    } catch {
      // ignore malformed referrer
    }
  }
  return Array.from(new Set(signals));
}

async function runL3(url: string, options: AnalyzeOptions): Promise<LayerOutcome> {
  const outcome = emptyOutcome('L3');
  const browserMs = options.timeouts?.browserMs ?? 25_000;
  if (!options.embedBrowserFallback) {
    outcome.browserAvailable = false;
    outcome.note = '内嵌浏览器兜底已在设置中关闭';
    return outcome;
  }
  if (!options.deps.browserCapture) {
    outcome.browserAvailable = false;
    outcome.note = '内嵌浏览器兜底不可用';
    return outcome;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), browserMs);
  const onOuterAbort = (): void => controller.abort();
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  let capture: BrowserCaptureResult;
  try {
    capture = await options.deps.browserCapture(url, { signal: controller.signal, timeoutMs: browserMs });
  } catch (err) {
    if (options.signal?.aborted) throw new AppError('E_CANCELED', '任务已取消');
    if (controller.signal.aborted) {
      outcome.error = new AppError('E_ANALYSIS_TIMEOUT', '内嵌浏览器捕获超时（25 秒）');
      return outcome;
    }
    outcome.error = toAppError(err);
    return outcome;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onOuterAbort);
  }
  outcome.browserAvailable = true;
  outcome.title = capture.title;
  outcome.drmSignals = capture.drmSignals ?? [];
  outcome.loginRequired = capture.loginRequired;
  outcome.captcha = capture.captcha;
  outcome.note = capture.note;
  const drm = outcome.drmSignals.length > 0;
  const seen = new Set<string>();
  let idx = 0;
  let rejectedMedia = 0;
  const fetchImpl = options.deps.fetchImpl ?? fetch;
  for (const m of capture.media ?? []) {
    if (!m.url || seen.has(m.url)) continue;
    seen.add(m.url);
    if (seen.size > 20) break;
    if (!/^https?:\/\//i.test(m.url)) continue;
    // Captured media URLs must also pass the public-URL policy before being used.
    if (!(await isAllowedMediaUrl(m.url, options.deps.allowLoopback, options.deps.lookup))) {
      rejectedMedia += 1;
      continue;
    }
    if (/\.(jpe?g|png|gif|webp|svg|css|js|json)(?:$|[?#])/i.test(m.url) && !m.contentType?.startsWith('video/')) continue;
    const info = variantKindFromMedia(m, m.url);
    idx += 1;
    const mediaSignals = browserMediaSignals(m, url);
    if (info.type === 'hls') {
      const headers = (await options.deps.getMediaHeaders?.(m.url, url).catch(() => undefined)) ?? undefined;
      const fetchWithHeaders: typeof fetch = headers
        ? ((input, init) => fetchImpl(input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...headers } })) as typeof fetch
        : fetchImpl;
      let variants: Variant[] = [{
        id: 'browser-hls-1',
        url: m.url,
        kind: 'video',
        ext: 'mp4',
        container: 'mp4',
        protocol: 'hls',
        drm,
        drmSignals: drm ? outcome.drmSignals : undefined,
      }];
      let durationSec: number | undefined;
      try {
        const inspected = await inspectHls(m.url, {
          preset: options.preset,
          signal: options.signal,
          fetchImpl: fetchWithHeaders,
          retries: 1,
          timeoutMs: 15_000,
          allowLoopback: options.deps.allowLoopback,
          lookup: options.deps.lookup,
        });
        if (inspected.variants.length > 0) {
          variants = inspected.variants.map((v, i) => ({ ...v, id: `browser-hls-${i + 1}`, drm: v.drm || drm, drmSignals: v.drm ? v.drmSignals : drm ? outcome.drmSignals : undefined }));
        }
        durationSec = inspected.durationSec;
        for (const s of inspected.drmSignals) if (!outcome.drmSignals.includes(s)) outcome.drmSignals.push(s);
      } catch (err) {
        // Fall back to the captured playlist URL as a single variant; download will validate.
        if (isCanceled(err)) throw err;
      }
      outcome.candidates.push({
        id: `browser-${idx}`,
        source: 'browser',
        engine: 'hls',
        kind: 'video',
        pageUrl: url,
        title: capture.title,
        site: siteFromUrl(url),
        durationSec,
        drm: drm || outcome.drmSignals.length > 0,
        drmSignals: outcome.drmSignals,
        confidence: 0.76,
        context: { referer: url, session: 'analysis' },
        variants,
        note: '内嵌浏览器捕获（HLS）',
        mainSignals: mediaSignals,
      });
      continue;
    }
    if (info.type === 'dash') {
      // Best-effort: ask yt-dlp to interpret the captured MPD as a standalone URL.
      const cookieFile = await options.deps.getCookieFile?.(m.url).catch(() => undefined);
      try {
        const parsed = await analyzeWithYtdlp({
          ytdlpPath: options.deps.ytdlpPath,
          url: m.url,
          noPlaylist: true,
          cookieFile,
          referer: url,
          signal: options.signal,
          timeoutMs: 20_000,
        });
        if (parsed.kind === 'video' && parsed.candidate && parsed.candidate.variants.length > 0) {
          const c = parsed.candidate;
          outcome.candidates.push({
            ...c,
            id: `browser-${idx}`,
            source: 'browser',
            pageUrl: url,
            drm: c.drm || drm,
            drmSignals: Array.from(new Set([...c.drmSignals, ...outcome.drmSignals])),
            confidence: 0.72,
            context: { referer: url, session: 'analysis' },
            note: '内嵌浏览器捕获（DASH，yt-dlp 尽力）',
            mainSignals: [...(c.mainSignals ?? []), ...mediaSignals],
          });
        }
      } catch (err) {
        if (isCanceled(err)) throw err;
      }
      continue;
    }
    const variant: Variant = {
      id: `browser-v${idx}`,
      url: m.url,
      kind: info.kind,
      ext: info.ext,
      container: info.ext,
      protocol: 'http',
      audioOnly: info.kind === 'audio',
      drm,
      drmSignals: drm ? outcome.drmSignals : undefined,
    };
    outcome.candidates.push({
      id: `browser-${idx}`,
      source: 'browser',
      engine: 'direct',
      kind: info.kind,
      pageUrl: url,
      title: capture.title,
      site: siteFromUrl(url),
      drm,
      drmSignals: outcome.drmSignals,
      confidence: 0.72,
      context: { referer: url, session: 'analysis' },
      variants: [variant],
      note: `内嵌浏览器捕获（${m.source}）`,
      mainSignals: mediaSignals,
    });
  }
  if (rejectedMedia > 0) {
    outcome.note = [outcome.note, `已忽略 ${rejectedMedia} 个非公网/非法媒体地址`].filter(Boolean).join('；');
  }
  return outcome;
}

/**
 * Race layers (L1/L2) in parallel for unknown sites: the first definitive result wins and
 * the other layer is aborted. Non-definitive errors are collected; never throws except
 * cancellation / URL policy errors.
 */
async function raceLayers(
  layers: Array<{ layer: AnalysisLayer; run: (signal: AbortSignal | undefined) => Promise<LayerOutcome> }>,
  outerSignal: AbortSignal | undefined,
): Promise<{ winner: LayerOutcome | null; outcomes: LayerOutcome[] }> {
  return new Promise((resolve) => {
    const outcomes: LayerOutcome[] = [];
    const controllers = layers.map(() => new AbortController());
    let resolved = false;
    let pending = layers.length;
    const finish = (winner: LayerOutcome | null): void => {
      if (resolved) return;
      resolved = true;
      outerSignal?.removeEventListener('abort', onOuterAbort);
      resolve({ winner, outcomes });
    };
    const onOuterAbort = (): void => {
      for (const c of controllers) c.abort();
    };
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
    layers.forEach((layer, i) => {
      const layerSignal = outerSignal ? AbortSignal.any([outerSignal, controllers[i].signal]) : controllers[i].signal;
      layer
        .run(layerSignal)
        .then((outcome) => {
          outcomes.push(outcome);
          if (isDefinitive(outcome)) {
            for (let j = 0; j < controllers.length; j += 1) {
              if (j !== i) controllers[j].abort();
            }
            finish(outcome);
          }
        })
        .catch((err) => {
          const app = isCanceled(err) ? null : toAppError(err);
          if (app) outcomes.push({ layer: layer.layer, candidates: [], drmSignals: [], error: app });
        })
        .finally(() => {
          pending -= 1;
          if (pending === 0) finish(null);
        });
    });
  });
}

function bestTitle(candidates: Candidate[], fallback?: string): string | undefined {
  for (const c of candidates) {
    if (c.title) return c.title;
  }
  return fallback;
}

/**
 * Analyze a URL through L0→L3. Returns refined candidates (including DRM-flagged ones and
 * playlist candidates) or a readable error; never blocks candidates on missing login.
 */
export async function analyzeUrl(options: AnalyzeOptions): Promise<AnalyzeResult> {
  const { url, deps } = options;
  const layersTried: AnalysisLayer[] = [];
  const normalizedUrl = normalizeUrl(url);
  const result: AnalyzeResult = {
    url,
    normalizedUrl,
    site: siteFromUrl(url),
    candidates: [],
    drmSignals: [],
    layersTried,
    browserUsed: false,
    embeddedBrowserAvailable: Boolean(deps.browserCapture) && options.embedBrowserFallback,
    loginRequired: false,
    captcha: false,
  };
  let all: Candidate[] = [];
  const allDrm = new Set<string>();
  let title: string | undefined;
  let loginRequired = false;
  let captcha = false;
  let browserAvailable = result.embeddedBrowserAvailable;
  const layerErrors: AppError[] = [];
  const notes: string[] = [];

  const adopt = (outcome: LayerOutcome): void => {
    if (!layersTried.includes(outcome.layer)) layersTried.push(outcome.layer);
    all.push(...outcome.candidates);
    for (const s of outcome.drmSignals) allDrm.add(s);
    if (outcome.title && !title) title = outcome.title;
    if (outcome.loginRequired) loginRequired = true;
    if (outcome.captcha) captcha = true;
    if (outcome.browserAvailable === false) browserAvailable = false;
    if (outcome.note) notes.push(outcome.note);
    if (outcome.error && !isCanceled(outcome.error)) layerErrors.push(outcome.error);
  };

  try {
    throwIfAborted(options.signal);
    await assertPublicHttpUrl(url, { allowLoopback: deps.allowLoopback, lookup: deps.lookup });

    const isHlsUrl = classifyUrl(url).type === 'hls';
    let terminal = false;
    if (isHlsUrl) {
      // R2: a direct .m3u8 URL goes to yt-dlp (L1) first — yt-dlp handles master/media
      // playlists and EXT-X-MEDIA separate audio tracks. The built-in HLS downloader is
      // only a fallback when yt-dlp is unavailable or fails.
      const l1 = await runL1(url, options);
      adopt(l1);
      throwIfAborted(options.signal);
      terminal = isDefinitive(l1);
      if (!terminal) {
        try {
          const builtin = await runL0Hls(url, options);
          adopt(builtin);
          terminal = isDefinitive(builtin);
        } catch (err) {
          if (isCanceled(err)) throw err;
          layerErrors.push(toAppError(err));
        }
      }
    } else {
      // L0: direct media / manifest URLs.
      const l0 = await runL0(url, options);
      adopt(l0);
      throwIfAborted(options.signal);
      terminal = isDefinitive(l0) || (layersTried.includes('L0') && l0.candidates.length > 0);

      if (!terminal) {
        const known = isKnownSite(url);
        if (known) {
          const l1 = await runL1(url, options);
          adopt(l1);
          throwIfAborted(options.signal);
          terminal = isDefinitive(l1);
          if (!terminal) {
            // A login/geo/network failure from L1 does not stop L2 or L3.
            try {
              const l2 = await runL2(url, options);
              adopt(l2);
              terminal = isDefinitive(l2);
            } catch (err) {
              if (isCanceled(err)) throw err;
              layerErrors.push(toAppError(err));
            }
          }
        } else {
          const raced = await raceLayers(
            [
              { layer: 'L1', run: (signal) => runL1(url, { ...options, signal }) },
              { layer: 'L2', run: (signal) => runL2(url, { ...options, signal }) },
            ],
            options.signal,
          );
          for (const o of raced.outcomes) adopt(o);
          terminal = raced.winner !== null;
        }
      }
    }

    // L3: embedded Chromium fallback when no layer produced a candidate.
    // A .m3u8 URL is a manifest, never an HTML page — do not open it in the browser.
    const hasCandidates = all.some((c) => c.variants.length > 0 || c.playlist);
    if (!isHlsUrl && !terminal && !hasCandidates && !allDrm.size) {
      try {
        const l3 = await runL3(url, options);
        adopt(l3);
      } catch (err) {
        if (isCanceled(err)) throw err;
        layerErrors.push(toAppError(err));
      }
    }
  } catch (err) {
    if (isCanceled(err)) throw err;
    if (err instanceof AppError && err.code === 'E_URL_BLOCKED') throw err;
    layerErrors.push(toAppError(err));
  }

  // Defence-in-depth: every variant URL that will be requested later must be a public
  // http(s) address. Candidates whose URLs fail the policy are dropped here so a
  // private/loopback media URL can never reach the downloader.
  let rejectedFinal = 0;
  for (const c of all) {
    if (!c.variants.some((v) => v.url)) continue;
    const kept: Variant[] = [];
    for (const v of c.variants) {
      if (v.url && !(await isAllowedMediaUrl(v.url, deps.allowLoopback, deps.lookup))) {
        rejectedFinal += 1;
        continue;
      }
      kept.push(v);
    }
    c.variants = kept;
  }
  if (rejectedFinal > 0) notes.push(`已忽略 ${rejectedFinal} 个非公网/非法媒体地址`);

  const candidates = refineCandidates(all);
  const pageTitle = bestTitle(candidates, title);
  const marked = classifyMainMedia(candidates, { pageUrl: url, pageTitle });
  result.candidates = marked.candidates;
  result.filteredCount = marked.filteredCount;
  if (marked.filteredCount > 0) {
    notes.push(`已过滤 ${marked.filteredCount} 个疑似广告/推荐/无关媒体（可在“显示全部媒体”中查看）`);
  }
  result.drmSignals = Array.from(allDrm);
  result.title = pageTitle;
  result.loginRequired = loginRequired;
  result.captcha = captcha;
  result.browserUsed = layersTried.includes('L3');
  result.embeddedBrowserAvailable = browserAvailable;
  result.playlist = candidates.find((c) => c.playlist)?.playlist;
  result.note = notes.length > 0 ? notes.join('；') : undefined;

  if (candidates.length === 0) {
    let error: AppError;
    if (allDrm.size > 0) {
      error = new AppError('E_UNSUPPORTED_DRM', `内容受 DRM 保护（${Array.from(allDrm).join(', ')}），网兜不会绕过`);
    } else if (loginRequired || captcha) {
      error = new AppError('E_LOGIN_REQUIRED', captcha ? '页面要求验证码，需要你在应用内浏览器中完成验证' : '页面需要登录，请先在应用内登录后重试');
    } else {
      const priority: Array<AppError['code']> = ['E_ANALYSIS_TIMEOUT', 'E_NETWORK', 'E_TIMEOUT', 'E_GEO_BLOCKED', 'E_NOT_FOUND', 'E_UNSUPPORTED_DRM', 'E_LOGIN_REQUIRED', 'E_AUTH_EXPIRED', 'E_YTDLP_FAILED', 'E_BROWSER_UNAVAILABLE'];
      const picked = priority.map((code) => layerErrors.find((e) => e.code === code)).find(Boolean);
      error = picked ?? new AppError('E_NO_MEDIA', '这个页面没有找到可下载的媒体');
      if (browserAvailable === false && picked) {
        error = new AppError(error.code, `${error.message}（内嵌浏览器兜底不可用：${notes.join('；') || '未启用'}）`, { hint: error.hint, retryable: error.retryable });
      }
    }
    result.error = jobErrorFrom(error);
    if (allDrm.size > 0) result.drmSignals = Array.from(allDrm);
  } else if (result.drmSignals.length === 0) {
    // DRM signals may exist only inside flagged candidates.
    const flagged = candidates.flatMap((c) => c.drmSignals);
    if (flagged.length > 0) result.drmSignals = Array.from(new Set(flagged));
  }
  return result;
}

/** Count of usable non-DRM candidates; used by the service to decide auto vs choice. */
export function usableCandidateCount(candidates: Candidate[]): number {
  return candidates.filter((c) => isUsableCandidate(c)).length;
}

export { VIDEO_EXTS };
