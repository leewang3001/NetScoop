// Clipboard polling bridge. Primary: ClipWatch.exe helper (Windows sequence numbers, so
// re-copying the same URL re-triggers). Fallback: Electron clipboard polling (synthetic
// sequence numbers; same-text re-copy cannot be detected in fallback mode).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { clipboard } from 'electron';
import { ClipboardWatcher } from '../core/clipboard-watch';

export type ClipboardMode = 'clipwatch' | 'electron-poll' | 'off';

export interface ClipboardMonitorOptions {
  clipwatchPath: string;
  logger: { info(message: string): void; warn(message: string): void };
  onText: (text: string, info: { seq: number }) => void;
  intervalMs: () => number;
  debounceMs: () => number;
}

export class ClipboardMonitor {
  private watcher: ClipboardWatcher;
  private mode: ClipboardMode = 'off';
  private helper: ChildProcess | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollBusy = false;
  private lastText: string | null = null;
  private synthSeq = 0;
  private disposed = false;
  private readonly opts: ClipboardMonitorOptions;

  constructor(opts: ClipboardMonitorOptions) {
    this.opts = opts;
    this.watcher = this.makeWatcher();
  }

  private makeWatcher(): ClipboardWatcher {
    return new ClipboardWatcher({
      debounceMs: this.opts.debounceMs(),
      onText: (text, info) => this.opts.onText(text, { seq: info.seq }),
    });
  }

  getMode(): ClipboardMode {
    return this.mode;
  }

  /**
   * Start monitoring. The current clipboard content becomes the baseline and is never
   * processed (so enabling monitoring does not download whatever was already copied).
   */
  async start(): Promise<ClipboardMode> {
    this.stop();
    this.disposed = false;
    this.watcher = this.makeWatcher();
    const interval = Math.max(50, Math.min(2000, Math.round(this.opts.intervalMs())));
    if (existsSync(this.opts.clipwatchPath) && this.startHelper(interval)) {
      this.mode = 'clipwatch';
      return this.mode;
    }
    this.startElectronPolling(interval);
    this.mode = 'electron-poll';
    return this.mode;
  }

  stop(): void {
    this.disposed = true;
    if (this.helper) {
      const helper = this.helper;
      this.helper = null;
      try {
        helper.stdin?.end();
      } catch {
        // ignore
      }
      const timer = setTimeout(() => {
        try {
          if (helper.exitCode === null) helper.kill();
        } catch {
          // ignore
        }
      }, 500);
      timer.unref?.();
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollBusy = false;
    this.lastText = null;
    this.watcher.stop();
    this.mode = 'off';
  }

  /** Flush pending debounced text immediately (used before disabling/shutdown). */
  flush(): void {
    this.watcher.flush();
  }

  private startHelper(interval: number): boolean {
    try {
      const child = spawn(this.opts.clipwatchPath, [String(interval)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      this.helper = child;
      let buffer = '';
      let first = true;
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (this.helper !== child) return;
        buffer += chunk;
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) this.handleHelperLine(line, first);
          if (first) first = false;
          idx = buffer.indexOf('\n');
        }
      });
      child.on('error', (err) => {
        if (this.helper !== child) return;
        this.opts.logger.warn(`ClipWatch 启动失败，回退到 Electron 轮询：${err.message}`);
        this.helper = null;
        if (!this.disposed) {
          this.startElectronPolling(Math.max(50, Math.min(2000, Math.round(this.opts.intervalMs()))));
          this.mode = 'electron-poll';
        }
      });
      child.on('exit', (code) => {
        if (this.helper !== child) return;
        this.helper = null;
        if (!this.disposed) {
          this.opts.logger.warn(`ClipWatch 意外退出（code ${code}），回退到 Electron 轮询`);
          this.startElectronPolling(Math.max(50, Math.min(2000, Math.round(this.opts.intervalMs()))));
          this.mode = 'electron-poll';
        }
      });
      this.opts.logger.info(`剪贴板监听已启动（ClipWatch，轮询 ${interval}ms）`);
      return true;
    } catch (err) {
      this.opts.logger.warn(`ClipWatch 不可用，回退到 Electron 轮询：${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private handleHelperLine(line: string, first: boolean): void {
    let sample: { seq?: unknown; text?: unknown };
    try {
      sample = JSON.parse(line) as { seq?: unknown; text?: unknown };
    } catch {
      return;
    }
    const seq = typeof sample.seq === 'number' ? sample.seq : 0;
    const text = typeof sample.text === 'string' ? sample.text : '';
    if (first) {
      // Baseline: whatever is already in the clipboard when monitoring starts is ignored.
      this.watcher.start({ seq, text });
    } else {
      this.watcher.feed({ seq, text });
    }
  }

  private startElectronPolling(interval: number): void {
    this.lastText = null;
    const tick = async (): Promise<void> => {
      if (this.pollBusy || this.disposed) return;
      this.pollBusy = true;
      try {
        const text = await Promise.resolve(clipboard.readText());
        const value = typeof text === 'string' ? text : '';
        if (this.lastText === null) {
          // Baseline sample.
          this.lastText = value;
          this.synthSeq += 1;
          this.watcher.start({ seq: this.synthSeq, text: value });
          return;
        }
        if (value !== this.lastText) {
          this.lastText = value;
          this.synthSeq += 1;
          this.watcher.feed({ seq: this.synthSeq, text: value });
        }
      } catch {
        // ignore clipboard access errors
      } finally {
        this.pollBusy = false;
      }
    };
    void tick();
    this.pollTimer = setInterval(() => {
      void tick();
    }, interval);
    this.opts.logger.info(`剪贴板监听已启动（Electron 轮询回退，轮询 ${interval}ms）`);
  }
}
