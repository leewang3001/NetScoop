// HLS/DASH manifest parsing (pure functions). HLS VOD (TS/fMP4, AES-128) is supported;
// SAMPLE-AES / SESSION-KEY / DRM and live playlists are rejected.

export interface HlsKey {
  method: string;
  uri?: string;
  iv?: string;
}

export interface HlsSegment {
  url: string;
  duration: number;
  sequence: number;
  key?: HlsKey;
  mapUrl?: string;
}

export interface HlsMediaPlaylist {
  segments: HlsSegment[];
  durationSec: number;
  endList: boolean;
  live: boolean;
  mediaSequence: number;
  targetDuration?: number;
  mapUrl?: string;
  keys: HlsKey[];
  drmSignals: string[];
}

export interface HlsMasterVariant {
  url: string;
  bandwidth?: number;
  width?: number;
  height?: number;
  codecs?: string;
  audio?: string;
  name?: string;
}

export interface HlsAudioRendition {
  name?: string;
  language?: string;
  /** GROUP-ID this rendition belongs to (matched against HlsMasterVariant.audio). */
  group?: string;
  uri?: string;
  default?: boolean;
}

export interface HlsParsed {
  isMaster: boolean;
  variants?: HlsMasterVariant[];
  audioRenditions?: HlsAudioRendition[];
  media?: HlsMediaPlaylist;
  drmSignals: string[];
}

export interface MpdInfo {
  drmSignals: string[];
  live: boolean;
  type?: string;
  videoCodecs: string[];
  audioCodecs: string[];
}

function parseAttrs(input: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("(?:[^"\\]|\\.)*"|[^,]*)/gi;
  for (const m of input.matchAll(re)) {
    const name = m[1].toUpperCase();
    let value = m[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[name] = value;
  }
  return attrs;
}

function resolveUrl(base: string, ref: string): string | null {
  try {
    const value = String(ref ?? '').trim();
    if (!value) return null;
    return new URL(value, base).toString();
  } catch {
    return null;
  }
}

function drmFromKeyAttrs(attrs: Record<string, string>): string | null {
  const method = (attrs.METHOD ?? '').toUpperCase();
  if (method.includes('SAMPLE-AES')) return `sample-aes`;
  if (method === '' || method === 'NONE' || method === 'AES-128') return null;
  return `unsupported-key:${method}`;
}

function parseMediaPlaylist(text: string, baseUrl: string, forcedDrm: string[] = []): HlsMediaPlaylist {
  const lines = text.split(/\r?\n/);
  const segments: HlsSegment[] = [];
  const keys: HlsKey[] = [];
  const drmSignals = new Set<string>(forcedDrm);
  let mediaSequence = 0;
  let targetDuration: number | undefined;
  let endList = false;
  let playlistType = '';
  let mapUrl: string | undefined;
  let currentKey: HlsKey | undefined;
  let pendingDuration: number | null = null;
  let sequence = 0;
  let total = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.split(':')[1] ?? 0) || 0;
      sequence = mediaSequence;
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.split(':')[1] ?? 0) || undefined;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = (line.split(':')[1] ?? '').trim().toUpperCase();
    } else if (line === '#EXT-X-ENDLIST') {
      endList = true;
    } else if (line.startsWith('#EXT-X-SESSION-KEY')) {
      drmSignals.add('session-key');
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttrs(line.slice('#EXT-X-KEY:'.length));
      const drm = drmFromKeyAttrs(attrs);
      if (drm) drmSignals.add(drm);
      const method = (attrs.METHOD ?? 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = undefined;
      } else {
        const uri = attrs.URI ? resolveUrl(baseUrl, attrs.URI) ?? undefined : undefined;
        currentKey = { method, uri, iv: attrs.IV };
        keys.push(currentKey);
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttrs(line.slice('#EXT-X-MAP:'.length));
      mapUrl = attrs.URI ? resolveUrl(baseUrl, attrs.URI) ?? undefined : undefined;
    } else if (line.startsWith('#EXTINF:')) {
      const duration = Number(line.slice('#EXTINF:'.length).split(',')[0]);
      pendingDuration = Number.isFinite(duration) ? duration : 0;
    } else if (line.startsWith('#')) {
      // Other tags (e.g. EXT-X-PROGRAM-DATE-TIME) are ignored.
    } else {
      const url = resolveUrl(baseUrl, line);
      if (url) {
        const duration = pendingDuration ?? 0;
        segments.push({ url, duration, sequence, key: currentKey, mapUrl });
        sequence += 1;
        total += duration;
      }
      pendingDuration = null;
    }
  }
  const live = !endList && playlistType !== 'VOD';
  return {
    segments,
    durationSec: total,
    endList,
    live,
    mediaSequence,
    targetDuration,
    mapUrl,
    keys,
    drmSignals: Array.from(drmSignals),
  };
}

