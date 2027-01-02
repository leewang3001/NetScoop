// Multi-signal main-media classification (user revision m02054).
// Goal: keep the page's main video and mark ads/promos/recommended videos/embedded third-party
// videos/standalone MP3s as main=false. Nothing is deleted here: filtered candidates stay in
// `job.candidates` (with main=false + reasons) and can be revealed via "显示全部媒体".
// Rules/thresholds are documented in docs/MAIN_MEDIA_FILTERING.md.
import { isAdHost } from './candidates';
import type { Candidate } from './types';

/** Generic ad-network host labels (token-delimited), complementing the exact ad-host list. */
export const AD_HOST_TOKEN_RE = /(?:^|[.-])(ads?|adserver|adservice|adnet|adnetwork|adcdn|adform|adroll|adsystem|adnxs|advertising|advert|promo|sponsor|analytics|tracking|tracker|telemetry|pixel)(?:[.-]|$)/i;

/** Ad/promo/recommend/analytics keywords in URL paths or query values (delimiter-aware). */
export const AD_MEDIA_KEYWORD_RE = /(?:^|[/._-]|[?&=])(ad|ads|advert|advertisement|preroll|midroll|postroll|promo|promotion|sponsor|sponsored|banner|tracking|tracker|pixel|impression|popunder|popup|recommend|recommended|related|sidebar|widget|outstream|vast|vpaid)(?:[/._-]|$|[?&=])/i;

const GENERIC_TOKENS = new Set([
  'watch', 'video', 'videos', 'page', 'html', 'htm', 'index', 'embed', 'player', 'share', 'media',
  'content', 'play', 'file', 'files', 'download', 'downloads', 'www', 'http', 'https', 'com', 'net',
  'org', 'video', 'stream', 'streams', 'view', 'clip', 'clips', 'movie', 'movies', 'main', 'default',
]);

function safeUrl(raw: string | undefined): URL | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

function hostOf(raw: string | undefined): string | undefined {
  return safeUrl(raw)?.hostname.toLowerCase();
}

function deepLower(raw: string): string {
  let out = raw;
  try {
    out = decodeURIComponent(raw);
  } catch {
    // keep raw
  }
  return out.toLowerCase();
}

/** True when a URL hostname contains an ad/promo/analytics token (not just the known blocklist). */
export function hasAdHostToken(url: string | undefined): boolean {
  const host = hostOf(url);
  if (!host) return false;
  return AD_HOST_TOKEN_RE.test(host) || isAdHost(url);
}

/** True when a URL path/query carries an ad/promo/recommended/analytics keyword token. */
export function hasAdMediaKeyword(url: string | undefined): boolean {
  const u = safeUrl(url);
  if (!u) return false;
  const text = deepLower(`${u.pathname}${u.search}`);
  return AD_MEDIA_KEYWORD_RE.test(text);
}

function isAudioOnlyCandidate(c: Candidate): boolean {
  if (c.kind === 'audio') return true;
  return c.variants.length > 0 && c.variants.every((v) => v.kind === 'audio' || v.audioOnly === true);
}

function hasVideoVariant(c: Candidate): boolean {
  return c.variants.some((v) => v.kind === 'video' && !v.audioOnly);
}

function variantUrls(c: Candidate): string[] {
  const out: string[] = [];
  for (const v of c.variants) {
    if (v.url) out.push(v.url);
    if (v.audioUrl) out.push(v.audioUrl);
  }
  return out;
}

function normalizePageKey(rawUrl: string | undefined): string {
  const u = safeUrl(rawUrl);
  if (!u) return (rawUrl ?? '').trim();
  return `${u.hostname.toLowerCase()}${u.pathname}${u.search}`;
}

