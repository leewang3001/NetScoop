// Embedded Chromium fallback (L3) and optional in-app login window.
// - Uses only NetScoop's own persistent partition `persist:analysis`; never reads or imports
//   cookies from system browsers. Cookies are scoped per site by Chromium itself.
// - Hidden capture by default; visible only when the user opens the login/browser window.
// - webRequest is the primary capture source; CDP Network events and DOM inspection are
//   secondary. Permissions are denied and navigation is limited to http(s).
import { BrowserWindow, session, type Session, type WebContents } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppError } from '../core/errors';
import { detectDrmSignals } from '../core/candidates';
import { classifyUrl } from '../core/url';
import type { BrowserCaptureOptions, BrowserCaptureResult, BrowserCapturedMedia } from '../core/analyze';

export const ANALYSIS_PARTITION = 'persist:analysis';

const DOM_SCRIPT = `(() => {
  const out = { title: document.title || '', videos: [], resources: [], drm: [], loginRequired: false, captcha: false };
  try {
    const vids = new Set();
    for (const v of document.querySelectorAll('video,audio')) {
      const cur = v.currentSrc || v.src || '';
      if (cur) vids.add(cur);
      for (const s of v.querySelectorAll('source')) { if (s.src) vids.add(s.src); }
      for (const t of v.querySelectorAll('track')) { /* subtitles are out of scope */ }
    }
    out.videos = [...vids];
    const mediaRe = /\\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|mp3|m4a|aac|flac|ogg|opus|wav)(?:$|[?#])/i;
    out.resources = performance.getEntriesByType('resource').map(e => e.name).filter(u => /^https?:/i.test(u) && mediaRe.test(u));
    const html = (document.documentElement ? document.documentElement.innerHTML : '').slice(0, 400000);
    const pats = [['widevine', /widevine/i], ['playready', /playready/i], ['fairplay', /fairplay/i], ['eme', /requestMediaKeySystemAccess|encryptedmedia|encrypted-media/i]];
    for (const [n, re] of pats) if (re.test(html)) out.drm.push(n);
    const text = (document.body ? document.body.innerText : '').slice(0, 20000);
    out.loginRequired = !!document.querySelector('input[type=password]') || /登录后|请先登录|sign in to continue|log in to continue|login required/i.test(text);
    out.captcha = !!document.querySelector('iframe[src*="captcha"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], [class*="captcha"], [id*="captcha"]') || /验证码|人机验证|captcha|are you a robot/i.test(text.slice(0, 4000));
  } catch (e) {}
  return out;
})()`;

const PLAY_SCRIPT = `(() => { try { const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(() => {}); return true; } } catch (e) {} return false; })()`;

interface DomSnapshot {
  title?: string;
  videos?: string[];
  resources?: string[];
  drm?: string[];
  loginRequired?: boolean;
  captcha?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Request context sent along with a captured media URL (main-frame vs iframe vs ad-ish initiator). */
interface CaptureMeta {
  frameUrl?: string;
  initiatorOrigin?: string;
  referrer?: string;
}

export interface BrowserManagerOptions {
  /** %LOCALAPPDATA%\NetScoop\tmp\cookies */
  cookiesDir: string;
  /** Fixed Chrome-like UA (hides Electron token; sites otherwise block the embedded browser). */
  userAgent?: string;
}

export class BrowserManager {
  readonly ses: Session;
  readonly userAgent: string;
  private readonly cookiesDir: string;
  private readonly captureHandlers = new Map<number, (url: string, resourceType?: string, meta?: CaptureMeta) => void>();
  private cookieCounter = 0;
  private readonly openWindows = new Set<BrowserWindow>();

