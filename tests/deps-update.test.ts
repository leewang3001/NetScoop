import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DepsManager } from '../src/main/deps';

const vendorYtdlp = join(process.cwd(), 'vendor', 'bin', 'yt-dlp.exe');
const hasYtdlp = existsSync(vendorYtdlp);

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let server: Server;
let base = '';
let ytdlpBytes: Buffer;
let sha = '';
let sumsText = '';
let releaseTag = 'v2026.12.99';

beforeAll(async () => {
  if (!hasYtdlp) return;
  ytdlpBytes = readFileSync(vendorYtdlp);
  sha = createHash('sha256').update(ytdlpBytes).digest('hex');
  sumsText = `${sha}  yt-dlp.exe\n`;
  server = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (p === '/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: releaseTag,
          assets: [
            { name: 'yt-dlp.exe', browser_download_url: `${base}/asset/yt-dlp.exe` },
            { name: 'SHA2-256SUMS', browser_download_url: `${base}/asset/SHA2-256SUMS` },
          ],
        }),
      );
      return;
    }
    if (p === '/asset/SHA2-256SUMS') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(sumsText);
      return;
    }
    if (p === '/asset/yt-dlp.exe') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': ytdlpBytes.length });
      res.end(ytdlpBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

function setupDirs(): { root: string; binDir: string; bundledBinDir: string; bundledToolsDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'netscoop-deps-'));
  const binDir = join(root, 'bin');
  const bundledBinDir = join(root, 'bundled');
  const bundledToolsDir = join(root, 'tools');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(bundledBinDir, { recursive: true });
  mkdirSync(bundledToolsDir, { recursive: true });
  return { root, binDir, bundledBinDir, bundledToolsDir };
}

describe.skipIf(!hasYtdlp)('yt-dlp update check / atomic replace / rollback', () => {
  it('downloads, verifies SHA256, atomically replaces and keeps the previous binary', async () => {
    const dirs = setupDirs();
    copyFileSync(vendorYtdlp, join(dirs.bundledBinDir, 'yt-dlp.exe'));
    writeFileSync(join(dirs.bundledBinDir, 'versions.json'), '{"schemaVersion":1}', 'utf8');
    const mgr = new DepsManager({
      ...dirs,
      logger,
      latestReleaseUrl: `${base}/latest`,
      fetchImpl: fetch,
      now: () => 1_000_000_000_000,
    });
    const init = await mgr.init();
    expect(init.status.ytdlp.ok).toBe(true);
    const currentVersion = init.status.ytdlp.version;
    expect(currentVersion).toMatch(/^\d{4}\.\d{2}\.\d{2}/);

    const result = await mgr.checkYtdlpUpdate({ force: true });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('已更新');
    expect(existsSync(join(dirs.binDir, 'yt-dlp.exe'))).toBe(true);
    expect(existsSync(join(dirs.binDir, 'yt-dlp.exe.prev'))).toBe(true);
    expect(existsSync(join(dirs.binDir, 'yt-dlp.update.exe'))).toBe(false);
    expect(mgr.getStatus().ytdlp.ok).toBe(true);
    expect(mgr.getStatus().ytdlp.version).toBe(currentVersion);
    expect(statSync(join(dirs.binDir, 'yt-dlp.exe')).size).toBe(ytdlpBytes.length);
    expect(mgr.getUpdateInfo().latestVersion).toBe(currentVersion);

    // Within 24h a non-forced check is skipped.
    const cached = await mgr.checkYtdlpUpdate({});
    expect(cached.ok).toBe(true);
    expect(cached.message).toContain('24 小时内');
    rmSync(dirs.root, { recursive: true, force: true });
  }, 120_000);

  it('rejects a package whose SHA256 does not match and leaves the current binary untouched', async () => {
    const dirs = setupDirs();
    copyFileSync(vendorYtdlp, join(dirs.binDir, 'yt-dlp.exe'));
    const originalSha = createHash('sha256').update(readFileSync(join(dirs.binDir, 'yt-dlp.exe'))).digest('hex');
    sumsText = `${'0'.repeat(64)}  yt-dlp.exe\n`;
    try {
      const mgr = new DepsManager({
        ...dirs,
        bundledBinDir: join(dirs.root, 'nope'),
        logger,
        latestReleaseUrl: `${base}/latest`,
        fetchImpl: fetch,
        now: () => 2_000,
      });
      const result = await mgr.checkYtdlpUpdate({ force: true });
      expect(result.ok).toBe(false);
      expect(result.message).toContain('SHA256');
      expect(existsSync(join(dirs.binDir, 'yt-dlp.update.exe'))).toBe(false);
      expect(existsSync(join(dirs.binDir, 'yt-dlp.exe.prev'))).toBe(false);
      const after = createHash('sha256').update(readFileSync(join(dirs.binDir, 'yt-dlp.exe'))).digest('hex');
      expect(after).toBe(originalSha);
    } finally {
      sumsText = `${sha}  yt-dlp.exe\n`;
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, 120_000);

  it('rolls back to yt-dlp.exe.prev when the current binary is broken at startup', async () => {
    const dirs = setupDirs();
    copyFileSync(vendorYtdlp, join(dirs.binDir, 'yt-dlp.exe.prev'));
    writeFileSync(join(dirs.binDir, 'yt-dlp.exe'), 'this is not an executable', 'utf8');
    const mgr = new DepsManager({
      ...dirs,
      bundledBinDir: join(dirs.root, 'missing-bundle'),
      logger,
    });
    const init = await mgr.init();
    expect(init.status.ytdlp.ok).toBe(true);
    expect(init.status.ytdlp.version).toMatch(/^\d{4}\.\d{2}\.\d{2}/);
    expect(existsSync(join(dirs.binDir, 'yt-dlp.exe.prev'))).toBe(false);
    expect(statSync(join(dirs.binDir, 'yt-dlp.exe')).size).toBe(ytdlpBytes.length);
    rmSync(dirs.root, { recursive: true, force: true });
  }, 60_000);

  it('reports "already latest" when the release tag matches the installed version', async () => {
    const dirs = setupDirs();
    copyFileSync(vendorYtdlp, join(dirs.binDir, 'yt-dlp.exe'));
    const mgr = new DepsManager({
      ...dirs,
      bundledBinDir: join(dirs.root, 'missing-bundle'),
      logger,
      latestReleaseUrl: `${base}/latest`,
      fetchImpl: fetch,
      now: () => 3_000,
    });
    await mgr.init();
    const version = mgr.getStatus().ytdlp.version;
    releaseTag = `v${version}`;
    try {
      const result = await mgr.checkYtdlpUpdate({ force: true });
      expect(result.ok).toBe(true);
      expect(result.message).toContain('已是最新版本');
    } finally {
      releaseTag = 'v2026.12.99';
      rmSync(dirs.root, { recursive: true, force: true });
    }
  }, 60_000);
});
