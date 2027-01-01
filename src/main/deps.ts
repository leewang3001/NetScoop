// Bundled binary management: seed pinned yt-dlp + ffmpeg/ffprobe from the package into
// %LOCALAPPDATA%\NetScoop\bin, probe versions, and update yt-dlp with SHA256 verification,
// atomic replace and rollback. ffmpeg/ffprobe are locked to the bundled build.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runProcess } from '../core/process';
import type { OperationResult, ToolStatus } from '../core/types';

export interface DepsLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface DepsManagerOptions {
  binDir: string;
  /** Directory inside the package/dev tree that holds yt-dlp.exe, ffmpeg.exe, ffprobe.exe, versions.json. */
  bundledBinDir: string;
  /** Directory holding ClipWatch.exe. */
  bundledToolsDir: string;
  logger: DepsLogger;
  fetchImpl?: typeof fetch;
  /** Tests/e2e only: override the GitHub latest-release API URL. */
  latestReleaseUrl?: string;
  /** Tests/e2e only: skip the 24h check interval cache. */
  now?: () => number;
}

export interface SeedReport {
  seeded: string[];
  warnings: string[];
}

const SEED_FILES = ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe', 'FFMPEG-LICENSE.txt', 'versions.json'];
const YTDLP_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LATEST_URL = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';

export class DepsManager {
  readonly binDir: string;
  readonly paths: { ytdlpPath: string; ffmpegPath: string; ffprobePath: string; clipwatchPath: string; licensePath: string; versionsPath: string };
  private readonly opts: DepsManagerOptions;
  private readonly updateStatePath: string;
  private status: ToolStatus = {
    ytdlp: { path: '', version: '', ok: false },
    ffmpeg: { path: '', version: '', ok: false },
    ffprobe: { path: '', ok: false },
    clipwatch: { path: '', ok: false },
  };
  private lastCheck: number | undefined;
  private latestVersion: string | undefined;

  constructor(opts: DepsManagerOptions) {
    this.opts = opts;
    this.binDir = opts.binDir;
    this.paths = {
      ytdlpPath: join(opts.binDir, 'yt-dlp.exe'),
      ffmpegPath: join(opts.binDir, 'ffmpeg.exe'),
      ffprobePath: join(opts.binDir, 'ffprobe.exe'),
      clipwatchPath: join(opts.binDir, 'ClipWatch.exe'),
      licensePath: join(opts.binDir, 'FFMPEG-LICENSE.txt'),
      versionsPath: join(opts.binDir, 'versions.json'),
    };
    this.updateStatePath = join(opts.binDir, 'ytdlp-update.json');
  }

  /** Copy pinned binaries into the user bin dir when missing/outdated. Synchronous and idempotent. */
  seed(): SeedReport {
    const seeded: string[] = [];
    const warnings: string[] = [];
    mkdirSync(this.binDir, { recursive: true });
    const copyIfChanged = (src: string, dst: string, label: string): void => {
      if (!existsSync(src)) {
        warnings.push(`内置文件缺失：${label}（${src}）`);
        return;
      }
      let needs = !existsSync(dst);
      if (!needs) {
        try {
          needs = statSync(src).size !== statSync(dst).size;
        } catch {
          needs = true;
        }
      }
      if (!needs) return;
      const tmp = `${dst}.seed.tmp`;
      copyFileSync(src, tmp);
      renameSync(tmp, dst);
      seeded.push(label);
    };
    for (const name of SEED_FILES) {
      copyIfChanged(join(this.opts.bundledBinDir, name), join(this.binDir, name), name);
    }
    copyIfChanged(join(this.opts.bundledToolsDir, 'ClipWatch.exe'), this.paths.clipwatchPath, 'ClipWatch.exe');
    // A previous yt-dlp update may have left a temp/partial file; clean it up.
    rmSync(join(this.binDir, 'yt-dlp.update.exe'), { force: true });
    return { seeded, warnings };
  }

  async init(): Promise<{ seeded: string[]; warnings: string[]; status: ToolStatus }> {
    const report = this.seed();
    for (const w of report.warnings) this.opts.logger.warn(w);
    if (report.seeded.length > 0) this.opts.logger.info(`已从安装包释放内置工具：${report.seeded.join(', ')}`);
    await this.rollbackIfBroken();
    this.status = await this.probeVersions();
    this.loadUpdateState();
    return { ...report, status: this.status };
  }

  getStatus(): ToolStatus {
    return this.status;
  }

  getUpdateInfo(): { lastCheck?: number; latestVersion?: string } {
    return { lastCheck: this.lastCheck, latestVersion: this.latestVersion };
  }

