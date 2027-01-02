// Candidate model helpers: DRM detection, filtering, quality selection and auto/choice decision.
// All rules here are pure functions so they are covered by unit tests.
import type { Candidate, ContainerPreference, QualityPreset, Variant } from './types';

// ---------- DRM detection ----------

const DRM_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'widevine', re: /\bwidevine\b/i },
  { name: 'playready', re: /\bplayready\b/i },
  { name: 'fairplay', re: /\bfairplay\b/i },
  { name: 'fairplay-key-uri', re: /skd:\/\//i },
  { name: 'fairplay-cert', re: /com\.apple\.streamingkeydelivery/i },
  { name: 'sample-aes', re: /SAMPLE-AES/i },
  { name: 'session-key', re: /#EXT-X-SESSION-KEY/i },
  { name: 'content-protection', re: /\bContentProtection\b/ },
  { name: 'ytdlp-has-drm', re: /"has_drm"\s*:\s*true/ },
  { name: 'eme', re: /requestMediaKeySystemAccess|encryptedmedia|encrypted-media/i },
  { name: 'license-url', re: /licenseUrl|licenseRequest|widevineLicense|playreadyLicense/i },
];

/** Return the names of strong DRM indicators found in arbitrary text (HTML/manifest/yt-dlp JSON). */
export function detectDrmSignals(text: string): string[] {
  const found: string[] = [];
  const input = String(text ?? '');
  if (!input) return found;
  for (const { name, re } of DRM_PATTERNS) {
    if (re.test(input)) found.push(name);
  }
  return found;
}

export function isDrmProtected(text: string): boolean {
  return detectDrmSignals(text).length > 0;
}

// ---------- filtering ----------

const AD_HOST_RE = /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.[a-z.]+|adsystem\.com|amazon-adsystem\.com|scorecardresearch\.com|taboola\.com|outbrain\.com|adnxs\.com|criteo\.com|pubmatic\.com|rubiconproject\.com|openx\.net|zedo\.com|moatads\.com)$/i;

export const MIN_MEDIA_BYTES = 200 * 1024;
export const MIN_MEDIA_SECONDS = 5;

