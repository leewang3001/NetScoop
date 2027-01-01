// Error codes with readable reasons and actionable hints (design §3.3).
import type { JobError } from './types';

export type ErrorCode =
  | 'E_NO_MEDIA'
  | 'E_UNSUPPORTED_DRM'
  | 'E_LOGIN_REQUIRED'
  | 'E_AUTH_EXPIRED'
  | 'E_CHOICE_REQUIRED'
  | 'E_NETWORK'
  | 'E_TIMEOUT'
  | 'E_ANALYSIS_TIMEOUT'
  | 'E_GEO_BLOCKED'
  | 'E_NOT_FOUND'
  | 'E_FFMPEG_FAILED'
  | 'E_VERIFY_FAILED'
  | 'E_DISK_FULL'
  | 'E_URL_BLOCKED'
  | 'E_CANCELED'
  | 'E_YTDLP_FAILED'
  | 'E_BROWSER_UNAVAILABLE'
  | 'E_UNSUPPORTED'
  | 'E_DUPLICATE_RECENT'
  | 'E_INTERNAL';

export const ERROR_HINTS: Record<ErrorCode, string> = {
  E_NO_MEDIA: '这个页面没有找到可下载的媒体。可在任务上点“用浏览器打开”重试，或确认页面是否需要播放。',
  E_UNSUPPORTED_DRM: '该内容受 DRM 保护，网兜不会绕过。请通过官方渠道观看或保存。',
  E_LOGIN_REQUIRED: '需要在应用内登录后继续：打开任务上的登录/浏览器入口，登录完成后再重试。',
  E_AUTH_EXPIRED: '登录会话可能已过期：请重新在应用内登录后再试。',
  E_CHOICE_REQUIRED: '有多个候选，请在任务列表中选择要下载的格式。',
  E_NETWORK: '网络请求失败：请检查网络/代理后重试。',
  E_TIMEOUT: '请求超时：请稍后重试，或换用更稳定的网络。',
  E_ANALYSIS_TIMEOUT: '分析超时：可稍后重试，或打开内嵌浏览器手动播放后再试。',
  E_GEO_BLOCKED: '内容可能受地区限制，网兜不会绕过地区封锁。',
  E_NOT_FOUND: '资源不存在或已失效（404/410）。可回到来源页面确认链接。',
  E_FFMPEG_FAILED: 'ffmpeg 合成/重封装失败。中间文件已保留，可重试；如持续失败请更新解析器或反馈样本。',
  E_VERIFY_FAILED: 'ffprobe 校验未通过（无有效轨道或时长不符）。可重试；中间文件保留在临时目录。',
  E_DISK_FULL: '磁盘空间不足：请清理空间（至少保留 1.5× 文件大小或 1GB）后重试。',
  E_URL_BLOCKED: '链接被安全策略拒绝（仅允许 http/https 公网地址，拒绝本机/私网/带凭据的 URL）。',
  E_CANCELED: '任务已取消。可再次复制链接或在任务上重试。',
  E_YTDLP_FAILED: 'yt-dlp 解析/下载失败。可检查更新解析器、稍后重试，或打开内嵌浏览器兜底。',
  E_BROWSER_UNAVAILABLE: '内嵌浏览器兜底不可用：请确认应用已正常启动后重试。',
  E_UNSUPPORTED: '当前版本不支持这类内容（如直播、图片图集、自研 DASH）。',
  E_DUPLICATE_RECENT: '10 分钟内已下载过同一链接。选择“重新下载”即可再次保存。',
  E_INTERNAL: '内部错误：请查看日志；如可复现请反馈样本。',
};

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly hint: string;
  /** Optional HTTP status for retry classification. */
  readonly status?: number;
  constructor(code: ErrorCode, message?: string, options: { retryable?: boolean; hint?: string; status?: number } = {}) {
    super(message ?? code);
    this.name = 'AppError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.hint = options.hint ?? ERROR_HINTS[code];
    this.status = options.status;
  }
}

export class RetryableError extends AppError {
  constructor(message: string, code: ErrorCode = 'E_NETWORK', options: { hint?: string; status?: number } = {}) {
    super(code, message, { retryable: true, ...options });
    this.name = 'RetryableError';
  }
}

export class PermanentError extends AppError {
  constructor(message: string, code: ErrorCode = 'E_INTERNAL', options: { hint?: string; status?: number } = {}) {
    super(code, message, { retryable: false, ...options });
    this.name = 'PermanentError';
  }
}

export function isRetryableError(err: unknown): boolean {
  return err instanceof AppError && err.retryable;
}

export function isCanceled(err: unknown): boolean {
  return err instanceof AppError && err.code === 'E_CANCELED';
}

export function errorMessage(err: unknown): string {
  if (err instanceof AppError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof Error) {
    if (err.name === 'AbortError' || /aborted|canceled/i.test(err.message)) {
      return new AppError('E_CANCELED', '任务已取消');
    }
    if (err.name === 'TimeoutError' || /timed? ?out/i.test(err.message)) {
      return new RetryableError('请求超时', 'E_TIMEOUT');
    }
    if (/ENOSPC/i.test(err.message) || /no space left/i.test(err.message)) {
      return new PermanentError('磁盘空间不足', 'E_DISK_FULL');
    }
    return new AppError('E_INTERNAL', err.message);
  }
  return new AppError('E_INTERNAL', String(err));
}

/** Map HTTP status codes to errors: 408/425/429/5xx retryable, 403/404/410 permanent. */
export function httpError(status: number, statusText?: string): AppError {
  const suffix = statusText ? ` ${statusText}` : '';
  if (status === 404 || status === 410) {
    return new PermanentError(`资源不存在（HTTP ${status}${suffix}）`, 'E_NOT_FOUND', { status });
  }
  if (status === 401 || status === 403) {
    const message = `访问被拒绝（HTTP ${status}${suffix}）：可能需要登录或无权限`;
    return new PermanentError(message, status === 401 ? 'E_LOGIN_REQUIRED' : 'E_AUTH_EXPIRED', { status });
  }
  if (status === 408 || status === 425 || status === 429 || status >= 500) {
    return new RetryableError(`服务暂时不可用（HTTP ${status}${suffix}）`, 'E_NETWORK', { status });
  }
  if (status === 451) {
    return new PermanentError(`内容因地区/法律限制不可用（HTTP 451）`, 'E_GEO_BLOCKED', { status });
  }
  return new PermanentError(`请求失败（HTTP ${status}${suffix}）`, 'E_NETWORK', { status });
}

export function jobErrorFrom(err: unknown): JobError {
  const app = toAppError(err);
  return { code: app.code, message: app.message, hint: app.hint, retryable: app.retryable };
}
