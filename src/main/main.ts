// NetScoop main process: window + tray + single instance + IPC wiring.
// All heavy lifting lives in NetScoopService (pure Node, testable without Electron).
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
} from 'electron';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { IPC, type ChoosePayload, type IngestPayload, type LoginPayload, type PendingAddPayload } from '../shared/api';
import { errorMessage } from '../core/errors';
import { hotkeyConflictHint, hotkeyDisplayLabel, normalizeScoopHotkey } from '../core/hotkey';
import type {
  AppSnapshot,
  JobSource,
  OperationResult,
  PendingSource,
  ScoopHotkeyState,
  ScoopResult,
  Settings,
  SettingsPatch,
} from '../core/types';
import { BrowserManager } from './browser';
import { ClipboardMonitor } from './clipboard-monitor';
import { DepsManager } from './deps';
import { Logger } from './logger';
import { NetScoopService, type NotifyEvent } from './service';

const APP_NAME = 'NetScoop';

// --- path overrides for tests/portable diagnostics (must be set before app is ready) ---
if (process.env.NETSCOOP_USER_DATA) {
  app.setName(APP_NAME);
  app.setPath('userData', resolve(process.env.NETSCOOP_USER_DATA));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let service: NetScoopService | null = null;
  let deps: DepsManager | null = null;
  let browser: BrowserManager | null = null;
  let monitor: ClipboardMonitor | null = null;
  let quitting = false;
  // Cached copy of the service settings. getClipboardState() must not call service.getSnapshot(),
  // because getSnapshot() calls getClipboardState() (would recurse until stack overflow).
  let cachedSettings: Settings | null = null;
  let shutdownComplete = false;
  let pushTimer: NodeJS.Timeout | null = null;
  let log: Logger | null = null;
  let scoopHotkeyState: ScoopHotkeyState = { accelerator: '', enabled: false, registered: false };
  let registeredAccelerator: string | undefined;

  const showMainWindow = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  };

  const pushSnapshot = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!service) return;
    try {
      const snapshot = service.getSnapshot();
      mainWindow.webContents.send(IPC.snapshot, snapshot);
    } catch {
      /* window may be navigating */
    }
  };

  const schedulePush = (): void => {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      pushSnapshot();
    }, 100);
  };

  const notify = (event: NotifyEvent): void => {
    if (!service || !Notification.isSupported()) return;
    const settings = service.getSnapshot().settings;
    const job = event.job;
    const titleOf = (): string => job.title || job.site || '媒体';
    if (event.kind === 'completed') {
      if (!settings.notifyOnComplete) return;
      const n = new Notification({ title: 'NetScoop 下载完成', body: `${titleOf()} 已保存` });
      n.on('click', () => {
        if (job.outputPath && existsSync(job.outputPath)) shell.showItemInFolder(job.outputPath);
        else void shell.openPath(settings.outputDir);
      });
      n.show();
      return;
    }
    if (event.kind === 'failed') {
      if (!settings.notifyOnFailure) return;
      // 剪贴板触发的“没有媒体”保持静默（设计：无媒体静默）。
      if (job.source === 'clipboard' && (job.error?.code === 'E_NO_MEDIA' || job.error?.code === 'E_UNSUPPORTED')) return;
      const n = new Notification({ title: 'NetScoop 下载失败', body: `${titleOf()}：${job.error?.message ?? '未知错误'}` });
      n.on('click', showMainWindow);
      n.show();
      return;
    }
    if (event.kind === 'needs_choice') {
      if (job.source === 'clipboard' && mainWindow?.isFocused()) return;
      const n = new Notification({ title: 'NetScoop 发现多个候选', body: `${titleOf()}：请在任务列表中选择要保存的媒体` });
      n.on('click', showMainWindow);
      n.show();
      return;
    }
    if (event.kind === 'needs_login') {
      if (job.source === 'clipboard' && mainWindow?.isFocused()) return;
      const n = new Notification({ title: 'NetScoop 需要登录或验证', body: `${titleOf()}：可选地在应用内浏览器登录后重试` });
      n.on('click', showMainWindow);
      n.show();
    }
  };

  const showScoopNotification = (title: string, body: string): void => {
    try {
      if (!Notification.isSupported()) return;
      new Notification({ title, body }).show();
    } catch {
      /* notifications are best effort */
    }
  };

  /**
   * (Re)register the global scoop hotkey from the current settings. Called on startup, on
   * settings changes (hotkey/accelerator or enabled flag) and before exit; failures are
   * logged and surfaced in the UI (snapshot.scoopHotkey.error) + a notification.
   */
  const applyScoopHotkey = (settings?: Settings): void => {
    if (registeredAccelerator) {
      try {
        globalShortcut.unregister(registeredAccelerator);
      } catch {
        /* ignore */
      }
      registeredAccelerator = undefined;
    }
    const current = settings ?? service?.getSnapshot().settings;
    if (!current) return;
    const raw = typeof current.scoopHotkey === 'string' ? current.scoopHotkey.trim() : '';
    const normalized = normalizeScoopHotkey(raw);
    if (!current.scoopHotkeyEnabled || !raw) {
      scoopHotkeyState = { accelerator: raw, enabled: false, registered: false };
      log?.info('扫货快捷键已禁用（未启用或未设置）');
      schedulePush();
      return;
    }
    if (!normalized) {
      const error = `扫货快捷键无效：${raw}（示例：CommandOrControl+Alt+S），请在设置中修改或禁用`;
      scoopHotkeyState = { accelerator: raw, enabled: true, registered: false, error };
      log?.warn(error);
      showScoopNotification('NetScoop 扫货快捷键', error);
      schedulePush();
      return;
    }
    const conflict = hotkeyConflictHint(normalized);
    if (conflict) log?.warn(conflict);
    let ok = false;
    try {
      ok = globalShortcut.register(normalized, () => {
        void handleScoopHotkey();
      });
    } catch (err) {
      log?.warn(`注册扫货快捷键异常：${errorMessage(err)}`);
      ok = false;
    }
    if (!ok) {
      const error = `扫货快捷键注册失败：${hotkeyDisplayLabel(normalized)} 可能已被其他程序占用，请在设置中修改或禁用`;
      scoopHotkeyState = { accelerator: normalized, enabled: true, registered: false, error };
      log?.warn(error);
      showScoopNotification('NetScoop 扫货快捷键', error);
    } else {
      registeredAccelerator = normalized;
      scoopHotkeyState = { accelerator: normalized, enabled: true, registered: true };
      log?.info(`扫货快捷键已注册：${hotkeyDisplayLabel(normalized)}`);
    }
    schedulePush();
  };

  /**
   * Global hotkey / "立即扫货" action: submit up to 20 pending URLs, start analysis + main
   * media filtering + downloads, and ALWAYS give visible feedback (including empty lists).
   * Single-flight: a second trigger (hotkey + button together) shares the same in-progress
   * promise and therefore produces one notification/batch, matching the service-side guard.
   */
  let scoopHotkeyInFlight: Promise<ScoopResult> | null = null;
  const handleScoopHotkey = (): Promise<ScoopResult> => {
    if (scoopHotkeyInFlight) return scoopHotkeyInFlight;
    const svc = service;
    const run = (async (): Promise<ScoopResult> => {
      try {
        if (!svc) {
          return { ok: false, message: '服务尚未就绪', submitted: 0, remaining: 0, jobIds: [], rejected: [] };
        }
        try {
          const result = await svc.scoopPending();
          schedulePush();
          // Service messages already start with their own context (e.g. “扫货：…”), so log
          // them as-is to avoid a doubled “扫货：扫货：” prefix; the notification title gives
          // it a “NetScoop 扫货” heading.
          if (result.ok) log?.info(result.message);
          else log?.warn(result.message);
          // Notification title already says “扫货”; strip a leading “扫货：” from the service
          // message body so the notification does not repeat the word.
          const body = result.message.startsWith('扫货：') ? result.message.slice('扫货：'.length) : result.message;
          showScoopNotification('NetScoop 扫货', body);
          return result;
        } catch (err) {
          const message = `扫货失败：${errorMessage(err)}`;
          log?.error(message);
          showScoopNotification('NetScoop 扫货', message);
          return { ok: false, message, submitted: 0, remaining: svc.getSnapshot().pendingCount, jobIds: [], rejected: [] };
        }
      } finally {
        scoopHotkeyInFlight = null;
      }
    })();
    scoopHotkeyInFlight = run;
    return run;
  };

  const startClipboardIfNeeded = async (): Promise<void> => {
    if (!service || !monitor) return;
    const settings = service.getSnapshot().settings;
    if (!settings.clipboardEnabled || !settings.clipboardConsent) {
      monitor.stop();
      return;
    }
    if (monitor.getMode() !== 'off') return;
    await monitor.start();
    schedulePush();
  };

  const createTray = (iconPath: string): void => {
    try {
      let image = nativeImage.createFromPath(iconPath);
      if (image.isEmpty()) image = nativeImage.createEmpty();
      tray = new Tray(image);
      tray.setToolTip('NetScoop 网兜');
      const buildMenu = (): Menu =>
        Menu.buildFromTemplate([
          { label: '显示主窗口', click: showMainWindow },
          {
            label: '打开下载目录',
            click: () => {
              if (service) void shell.openPath(service.getSnapshot().outputDir);
            },
          },
          { type: 'separator' },
          {
            label: '退出 NetScoop',
            click: () => {
              quitting = true;
              app.quit();
            },
          },
        ]);
      tray.setContextMenu(buildMenu());
      tray.on('click', showMainWindow);
      tray.on('double-click', showMainWindow);
      tray.on('right-click', () => tray?.popUpContextMenu(buildMenu()));
    } catch {
      /* tray is optional; never block startup */
    }
  };

  const createWindow = (preloadPath: string, iconPath: string): void => {
    mainWindow = new BrowserWindow({
      width: 1180,
      height: 820,
      minWidth: 960,
      minHeight: 640,
      show: false,
      backgroundColor: '#0f1115',
      title: 'NetScoop 网兜',
      icon: existsSync(iconPath) ? iconPath : undefined,
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        devTools: true,
      },
    });
    mainWindow.setMenuBarVisibility(false);

    const wc = mainWindow.webContents;
    const denied = (): void => {
      /* deny */
    };
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    wc.session.setPermissionCheckHandler(() => false);
    wc.session.setDisplayMediaRequestHandler((_req, callback) => callback({}));
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event, url) => {
      const current = wc.getURL();
      if (url !== current) event.preventDefault();
    });
    wc.on('will-attach-webview', (event) => event.preventDefault());

    mainWindow.on('close', (event) => {
      if (!quitting) {
        event.preventDefault();
        mainWindow?.hide();
      }
    });
    mainWindow.on('closed', () => {
      mainWindow = null;
    });
    mainWindow.on('show', () => schedulePush());
    wc.on('did-finish-load', () => schedulePush());
    wc.on('render-process-gone', () => {
      /* keep app alive; user can reopen from tray */
    });

    const devUrl = process.env.NETSCOOP_DEV_URL;
    if (devUrl) {
      void mainWindow.loadURL(devUrl);
    } else {
      void mainWindow.loadFile(join(__dirname, '..', 'renderer', 'index.html'));
    }
    if (process.env.NETSCOOP_START_HIDDEN !== '1') {
      mainWindow.once('ready-to-show', () => mainWindow?.show());
    }
  };

  const registerIpc = (preloadInfo: { dataDir: string; binDir: string }): void => {
    const svc = (): NetScoopService => {
      if (!service) throw new Error('service not ready');
      return service;
    };
    const op = (fn: () => Promise<OperationResult>): Promise<OperationResult> =>
      fn().catch((err: unknown) => ({ ok: false, message: errorMessage(err) }));
    const opScoop = (fn: () => Promise<ScoopResult>): Promise<ScoopResult> =>
      fn().catch((err: unknown) => ({
        ok: false,
        message: `扫货失败：${errorMessage(err)}`,
        submitted: 0,
        remaining: service?.getSnapshot().pendingCount ?? 0,
        jobIds: [],
        rejected: [],
      }));

    ipcMain.handle(IPC.getSnapshot, () => svc().getSnapshot());
    ipcMain.handle(IPC.ingest, async (_e, payload: IngestPayload) => {
      const text = typeof payload?.text === 'string' ? payload.text : '';
      const allowed: JobSource[] = ['clipboard', 'manual', 'batch', 'e2e'];
      const source: JobSource = payload?.source && allowed.includes(payload.source) ? payload.source : 'manual';
      return svc().ingestUrls(text, source);
    });
    ipcMain.handle(IPC.updateSettings, (_e, patch: SettingsPatch) =>
      op(() => svc().updateSettings(patch && typeof patch === 'object' ? patch : {})),
    );
    ipcMain.handle(IPC.choose, (_e, payload: ChoosePayload) =>
      op(() => svc().choose(String(payload?.jobId ?? ''), String(payload?.candidateId ?? ''), String(payload?.variantId ?? ''))),
    );
    ipcMain.handle(IPC.startJob, (_e, jobId: string) => op(() => svc().startJob(String(jobId))));
    ipcMain.handle(IPC.retryJob, (_e, jobId: string) => op(() => svc().retryJob(String(jobId))));
    ipcMain.handle(IPC.cancelJob, (_e, jobId: string) => op(() => svc().cancelJob(String(jobId))));
    ipcMain.handle(IPC.removeJob, (_e, jobId: string) => op(() => svc().removeJob(String(jobId))));
    ipcMain.handle(IPC.openLogin, (_e, payload: LoginPayload) =>
      op(() => svc().openLogin(String(payload?.url ?? ''), payload?.jobId ? String(payload.jobId) : undefined)),
    );
    ipcMain.handle(IPC.clearLogin, (_e, site: string) => op(() => svc().clearLogin(String(site))));
    ipcMain.handle(IPC.clearHistory, () => op(() => svc().clearHistory()));
    ipcMain.handle(IPC.cleanup, () => op(() => svc().cleanupNow()));
    ipcMain.handle(IPC.checkYtdlpUpdate, (_e, force?: boolean) =>
      op(async () => {
        if (!deps) return { ok: false, message: '依赖管理器未就绪' };
        return deps.checkYtdlpUpdate({ force: !!force });
      }),
    );
    ipcMain.handle(IPC.chooseOutputDir, async () => {
      if (!mainWindow) return { ok: false, message: '主窗口不可用' };
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择 NetScoop 下载目录',
        defaultPath: svc().getSnapshot().settings.outputDir,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || result.filePaths.length === 0) return { ok: false, message: '已取消' };
      return { ok: true, path: result.filePaths[0] };
    });
    ipcMain.handle(IPC.getClipboardText, async () => {
      try {
        return await clipboard.readText();
      } catch {
        return '';
      }
    });
    ipcMain.handle(IPC.openExternal, (_e, raw: string) =>
      op(async () => {
        try {
          const url = new URL(String(raw));
          if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, message: '只允许打开 http(s) 链接' };
          await shell.openExternal(url.toString());
          return { ok: true, message: '已在系统浏览器中打开' };
        } catch {
          return { ok: false, message: '链接无效' };
        }
      }),
    );
    ipcMain.handle(IPC.openPath, (_e, raw: string) =>
      op(async () => {
        const target = String(raw ?? '');
        if (!target || !isAbsolute(target) || !existsSync(target)) return { ok: false, message: '路径不存在' };
        const err = await shell.openPath(target);
        return err ? { ok: false, message: err } : { ok: true, message: '已打开' };
      }),
    );
    ipcMain.handle(IPC.showItemInFolder, (_e, raw: string) =>
      op(async () => {
        const target = String(raw ?? '');
        if (!target || !isAbsolute(target) || !existsSync(target)) return { ok: false, message: '文件不存在（可能已被移动或删除）' };
        shell.showItemInFolder(target);
        return { ok: true, message: '已在资源管理器中显示' };
      }),
    );
    ipcMain.handle(IPC.openOutputDir, () =>
      op(async () => {
        const dir = svc().getSnapshot().outputDir;
        mkdirSync(dir, { recursive: true });
        const err = await shell.openPath(dir);
        return err ? { ok: false, message: err } : { ok: true, message: '已打开下载目录' };
      }),
    );
    ipcMain.handle(IPC.openDataDir, () =>
      op(async () => {
        mkdirSync(preloadInfo.dataDir, { recursive: true });
        const err = await shell.openPath(preloadInfo.dataDir);
        return err ? { ok: false, message: err } : { ok: true, message: '已打开数据目录' };
      }),
    );
    ipcMain.handle(IPC.openBinDir, () =>
      op(async () => {
        mkdirSync(preloadInfo.binDir, { recursive: true });
        const err = await shell.openPath(preloadInfo.binDir);
        return err ? { ok: false, message: err } : { ok: true, message: '已打开工具目录' };
      }),
    );
    ipcMain.handle(IPC.pendingAdd, async (_e, payload: PendingAddPayload) => {
      const text = typeof payload?.text === 'string' ? payload.text : '';
      const allowed: PendingSource[] = ['clipboard', 'manual', 'batch', 'scoop'];
      const source: PendingSource = payload?.source && allowed.includes(payload.source) ? payload.source : 'manual';
      const result = await svc().addPendingUrls(text, source);
      schedulePush();
      return result;
    });
    ipcMain.handle(IPC.pendingRemove, (_e, id: string) => {
      const result = svc().removePending(String(id ?? ''));
      schedulePush();
      return result;
    });
    ipcMain.handle(IPC.pendingClear, () => {
      const result = svc().clearPending();
      schedulePush();
      return result;
    });
    ipcMain.handle(IPC.scoop, () => opScoop(() => handleScoopHotkey()));
    ipcMain.handle(IPC.quitApp, () => {
      quitting = true;
      setImmediate(() => app.quit());
      return { ok: true, message: '正在退出 NetScoop' };
    });
  };

  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('before-quit', (event) => {
    quitting = true;
    if (shutdownComplete) return;
    event.preventDefault();
    void (async () => {
      try {
        monitor?.stop();
        if (service) await service.shutdown();
        browser?.closeAll();
      } catch {
        /* best-effort */
      } finally {
        try {
          globalShortcut.unregisterAll();
        } catch {
          /* ignore */
        }
        registeredAccelerator = undefined;
        scoopHotkeyState = { ...scoopHotkeyState, registered: false };
        shutdownComplete = true;
        tray?.destroy();
        tray = null;
        app.quit();
      }
    })();
  });

  app.on('will-quit', () => {
    try {
      globalShortcut.unregisterAll();
    } catch {
      /* ignore */
    }
  });

  app.on('window-all-closed', () => {
    // Keep running in the tray (Windows desktop app). Quit from tray menu.
  });

  app
    .whenReady()
    .then(async () => {
      const dataDir = app.getPath('userData');
      mkdirSync(dataDir, { recursive: true });
      const homeDir = app.getPath('home') || homedir();
      const localAppData = process.env.LOCALAPPDATA ?? join(homeDir, 'AppData', 'Local');
      const binDir = process.env.NETSCOOP_BIN_DIR ? resolve(process.env.NETSCOOP_BIN_DIR) : join(localAppData, 'NetScoop', 'bin');
      const cookiesDir = process.env.NETSCOOP_COOKIES_DIR ? resolve(process.env.NETSCOOP_COOKIES_DIR) : join(localAppData, 'NetScoop', 'tmp', 'cookies');
      const appRoot = app.getAppPath();
      const packaged = app.isPackaged;
      const bundledBinDir = packaged ? join(process.resourcesPath, 'bin') : join(appRoot, 'vendor', 'bin');
      const bundledToolsDir = packaged ? join(process.resourcesPath, 'bin') : join(appRoot, 'vendor', 'tools');
      const iconPath = packaged ? join(process.resourcesPath, 'icon.ico') : join(appRoot, 'build', 'icon.ico');
      const preloadPath = join(__dirname, '..', 'preload', 'preload.cjs');

      Menu.setApplicationMenu(null);

      const logger = new Logger(dataDir);
      log = logger;
      logger.info(`NetScoop ${app.getVersion()} 启动（data=${dataDir}）`);

      deps = new DepsManager({
        binDir,
        bundledBinDir,
        bundledToolsDir,
        logger,
        latestReleaseUrl: process.env.NETSCOOP_YTDLP_LATEST_URL || undefined,
      });
      const initResult = await deps.init();
      for (const w of initResult.warnings) logger.warn(`依赖：${w}`);
      if (initResult.seeded.length > 0) logger.info(`已从安装包释放工具到 ${binDir}：${initResult.seeded.join(', ')}`);

      browser = new BrowserManager({ cookiesDir });
      mkdirSync(cookiesDir, { recursive: true });
      const browserHooks = {
        capture: (url: string, options: Parameters<BrowserManager['capture']>[1]) => browser!.capture(url, options),
        openLogin: (url: string) => browser!.openLoginWindow(url),
        getCookieFileForUrl: (url: string) => browser!.getCookieFileForUrl(url),
        getMediaHeaders: (url: string, referer?: string) => browser!.getMediaHeaders(url, referer),
        cookieDomains: () => browser!.cookieDomains(),
        clearSiteLogin: (site: string) => browser!.clearSiteLogin(site),
      };

      monitor = new ClipboardMonitor({
        clipwatchPath: deps.paths.clipwatchPath,
        logger,
        intervalMs: () => service?.getSnapshot().settings.clipboardIntervalMs ?? 100,
        debounceMs: () => service?.getSnapshot().settings.clipboardDebounceMs ?? 250,
        onText: (text, info) => {
          if (!service) return;
          // Default: clipboard URLs go to the pending scoop list (no immediate analysis or
          // download). pendingListEnabled=false restores the legacy immediate-processing flow.
          if (cachedSettings?.pendingListEnabled !== false) {
            void service.addPendingUrls(text, 'clipboard', { fromClipboardSeq: info.seq }).then((r) => {
              if (r.accepted > 0) schedulePush();
              else if (r.message && !r.ok) logger.debug(`剪贴板内容未入待扫货列表：${r.message}`);
            });
            return;
          }
          void service.ingestUrls(text, 'clipboard', { fromClipboardSeq: info.seq }).then((r) => {
            if (r.accepted > 0) schedulePush();
            else if (r.message && !r.ok) logger.debug(`剪贴板内容未入队：${r.message}`);
          });
        },
      });

      service = new NetScoopService({
        dataDir,
        binDir,
        version: app.getVersion(),
        tools: deps.paths,
        logger,
        browser: browserHooks,
        getToolStatus: () => deps!.getStatus(),
        getClipboardState: () => {
          const mode = monitor?.getMode() ?? 'off';
          return {
            active: !!cachedSettings?.clipboardEnabled && !!cachedSettings?.clipboardConsent && mode !== 'off',
            watcher: mode,
          };
        },
        isPackaged: packaged,
        homeDir,
        outputDirOverride: process.env.NETSCOOP_OUTPUT_DIR ? resolve(process.env.NETSCOOP_OUTPUT_DIR) : undefined,
        allowLoopback: process.env.NETSCOOP_ALLOW_LOOPBACK === '1',
        getScoopHotkeyState: () => ({ ...scoopHotkeyState }),
        onSettingsChanged: async (next, prev) => {
          cachedSettings = next;
          if (next.scoopHotkey !== prev.scoopHotkey || next.scoopHotkeyEnabled !== prev.scoopHotkeyEnabled) {
            applyScoopHotkey(next);
          }
          if (
            next.clipboardEnabled !== prev.clipboardEnabled ||
            next.clipboardConsent !== prev.clipboardConsent ||
            next.clipboardIntervalMs !== prev.clipboardIntervalMs ||
            next.clipboardDebounceMs !== prev.clipboardDebounceMs
          ) {
            monitor?.stop();
            await startClipboardIfNeeded();
          }
          schedulePush();
        },
        onNotify: notify,
      });
      service.on('change', schedulePush);
      logger.setOnChange(schedulePush);
      await service.init();
      cachedSettings = service.getSnapshot().settings;
      applyScoopHotkey(cachedSettings);

      registerIpc({ dataDir, binDir });
      createTray(iconPath);
      createWindow(preloadPath, iconPath);
      logger.info('主窗口已创建');
      await startClipboardIfNeeded();

      if (service.getSnapshot().settings.ytdlpUpdateCheck && process.env.NETSCOOP_DISABLE_YTDLP_UPDATE !== '1') {
        void deps
          .checkYtdlpUpdate({ auto: true })
          .then((r) => {
            if (r.ok && /已更新/.test(r.message)) logger.info(r.message);
            schedulePush();
          })
          .catch(() => {
            /* silent */
          });
      }
      schedulePush();

      // E2E / diagnostics only: NETSCOOP_SELFTEST_URL feeds one URL through the real GUI process
      // (used by scripts/e2e-p4.mjs to verify the packaged single-file exe end to end).
      const selftestUrl = process.env.NETSCOOP_SELFTEST_URL;
      if (selftestUrl) {
        void (async () => {
          const result = await service.ingestUrls(selftestUrl, 'e2e');
          logger.info(`[selftest] 已提交自检链接：${result.message}`);
          if (process.env.NETSCOOP_SELFTEST_QUIT === '1' && result.jobIds.length > 0) {
            const jobId = result.jobIds[0];
            const started = Date.now();
            while (Date.now() - started < 180_000) {
              const job = service.getSnapshot().jobs.find((j) => j.id === jobId);
              if (!job || ['completed', 'failed', 'canceled'].includes(job.state)) break;
              await new Promise((resolve) => setTimeout(resolve, 200));
            }
            const finalJob = service.getSnapshot().jobs.find((j) => j.id === jobId);
            logger.info(`[selftest] 任务结束：${finalJob?.state ?? '未知'}`);
            app.quit();
          }
        })().catch((err: unknown) => logger.error(`[selftest] 失败：${errorMessage(err)}`));
      }

      // E2E / diagnostics only: NETSCOOP_SELFTEST_PENDING feeds URLs into the pending scoop list.
      // With NETSCOOP_SELFTEST_SCOOP=1 the scoop action (same code path as the global hotkey) is
      // triggered; NETSCOOP_SELFTEST_QUIT=1 waits for all submitted jobs and quits.
      const selftestPending = process.env.NETSCOOP_SELFTEST_PENDING;
      if (selftestPending) {
        void (async () => {
          const added = await service!.addPendingUrls(selftestPending.replace(/,/g, '\n'), 'manual');
          logger.info(`[selftest] 待扫货：${added.message}`);
          if (process.env.NETSCOOP_SELFTEST_SCOOP === '1') {
            const scooped = await handleScoopHotkey();
            logger.info(`[selftest] ${scooped.message}`);
            if (process.env.NETSCOOP_SELFTEST_QUIT === '1' && scooped.jobIds.length > 0) {
              const started = Date.now();
              while (Date.now() - started < 180_000) {
                const jobs = scooped.jobIds.map((id) => service!.getSnapshot().jobs.find((j) => j.id === id));
                if (jobs.every((j) => !j || ['completed', 'failed', 'canceled'].includes(j.state))) break;
                await new Promise((resolve) => setTimeout(resolve, 200));
              }
              logger.info('[selftest] 扫货任务结束');
              app.quit();
            }
          }
        })().catch((err: unknown) => logger.error(`[selftest] 待扫货失败：${errorMessage(err)}`));
      }
    })
    .catch((err: unknown) => {
      const message = errorMessage(err);
      try {
        const logDir = join(app.getPath('userData'), 'logs');
        mkdirSync(logDir, { recursive: true });
        appendFileSync(join(logDir, 'netscoop.log'), `${new Date().toISOString()} [ERROR] 启动失败：${message}\n`);
      } catch {
        /* ignore */
      }
      try {
        dialog.showErrorBox('NetScoop 启动失败', message);
      } catch {
        /* ignore */
      }
      app.exit(1);
    });
}