  constructor(options: BrowserManagerOptions) {
    this.cookiesDir = options.cookiesDir;
    mkdirSync(this.cookiesDir, { recursive: true });
    this.ses = session.fromPartition(ANALYSIS_PARTITION);
    this.userAgent =
      options.userAgent ??
      `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;
    this.ses.setUserAgent(this.userAgent, 'zh-CN,zh;q=0.9,en;q=0.8');
    // Deny every permission request in the analysis partition (camera, mic, notifications, etc.).
    this.ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    this.ses.setPermissionCheckHandler(() => false);
    this.ses.setDisplayMediaRequestHandler((_request, callback) => callback(null));
    // Single webRequest listener dispatching to whichever window is currently capturing.
    this.ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
      const handler = details.webContentsId !== undefined ? this.captureHandlers.get(details.webContentsId) : undefined;
      if (handler) {
        try {
          handler(details.url, details.resourceType, {
            frameUrl: details.frame?.url,
            initiatorOrigin: details.initiatorOrigin,
            referrer: details.referrer,
          });
        } catch {
          // capture must never break requests
        }
      }
      callback({});
    });
  }

  private createWindow(show: boolean, size: { width: number; height: number } = { width: 1280, height: 800 }): BrowserWindow {
    const win = new BrowserWindow({
      show,
      width: size.width,
      height: size.height,
      title: 'NetScoop 应用内浏览器',
      autoHideMenuBar: true,
      backgroundColor: '#101418',
      webPreferences: {
        partition: ANALYSIS_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    this.openWindows.add(win);
    win.on('closed', () => {
      this.openWindows.delete(win);
    });
    const wc = win.webContents;
    wc.setAudioMuted(true);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event, url) => {
      if (!/^https?:\/\//i.test(url)) event.preventDefault();
    });
    wc.on('will-attach-webview', (event) => event.preventDefault());
    return win;
  }

  /**
   * Load a URL in the hidden embedded Chromium and capture media URLs (webRequest + CDP +
   * DOM). Resolves after a short settle or at timeout; cancellation throws E_CANCELED.
   */
  async capture(url: string, options: BrowserCaptureOptions & { visible?: boolean }): Promise<BrowserCaptureResult> {
    const media = new Map<string, BrowserCapturedMedia>();
    const drm = new Set<string>();
    let title = '';
    let loginRequired = false;
    let captcha = false;
    let aborted = false;
    let failedNote: string | undefined;
    let finalUrl = url;
    const win = this.createWindow(options.visible === true);
    const wc = win.webContents;
    const wcId = wc.id;

    const addMedia = (
      rawUrl: string,
      resourceType?: string,
      contentType?: string,
      source: BrowserCapturedMedia['source'] = 'webRequest',
      meta?: CaptureMeta,
    ): void => {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const normalized = parsed.toString();
      const existing = media.get(normalized);
      if (existing) {
        // Keep the first classification, but enrich missing request context from later sightings.
        if (!existing.frameUrl && meta?.frameUrl) existing.frameUrl = meta.frameUrl;
        if (!existing.initiatorOrigin && meta?.initiatorOrigin) existing.initiatorOrigin = meta.initiatorOrigin;
        if (!existing.referrer && meta?.referrer) existing.referrer = meta.referrer;
        return;
      }
      if (media.size >= 30) return;
      const cls = classifyUrl(normalized);
      const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
      const isMediaCt =
        ct.startsWith('video/') || ct.startsWith('audio/') || ct === 'application/vnd.apple.mpegurl' || ct === 'application/x-mpegurl' || ct === 'application/dash+xml';
      const isMediaRes = resourceType === 'media';
      if (!cls.type && !isMediaCt && !isMediaRes) return;
      let kind: BrowserCapturedMedia['kind'] = cls.type === 'hls' ? 'hls' : cls.type === 'dash' ? 'dash' : cls.ext && /^(mp3|m4a|aac|flac|ogg|opus|wav)$/i.test(cls.ext) ? 'audio' : 'direct';
      if (ct === 'application/vnd.apple.mpegurl' || ct === 'application/x-mpegurl') kind = 'hls';
      if (ct === 'application/dash+xml') kind = 'dash';
      if (ct.startsWith('audio/') && kind !== 'hls' && kind !== 'dash') kind = 'audio';
      media.set(normalized, {
        url: normalized,
        kind,
        contentType: ct || undefined,
        source,
        frameUrl: meta?.frameUrl,
        initiatorOrigin: meta?.initiatorOrigin,
        referrer: meta?.referrer,
      });
    };

    this.captureHandlers.set(wcId, (u, rt, meta) => addMedia(u, rt, undefined, 'webRequest', meta));

    try {
      wc.debugger.attach('1.3');
      void wc.debugger.sendCommand('Network.enable').catch(() => undefined);
      wc.debugger.on('message', (_event, method, params) => {
        if (method !== 'Network.responseReceived') return;
        const response = (params as { response?: { url?: string; mimeType?: string } }).response;
        if (response?.url && response.mimeType) addMedia(response.url, undefined, response.mimeType, 'cdp');
      });
    } catch {
      // CDP is secondary; webRequest + DOM still work.
    }

    let onAbort: (() => void) | undefined;
    const abortedPromise = new Promise<'aborted'>((resolve) => {
      onAbort = () => {
        aborted = true;
        resolve('aborted');
      };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    });

    const loadPromise = win.loadURL(url).catch((err: unknown) => {
      failedNote = `页面加载失败：${err instanceof Error ? err.message : String(err)}`;
    });

    const deadline = Date.now() + Math.max(1000, options.timeoutMs);
    try {
      while (!aborted && Date.now() < deadline) {
        await Promise.race([sleep(700), abortedPromise]);
        if (aborted || win.isDestroyed()) break;
        let dom: DomSnapshot | null = null;
        try {
          dom = (await wc.executeJavaScript(DOM_SCRIPT, true)) as DomSnapshot;
        } catch {
          dom = null;
        }
        if (wc.isDestroyed()) break;
        try {
          finalUrl = wc.getURL() || finalUrl;
        } catch {
          // ignore
        }
        if (dom) {
          const domFrameUrl = finalUrl;
          for (const u of dom.videos ?? []) addMedia(u, undefined, undefined, 'dom', { frameUrl: domFrameUrl });
          for (const u of dom.resources ?? []) addMedia(u, undefined, undefined, 'dom', { frameUrl: domFrameUrl });
          if (dom.title) title = dom.title;
          for (const s of dom.drm ?? []) drm.add(s);
          if (dom.loginRequired) loginRequired = true;
          if (dom.captcha) captcha = true;
          if (dom.videos && dom.videos.length > 0 && media.size === 0) {
            // Kick playback (muted) so the player issues media requests.
            try {
              await wc.executeJavaScript(PLAY_SCRIPT, true);
            } catch {
              // ignore
            }
          }
        }
        if (media.size > 0) {
          // Give the player a moment to issue the remaining requests, then finish.
          await Promise.race([sleep(1200), abortedPromise]);
          break;
        }
      }
      await Promise.race([loadPromise, sleep(150)]);
      if (!title && !win.isDestroyed()) {
        try {
          title = wc.getTitle();
        } catch {
          // ignore
        }
      }
    } finally {
      if (onAbort) options.signal.removeEventListener('abort', onAbort);
      this.captureHandlers.delete(wcId);
      try {
        if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
      } catch {
        // ignore
      }
      if (!win.isDestroyed()) win.destroy();
    }

    if (aborted) throw new AppError('E_CANCELED', '任务已取消');
    if (media.size === 0 && failedNote) {
      return {
        found: false,
        loginRequired,
        captcha,
        media: [],
        title: title || undefined,
        drmSignals: [...drm],
        finalUrl,
        note: failedNote,
      };
    }
    return {
      found: media.size > 0,
      loginRequired,
      captcha,
      media: [...media.values()],
      title: title || undefined,
      drmSignals: [...drm],
      finalUrl,
      note: media.size === 0 ? (loginRequired ? '页面要求登录' : captcha ? '页面要求验证码' : '未捕获到可直连的媒体请求') : undefined,
    };
  }

  /**
   * Open a visible window in the analysis partition for the user to log in or complete
   * captchas themselves. Resolves when the user closes the window.
   */
  async openLoginWindow(url: string): Promise<{ ok: boolean; message: string; finalUrl: string }> {
    let target = url;
    if (!/^https?:\/\//i.test(target)) target = `https://${url.replace(/^\/+/, '')}`;
    const win = this.createWindow(true, { width: 1180, height: 820 });
    const wc = win.webContents;
    wc.setAudioMuted(false);
    const closed = new Promise<void>((resolve) => {
      win.on('closed', () => resolve());
    });
    try {
      await win.loadURL(target);
    } catch {
      // Keep the window open; the user may fix the address (window-open is denied though).
    }
    await closed;
    return { ok: true, message: '应用内浏览器窗口已关闭，登录会话保存在 NetScoop 自己的分区中', finalUrl: '' };
  }