/** Tokens from the page URL (path segments / query values) and title that identify the page's media. */
function pageIdentityTokens(pageUrl: string | undefined, pageTitle: string | undefined): string[] {
  const tokens = new Set<string>();
  const u = safeUrl(pageUrl);
  if (u) {
    for (const seg of u.pathname.split('/')) {
      const t = deepLower(seg).replace(/\.(html?|php|aspx?|jsp)$/i, '');
      if (t.length >= 3 && !GENERIC_TOKENS.has(t)) tokens.add(t);
    }
    for (const [, v] of u.searchParams) {
      const t = deepLower(v).trim();
      if (t.length >= 3 && t.length <= 80 && !/^https?:/.test(t) && !GENERIC_TOKENS.has(t)) tokens.add(t);
    }
  }
  if (pageTitle) {
    for (const m of pageTitle.toLowerCase().matchAll(/[\p{L}\p{N}]{4,}/gu)) {
      if (!GENERIC_TOKENS.has(m[0])) tokens.add(m[0]);
    }
  }
  return [...tokens].slice(0, 24);
}

function identityMatch(c: Candidate, ctx: MainMediaContext): boolean {
  const tokens = pageIdentityTokens(ctx.pageUrl, ctx.pageTitle);
  if (tokens.length === 0) return false;
  const mainKey = normalizePageKey(ctx.pageUrl);
  const parts: string[] = [];
  if (c.pageUrl && normalizePageKey(c.pageUrl) !== mainKey) parts.push(deepLower(c.pageUrl));
  for (const u of variantUrls(c)) parts.push(deepLower(u));
  if (parts.length === 0) return false;
  const haystack = parts.join(' ');
  return tokens.some((t) => t.length >= 3 && haystack.includes(t));
}

export interface MainMediaContext {
  pageUrl?: string;
  pageTitle?: string;
}

export interface MainMediaResult {
  candidates: Candidate[];
  filteredCount: number;
  mainCount: number;
}

const CONFIDENCE_THRESHOLD = 0.5;

/** Compute hard filter reasons (empty array = not hard-filtered). */
function hardReasonsFor(c: Candidate, ctx: MainMediaContext): string[] {
  const reasons: string[] = [];
  const signals = c.mainSignals ?? [];
  const directLike = c.source === 'direct' || signals.includes('direct-url');
  if (directLike) return reasons;

  if (signals.includes('iframe-ad')) reasons.push('iframe-ad');
  else if (signals.includes('iframe-third-party')) reasons.push('iframe-embedded');
  if (signals.includes('third-party-frame')) reasons.push('iframe-embedded');
  if (signals.includes('third-party-initiator')) reasons.push('third-party');

  const mainKey = normalizePageKey(ctx.pageUrl);
  const urls = [
    ...variantUrls(c),
    ...(c.pageUrl && normalizePageKey(c.pageUrl) !== mainKey ? [c.pageUrl] : []),
  ];
  if (urls.some((u) => hasAdHostToken(u))) reasons.push('ad-host');
  // Path/query keyword rule: page-derived candidates only (yt-dlp entries are formats of the
  // current URL itself; their URLs are signed CDN links, so a keyword would be a false hit).
  if (c.source !== 'yt-dlp' && urls.some((u) => hasAdMediaKeyword(u))) reasons.push('ad-keyword');
  return Array.from(new Set(reasons));
}

/**
 * Classify every candidate as main (true) or filtered (false), adding mainScore/mainSignals/
 * filterReasons. Candidates are never dropped. Playlist candidates are left untouched.
 */
