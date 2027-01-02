// URL extraction, normalisation, dedupe and SSRF policy.
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { AppError, PermanentError, RetryableError } from './errors';

export const MAX_BATCH_URLS = 20;

const URL_RE = /\bhttps?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi;
const WWW_RE = /(^|[\s([{"'，。；：、])www\.[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi;

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'fbclid',
  'gclid',
  'igshid',
  'si',
  'feature',
  'ref',
  'ref_src',
  'ref_url',
  'spm',
  'share_source',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_tag',
  'share_from',
  'vd_source',
  'xhsshare',
  'appuid',
  'apptime',
  'weibo_id',
  'isappinstalled',
  'from',
]);

const TRAILING_PUNCT = /[.,;:!?)\]}'"，。；：！？）】》」』、…]+$/u;

function trimUrl(raw: string): string {
  let s = raw.trim();
  // Balance trailing parentheses: keep ')' when the URL itself contains '('.
  while (TRAILING_PUNCT.test(s)) {
    const last = s[s.length - 1];
    if (last === ')' && (s.match(/\(/g)?.length ?? 0) >= (s.match(/\)/g)?.length ?? 0)) break;
    s = s.slice(0, -1);
  }
  return s;
}

export interface ExtractedUrl {
  url: string;
  normalized: string;
}

/**
 * Extract http(s) URLs from arbitrary clipboard/share text. Only URL-bearing text is
 * considered; plain prose returns an empty list. Dedupes by normalised form and never
 * returns more than `maxUrls` entries (truncation is reported separately).
 */
export function extractUrls(text: string, maxUrls = MAX_BATCH_URLS): { entries: ExtractedUrl[]; truncated: number } {
  const input = typeof text === 'string' ? text : '';
  if (!input) return { entries: [], truncated: 0 };
  const found: string[] = [];
  for (const m of input.matchAll(URL_RE)) {
    const u = trimUrl(m[0]);
    if (u) found.push(u);
  }
  for (const m of input.matchAll(WWW_RE)) {
    const prefix = m[1] ?? '';
    const u = trimUrl(m[0].slice(prefix.length));
    if (u) found.push(`https://${u}`);
  }
  const seen = new Set<string>();
  const all: ExtractedUrl[] = [];
  for (const url of found) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const normalized = normalizeUrl(url);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    all.push({ url, normalized });
  }
  // Callers that need the per-batch 20 URL cap (ingestUrls) clamp the value themselves; the
  // pending scoop list passes a larger explicit limit so URLs beyond one batch are kept there.
  const limit = Math.max(1, Math.floor(maxUrls) || MAX_BATCH_URLS);
  if (all.length <= limit) return { entries: all, truncated: 0 };
  return { entries: all.slice(0, limit), truncated: all.length - limit };
}

/** Extract URLs without a cap (used for tests/diagnostics). */
export function extractAllUrls(text: string): ExtractedUrl[] {
  const seen = new Set<string>();
  const all: ExtractedUrl[] = [];
  for (const m of (typeof text === 'string' ? text : '').matchAll(URL_RE)) {
    const u = trimUrl(m[0]);
    try {
      const parsed = new URL(u);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const normalized = normalizeUrl(u);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      all.push({ url: u, normalized });
    } catch {
      /* skip */
    }
  }
  return all;
}

/**
 * Normalise for dedupe: lowercase scheme/host, drop default port, fragment, tracking
 * parameters and sort remaining query parameters. Non-tracking parameters are kept
 * because some sites encode the media id in the query (e.g. watch?v=...).
 */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) u.port = '';
    const kept: Array<[string, string]> = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (TRACKING_PARAMS.has(k.toLowerCase())) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    u.search = '';
    for (const [k, v] of kept) u.searchParams.append(k, v);
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.replace(/\/+$/, '');
    return u.toString();
  } catch {
    return String(raw ?? '').trim();
  }
}

