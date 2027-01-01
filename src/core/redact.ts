// Best-effort secret redaction for logs and history. Cookies, bearer tokens and
// signed query strings must never end up in log files, jobs.json or history.json.

const SENSITIVE_NAMES = [
  'authorization',
  'cookie',
  'set-cookie',
  'bearer',
  'password',
  'passwd',
  'pwd',
  'token',
  'access_token',
  'refresh_token',
  'auth_token',
  'auth',
  'session',
  'sessionid',
  'session_id',
  'sid',
  'csrf',
  'csrf_token',
  'xsrf',
  'signature',
  'sig',
  'sig_token',
  'hdnts',
  'hdnea',
  'policy',
  'key-pair-id',
  'x-amz-security-token',
  'x-amz-signature',
  'x-amz-credential',
  'x-goog-signature',
  'x-goog-credential',
  'api_key',
  'apikey',
  'key',
];

const NAME_PATTERN = SENSITIVE_NAMES.map((n) => n.replace(/[-]/g, '\\-')).join('|');
const KV_RE = new RegExp(`\\b(${NAME_PATTERN})\\b(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s;,&"'\\]}]+)`, 'gi');
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9%._~+/=-]{8,}/gi;
const COOKIE_HEADER_RE = /\b(cookie\s*:\s*)[^\r\n]+/gi;

/**
 * Redact obvious secrets from an arbitrary string. Also masks query strings of URLs when
 * `redactUrls` is true (used for history/log display), keeping scheme/host/path.
 */
export function redactSecrets(input: string): string {
  if (typeof input !== 'string' || input.length === 0) return input;
  let out = input;
  out = out.replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  out = out.replace(BEARER_RE, '$1[REDACTED]');
  out = out.replace(KV_RE, (_m, name: string, sep: string, value: string) => {
    if (value === '[REDACTED]') return `${name}${sep}${value}`;
    return `${name}${sep}[REDACTED]`;
  });
  return out;
}

/**
 * Safe-for-persistence form of a page/media URL: strip userinfo, query and fragment.
 * Query strings frequently carry signed tokens/keys; NetScoop keeps the full URL in memory only.
 */
export function redactUrl(url: string): string {
  const raw = String(url ?? '');
  const hash = raw.indexOf('#');
  const withoutHash = hash >= 0 ? raw.slice(0, hash) : raw;
  const q = withoutHash.indexOf('?');
  const base = q >= 0 ? withoutHash.slice(0, q) : withoutHash;
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*@)?(.*)$/i.exec(base);
  if (!m) return base;
  return `${m[1]}${m[3]}`;
}

export interface RedactionResult {
  text: string;
  redacted: boolean;
}

/**
 * Scrub header/cookie/token fragments out of a log line, then redact secret query values.
 * Individual signed-URL query values (e.g. `?token=...`, `?sig=...`, `?hmac=...`) are masked
 * even when their names are not in the known list.
 */
export function redactLogLine(input: string): RedactionResult {
  const text = String(input ?? '');
  let out = redactSecrets(text);
  out = out.replace(/\b([A-Za-z0-9_]{2,32})=([^&\s"']{6,})/g, (m, name: string, value: string) => {
    if (/^(token|sig|signature|key|expires|expire|policy|credential|auth|hdnts|hdnea|hmac|hash|os|id_token|access_token|refresh_token)$/i.test(name)) {
      return `${name}=[REDACTED]`;
    }
    return m;
  });
  out = out.replace(/\b(?:https?:\/\/[^\s"'<>]+)/gi, (m) => {
    // Mask query values of any URL found in logs, keeping the parameter names visible.
    const idx = m.indexOf('?');
    if (idx < 0) return m;
    const base = m.slice(0, idx);
    const query = m.slice(idx + 1);
    const parts = query.split('&').map((p) => {
      const eq = p.indexOf('=');
      if (eq < 0) return p;
      return `${p.slice(0, eq)}=[REDACTED]`;
    });
    return `${base}?${parts.join('&')}`;
  });
  return { text: out, redacted: out !== text };
}

/** Mask a cookie header for status display: only names remain. */
export function listCookieNames(cookieHeader: string): string[] {
  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.split('=')[0]?.trim() ?? '')
    .filter(Boolean);
}