export function classifyMainMedia(candidates: Candidate[], ctx: MainMediaContext = {}): MainMediaResult {
  const pageHost = hostOf(ctx.pageUrl);
  const mainKey = normalizePageKey(ctx.pageUrl);
  const hasAnyVideo = candidates.some((c) => c.kind !== 'playlist' && c.variants.length > 0 && hasVideoVariant(c));
  const nonPlaylist = candidates.filter((c) => c.kind !== 'playlist' && c.variants.length > 0);
  const soleCandidate = nonPlaylist.length === 1;

  interface Scored {
    candidate: Candidate;
    reasons: string[];
    score: number;
    audioOnly: boolean;
  }
  const scored: Scored[] = [];

  for (const c of candidates) {
    if (c.kind === 'playlist') {
      scored.push({ candidate: { ...c }, reasons: [], score: c.confidence, audioOnly: false });
      continue;
    }
    const signals = c.mainSignals ?? [];
    const reasons = hardReasonsFor(c, ctx);
    const audioOnly = isAudioOnlyCandidate(c);
    if (audioOnly && hasAnyVideo) reasons.push('unrelated-audio');

    const urls = [...variantUrls(c), ...(c.pageUrl ? [c.pageUrl] : [])];
    const hosts = urls.map((u) => hostOf(u)).filter((h): h is string => Boolean(h));
    const sameHost = pageHost !== undefined && hosts.some((h) => h === pageHost);
    const crossOrigin = pageHost !== undefined && hosts.some((h) => h !== pageHost);
    const identity = identityMatch(c, ctx);

    let score = c.confidence;
    if (sameHost) score += 0.05;
    if (identity) score += 0.1;
    if (signals.some((s) => s === 'html-video-tag' || s === 'og-video' || s === 'ytdlp-main-entry' || s === 'hls-manifest')) score += 0.05;
    if ((c.durationSec ?? 0) >= 20) score += 0.05;
    if (c.variants.some((v) => v.acodec !== undefined && v.acodec !== '' && !/^none$/i.test(v.acodec))) score += 0.03;
    if (signals.includes('dom-main-document')) score += 0.08;
    if (signals.includes('browser-main-frame')) score += 0.05;
    if (crossOrigin && !identity) score -= 0.05;
    if (signals.includes('json-ld') || signals.includes('inline-config')) score -= 0.03;
    score = Math.max(0, Math.min(1, Math.round(score * 1000) / 1000));

    // A candidate whose only hard reason is a keyword hit and which is the sole media on the
    // page is kept as the main media: a lone candidate must never be filtered out.
    if (soleCandidate && reasons.length > 0 && reasons.every((r) => r === 'ad-keyword' || r === 'unrelated-audio')) {
      if (!(audioOnly && hasAnyVideo)) reasons.length = 0;
    }
    scored.push({ candidate: { ...c }, reasons, score, audioOnly });
  }

  // Decide main flags: hard-filtered candidates are never main. Among the rest, score must
  // reach the threshold; if nobody reaches it, keep the single best non-hard candidate as
  // the main media (uncertain but not disqualified) so the sole main video is never lost.
  let anyMain = false;
  for (const s of scored) {
    if (s.candidate.kind === 'playlist') {
      s.candidate.main = true;
      continue;
    }
    s.candidate.main = s.reasons.length === 0 && s.score >= CONFIDENCE_THRESHOLD;
    if (s.candidate.main) anyMain = true;
  }
  if (!anyMain) {
    const elig = scored
      .filter((s) => s.candidate.kind !== 'playlist' && s.reasons.length === 0)
      .sort((a, b) => b.score - a.score);
    if (elig.length > 0) elig[0].candidate.main = true;
  }

  const out = scored.map((s) => {
    const candidate = s.candidate;
    if (candidate.kind === 'playlist') {
      candidate.main = true;
      candidate.filterReasons = [];
      candidate.mainScore = s.score;
      return candidate;
    }
    candidate.filterReasons = candidate.main ? [] : s.reasons.length > 0 ? s.reasons : ['low-confidence'];
    candidate.mainScore = s.score;
    return candidate;
  });

  const mainCount = out.filter((c) => c.kind !== 'playlist' && c.main !== false).length;
  const filteredCount = out.filter((c) => c.kind !== 'playlist' && c.main === false).length;
  return { candidates: out, filteredCount, mainCount };
}

/** Human-readable label for a filter reason (UI badges and logs). */
export function filterReasonLabel(reason: string): string {
  switch (reason) {
    case 'ad-host':
      return '广告/推广域名';
    case 'ad-keyword':
      return '广告/推广路径关键词';
    case 'iframe-ad':
      return '广告 iframe';
    case 'iframe-embedded':
      return '其他内嵌/第三方 iframe 媒体';
    case 'third-party':
      return '第三方/广告发起者';
    case 'unrelated-audio':
      return '无关音频/独立 MP3';
    case 'low-confidence':
      return '置信度不足';
    default:
      return reason;
  }
}