/** Hostname (lowercase, without leading www.) used for site/session grouping. */
export function siteFromUrl(raw: string): string {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.');
    if (parts.length <= 2) return host;
    // Common two-level public suffixes (rough heuristic; only used for labels/session grouping).
    const twoLevel = new Set(['co.uk', 'com.cn', 'com.hk', 'com.tw', 'com.au', 'co.jp', 'com.br', 'co.kr', 'com.sg']);
    const last2 = parts.slice(-2).join('.');
    if (twoLevel.has(last2)) return parts.slice(-3).join('.');
    return last2;
  } catch {
    return '';
  }
}

export function hostnameOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// ---------- direct media classification ----------

export const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'flv', 'ts', '3gp', 'avi']);
export const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wav']);

export interface UrlClass {
  type: 'direct' | 'hls' | 'dash' | null;
  kind: 'video' | 'audio' | 'unknown';
  ext: string;
}

export function classifyUrl(raw: string): UrlClass {
  let path = '';
  try {
    path = new URL(raw).pathname;
  } catch {
    return { type: null, kind: 'unknown', ext: '' };
  }
  const file = path.split('/').pop() ?? '';
  const ext = file.includes('.') ? (file.split('.').pop() ?? '').toLowerCase() : '';
  if (ext === 'm3u8') return { type: 'hls', kind: 'video', ext: 'mp4' };
  if (ext === 'mpd') return { type: 'dash', kind: 'unknown', ext: 'mp4' };
  if (VIDEO_EXTS.has(ext)) return { type: 'direct', kind: 'video', ext };
  if (AUDIO_EXTS.has(ext)) return { type: 'direct', kind: 'audio', ext };
  return { type: null, kind: 'unknown', ext: '' };
}

// ---------- SSRF policy ----------

export function isPrivateIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
    const zoneIdx = lower.indexOf('%');
    const addr = zoneIdx >= 0 ? lower.slice(0, zoneIdx) : lower;
    if (addr === '::' || addr === '::1') return true;
    if (addr.startsWith('fe8') || addr.startsWith('fe9') || addr.startsWith('fea') || addr.startsWith('feb')) return true;
    if (addr.startsWith('fc') || addr.startsWith('fd')) return true;
    if (addr.startsWith('ff')) return true;
    if (addr.startsWith('2001:db8')) return true;
    // IPv4-mapped / IPv4-compatible
    const mapped = addr.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    const compat = addr.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
    if (compat) return isPrivateIp(compat[1]);
    return false;
  }
  return true;
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'metadata.google.internal', 'metadata']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp', '.localdomain'];

export interface UrlPolicyOptions {
  /** Diagnostics/tests only (offline fixtures on loopback). Never exposed in user settings. */
  allowLoopback?: boolean;
  /** Injectable DNS lookup for tests. */
  lookup?: (hostname: string) => Promise<string[]>;
}