  /** Domain names that currently have cookies in the NetScoop analysis partition. */
  async cookieDomains(): Promise<string[]> {
    try {
      const cookies = await this.ses.cookies.get({});
      const domains = new Set<string>();
      for (const c of cookies) {
        const d = (c.domain ?? '').replace(/^\./, '').toLowerCase();
        if (d) domains.add(d);
      }
      return [...domains].sort();
    } catch {
      return [];
    }
  }

  /** Remove all cookies/storage for a site from the NetScoop analysis partition. */
  async clearSiteLogin(site: string): Promise<number> {
    const clean = site.replace(/^\./, '').toLowerCase();
    if (!clean) return 0;
    const cookies = await this.ses.cookies.get({});
    let removed = 0;
    for (const c of cookies) {
      const d = (c.domain ?? '').replace(/^\./, '').toLowerCase();
      if (d === clean || d.endsWith(`.${clean}`)) {
        const scheme = c.secure ? 'https' : 'http';
        const host = (c.domain ?? '').replace(/^\./, '');
        try {
          await this.ses.cookies.remove(`${scheme}://${host}${c.path}`, c.name);
          removed += 1;
        } catch {
          // ignore
        }
      }
    }
    for (const origin of [`https://${clean}`, `https://www.${clean}`, `http://${clean}`]) {
      try {
        await this.ses.clearStorageData({ origin, storages: ['localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] });
      } catch {
        // ignore
      }
    }
    return removed;
  }

  /**
   * Write a Netscape cookie file for exactly one URL from NetScoop's own analysis session,
   * for yt-dlp/direct downloads. Cookies for other hosts are not included.
   */
  async getCookieFileForUrl(url: string): Promise<string | undefined> {
    let cookies: Electron.Cookie[];
    try {
      cookies = await this.ses.cookies.get({ url });
    } catch {
      return undefined;
    }
    if (cookies.length === 0) return undefined;
    this.cookieCounter += 1;
    const file = join(this.cookiesDir, `c-${Date.now()}-${this.cookieCounter}.txt`);
    const lines = ['# Netscape HTTP Cookie File', '# Generated by NetScoop from its own in-app session. Do not share.'];
    for (const c of cookies) {
      const rawDomain = c.domain ?? '';
      const domain = c.hostOnly ? rawDomain : rawDomain.startsWith('.') ? rawDomain : `.${rawDomain}`;
      const includeSub = c.hostOnly ? 'FALSE' : 'TRUE';
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
      lines.push([domain, includeSub, c.path || '/', secure, String(expiry), c.name, c.value].join('\t'));
    }
    try {
      mkdirSync(this.cookiesDir, { recursive: true });
      writeFileSync(file, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      return undefined;
    }
    return file;
  }

  /**
   * Headers for a media request to `url` (cookies that Chromium itself would send to that
   * exact URL, plus Referer and the session UA). Never called for third-party hosts.
   */
  async getMediaHeaders(url: string, referer?: string): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'User-Agent': this.userAgent };
    if (referer && /^https?:\/\//i.test(referer)) headers.Referer = referer;
    try {
      const cookies = await this.ses.cookies.get({ url });
      if (cookies.length > 0) headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {
      // No cookies available.
    }
    return headers;
  }

  /** Close all NetScoop browser windows (used on app quit). */
  closeAll(): void {
    for (const win of [...this.openWindows]) {
      if (!win.isDestroyed()) win.destroy();
    }
  }

  get partitionSession(): Session {
    return this.ses;
  }

  /** Detect DRM hints in a page's HTML text (exposed for tests). */
  static detectPageDrm(html: string): string[] {
    return detectDrmSignals(html);
  }
}

export type { WebContents };