  /** Probe every tool; yt-dlp update check uses the probed version. */
  async probeVersions(): Promise<ToolStatus> {
    const ytdlpVersion = await this.probeFirstLine(this.paths.ytdlpPath, ['--version']);
    const ffmpegLine = await this.probeFirstLine(this.paths.ffmpegPath, ['-version']);
    const ffprobeLine = await this.probeFirstLine(this.paths.ffprobePath, ['-version']);
    const ffmpegVersion = /^ffmpeg version (\S+)/i.exec(ffmpegLine)?.[1] ?? (ffmpegLine ? ffmpegLine.slice(0, 40) : '');
    this.status = {
      ytdlp: { path: this.paths.ytdlpPath, version: ytdlpVersion, ok: ytdlpVersion.length > 0 },
      ffmpeg: { path: this.paths.ffmpegPath, version: ffmpegVersion, ok: ffmpegLine.length > 0 },
      ffprobe: { path: this.paths.ffprobePath, ok: ffprobeLine.length > 0 },
      clipwatch: { path: this.paths.clipwatchPath, ok: existsSync(this.paths.clipwatchPath) },
    };
    return this.status;
  }

  private async probeFirstLine(exe: string, args: string[]): Promise<string> {
    if (!existsSync(exe)) return '';
    try {
      const res = await runProcess(exe, args, { timeoutMs: 15000 });
      if (res.code !== 0) return '';
      const line = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      return line ?? '';
    } catch {
      return '';
    }
  }

  private async ytdlpVersionAt(exe: string): Promise<string> {
    return this.probeFirstLine(exe, ['--version']);
  }

