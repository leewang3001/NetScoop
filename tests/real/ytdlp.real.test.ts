// P2 real-sample verification: real yt-dlp binary against a public HLS stream.
// Excluded from `pnpm test`; run with `pnpm run test:real` (NETSCOOP_REAL=1) and network/proxy.
// Default sample: https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8 (public Mux test stream).
// Override with NETSCOOP_REAL_SAMPLE_URL. YouTube was probed first and returned null in this
// environment (bot check), see docs/VERIFICATION.md.
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { analyzeWithYtdlp, downloadWithYtdlp } from '../../src/core/ytdlp';
import { probeMedia } from '../../src/core/ffmpeg';
import { selectVariant } from '../../src/core/candidates';

const REAL = process.env.NETSCOOP_REAL === '1';
const ROOT = resolve(__dirname, '..', '..');
const BIN = join(ROOT, 'vendor', 'bin');
const SAMPLE_URL = process.env.NETSCOOP_REAL_SAMPLE_URL ?? 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';

describe.skipIf(!REAL || !existsSync(join(BIN, 'yt-dlp.exe')))('P2 real yt-dlp sample', () => {
  it(
    'analyzes a public HLS page (L1 yt-dlp) and downloads the best format with real ffmpeg',
    async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'netscoop-p2-'));
      const result: Record<string, unknown> = {
        sample: SAMPLE_URL,
        ytdlp: join(BIN, 'yt-dlp.exe'),
        ffmpeg: join(BIN, 'ffmpeg.exe'),
        startedAt: new Date().toISOString(),
      };
      try {
        const t0 = Date.now();
        const analyzed = await analyzeWithYtdlp({
          ytdlpPath: join(BIN, 'yt-dlp.exe'),
          url: SAMPLE_URL,
          noPlaylist: true,
          flatPlaylist: false,
          timeoutMs: 90_000,
        });
        const analysisMs = Date.now() - t0;
        expect(analyzed.kind).toBe('video');
        const candidate = analyzed.candidate!;
        expect(candidate.variants.length).toBeGreaterThan(0);
        const selection = selectVariant(candidate, 'max');
        expect(selection).not.toBeNull();
        const variant = selection!.variant;
        expect(variant.formatId).toBeTruthy();
        result.analysis = {
          elapsedMs: analysisMs,
          kind: analyzed.kind,
          title: candidate.title,
          site: candidate.site,
          variants: candidate.variants.map((v) => ({ id: v.id, formatId: v.formatId, height: v.height, ext: v.ext, protocol: v.protocol, tbrKbps: v.tbrKbps })),
          selected: { formatId: variant.formatId, height: variant.height, ext: variant.ext },
        };

        const t1 = Date.now();
        const progress: number[] = [];
        const downloaded = await downloadWithYtdlp({
          ytdlpPath: join(BIN, 'yt-dlp.exe'),
          ffmpegPath: join(BIN, 'ffmpeg.exe'),
          pageUrl: SAMPLE_URL,
          formatId: variant.formatId!,
          audioFormatId: variant.audioFormatId,
          workDir,
          fragmentConcurrency: 4,
          timeoutMs: 240_000,
          onProgress: (p) => {
            if (p.receivedBytes !== undefined) progress.push(p.receivedBytes);
          },
        });
        const downloadMs = Date.now() - t1;
        expect(existsSync(downloaded.outputPath)).toBe(true);
        expect(downloaded.bytes).toBeGreaterThan(100 * 1024);
        const probe = await probeMedia(downloaded.outputPath, { ffprobePath: join(BIN, 'ffprobe.exe') });
        expect(probe.ok).toBe(true);
        expect(probe.hasVideo).toBe(true);
        expect(probe.durationSec).toBeGreaterThan(5);
        result.download = {
          elapsedMs: downloadMs,
          output: downloaded.outputPath.replace(workDir, '<workDir>'),
          ext: downloaded.ext,
          bytes: downloaded.bytes,
          progressEvents: progress.length,
          probe: {
            ok: probe.ok,
            durationSec: probe.durationSec,
            sizeBytes: probe.sizeBytes,
            hasVideo: probe.hasVideo,
            hasAudio: probe.hasAudio,
            streams: probe.streams.map((s) => ({ type: s.codec_type, codec: s.codec_name, width: s.width, height: s.height })),
          },
        };
        result.pass = true;
        result.finishedAt = new Date().toISOString();
      } catch (err) {
        result.pass = false;
        result.error = String(err instanceof Error ? err.stack ?? err.message : err);
        throw err;
      } finally {
        const outDir = join(ROOT, 'verify', 'e2e-p2');
        mkdirSync(outDir, { recursive: true });
        writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    420_000,
  );
});
