// L2 static HTML analysis: find media URLs in <video>/<source>, Open Graph,
// twitter:player:stream, JSON-LD, and inline media configs. Pure string parsing
// (no DOM, no script execution) so it is safe and unit-testable.
import { detectDrmSignals } from './candidates';
import type { Candidate, MediaKind, Variant } from './types';
import { AUDIO_EXTS, classifyUrl, resolveHttpUrl, siteFromUrl, VIDEO_EXTS } from './url';

export interface HtmlParseResult {
  title?: string;
  site?: string;
  candidates: Candidate[];
  /** Hardware DRM is only reported for strong signals (see detectHtmlDrm). */
  drmSignals: string[];
  /** Weak, ambiguous DRM-related keywords — informational only, never reject candidates. */
  drmHints: string[];
  /** All distinct media URLs found, primary first. Only kept in memory. */
  mediaUrls: string[];
  playlistUrls: string[];
}

/**
 * Strong DRM markers: an actual EME call, a concrete key-system id, an HLS/MPD
 * encryption marker, or a FairPlay key URI. Generic words like "widevine",
 * "licenseUrl" or "encrypted-media" in page text/config are NOT enough to mark
 * plaintext media as DRM (they are returned as hints instead) — otherwise a page
 * that merely mentions DRM while exposing a plain MP4 would be wrongly rejected.
 */
const STRONG_HTML_DRM_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'eme-requestMediaKeySystemAccess', re: /requestMediaKeySystemAccess\s*\(/ },
  { name: 'eme-MediaKeys', re: /\bnew\s+MediaKeys\b|\bcreateMediaKeys\s*\(/ },
  { name: 'widevine-key-system', re: /com\.widevine\.alpha/i },
  { name: 'playready-key-system', re: /com\.microsoft\.playready/i },
  { name: 'fairplay-key-system', re: /com\.apple\.fps|com\.apple\.streamingkeydelivery|skd:\/\//i },
  { name: 'hls-session-key', re: /#EXT-X-SESSION-KEY/i },
  { name: 'hls-sample-aes', re: /METHOD\s*=\s*SAMPLE-AES|SAMPLE-AES-CTR/i },
  { name: 'mpd-content-protection', re: /<ContentProtection\b/i },
];

/** Returns strong DRM signals (candidate rejection) and weak hints (note only). */
export function detectHtmlDrm(html: string): { strong: string[]; weak: string[] } {
  const input = String(html ?? '');
  const strong = STRONG_HTML_DRM_PATTERNS.filter((p) => p.re.test(input)).map((p) => p.name);
  if (strong.length > 0) return { strong, weak: [] };
  return { strong: [], weak: detectDrmSignals(input) };
}

const MEDIA_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|ts|mp3|m4a|aac|flac|ogg|oga|opus|wav|m3u8|mpd)(?=$|[?#&"'\s<>])/i;

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;/gi, "'")
    .replace(/&#x2F;/gi, '/');
}

function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const m of tag.matchAll(re)) {
    const name = m[1].toLowerCase();
    const value = decodeEntities(m[3] ?? m[4] ?? m[5] ?? '');
    attrs[name] = value;
  }
  return attrs;
}

function extFromType(type: string | undefined): string {
  const t = (type ?? '').split(';')[0].trim().toLowerCase();
  if (!t) return '';
  if (t === 'application/vnd.apple.mpegurl' || t === 'application/x-mpegurl' || t === 'audio/mpegurl') return 'm3u8';
  if (t === 'application/dash+xml') return 'mpd';
  if (t === 'video/mp4') return 'mp4';
  if (t === 'video/webm') return 'webm';
  if (t === 'video/quicktime') return 'mov';
  if (t === 'video/x-matroska') return 'mkv';
  if (t === 'video/mp2t') return 'ts';
  if (t === 'audio/mpeg') return 'mp3';
  if (t === 'audio/mp4' || t === 'audio/x-m4a') return 'm4a';
  if (t === 'audio/aac') return 'aac';
  if (t === 'audio/flac') return 'flac';
  if (t === 'audio/ogg') return 'ogg';
  if (t === 'audio/wav' || t === 'audio/x-wav') return 'wav';
  return '';
}

function extFor(url: string, type?: string): { ext: string; kind: MediaKind; manifest: 'hls' | 'dash' | null } {
  const fromType = extFromType(type);
  const cls = classifyUrl(url);
  const ext = (fromType || cls.ext || '').toLowerCase();
  // classifyUrl maps HLS/DASH manifests to a generic 'mp4' ext, so use its type as well.
  if (cls.type === 'hls' || ext === 'm3u8') return { ext: 'mp4', kind: 'video', manifest: 'hls' };
  if (cls.type === 'dash' || ext === 'mpd') return { ext: 'mp4', kind: 'video', manifest: 'dash' };
  if (AUDIO_EXTS.has(ext)) return { ext, kind: 'audio', manifest: null };
  if (VIDEO_EXTS.has(ext)) return { ext, kind: 'video', manifest: null };
  return { ext: ext || 'mp4', kind: ext ? (AUDIO_EXTS.has(ext) ? 'audio' : 'video') : 'video', manifest: null };
}