async function defaultLookup(hostname: string): Promise<string[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

/**
 * Validate a URL for outbound fetching: http(s) only, no embedded credentials, public host
 * only (localhost/private/link-local/multicast/reserved rejected), DNS-resolved addresses
 * checked as well. Throws AppError (E_URL_BLOCKED / E_NETWORK).
 */
export async function assertPublicHttpUrl(raw: string, options: UrlPolicyOptions = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError('E_URL_BLOCKED', `不是有效的 URL：${raw.slice(0, 80)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('E_URL_BLOCKED', `仅支持 http/https 链接（收到 ${url.protocol}）`);
  }
  if (url.username || url.password) {
    throw new AppError('E_URL_BLOCKED', 'URL 中不允许包含用户名/密码');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new AppError('E_URL_BLOCKED', 'URL 缺少主机名');
  // allowLoopback only relaxes the policy for loopback addresses (offline e2e fixtures on
  // 127.0.0.1 / localhost); every other private, link-local, reserved or metadata address is
  // still rejected so HTML/browser-discovered media URLs cannot reach the local network.
  if (options.allowLoopback && isLoopbackHost(host)) return url;
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new AppError('E_URL_BLOCKED', `已拒绝本机/内网地址：${host}`);
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new AppError('E_URL_BLOCKED', `已拒绝私网/保留地址：${host}`);
    return url;
  }
  let addresses: string[];
  try {
    addresses = await (options.lookup ?? defaultLookup)(host);
  } catch {
    throw new RetryableError(`无法解析域名 ${host}`, 'E_NETWORK');
  }
  if (addresses.length === 0) throw new RetryableError(`无法解析域名 ${host}`, 'E_NETWORK');
  for (const address of addresses) {
    if (isPrivateIp(address) && !(options.allowLoopback && isLoopbackAddress(address))) {
      throw new AppError('E_URL_BLOCKED', `域名 ${host} 解析到内网/保留地址 ${address}，已拒绝`);
    }
  }
  return url;
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host) || /^::ffff:127(\.\d{1,3}){3}$/.test(host);
}

function isLoopbackAddress(ip: string): boolean {
  const addr = ip.toLowerCase().replace(/^\[|\]$/g, '');
  return /^127(\.\d{1,3}){3}$/.test(addr) || addr === '::1' || /^::ffff:127(\.\d{1,3}){3}$/.test(addr);
}

/** Synchronous host check used by the embedded browser / HTML parser before fetching. */
export function isObviouslyBlockedHost(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true;
    if (isIP(host)) return isPrivateIp(host);
    return false;
  } catch {
    return true;
  }
}

/** Join a possibly-relative media URL against the page URL; rejects non-http(s). */
export function resolveHttpUrl(base: string, candidate: string): string | null {
  try {
    const value = String(candidate ?? '').trim().replace(/&amp;/g, '&').replace(/\\u002F|\\\//g, '/');
    if (!value || value.startsWith('data:') || value.startsWith('blob:') || value.startsWith('javascript:')) return null;
    const resolved = new URL(value, base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

export interface SafeFetchOptions extends UrlPolicyOptions {
  /** Maximum redirect hops (default 5). Each hop is re-validated as a public http(s) URL. */
  maxRedirects?: number;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirects: number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch with manual redirect handling: every hop (initial URL, each Location target) is
 * validated with assertPublicHttpUrl, at most `maxRedirects` hops are followed, and
 * Cookie/Authorization headers are dropped when a redirect changes the host, so no
 * credentials are ever sent to a third-party host. All outbound HTTP in NetScoop goes
 * through this helper (or assertPublicHttpUrl directly when no redirect is possible).
 */
export async function safeFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const maxRedirects = options.maxRedirects ?? 5;
  let current = url;
  let method = (init.method ?? 'GET').toUpperCase();
  let headers: Record<string, string> = { ...(init.headers ?? {}) };
  let previousHost = '';
  for (let hop = 0; ; hop += 1) {
    const validated = await assertPublicHttpUrl(current, options);
    const host = validated.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (previousHost && previousHost !== host) {
      // Never forward credentials to a different host after a redirect.
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'cookie' || key.toLowerCase() === 'authorization') delete headers[key];
      }
    }
    previousHost = host;
    const response = await fetchImpl(current, { method, headers, redirect: 'manual', signal: init.signal });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: current, redirects: hop };
    }
    const location = response.headers.get('location');
    if (!location) return { response, finalUrl: current, redirects: hop };
    if (hop >= maxRedirects) {
      await response.body?.cancel().catch(() => undefined);
      throw new AppError('E_URL_BLOCKED', `重定向次数过多（超过 ${maxRedirects} 跳），已停止请求`);
    }
    const next = resolveHttpUrl(current, location);
    if (!next) {
      await response.body?.cancel().catch(() => undefined);
      throw new AppError('E_URL_BLOCKED', '重定向目标不是有效的 http(s) 链接，已拒绝');
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== 'GET' && method !== 'HEAD')) {
      method = 'GET';
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'content-type' || key.toLowerCase() === 'content-length') delete headers[key];
      }
    }
    current = next;
    headers = { ...headers };
  }
}

export { PermanentError };