export function isAdHost(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return AD_HOST_RE.test(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** True when a variant represents actual downloadable media. */
export function isUsableVariant(v: Variant): boolean {
  if (v.drm || v.live) return false;
  if (!v.url && !v.formatId) return false;
  if (v.kind === 'image' || v.kind === 'playlist') return false;
  return true;
}

export function isUsableCandidate(c: Candidate): boolean {
  if (c.drm || c.kind === 'playlist' || c.kind === 'image') return false;
  return c.variants.some(isUsableVariant);
}

/** Remove ad-host variants, tiny files and live streams. Keeps everything else for user choice. */
export function filterVariants(c: Candidate): Variant[] {
  return c.variants.filter((v) => {
    if (v.live) return false;
    if (isAdHost(v.url)) return false;
    if (v.filesizeBytes !== undefined && v.filesizeBytes > 0 && v.filesizeBytes < MIN_MEDIA_BYTES && !v.formatId) return false;
    return true;
  });
}

/**
 * Normalise candidates before decision:
 *  - drop DRM-only and ad/tiny variants
 *  - de-duplicate variants by URL / formatId
 *  - drop candidates that end up with no variants
 *  - sort by confidence (desc) then by best quality heuristic
 * DRM-protected candidates are kept (flagged) so the pipeline can report E_UNSUPPORTED_DRM.
 */
export function refineCandidates(candidates: Candidate[]): Candidate[] {
  const out: Candidate[] = [];
  for (const c of candidates) {
    const seen = new Set<string>();
    const variants = filterVariants(c).filter((v) => {
      const key = `${v.formatId ?? ''}|${v.url ?? ''}|${v.height ?? ''}|${v.ext}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const drm = c.drm || variants.length > 0 && variants.every((v) => v.drm);
    const next: Candidate = { ...c, variants, drm };
    if (next.drm || next.kind === 'playlist' || next.variants.length > 0) out.push(next);
  }
  out.sort((a, b) => b.confidence - a.confidence || bestHeight(b) - bestHeight(a));
  return out;
}

function bestHeight(c: Candidate): number {
  let h = 0;
  for (const v of c.variants) h = Math.max(h, v.height ?? 0);
  return h;
}

// ---------- quality selection ----------

const CONTAINER_RANK: Record<string, number> = { mp4: 5, m4v: 4, mov: 3, webm: 2, mkv: 1, ts: 1 };
const VCODEC_RANK = (codec?: string): number => {
  const c = (codec ?? '').toLowerCase();
  if (!c) return 2;
  if (/(^|,)(avc1|h264|x264|avc)/.test(c)) return 3;
  if (c.includes('h265') || c.includes('hevc')) return 1;
  if (c.includes('av01') || c.includes('av1')) return 1;
  if (c.includes('vp9') || c.includes('vp09')) return 1;
  if (c.includes('vp8')) return 0;
  return 1;
};
const ACODEC_RANK = (codec?: string): number => {
  const c = (codec ?? '').toLowerCase();
  if (!c) return 2;
  if (/(^|,)(mp4a|aac)/.test(c)) return 3;
  if (c.includes('opus')) return 2;
  if (c.includes('mp3')) return 1;
  return 1;
};

export interface SelectionResult {
  variant: Variant;
  /** True when the preset cap could not be met and a higher resolution was selected. */
  onlyHigher: boolean;
  /** True when audio-only was requested but only a muxed stream exists (no transcoding). */
  noAudioOnly: boolean;
  note?: string;
}

function compareQuality(a: Variant, b: Variant, preset: QualityPreset): number {
  const ah = a.height ?? 0;
  const bh = b.height ?? 0;
  if (preset !== 'audio' && ah !== bh) return bh - ah;
  const aContainer = CONTAINER_RANK[(a.container ?? a.ext ?? '').toLowerCase()] ?? 0;
  const bContainer = CONTAINER_RANK[(b.container ?? b.ext ?? '').toLowerCase()] ?? 0;
  if (aContainer !== bContainer) return bContainer - aContainer;
  const av = VCODEC_RANK(a.vcodec);
  const bv = VCODEC_RANK(b.vcodec);
  if (preset !== 'audio' && av !== bv) return bv - av;
  const aa = ACODEC_RANK(a.acodec);
  const ba = ACODEC_RANK(b.acodec);
  if (aa !== ba) return ba - aa;
  const at = a.tbrKbps ?? 0;
  const bt = b.tbrKbps ?? 0;
  if (at !== bt) return bt - at;
  const af = a.filesizeBytes ?? 0;
  const bf = b.filesizeBytes ?? 0;
  return bf - af;
}

const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wav']);

/** True when the variant's container (or extension) is MP4-family. */
export function isMp4Variant(v: Variant): boolean {
  const c = (v.container ?? v.ext ?? '').toLowerCase();
  return c.startsWith('mp4') || c === 'm4v';
}

function isAudioVariant(v: Variant): boolean {
  return v.kind === 'audio' || v.audioOnly === true || (v.vcodec !== undefined && /^(none|)$/i.test(v.vcodec) && AUDIO_EXTS.has((v.ext ?? '').toLowerCase()));
}

/**
 * Pick the best variant for the configured quality preset.
 *  - default container preference 'mp4' (user revision m02054): among variants within the
 *    quality cap, only MP4 variants compete (highest resolution first, then codec/bitrate).
 *    A higher-resolution WebM/MKV never overrides an available MP4. Only when no MP4
 *    variant exists does it fall back to the best available format, with an explicit note.
 *  - 1080p / 720p: highest <= cap; if only higher streams exist, lowest above cap (+onlyHigher note)
 *  - audio: best audio-only stream; if none, best muxed stream (+noAudioOnly note, no transcoding)
 * DRM/live variants are never selected.
 */
export function selectVariant(candidate: Candidate, preset: QualityPreset, containerPreference: ContainerPreference = 'mp4'): SelectionResult | null {
  const usable = candidate.variants.filter(isUsableVariant);
  if (usable.length === 0) return null;

  if (preset === 'audio') {
    const audioOnly = usable.filter(isAudioVariant);
    if (audioOnly.length > 0) {
      const sorted = [...audioOnly].sort((a, b) => compareQuality(a, b, 'audio'));
      return { variant: sorted[0], onlyHigher: false, noAudioOnly: false };
    }
    const muxed = usable.filter((v) => !v.audioOnly);
    if (muxed.length === 0) return null;
    const sorted = [...muxed].sort((a, b) => compareQuality(a, b, 'max'));
    return {
      variant: sorted[0],
      onlyHigher: false,
      noAudioOnly: true,
      note: '该页面没有纯音频流，将保存最佳音视频合流文件（不转码、不抽取音频）。',
    };
  }

  const cap = preset === '1080p' ? 1080 : preset === '720p' ? 720 : undefined;
  const video = usable.filter((v) => !v.audioOnly && v.kind !== 'audio');
  const pool = video.length > 0 ? video : usable;
  if (!pool.length) return null;

  if (cap === undefined) {
    return pickWithContainer(pool, preset, false, containerPreference);
  }
  const under = pool.filter((v) => (v.height ?? 0) > 0 && (v.height ?? 0) <= cap);
  if (under.length > 0) {
    return pickWithContainer(under, preset, false, containerPreference);
  }
  // No stream at or below the cap: take the lowest available above the cap and flag it.
  const above = pool.filter((v) => (v.height ?? 0) > cap);
  if (above.length > 0) {
    const lowest = Math.min(...above.map((v) => v.height ?? 0));
    // Only the lowest available resolution is considered; MP4 still wins within that height.
    const atLowest = above.filter((v) => (v.height ?? 0) === lowest);
    const picked = pickWithContainer(atLowest, preset, true, containerPreference);
    const higherNote = `站点仅提供高于 ${preset} 的清晰度，已选择可用的最低更高清晰度（${picked.variant.height ?? '?'}p）。`;
    return { ...picked, note: picked.note ? `${higherNote} ${picked.note}` : higherNote };
  }
  // Unknown heights: use best quality.
  return pickWithContainer(pool, preset, false, containerPreference);
}

/**
 * Choose from the already cap-filtered pool. With containerPreference 'mp4', restrict the
 * competition to MP4 variants when at least one exists; otherwise fall back to the whole
 * pool and record an explicit note so the UI/task can tell the user.
 */
function pickWithContainer(pool: Variant[], preset: QualityPreset, onlyHigher: boolean, preference: ContainerPreference): SelectionResult {
  const sortPool = (list: Variant[]): Variant[] =>
    [...list].sort((a, b) => compareQuality(a, b, preset));
  if (preference !== 'mp4') {
    const sorted = sortPool(pool);
    return { variant: sorted[0], onlyHigher, noAudioOnly: false };
  }
  const mp4 = pool.filter(isMp4Variant);
  if (mp4.length > 0) {
    const sorted = sortPool(mp4);
    return { variant: sorted[0], onlyHigher, noAudioOnly: false };
  }
  const sorted = sortPool(pool);
  const best = sorted[0];
  return {
    variant: best,
    onlyHigher,
    noAudioOnly: false,
    note: `没有可用的 MP4 变体，已回退到最佳可用格式（${variantLabel(best)}）。`,
  };
}

// ---------- decision ----------

export type Decision =
  | { action: 'drm'; signals: string[]; candidates: Candidate[] }
  | { action: 'auto'; candidate: Candidate; selection: SelectionResult }
  | { action: 'choice'; candidates: Candidate[]; reason: string }
  | { action: 'none'; reason: string };

/**
 * Auto only for a single high-confidence primary media; multiple distinct candidates go to
 * `needs_choice`. Never blocks on login: candidates are shown regardless of session state.
 */
export function decide(
  candidates: Candidate[],
  preset: QualityPreset,
  opts: { minAutoConfidence?: number; containerPreference?: ContainerPreference } = {},
): Decision {
  const minConfidence = opts.minAutoConfidence ?? 0.8;
  const containerPreference = opts.containerPreference ?? 'mp4';
  const refined = refineCandidates(candidates);
  const withVariants = refined.filter((c) => c.variants.length > 0);
  // Keep DRM-flagged candidates even when they have no variants (e.g. an encrypted DASH MPD),
  // so the pipeline reports E_UNSUPPORTED_DRM instead of "no media".
  const drmCandidates = refined.filter((c) => c.drm);
  const usable = withVariants.filter((c) => isUsableCandidate(c));
  const playlists = refined.filter((c) => c.kind === 'playlist');

  if (usable.length === 0) {
    if (drmCandidates.length > 0) {
      const signals = Array.from(new Set(drmCandidates.flatMap((c) => c.drmSignals ?? [])));
      return { action: 'drm', signals, candidates: drmCandidates };
    }
    if (playlists.length > 0) return { action: 'choice', candidates: playlists, reason: '这是一个播放列表：仅只读展示，不自动展开或整批下载。' };
    return { action: 'none', reason: '没有找到可用候选' };
  }

  // Main-media filtering: candidates classified as ads/promo/recommended/unrelated audio
  // (main === false) never drive an automatic download. Plain candidates without a
  // classification behave exactly as before.
  const mainPool = usable.filter((c) => c.main !== false);
  const otherPool = usable.filter((c) => c.main === false);
  if (mainPool.length === 0) {
    return {
      action: 'choice',
      candidates: usable,
      reason: `仅发现 ${otherPool.length} 个疑似广告/推荐/无关音频的媒体，已默认过滤；如确认需要，请在任务中展开“显示全部媒体”后手动选择。`,
    };
  }

  if (mainPool.length === 1) {
    const candidate = mainPool[0];
    const selection = selectVariant(candidate, preset, containerPreference);
    if (selection) {
      if (candidate.confidence >= minConfidence && !candidate.drm) return { action: 'auto', candidate, selection };
      return {
        action: 'choice',
        candidates: mainPool,
        reason: `候选置信度较低（${Math.round(candidate.confidence * 100)}%），请确认后下载。`,
      };
    }
  }
  return {
    action: 'choice',
    candidates: mainPool,
    reason: mainPool.length > 1 ? `发现 ${mainPool.length} 个候选，请选择要保存的媒体。` : '需要选择下载格式。',
  };
}

// ---------- labels ----------

export function variantLabel(v: Variant): string {
  const parts: string[] = [];
  if (v.audioOnly || v.kind === 'audio') parts.push('音频');
  else parts.push(v.height ? `${v.height}p` : v.width ? `${v.width}p` : '视频');
  parts.push((v.ext || v.container || 'bin').toUpperCase());
  if (v.vcodec) parts.push(v.vcodec);
  if (v.acodec) parts.push(v.acodec);
  if (v.tbrKbps) parts.push(`${Math.round(v.tbrKbps)}kbps`);
  if (v.filesizeBytes) parts.push(`${(v.filesizeBytes / 1048576).toFixed(1)}MB`);
  if (v.protocol) parts.push(v.protocol);
  if (v.drm) parts.push('DRM');
  return parts.join(' · ');
}

export function candidateSourceLabel(source: Candidate['source']): string {
  switch (source) {
    case 'direct':
      return '直链';
    case 'manifest':
      return '清单';
    case 'yt-dlp':
      return 'yt-dlp';
    case 'html':
      return '页面解析';
    case 'browser':
      return '内嵌浏览器';
    case 'extension':
      return '扩展';
    default:
      return source;
  }
}