function collectMediaTagVariants(html: string, pageUrl: string): Variant[] {
  const variants: Variant[] = [];
  const push = (src: string | undefined, type?: string, note?: string): void => {
    if (!src) return;
    const url = resolveHttpUrl(pageUrl, src);
    if (!url) return;
    const info = extFor(url, type);
    variants.push({
      id: `html-${variants.length + 1}`,
      url,
      kind: info.kind,
      ext: info.ext,
      container: info.ext,
      protocol: info.manifest ?? 'http',
      audioOnly: info.kind === 'audio',
      note,
    });
  };
  // <video ...> tags (including data-src lazy attributes)
  for (const m of html.matchAll(/<video\b([^>]*)>/gi)) {
    const attrs = parseAttrs(m[1]);
    push(attrs.src, attrs.type);
    push(attrs['data-src'], attrs.type);
    push(attrs['data-video-src'], attrs.type);
  }
  // <source ...> tags (inside or outside video)
  for (const m of html.matchAll(/<source\b([^>]*)>/gi)) {
    const attrs = parseAttrs(m[1]);
    push(attrs.src, attrs.type);
    push(attrs['data-src'], attrs.type);
  }
  // <audio ...>
  for (const m of html.matchAll(/<audio\b([^>]*)>/gi)) {
    const attrs = parseAttrs(m[1]);
    push(attrs.src, attrs.type);
  }
  return variants;
}

function collectMetaVariants(html: string, pageUrl: string): Variant[] {
  const variants: Variant[] = [];
  for (const m of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = parseAttrs(m[1]);
    const key = (attrs.property ?? attrs.name ?? attrs.itemprop ?? '').toLowerCase();
    if (!['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream'].includes(key)) continue;
    const url = resolveHttpUrl(pageUrl, attrs.content);
    if (!url) continue;
    const info = extFor(url, undefined);
    variants.push({
      id: `html-meta-${variants.length + 1}`,
      url,
      kind: info.kind,
      ext: info.ext,
      container: info.ext,
      protocol: info.manifest ?? 'http',
      audioOnly: info.kind === 'audio',
      note: key,
    });
  }
  return variants;
}

function findJsonLdMediaUrls(html: string): string[] {
  const urls: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = m[1].trim();
    try {
      const data: unknown = JSON.parse(raw);
      const walk = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        const obj = node as Record<string, unknown>;
        const type = String(obj['@type'] ?? '');
        if (/video/i.test(type)) {
          if (typeof obj.contentUrl === 'string') urls.push(obj.contentUrl);
          if (typeof obj.thumbnailUrl === 'string') {
            /* thumbnails are not media, skip */
          }
        }
        for (const value of Object.values(obj)) {
          if (value && typeof value === 'object') walk(value);
        }
      };
      walk(data);
    } catch {
      // Malformed JSON-LD: fall back to grabbing contentUrl strings.
      for (const cm of m[1].matchAll(/"contentUrl"\s*:\s*"([^"]+)"/g)) urls.push(cm[1].replace(/\\\//g, '/'));
    }
  }
  return urls;
}

