// Child-process helper for yt-dlp/ffmpeg/ffprobe: windowsHide, line callbacks, bounded
// output buffers, timeout and cancellation with process-tree kill.
import { spawn } from 'node:child_process';

export interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /** Called with startup info once spawned (used for e2e diagnostics). */
  onSpawn?: (pid: number) => void;
  /** Max bytes captured per stream (default 64KB; yt-dlp --dump-single-json needs more). */
  maxCapture?: number;
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  canceled: boolean;
  timedOut: boolean;
}

const MAX_CAPTURE = 64 * 1024;

function appendBounded(current: string, addition: string, maxCapture: number): string {
  if (addition.length >= maxCapture) return addition.slice(-maxCapture);
  const combined = current + addition;
  return combined.length > maxCapture ? combined.slice(-maxCapture) : combined;
}

/** Kill a process and its children. On Windows uses `taskkill /T /F`. */
export function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => undefined);
      const timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          /* ignore */
        }
      }, 5000);
      timer.unref?.();
    } catch {
      /* ignore */
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

/**
 * Run an executable without a shell. Resolves with captured output; never rejects because
 * of a non-zero exit code. Rejects only if spawning itself fails (ENOENT/EACCES…).
 */
export function runProcess(exe: string, args: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', canceled: true, timedOut: false });
      return;
    }
    let child;
    try {
      child = spawn(exe, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    const maxCapture = options.maxCapture ?? MAX_CAPTURE;
    let stdout = '';
    let stderr = '';
    let stdoutBuf = '';
    let stderrBuf = '';
    let canceled = false;
    let timedOut = false;
    let settled = false;

    const flushLines = (stream: 'stdout' | 'stderr'): void => {
      const buf = stream === 'stdout' ? stdoutBuf : stderrBuf;
      const parts = buf.split(/\r?\n/);
      const rest = parts.pop() ?? '';
      if (stream === 'stdout') stdoutBuf = rest;
      else stderrBuf = rest;
      for (const line of parts) {
        if (line.trim()) options.onLine?.(line, stream);
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout = appendBounded(stdout, text, maxCapture);
      stdoutBuf += text;
      if (stdoutBuf.length > 256 * 1024) {
        // Pathological single line: flush the buffer as one line to keep memory bounded.
        options.onLine?.(stdoutBuf, 'stdout');
        stdoutBuf = '';
      } else {
        flushLines('stdout');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr = appendBounded(stderr, text, maxCapture);
      stderrBuf += text;
      if (stderrBuf.length > 256 * 1024) {
        options.onLine?.(stderrBuf, 'stderr');
        stderrBuf = '';
      } else {
        flushLines('stderr');
      }
    });

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = (): void => {
      if (!child.pid) return;
      killProcessTree(child.pid);
      // Hard fallback in case taskkill is unavailable.
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 3000);
      killTimer.unref?.();
    };

    const onAbort = (): void => {
      canceled = true;
      terminate();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, options.timeoutMs);
      timer.unref?.();
    }

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Emit any trailing partial lines.
      if (stdoutBuf.trim()) options.onLine?.(stdoutBuf, 'stdout');
      if (stderrBuf.trim()) options.onLine?.(stderrBuf, 'stderr');
      resolve({ code, stdout, stderr, canceled, timedOut });
    });
    if (child.pid) options.onSpawn?.(child.pid);
  });
}