function parseMaster(text: string, baseUrl: string): HlsParsed {
  const lines = text.split(/\r?\n/);
  const variants: HlsMasterVariant[] = [];
  const audioRenditions: HlsAudioRendition[] = [];
  const drmSignals = new Set<string>();
  let pending: Record<string, string> | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-SESSION-KEY')) drmSignals.add('session-key');
    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttrs(line.slice('#EXT-X-KEY:'.length));
      const drm = drmFromKeyAttrs(attrs);
      if (drm) drmSignals.add(drm);
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = parseAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
      // CODECS attr may itself contain SAMPLE-AES references in some DRM streams.
      if (/SAMPLE-AES/i.test(pending.CODECS ?? '')) drmSignals.add('sample-aes');
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttrs(line.slice('#EXT-X-MEDIA:'.length));
      if ((attrs.TYPE ?? '').toUpperCase() === 'AUDIO') {
        audioRenditions.push({
          name: attrs.NAME,
          language: attrs.LANGUAGE,
          group: attrs['GROUP-ID'],
          uri: attrs.URI ? resolveUrl(baseUrl, attrs.URI) ?? undefined : undefined,
          default: (attrs.DEFAULT ?? '').toUpperCase() === 'YES',
        });
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    if (pending) {
      const url = resolveUrl(baseUrl, line);
      if (url) {
        const res = pending.RESOLUTION;
        let width: number | undefined;
        let height: number | undefined;
        if (res) {
          const m = /^(\d+)x(\d+)$/i.exec(res);
          if (m) {
            width = Number(m[1]);
            height = Number(m[2]);
          }
        }
        variants.push({
          url,
          bandwidth: pending.BANDWIDTH ? Number(pending.BANDWIDTH) : undefined,
          width,
          height,
          codecs: pending.CODECS,
          audio: pending.AUDIO,
        });
      }
      pending = null;
    }
  }
  variants.sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0) || (b.height ?? 0) - (a.height ?? 0));
  return { isMaster: variants.length > 0, variants, audioRenditions, drmSignals: Array.from(drmSignals) };
}

/** Parse an m3u8 document (master or media playlist). */
export function parseHls(text: string, baseUrl: string): HlsParsed {
  const input = String(text ?? '');
  if (!input.includes('#EXTM3U')) {
    return { isMaster: false, drmSignals: [] };
  }
  const hasStreamInf = /#EXT-X-STREAM-INF:/i.test(input);
  const hasMediaSegments = /#EXTINF:/i.test(input);
  if (hasStreamInf && !hasMediaSegments) {
    return parseMaster(input, baseUrl);
  }
  if (hasStreamInf) {
    // Unusual hybrid: treat as master if stream-inf exists.
    const master = parseMaster(input, baseUrl);
    return master;
  }
  return { isMaster: false, media: parseMediaPlaylist(input, baseUrl), drmSignals: [] };
}

/** Parse a media playlist directly (used by the HLS downloader with the selected variant URL). */
export function parseHlsMediaPlaylist(text: string, baseUrl: string, inheritedDrm: string[] = []): HlsMediaPlaylist {
  return parseMediaPlaylist(String(text ?? ''), baseUrl, inheritedDrm);
}

/** Minimal DASH MPD inspection: DRM (ContentProtection), live (type=dynamic) and codec hints. */
export function parseMpd(text: string): MpdInfo {
  const input = String(text ?? '');
  const drmSignals: string[] = [];
  if (/<ContentProtection\b/i.test(input)) drmSignals.push('content-protection');
  if (/urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i.test(input)) drmSignals.push('widevine');
  if (/urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95/i.test(input)) drmSignals.push('playready');
  if (/urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2/i.test(input)) drmSignals.push('fairplay');
  const typeMatch = /<MPD\b[^>]*\btype\s*=\s*["']([^"']+)["']/i.exec(input);
  const type = typeMatch?.[1]?.toLowerCase();
  const videoCodecs: string[] = [];
  const audioCodecs: string[] = [];
  for (const m of input.matchAll(/<Representation\b[^>]*\bcodecs\s*=\s*["']([^"']+)["']/gi)) videoCodecs.push(m[1]);
  for (const m of input.matchAll(/<AdaptationSet\b[^>]*\bcodecs\s*=\s*["']([^"']+)["']/gi)) audioCodecs.push(m[1]);
  return { drmSignals: Array.from(new Set(drmSignals)), live: type === 'dynamic', type, videoCodecs, audioCodecs };
}

/** Video/audio MIME hint for HLS segment concatenation. */
export function hlsIsFmp4(mapUrl: string | undefined): boolean {
  return Boolean(mapUrl);
}