function findInlineMediaUrls(html: string): string[] {
  const normalized = html.replace(/\\u002F/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const urls: string[] = [];
  // Quoted absolute or root-relative media URLs (covers inline player configs).
  const quoted = /["']((?:https?:)?\/\/[^"'<>\s\\]+?\.(?:m3u8|mpd|mp4|m4v|webm|mov|mp3|m4a|aac|flac|ogg|oga|opus|wav)(?:\?[^"'<>\s\\]*)?)["']/gi;
  for (const m of normalized.matchAll(quoted)) urls.push(m[1]);
  const quotedRel = /["'](\/[^"'<>\s\\]+?\.(?:m3u8|mpd|mp4|m4v|webm|mov|mp3|m4a|aac|flac|ogg|oga|opus|wav)(?:\?[^"'<>\s\\]*)?)["']/gi;
  for (const m of normalized.matchAll(quotedRel)) urls.push(m[1]);
  // Bare URLs in scripts/attributes.
  const bare = /(?:^|[\s"'(=,])(https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mpd|mp4|m4v|webm|mov|mp3|m4a|aac|flac|ogg|oga|opus|wav)(?:\?[^\s"'<>\\]*)?)/gi;
  for (const m of normalized.matchAll(bare)) urls.push(m[1]);
  return urls;
}

function extractTitle(html: string): string | undefined {
  const og = html.match(/<meta\b[^>]*(?:property|name)\s*=\s*["'](?:og:title|twitter:title)["'][^>]*content\s*=\s*["']([^"']+)["']/i)
    ?? html.match(/<meta\b[^>]*content\s*=\s*["']([^"']+)["'][^>]*(?:property|name)\s*=\s*["'](?:og:title|twitter:title)["']/i);
  if (og) return decodeEntities(og[1]).trim().slice(0, 200);
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (title) return decodeEntities(title[1]).replace(/\s+/g, ' ').trim().slice(0, 200);
  return undefined;
}

function isPlaylistUrl(url: string): boolean {
  try {
    const ext = (new URL(url).pathname.split('.').pop() ?? '').toLowerCase();
    return ext === 'm3u8' || ext === 'mpd';
  } catch {
    return false;
  }
}

/**
 * Parse a static HTML page into candidates. Primary candidate = <video>/<source>/og:video/
 * twitter:player:stream variants (alternatives of the page's main media). JSON-LD and inline
 * config URLs become separate, lower-confidence candidates.
 */
export function parseHtmlPage(html: string, pageUrl: string): HtmlParseResult {
  const input = String(html ?? '');
  const title = extractTitle(input);
  const site = siteFromUrl(pageUrl);
  const drm = detectHtmlDrm(input);
  const drmSignals = drm.strong;
  const drmHints = drm.weak;
  const primary: Variant[] = [];
  const seen = new Set<string>();
  const addVariants = (variants: Variant[], target: Variant[]): void => {
    for (const v of variants) {
      if (!v.url || seen.has(v.url)) continue;
      seen.add(v.url);
      target.push(v);
    }
  };
  addVariants(collectMetaVariants(input, pageUrl), primary);
  addVariants(collectMediaTagVariants(input, pageUrl), primary);

  const mediaUrls: string[] = [];
  const playlistUrls: string[] = [];
  const collect = (url: string, into: Variant[]): void => {
    if (!url || seen.has(url)) return;
    if (!MEDIA_EXT_RE.test(url) && !isPlaylistUrl(url)) return;
    const info = extFor(url, undefined);
    seen.add(url);
    into.push({
      id: `html-inline-${into.length + 1}`,
      url,
      kind: info.kind,
      ext: info.ext,
      container: info.ext,
      protocol: info.manifest ?? 'http',
      audioOnly: info.kind === 'audio',
      note: '内联配置',
    });
  };

  const candidates: Candidate[] = [];
  if (primary.length > 0) {
    candidates.push({
      id: 'html-primary',
      source: 'html',
      engine: primary.some((v) => v.protocol === 'hls') ? 'hls' : primary.some((v) => v.protocol === 'dash') ? 'yt-dlp' : 'direct',
      kind: primary.every((v) => v.kind === 'audio') ? 'audio' : 'video',
      pageUrl,
      title,
      site,
      drm: drmSignals.length > 0,
      drmSignals,
      confidence: 0.88,
      context: { referer: pageUrl, session: 'analysis' },
      variants: primary,
      note: '页面 video/source/og:video',
    });
    for (const v of primary) if (v.url) mediaUrls.push(v.url);
  }

  // JSON-LD contentUrl → separate candidates
  for (const raw of findJsonLdMediaUrls(input)) {
    const url = resolveHttpUrl(pageUrl, raw);
    if (!url) continue;
    const variants: Variant[] = [];
    collect(url, variants);
    if (variants.length === 0) continue;
    const v = variants[0];
    candidates.push({
      id: `html-ld-${candidates.length + 1}`,
      source: 'html',
      engine: v.protocol === 'hls' ? 'hls' : v.protocol === 'dash' ? 'yt-dlp' : 'direct',
      kind: v.kind,
      pageUrl,
      title,
      site,
      drm: drmSignals.length > 0,
      drmSignals,
      confidence: 0.7,
      context: { referer: pageUrl, session: 'analysis' },
      variants,
      note: 'JSON-LD',
    });
    if (v.url) mediaUrls.push(v.url);
    if (v.protocol === 'hls' || v.protocol === 'dash') if (v.url) playlistUrls.push(v.url);
  }

  // Inline configs → separate candidates
  for (const raw of findInlineMediaUrls(input)) {
    const url = resolveHttpUrl(pageUrl, raw);
    if (!url) continue;
    const variants: Variant[] = [];
    collect(url, variants);
    if (variants.length === 0) continue;
    const v = variants[0];
    candidates.push({
      id: `html-inline-c-${candidates.length + 1}`,
      source: 'html',
      engine: v.protocol === 'hls' ? 'hls' : v.protocol === 'dash' ? 'yt-dlp' : 'direct',
      kind: v.kind,
      pageUrl,
      title,
      site,
      drm: drmSignals.length > 0,
      drmSignals,
      confidence: 0.55,
      context: { referer: pageUrl, session: 'analysis' },
      variants,
      note: '内联媒体配置',
    });
    if (v.url) mediaUrls.push(v.url);
    if (v.protocol === 'hls' || v.protocol === 'dash') if (v.url) playlistUrls.push(v.url);
  }

  return { title, site, candidates, drmSignals, drmHints, mediaUrls, playlistUrls };
}

export { isPlaylistUrl };