  /** If the installed yt-dlp is broken and a previous version is kept, restore it. */
  private async rollbackIfBroken(): Promise<boolean> {
    const prev = `${this.paths.ytdlpPath}.prev`;
    if (!existsSync(prev)) return false;
    const currentVersion = await this.ytdlpVersionAt(this.paths.ytdlpPath);
    if (currentVersion) return false;
    const prevVersion = await this.ytdlpVersionAt(prev);
    if (!prevVersion) return false;
    try {
      renameSync(prev, this.paths.ytdlpPath);
      this.opts.logger.warn(`yt-dlp 当前版本损坏，已回滚到上一版本 ${prevVersion}`);
      return true;
    } catch (err) {
      this.opts.logger.warn(`yt-dlp 回滚失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private loadUpdateState(): void {
    try {
      if (!existsSync(this.updateStatePath)) return;
      const raw = JSON.parse(readFileSync(this.updateStatePath, 'utf8')) as { lastCheck?: number; latestVersion?: string };
      if (typeof raw.lastCheck === 'number') this.lastCheck = raw.lastCheck;
      if (typeof raw.latestVersion === 'string') this.latestVersion = raw.latestVersion;
    } catch {
      // Ignore corrupt update state.
    }
  }

  private saveUpdateState(): void {
    try {
      writeFileSync(this.updateStatePath, JSON.stringify({ lastCheck: this.lastCheck, latestVersion: this.latestVersion }), 'utf8');
    } catch {
      // Non-fatal.
    }
  }

  /**
   * Check GitHub for a newer yt-dlp release and install it:
   * download → SHA256 (from the release's SHA2-256SUMS) → run `--version` → atomic replace
   * (previous binary kept as yt-dlp.exe.prev for rollback). Never touches ffmpeg/ffprobe.
   */
  async checkYtdlpUpdate(options: { force?: boolean; auto?: boolean } = {}): Promise<OperationResult> {
    const now = this.opts.now?.() ?? Date.now();
    if (!options.force && this.lastCheck !== undefined && now - this.lastCheck < YTDLP_UPDATE_INTERVAL_MS) {
      return { ok: true, message: '24 小时内已检查过 yt-dlp 更新' };
    }
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const url = this.opts.latestReleaseUrl ?? DEFAULT_LATEST_URL;
    try {
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'NetScoop', Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        this.lastCheck = now;
        this.saveUpdateState();
        const message = `yt-dlp 更新检查失败：HTTP ${res.status}`;
        this.opts.logger.warn(message);
        return { ok: false, message };
      }
      const release = (await res.json()) as {
        tag_name?: string;
        assets?: Array<{ name?: string; browser_download_url?: string }>;
      };
      const tag = (release.tag_name ?? '').replace(/^v/i, '');
      const current = (await this.ytdlpVersionAt(this.paths.ytdlpPath)) || this.status.ytdlp.version;
      this.lastCheck = now;
      this.saveUpdateState();
      if (!tag) {
        return { ok: false, message: '更新检查失败：无法识别最新版本号' };
      }
      if (current === tag) {
        this.opts.logger.info(`yt-dlp 已是最新版本 ${tag}`);
        return { ok: true, message: `yt-dlp 已是最新版本（${tag}）` };
      }
      const assets = release.assets ?? [];
      const exeAsset = assets.find((a) => a.name === 'yt-dlp.exe');
      const sumsAsset = assets.find((a) => a.name === 'SHA2-256SUMS');
      if (!exeAsset?.browser_download_url || !sumsAsset?.browser_download_url) {
        return { ok: false, message: '更新检查失败：发布资产缺少 yt-dlp.exe 或 SHA2-256SUMS' };
      }
      // 1) checksums
      const sumsRes = await fetchImpl(sumsAsset.browser_download_url, {
        headers: { 'User-Agent': 'NetScoop' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!sumsRes.ok) return { ok: false, message: `更新检查失败：无法下载校验文件（HTTP ${sumsRes.status}）` };
      const sumsText = await sumsRes.text();
      const expected = sumsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .map((line) => /^([0-9a-fA-F]{64})\s+\*?(yt-dlp\.exe)$/.exec(line))
        .find((m) => m !== null)?.[1]
        ?.toLowerCase();
      if (!expected) return { ok: false, message: '更新检查失败：SHA2-256SUMS 中没有 yt-dlp.exe' };
      // 2) download to a temp file
      const updatePath = join(this.binDir, 'yt-dlp.update.exe');
      rmSync(updatePath, { force: true });
      const exeRes = await fetchImpl(exeAsset.browser_download_url, {
        headers: { 'User-Agent': 'NetScoop' },
        signal: AbortSignal.timeout(120_000),
      });
      if (!exeRes.ok || !exeRes.body) {
        return { ok: false, message: `更新下载失败：HTTP ${exeRes.status}` };
      }
      const buf = Buffer.from(await exeRes.arrayBuffer());
      if (buf.byteLength < 1024 * 1024) {
        return { ok: false, message: '更新下载失败：文件异常偏小' };
      }
      writeFileSync(updatePath, buf);
      // 3) verify SHA256
      const actual = createHash('sha256').update(buf).digest('hex');
      if (actual !== expected) {
        rmSync(updatePath, { force: true });
        this.opts.logger.warn('yt-dlp 更新包 SHA256 校验失败，已放弃安装');
        return { ok: false, message: '更新包 SHA256 校验失败，已放弃安装' };
      }
      // 4) verify the new binary actually runs
      const newVersion = await this.ytdlpVersionAt(updatePath);
      if (!newVersion) {
        rmSync(updatePath, { force: true });
        return { ok: false, message: '更新包无法运行（--version 失败），已放弃安装' };
      }
      // 5) atomic replace, keeping the previous binary for rollback
      const prevPath = `${this.paths.ytdlpPath}.prev`;
      const hadCurrent = existsSync(this.paths.ytdlpPath);
      if (hadCurrent) {
        rmSync(prevPath, { force: true });
        copyFileSync(this.paths.ytdlpPath, prevPath);
      }
      try {
        renameSync(updatePath, this.paths.ytdlpPath);
      } catch (err) {
        if (hadCurrent && existsSync(prevPath)) copyFileSync(prevPath, this.paths.ytdlpPath);
        rmSync(updatePath, { force: true });
        return { ok: false, message: `更新替换失败：${err instanceof Error ? err.message : String(err)}` };
      }
      const finalVersion = await this.ytdlpVersionAt(this.paths.ytdlpPath);
      if (!finalVersion) {
        if (hadCurrent && existsSync(prevPath)) {
          copyFileSync(prevPath, this.paths.ytdlpPath);
          this.opts.logger.warn('yt-dlp 更新后无法运行，已自动回滚到上一版本');
          return { ok: false, message: '更新后无法运行，已自动回滚到上一版本' };
        }
        return { ok: false, message: '更新后无法运行，且没有可回滚的旧版本' };
      }
      this.latestVersion = finalVersion;
      this.saveUpdateState();
      this.status = await this.probeVersions();
      const message = `yt-dlp 已更新：${current || '未知'} → ${finalVersion}（旧版保留为 yt-dlp.exe.prev，可回滚）`;
      this.opts.logger.info(message);
      return { ok: true, message };
    } catch (err) {
      this.lastCheck = now;
      this.saveUpdateState();
      const message = `yt-dlp 更新检查失败：${err instanceof Error ? err.message : String(err)}`;
      this.opts.logger.warn(message);
      return { ok: false, message };
    }
  }
}
