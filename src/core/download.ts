// Built-in direct media downloader: .part file with Range resume, retries with backoff,
// cancellation, Content-Type/Content-Length validation, rate limiting and per-host limits.
import { createWriteStream, promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { AppError, RetryableError, toAppError } from './errors';
import { ConcurrencyLimiter } from './queue';
import { withRetry } from './retry';
import { safeFetch, type UrlPolicyOptions } from './url';

export interface RateLimiterOptions {
  /** Bytes per second; 0 = unlimited. */
  bytesPerSec: number;
}

/** Smooth average-rate limiter shared by all direct/HLS downloads. */
export class RateLimiter {
  private bytesPerSec: number;
  private nextSlot = 0;

  constructor(options: RateLimiterOptions = { bytesPerSec: 0 }) {
    this.bytesPerSec = Math.max(0, options.bytesPerSec);
  }

  setLimitKBps(kbps: number): void {
    this.bytesPerSec = Math.max(0, Number(kbps) || 0) * 1024;
  }

  get limitBytesPerSec(): number {
    return this.bytesPerSec;
  }

  /** Wait until `bytes` may be transferred according to the configured rate. */
  async consume(bytes: number): Promise<void> {
    if (this.bytesPerSec <= 0 || bytes <= 0) return;
    const now = Date.now();
    const start = Math.max(now, this.nextSlot);
    const waitMs = start - now;
    this.nextSlot = start + (bytes / this.bytesPerSec) * 1000;
    if (waitMs > 0) await sleep(waitMs);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ProgressInfo {
  receivedBytes: number;
  totalBytes?: number;
  percent?: number;
}

export interface DirectDownloadOptions {
  url: string;
  /** Final .part path; caller renames into place after verification. */
  partPath: string;
  headers?: Record<string, string>;
  referer?: string;
  signal?: AbortSignal;
  onProgress?: (info: ProgressInfo) => void;
  rateLimiter?: RateLimiter;
  perHostLimiter?: ConcurrencyLimiter;
  fetchImpl?: typeof fetch;
  retries?: number;
  /** Abort a download if no bytes arrive for this long. Default 60s. */
  stallTimeoutMs?: number;
  /** Header timeout. Default 30s. */
  headerTimeoutMs?: number;
  /** Test hook: disable response validation for tiny fixtures. */
  skipMinSizeCheck?: boolean;
  /** Diagnostics/tests only (offline loopback fixtures). Never exposed in user settings. */
  allowLoopback?: boolean;
  /** Injectable DNS lookup for tests. */
  lookup?: UrlPolicyOptions['lookup'];
}

export interface DirectDownloadResult {
  partPath: string;
  bytes: number;
  contentType: string;
  totalBytes?: number;
  resumedFrom: number;
}

const MEDIA_TYPE_RE = /^(video\/|audio\/|application\/(octet-stream|mp4|mpegurl|x-mpegurl|vnd\.apple\.mpegurl|dash\+xml|x-matroska)|binary\/octet-stream)/i;
const REJECT_TYPE_RE = /^(text\/html|text\/plain|application\/json|text\/xml|application\/xml|text\/javascript|application\/javascript)/i;

function contentTypeOf(res: Response): string {
  return (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
}

/** Validate that a response actually carries media, not an HTML login/error page. */
export function assertMediaContentType(contentType: string, url: string): void {
  const ct = contentType.toLowerCase();
  if (!ct) return;
  if (REJECT_TYPE_RE.test(ct)) {
    if (ct === 'text/html') {
      throw new AppError('E_NO_MEDIA', '直链返回了网页（text/html），通常表示链接已失效或需要登录', {
        hint: '请回到来源页面重新复制链接；如内容需要登录，请在应用内登录后再试。',
      });
    }
    throw new AppError('E_NO_MEDIA', `直链返回的不是媒体内容（Content-Type: ${ct}）`, {
      hint: '请确认该链接是媒体直链，或在任务中选择其它候选。',
    });
  }
  if (!MEDIA_TYPE_RE.test(ct)) {
    throw new AppError('E_NO_MEDIA', `不支持的媒体类型（Content-Type: ${ct}）`, {
      hint: '请选择页面中其它候选；如为 HLS/DASH 清单请在分析阶段处理。',
    });
  }
}

function abortError(): AppError {
  return new AppError('E_CANCELED', '任务已取消');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError();
}

function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(60_000, secs * 1000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, Math.min(60_000, date - Date.now()));
  return undefined;
}

async function statSize(path: string): Promise<number> {
  try {
    return (await fs.stat(path)).size;
  } catch {
    return 0;
  }
}

/**
 * Download `url` into `partPath` (kept as .part). Resumes an existing .part with a Range
 * request, restarts from zero when the server ignores Range, retries transient failures
 * (3 retries, 1s/2s/4s backoff ±25% jitter) and validates Content-Type / Content-Length.
 * Cancellation throws E_CANCELED and leaves the .part file in place for a later resume.
 */
export async function downloadDirect(options: DirectDownloadOptions): Promise<DirectDownloadResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const retries = options.retries ?? 3;
  const stallTimeoutMs = options.stallTimeoutMs ?? 60_000;
  const headerTimeoutMs = options.headerTimeoutMs ?? 30_000;
  const limiter = options.perHostLimiter;

  const run = async (): Promise<DirectDownloadResult> => {
    await fs.mkdir(dirname(options.partPath), { recursive: true });
    let resumedFrom = await statSize(options.partPath);
    throwIfAborted(options.signal);

    const controller = new AbortController();
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const onOuterAbort = (): void => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) throw abortError();
      options.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const resetStall = (): void => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(new Error('stalled')), stallTimeoutMs);
    };
    const headerTimer = setTimeout(() => controller.abort(new Error('header-timeout')), headerTimeoutMs);
    let res: Response;
    try {
      const headers: Record<string, string> = { ...(options.headers ?? {}) };
      if (resumedFrom > 0) headers.Range = `bytes=${resumedFrom}-`;
      if (options.referer && !headers.Referer) headers.Referer = options.referer;
      // NOTE: no Cookie header is attached here unless explicitly provided by the caller
      // from NetScoop's own in-app session for the same host (never system browser cookies).
      // Manual redirects: every hop is re-validated as a public http(s) URL (SSRF guard).
      const fetched = await safeFetch(
        fetchImpl,
        options.url,
        { method: 'GET', headers, signal: controller.signal },
        { allowLoopback: options.allowLoopback, lookup: options.lookup, maxRedirects: 5 },
      );
      res = fetched.response;
    } catch (err) {
      clearTimeout(headerTimer);
      if (options.signal?.aborted) throw abortError();
      if (controller.signal.aborted) {
        const reason = String((controller.signal.reason as Error | undefined)?.message ?? '');
        if (reason === 'header-timeout') throw new RetryableError('请求超时（等待响应头）', 'E_TIMEOUT');
        throw new RetryableError('下载停滞超时', 'E_TIMEOUT');
      }
      throw toAppError(err instanceof Error && err.name === 'TypeError' ? new RetryableError(`网络请求失败：${err.message}`) : err);
    }
    clearTimeout(headerTimer);
    resetStall();

    try {
      const status = res.status;
      if (status === 416 && resumedFrom > 0) {
        // Range not satisfiable: our .part may already be complete or stale. Verify total.
        const cr = res.headers.get('content-range') ?? '';
        const m = /bytes \*\/(\d+)/i.exec(cr);
        if (m && Number(m[1]) === resumedFrom) {
          return { partPath: options.partPath, bytes: resumedFrom, contentType: 'application/octet-stream', totalBytes: resumedFrom, resumedFrom };
        }
        await fs.rm(options.partPath, { force: true }).catch(() => undefined);
        throw new RetryableError('续传位置无效，将重新下载', 'E_NETWORK');
      }
      if (!res.ok) {
        const ra = retryAfterMs(res);
        const err = httpStatusToError(status, res.statusText);
        if (err instanceof RetryableError && ra !== undefined) {
          await sleep(Math.min(10_000, ra));
        }
        throw err;
      }
      const contentType = contentTypeOf(res);
      assertMediaContentType(contentType, options.url);

      let append = false;
      let totalBytes: number | undefined;
      let expectedThisResponse: number | undefined;
      const contentLengthHeader = res.headers.get('content-length');
      const contentLength = contentLengthHeader !== null && Number.isFinite(Number(contentLengthHeader)) ? Number(contentLengthHeader) : undefined;
      if (status === 206 && resumedFrom > 0) {
        const cr = res.headers.get('content-range') ?? '';
        const m = /bytes (\d+)-(\d+)\/(\d+|\*)/i.exec(cr);
        if (m && Number(m[1]) !== resumedFrom) {
          await res.body?.cancel().catch(() => undefined);
          await fs.rm(options.partPath, { force: true }).catch(() => undefined);
          throw new RetryableError('服务器返回了不匹配的续传区间，将重新下载', 'E_NETWORK');
        }
        append = true;
        expectedThisResponse = contentLength;
        totalBytes = m && m[3] !== '*' ? Number(m[3]) : contentLength !== undefined ? resumedFrom + contentLength : undefined;
      } else {
        // 200 (full response) — restart from zero if a partial file existed.
        if (resumedFrom > 0) {
          resumedFrom = 0;
        }
        expectedThisResponse = contentLength;
        totalBytes = contentLength;
      }
      if (!res.body) {
        throw new RetryableError('响应为空（没有响应体）', 'E_NETWORK');
      }

      const out = createWriteStream(options.partPath, { flags: append ? 'a' : 'w' });
      let chunkBytes = 0;
      let streamError: unknown = null;
      const streamDone = new Promise<void>((resolve, reject) => {
        out.on('error', (err) => {
          streamError = err;
          reject(err);
        });
        out.on('finish', () => resolve());
      });
      // Prevent unhandled rejection if we bail out before awaiting streamDone.
      streamDone.catch(() => undefined);
      const reader = (res.body as unknown as WebReadableStream<Uint8Array>).getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          resetStall();
          if (options.rateLimiter) await options.rateLimiter.consume(value.byteLength);
          throwIfAborted(options.signal);
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (!out.write(buf)) {
            await new Promise<void>((resolve) => out.once('drain', () => resolve()));
          }
          chunkBytes += buf.byteLength;
          const received = resumedFrom + chunkBytes;
          options.onProgress?.({
            receivedBytes: received,
            totalBytes,
            percent: totalBytes && totalBytes > 0 ? Math.min(100, Math.round((received / totalBytes) * 100)) : undefined,
          });
        }
      } catch (err) {
        await reader.cancel().catch(() => undefined);
        out.destroy();
        if (options.signal?.aborted) throw abortError();
        if (controller.signal.aborted) {
          throw new RetryableError('下载停滞超时', 'E_TIMEOUT');
        }
        if (streamError) throw toAppError(streamError);
        if (err instanceof AppError) throw err;
        throw toAppError(err instanceof Error && err.name === 'TypeError' ? new RetryableError(`下载连接中断：${err.message}`) : err);
      }
      // Normal completion: flush the file.
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      await streamDone.catch(() => undefined);

      // Content-Length / Content-Range validation: truncated transfer → retry (Range resumes).
      if (expectedThisResponse !== undefined && chunkBytes < expectedThisResponse) {
        throw new RetryableError(
          `连接提前结束：收到 ${chunkBytes} 字节，预期 ${expectedThisResponse} 字节（将续传）`,
          'E_NETWORK',
        );
      }
      const bytes = await statSize(options.partPath);
      if (!options.skipMinSizeCheck && bytes === 0) {
        throw new RetryableError('返回了空文件，将重试', 'E_NETWORK');
      }
      return { partPath: options.partPath, bytes, contentType, totalBytes, resumedFrom };
    } catch (err) {
      if (options.signal?.aborted) throw abortError();
      if (err instanceof AppError) throw err;
      throw toAppError(err instanceof Error && err.name === 'TypeError' ? new RetryableError(`网络请求失败：${err.message}`) : err);
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      options.signal?.removeEventListener('abort', onOuterAbort);
    }
  };

  const attempt = (): Promise<DirectDownloadResult> =>
    limiter ? limiter.run(run) : run();

  return withRetry(attempt, {
    retries,
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    shouldRetry: (err) => err instanceof AppError && err.retryable && err.code !== 'E_CANCELED',
  });
}

function httpStatusToError(status: number, statusText?: string): AppError {
  // Imported lazily to avoid a cycle confusion; implementation mirrors errors.httpError.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const suffix = statusText ? ` ${statusText}` : '';
  if (status === 404 || status === 410) {
    return new AppError('E_NOT_FOUND', `资源不存在（HTTP ${status}${suffix}）`, { status });
  }
  if (status === 401 || status === 403) {
    return new AppError(status === 401 ? 'E_LOGIN_REQUIRED' : 'E_AUTH_EXPIRED', `访问被拒绝（HTTP ${status}${suffix}）：可能需要登录或无权限`, { status });
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return new RetryableError(`服务暂时不可用（HTTP ${status}${suffix}）`, 'E_NETWORK', { status });
  }
  if (status === 451) return new AppError('E_GEO_BLOCKED', `内容因地区/法律限制不可用（HTTP 451）`, { status });
  return new AppError('E_NETWORK', `请求失败（HTTP ${status}${suffix}）`, { status });
}

export { abortError, throwIfAborted };
