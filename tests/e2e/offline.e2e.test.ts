// Offline end-to-end tests: real HTTP fixture server + real bundled ffmpeg/ffprobe + the
// NetScoopService orchestration (isolated dataDir/outputDir, allowLoopback only in tests).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { NetScoopService, type NotifyEvent, type ServiceTools } from '../../src/main/service';
import { probeMedia } from '../../src/core/ffmpeg';
import { Logger } from '../../src/main/logger';
import { JsonStore } from '../../src/main/store';
import type { AppSnapshot, Job, ToolStatus } from '../../src/core/types';

const binDir = join(process.cwd(), 'vendor', 'bin');
const ytdlpPath = join(binDir, 'yt-dlp.exe');
const ffmpegPath = join(binDir, 'ffmpeg.exe');
const ffprobePath = join(binDir, 'ffprobe.exe');
const toolsAvailable = existsSync(ffmpegPath) && existsSync(ffprobePath) && existsSync(ytdlpPath);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let server: Server;
let base = '';
let fixtureRoot = '';
let sampleMp4: Buffer;
let sampleM4a: Buffer;
let slowMode = true;
let slowChunksSent = 0;
let flakyGets = 0;

const ICON_FREE = 'iVBORw0KGgo='; // unused placeholder to keep the fixture small

function sendRange(req: IncomingMessage, res: ServerResponse, body: Buffer, type: string, slow = false): void {
  const range = req.headers.range;
  let start = 0;
  if (range) {
    const m = /bytes=(\d+)-/.exec(String(range));
    if (m) start = Number(m[1]);
  }
  if (start >= body.length) {
    res.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
    res.end();
    return;
  }
  const slice = body.subarray(start);
  const headers: Record<string, string | number> = {
    'Content-Type': type,
    'Content-Length': slice.length,
    'Accept-Ranges': 'bytes',
  };
  if (start > 0) res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` });
  else res.writeHead(200, headers);
  if (req.method === 'HEAD' || !slow) {
    res.end(slice);
    return;
  }
  let offset = 0;
  const chunkSize = 8 * 1024;
  const timer = setInterval(() => {
    if (res.destroyed || offset >= slice.length) {
      clearInterval(timer);
      if (!res.destroyed) res.end();
      return;
    }
    res.write(slice.subarray(offset, offset + chunkSize));
    offset += chunkSize;
    slowChunksSent += 1;
  }, 60);
  res.on('close', () => clearInterval(timer));
}

function htmlPage(res: ServerResponse, body: string): void {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(body);
}

beforeAll(async () => {
  if (!toolsAvailable) return;
  fixtureRoot = mkdtempSync(join(tmpdir(), 'netscoop-e2e-'));
  const mp4Path = join(fixtureRoot, 'sample.mp4');
  const m4aPath = join(fixtureRoot, 'song.m4a');
  execFileSync(
    ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=640x360:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'mpeg4', '-q:v', '4', '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart', mp4Path],
    { windowsHide: true },
  );
  execFileSync(
    ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-c:a', 'aac', '-b:a', '128k', m4aPath],
    { windowsHide: true },
  );
  sampleMp4 = readFileSync(mp4Path);
  sampleM4a = readFileSync(m4aPath);

  // HLS fixtures: a video-only TS playlist and an audio-only TS playlist joined by a master
  // playlist that declares EXT-X-MEDIA TYPE=AUDIO (separate audio rendition, URI=audio.m3u8).
  const hlsDir = join(fixtureRoot, 'hls');
  mkdirSync(hlsDir, { recursive: true });
  execFileSync(
    ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x180:rate=24', '-c:v', 'mpeg2video', '-q:v', '6', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_filename', join(hlsDir, 'video-%03d.ts'), join(hlsDir, 'video.m3u8')],
    { windowsHide: true },
  );
  execFileSync(
    ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'aac', '-b:a', '64k', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_filename', join(hlsDir, 'audio-%03d.ts'), join(hlsDir, 'audio.m3u8')],
    { windowsHide: true },
  );
  writeFileSync(
    join(hlsDir, 'master.m3u8'),
    // Note: the segment payload is mpeg2video (the LGPL ffmpeg build has no H.264 encoder), but
    // the master's CODECS attribute uses avc1/mp4a names because yt-dlp only recognises standard
    // HLS codec strings when splitting separate audio renditions (EXT-X-MEDIA) from video.
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x180,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"\nvideo.m3u8\n',
  );
  // Master playlist with explicit 1080p and 720p RESOLUTION variants (both reference the same
  // media playlist; the point is preset height-cap selection on real parsed heights).
  writeFileSync(
    join(hlsDir, 'master-cap.m3u8'),
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"\nvideo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"\nvideo.m3u8\n',
  );

  server = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (p === '/sample.mp4' || p === '/a.mp4' || p === '/b.mp4') {
      sendRange(req, res, sampleMp4, 'video/mp4');
      return;
    }
    if (p === '/song.m4a') {
      sendRange(req, res, sampleM4a, 'audio/mp4');
      return;
    }
    if (p === '/slow.mp4') {
      sendRange(req, res, sampleMp4, 'video/mp4', slowMode);
      return;
    }
    if (p === '/flaky.mp4') {
      if (req.method === 'HEAD') {
        sendRange(req, res, sampleMp4, 'video/mp4');
        return;
      }
      flakyGets += 1;
      if (flakyGets === 1) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('try later');
        return;
      }
      sendRange(req, res, sampleMp4, 'video/mp4');
      return;
    }
    if (p === '/page.html') {
      htmlPage(res, `<!doctype html><html><head><title>Clip Page</title></head><body><video src="/a.mp4"></video></body></html>`);
      return;
    }
    if (p === '/choice.html') {
      htmlPage(
        res,
        `<!doctype html><html><head><title>Choice Page</title></head><body><video src="/a.mp4"></video>
<script>window.cfg = {"fallback":"/b.mp4"};</script></body></html>`,
      );
      return;
    }
    if (p === '/drm.html') {
      htmlPage(
        res,
        `<!doctype html><html><head><title>DRM Page</title></head><body><video src="/a.mp4"></video>
<script>navigator.requestMediaKeySystemAccess("com.widevine.alpha", []);</script></body></html>`,
      );
      return;
    }
    if (p === '/audio.html') {
      htmlPage(res, `<!doctype html><html><head><title>Song Page</title></head><body><audio src="/song.m4a"></audio></body></html>`);
      return;
    }
    if (p === '/main-ad.html') {
      htmlPage(
        res,
        `<!doctype html><html><head><title>Main Ad Page</title></head><body><video src="/a.mp4"></video>
<audio src="/song.m4a"></audio>
<iframe src="https://ads.example.net/embed/frame.html"></iframe>
<script>window.cfg = {"ad":"https://ads.example.net/preroll.mp4","sidebar":"/recommended/sidebar.mp4"};</script></body></html>`,
      );
      return;
    }
    if (p === '/mp4-priority.html') {
      htmlPage(
        res,
        `<!doctype html><html><head><title>MP4 Priority Page</title></head><body><video controls>
<source src="/media/clip-1080.webm" type="video/webm">
<source src="/media/clip-720.mp4" type="video/mp4">
</video></body></html>`,
      );
      return;
    }
    if (p === '/no-mp4.html') {
      htmlPage(
        res,
        `<!doctype html><html><head><title>No MP4 Page</title></head><body><video controls>
<source src="/media/clip-1080.webm" type="video/webm">
</video></body></html>`,
      );
      return;
    }
    if (p === '/media/clip-720.mp4' || p === '/media/clip-1080.webm') {
      // Both fixture URLs serve the same MP4 payload; only one is ever downloaded, and the
      // selection assertions are about which URL/container NetScoop chose, not the codec.
      sendRange(req, res, sampleMp4, p.endsWith('.webm') ? 'video/webm' : 'video/mp4');
      return;
    }
    if (p === '/hls.html') {
      htmlPage(res, `<!doctype html><html><head><title>HLS Page</title></head><body><video src="/hls/master.m3u8"></video></body></html>`);
      return;
    }
    if (p.startsWith('/hls/')) {
      const f = p.slice('/hls/'.length);
      if (/^(master|master-cap|video|audio)\.m3u8$/.test(f)) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(readFileSync(join(fixtureRoot, 'hls', f)));
        return;
      }
      if (/^(video|audio)-\d+\.ts$/.test(f)) {
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        res.end(readFileSync(join(fixtureRoot, 'hls', f)));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

interface Harness {
  root: string;
  dataDir: string;
  outDir: string;
  svc: NetScoopService;
  notifications: NotifyEvent[];
  logger: Logger;
}

function makeHarness(
  dataDir: string,
  outDir: string,
  notifications: NotifyEvent[] | null = null,
  toolOverrides: Partial<ServiceTools> = {},
): Harness {
  mkdirSync(outDir, { recursive: true });
  const logger = new Logger(dataDir);
  const notes = notifications ?? [];
  const tools: ServiceTools = {
    ytdlpPath,
    ffmpegPath,
    ffprobePath,
    clipwatchPath: join(binDir, 'ClipWatch.exe'),
    ...toolOverrides,
  };
  const toolStatus: ToolStatus = {
    ytdlp: { path: tools.ytdlpPath, version: '2026.12.12', ok: true },
    ffmpeg: { path: tools.ffmpegPath, version: 'n8.1.4', ok: true },
    ffprobe: { path: tools.ffprobePath, ok: true },
    clipwatch: { path: '', ok: false },
  };
  const svc = new NetScoopService({
    dataDir,
    binDir,
    version: '0.1.0-e2e',
    tools,
    logger,
    getToolStatus: () => toolStatus,
    getClipboardState: () => ({ active: false, watcher: 'off' }),
    onNotify: (e) => notes.push(e),
    homeDir: fixtureRoot || tmpdir(),
    isPackaged: false,
    outputDirOverride: outDir,
    allowLoopback: true,
  });
  return { root: join(dataDir, '..'), dataDir, outDir, svc, notifications: notes, logger };
}

async function newHarness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
  const h = makeHarness(join(root, 'data'), join(root, 'out'));
  await h.svc.init();
  return h;
}

function jobOf(svc: NetScoopService, id: string): Job {
  const found = svc.getSnapshot().jobs.find((j) => j.id === id);
  if (!found) throw new Error(`job ${id} not found`);
  return found;
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(20);
  }
}

function tempJobDir(h: Harness, jobId: string): string {
  return join(h.outDir, '.NetScoop-tmp', jobId);
}

describe.skipIf(!toolsAvailable)('offline e2e: service pipeline with real ffmpeg/ffprobe', () => {
  it('auto-downloads a single high-confidence candidate, remuxes with -c copy, verifies and moves atomically', async () => {
    const h = await newHarness();
    const ingest = await h.svc.ingestUrls(`${base}/page.html?token=SECRET123`, 'manual');
    expect(ingest.ok).toBe(true);
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, jobId);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe('completed');
    expect(job.autoSelected).toBe(true);
    expect(job.outputPath).toBeTruthy();
    expect(existsSync(job.outputPath!)).toBe(true);
    expect(job.outputPath!.startsWith(h.outDir)).toBe(true);
    expect(job.outputPath!.endsWith('.mp4')).toBe(true);
    expect(job.outputPath!).toContain('Clip Page');
    expect(statSync(job.outputPath!).size).toBe(job.bytes);
    expect(job.bytes).toBeGreaterThan(200 * 1024);
    expect(job.durationSec).toBeGreaterThan(1);
    // ffprobe verified a real video+audio mp4 (mpeg4 + aac in this fixture)
    expect(existsSync(tempJobDir(h, jobId))).toBe(false);
    const snap = h.svc.getSnapshot();
    expect(snap.history.length).toBe(1);
    expect(snap.history[0].state).toBe('completed');
    expect(snap.history[0].url).not.toContain('SECRET123');
    expect(job.url).not.toContain('SECRET123');
    for (const f of ['jobs.json', 'history.json', 'logs/netscoop.log']) {
      expect(readFileSync(join(h.dataDir, f), 'utf8')).not.toContain('SECRET123');
    }
    expect(h.notifications.some((n) => n.kind === 'completed' && n.job.id === jobId)).toBe(true);
    const logText = readFileSync(join(h.dataDir, 'logs', 'netscoop.log'), 'utf8');
    expect(logText).toContain('下载完成');
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 60_000);

  it('asks for a choice on multi-candidate pages (no login needed), honours autoDownload=false and startJob', async () => {
    const h = await newHarness();
    const settings = await h.svc.updateSettings({ autoDownload: false });
    expect(settings.ok).toBe(true);
    const ingest = await h.svc.ingestUrls(`${base}/choice.html`, 'manual');
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, jobId);
    expect(job.state).toBe('needs_choice');
    expect(job.error).toBeUndefined();
    expect(job.candidates.length).toBeGreaterThanOrEqual(2);
    expect(job.needsChoiceReason).toContain('候选');
    expect(h.notifications.some((n) => n.kind === 'needs_choice')).toBe(true);
    // No login is required to see and choose candidates.
    const primary = job.candidates.find((c) => c.id === 'html-primary') ?? job.candidates[0];
    const variant = primary.variants.find((v) => !v.drm && !v.live)!;
    const chosen = await h.svc.choose(jobId, primary.id, variant.id);
    expect(chosen.ok).toBe(true);
    expect(chosen.message).toContain('自动下载已关闭');
    await h.svc.waitForIdle(10_000);
    let after = jobOf(h.svc, jobId);
    expect(after.state).toBe('ready');
    expect(after.outputPath).toBeUndefined();
    // The task card notice must match the IPC result when auto-download is off.
    expect(after.notice).toBe(chosen.message);
    expect(after.notice).toContain('自动下载已关闭');
    expect(after.notice).toContain('开始下载');
    const started = await h.svc.startJob(jobId);
    expect(started.ok).toBe(true);
    await h.svc.waitForIdle(30_000);
    after = jobOf(h.svc, jobId);
    expect(after.state).toBe('completed');
    expect(after.outputPath).toBeTruthy();
    expect(existsSync(after.outputPath!)).toBe(true);
    expect(after.autoSelected).toBe(false);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 60_000);

  it('re-triggers a completed URL from the clipboard with a new sequence number, keeps -2 collision naming, and truncates batches over 20', async () => {
    const h = await newHarness();
    const first = await h.svc.ingestUrls(`${base}/page.html`, 'clipboard', { fromClipboardSeq: 1 });
    await h.svc.waitForIdle(30_000);
    const j1 = jobOf(h.svc, first.jobIds[0]);
    expect(j1.state).toBe('completed');
    expect(j1.fromClipboardSeq).toBe(1);
    const second = await h.svc.ingestUrls(`${base}/page.html`, 'clipboard', { fromClipboardSeq: 2 });
    expect(second.ok).toBe(true);
    expect(second.accepted).toBe(1);
    const j2Initial = jobOf(h.svc, second.jobIds[0]);
    expect(j2Initial.fromClipboardSeq).toBe(2);
    await h.svc.waitForIdle(30_000);
    const j2 = jobOf(h.svc, second.jobIds[0]);
    expect(j2.state).toBe('completed');
    expect(j2.notice ?? '').toContain('仍按要求重新处理');
    expect(j2.outputPath).not.toBe(j1.outputPath);
    expect(j2.outputPath!.endsWith('-2.mp4')).toBe(true);
    expect(existsSync(j1.outputPath!)).toBe(true);
    expect(existsSync(j2.outputPath!)).toBe(true);

    // 25 distinct URLs, auto-download off: first 20 accepted, 5 truncated, no confirmation step.
    await h.svc.updateSettings({ autoDownload: false });
    const urls = Array.from({ length: 25 }, (_, i) => `${base}/sample.mp4?i=${i + 1}`);
    const batch = await h.svc.ingestUrls(urls.join('\n'), 'batch');
    expect(batch.accepted).toBe(20);
    expect(batch.truncated).toBe(5);
    expect(batch.message).toContain('已截断 5 个');
    expect(batch.message).toContain('已加入 20 个任务');
    await h.svc.waitForIdle(40_000);
    const jobs = h.svc.getSnapshot().jobs;
    const batchJobs = jobs.filter((j) => batch.jobIds.includes(j.id));
    expect(batchJobs).toHaveLength(20);
    expect(batchJobs.every((j) => ['ready', 'needs_choice'].includes(j.state))).toBe(true);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 90_000);

  it('audio-only preset downloads the audio stream without remuxing and keeps the .m4a extension', async () => {
    const h = await newHarness();
    await h.svc.updateSettings({ qualityPreset: 'audio' });
    const ingest = await h.svc.ingestUrls(`${base}/audio.html`, 'manual');
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, jobId);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe('completed');
    expect(job.outputPath!.endsWith('.m4a')).toBe(true);
    expect(statSync(job.outputPath!).size).toBe(sampleM4a.length);
    expect(job.durationSec).toBeGreaterThan(1);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 60_000);

  it('rejects DRM-protected pages with E_UNSUPPORTED_DRM', async () => {
    const h = await newHarness();
    const ingest = await h.svc.ingestUrls(`${base}/drm.html`, 'manual');
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, jobId);
    expect(job.state).toBe('failed');
    expect(job.error?.code).toBe('E_UNSUPPORTED_DRM');
    expect(job.outputPath).toBeUndefined();
    const snap = h.svc.getSnapshot();
    expect(snap.history[0].state).toBe('failed');
    expect(snap.history[0].errorCode).toBe('E_UNSUPPORTED_DRM');
    expect(h.notifications.some((n) => n.kind === 'failed')).toBe(true);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 60_000);

  it('cancels mid-download keeping the .part, then retries, resumes with Range and completes', async () => {
    const h = await newHarness();
    slowMode = true;
    slowChunksSent = 0;
    const ingest = await h.svc.ingestUrls(`${base}/slow.mp4`, 'manual');
    const jobId = ingest.jobIds[0];
    await waitFor(
      () => (jobOf(h.svc, jobId).progress?.receivedBytes ?? 0) >= 32 * 1024,
      20_000,
      'download progress',
    );
    const cancel = await h.svc.cancelJob(jobId);
    expect(cancel.ok).toBe(true);
    await h.svc.waitForIdle(10_000);
    expect(jobOf(h.svc, jobId).state).toBe('canceled');
    const partDir = tempJobDir(h, jobId);
    expect(existsSync(partDir)).toBe(true);
    const partFiles = readdirSync(partDir).filter((f) => f.endsWith('.part'));
    expect(partFiles.length).toBe(1);
    const partSize = statSync(join(partDir, partFiles[0])).size;
    expect(partSize).toBeGreaterThan(0);
    expect(partSize).toBeLessThan(sampleMp4.length);

    slowMode = false;
    const retry = await h.svc.retryJob(jobId);
    expect(retry.ok).toBe(true);
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, jobId);
    expect(job.state).toBe('completed');
    expect(job.error).toBeUndefined();
    expect(statSync(job.outputPath!).size).toBe(sampleMp4.length);
    expect(existsSync(tempJobDir(h, jobId))).toBe(false);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 90_000);

  it('retries a transient 503 download error and then succeeds', async () => {
    const h = await newHarness();
    flakyGets = 0;
    const ingest = await h.svc.ingestUrls(`${base}/flaky.mp4`, 'manual');
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, jobId);
    expect(job.state).toBe('completed');
    expect(flakyGets).toBe(2);
    expect(statSync(job.outputPath!).size).toBe(sampleMp4.length);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 60_000);

  it('recovers interrupted jobs at startup: downloading → failed (temp kept), analyzing → requeued and completed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    mkdirSync(join(outDir, '.NetScoop-tmp', 'job-down'), { recursive: true });
    writeFileSync(join(outDir, '.NetScoop-tmp', 'job-down', 'x.part'), 'partial');
    const now = Date.now();
    const jobs: Partial<Job>[] = [
      {
        id: 'job-down',
        generation: 3,
        url: `${base}/sample.mp4`,
        normalizedUrl: `${base}/sample.mp4`,
        source: 'manual',
        state: 'downloading',
        createdAt: now - 10_000,
        updatedAt: now - 9_000,
        candidates: [],
        progress: { receivedBytes: 5 },
      },
      {
        id: 'job-analyzing',
        generation: 1,
        url: `${base}/page.html`,
        normalizedUrl: `${base}/page.html`,
        source: 'manual',
        state: 'analyzing',
        createdAt: now - 8_000,
        updatedAt: now - 7_000,
        candidates: [],
      },
    ];
    new JsonStore(dataDir).write('jobs.json', { schemaVersion: 1, jobs });
    const h = makeHarness(dataDir, outDir);
    await h.svc.init();
    await h.svc.waitForIdle(30_000);
    const snap: AppSnapshot = h.svc.getSnapshot();
    const down = snap.jobs.find((j) => j.id === 'job-down')!;
    expect(down.state).toBe('failed');
    expect(down.error?.code).toBe('E_INTERNAL');
    expect(down.error?.hint ?? '').toContain('重试');
    expect(existsSync(join(outDir, '.NetScoop-tmp', 'job-down', 'x.part'))).toBe(true);
    const analyzing = snap.jobs.find((j) => j.id === 'job-analyzing')!;
    expect(analyzing.state).toBe('completed');
    expect(analyzing.outputPath).toBeTruthy();
    await h.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('persists settings and history across service restarts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    const h1 = makeHarness(dataDir, outDir);
    await h1.svc.init();
    const res = await h1.svc.updateSettings({
      autoDownload: false,
      qualityPreset: '720p',
      clipboardConsent: true,
      clipboardEnabled: true,
      clipboardIntervalMs: 150,
      clipboardDebounceMs: 200,
      namingTemplate: '{title}-{site}',
      downloadConcurrency: 3,
      embedBrowserFallback: false,
      notifyOnComplete: false,
    });
    expect(res.ok).toBe(true);
    const ingest = await h1.svc.ingestUrls(`${base}/page.html`, 'manual');
    await h1.svc.waitForIdle(30_000);
    const done = jobOf(h1.svc, ingest.jobIds[0]);
    expect(done.state).toBe('ready'); // autoDownload=false → ready, outputPath exists only after start
    const started = await h1.svc.startJob(ingest.jobIds[0]);
    expect(started.ok).toBe(true);
    await h1.svc.waitForIdle(30_000);
    expect(jobOf(h1.svc, ingest.jobIds[0]).state).toBe('completed');
    await h1.svc.shutdown();

    const h2 = makeHarness(dataDir, outDir);
    await h2.svc.init();
    const snap = h2.svc.getSnapshot();
    expect(snap.settings.autoDownload).toBe(false);
    expect(snap.settings.qualityPreset).toBe('720p');
    expect(snap.settings.clipboardConsent).toBe(true);
    expect(snap.settings.clipboardEnabled).toBe(true);
    expect(snap.settings.clipboardIntervalMs).toBe(150);
    expect(snap.settings.clipboardDebounceMs).toBe(200);
    expect(snap.settings.namingTemplate).toBe('{title}-{site}');
    expect(snap.settings.downloadConcurrency).toBe(3);
    expect(snap.settings.embedBrowserFallback).toBe(false);
    expect(snap.settings.notifyOnComplete).toBe(false);
    expect(snap.settings.outputDir).toBe(outDir);
    expect(snap.history.length).toBe(1);
    expect(snap.jobs.find((j) => j.id === ingest.jobIds[0])?.state).toBe('completed');
    await h2.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('R2: routes a direct .m3u8 URL through yt-dlp first (engine yt-dlp) and completes', async () => {
    const h = await newHarness();
    const ingest = await h.svc.ingestUrls(`${base}/hls/master.m3u8`, 'manual');
    expect(ingest.ok).toBe(true);
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(120_000);
    const job = jobOf(h.svc, jobId);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe('completed');
    expect(job.engine).toBe('yt-dlp');
    expect(job.candidates[0]?.engine).toBe('yt-dlp');
    expect(job.outputPath).toBeTruthy();
    expect(existsSync(job.outputPath!)).toBe(true);
    const probe = await probeMedia(job.outputPath!, { ffprobePath });
    expect(probe.ok).toBe(true);
    expect(probe.hasVideo).toBe(true);
    expect(probe.hasAudio).toBe(true);
    expect(probe.durationSec).toBeGreaterThan(2);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 180_000);

  it('R2: falls back to the built-in HLS downloader when yt-dlp is unavailable and merges the EXT-X-MEDIA audio track (never silent)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    const missingYtdlp = join(root, 'no-such-yt-dlp.exe');
    const h = makeHarness(dataDir, outDir, null, { ytdlpPath: missingYtdlp });
    await h.svc.init();
    const ingest = await h.svc.ingestUrls(`${base}/hls/master.m3u8`, 'manual');
    expect(ingest.ok).toBe(true);
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(60_000);
    const job = jobOf(h.svc, jobId);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe('completed');
    expect(job.engine).toBe('hls');
    const primary = job.candidates[0];
    expect(primary.engine).toBe('hls');
    expect(primary.note ?? '').toContain('内置 HLS 兜底');
    // EXT-X-MEDIA audio group declared on the master → variant carries audioUrl.
    expect(primary.variants[0].audioUrl ?? '').toContain('audio.m3u8');
    expect(job.outputPath).toBeTruthy();
    const probe = await probeMedia(job.outputPath!, { ffprobePath });
    expect(probe.ok).toBe(true);
    expect(probe.hasVideo).toBe(true);
    // The separate audio rendition was downloaded and muxed by ffmpeg -c copy.
    expect(probe.hasAudio).toBe(true);
    expect(probe.durationSec).toBeGreaterThan(2);
    await h.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  it('R2: HLS discovered in HTML via static analysis is downloaded by the built-in HLS path with audio merged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    const missingYtdlp = join(root, 'no-such-yt-dlp.exe');
    const h = makeHarness(dataDir, outDir, null, { ytdlpPath: missingYtdlp });
    await h.svc.init();
    const ingest = await h.svc.ingestUrls(`${base}/hls.html`, 'manual');
    expect(ingest.ok).toBe(true);
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(60_000);
    const job = jobOf(h.svc, jobId);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe('completed');
    expect(job.engine).toBe('hls');
    const probe = await probeMedia(job.outputPath!, { ffprobePath });
    expect(probe.ok).toBe(true);
    expect(probe.hasVideo).toBe(true);
    expect(probe.hasAudio).toBe(true);
    await h.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  it('R3: persists non-sensitive query parameters (?v=) so a queued job is re-analysed after restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    const h1 = makeHarness(dataDir, outDir);
    await h1.svc.init();
    await h1.svc.updateSettings({ autoDownload: false });
    const ingest = await h1.svc.ingestUrls(`${base}/page.html?v=abc123`, 'manual');
    expect(ingest.ok).toBe(true);
    await h1.svc.waitForIdle(30_000);
    expect(jobOf(h1.svc, ingest.jobIds[0]).state).toBe('ready');
    const jobsJson = readFileSync(join(dataDir, 'jobs.json'), 'utf8');
    // Key-level redaction keeps non-sensitive params (v=) on disk, not a bare page URL.
    expect(jobsJson).toContain('v=abc123');
    await h1.svc.shutdown();

    const h2 = makeHarness(dataDir, outDir);
    await h2.svc.init();
    await h2.svc.waitForIdle(30_000);
    const job = jobOf(h2.svc, ingest.jobIds[0]);
    expect(job.state).toBe('ready');
    expect(job.error).toBeUndefined();
    expect(job.candidates.length).toBeGreaterThan(0);
    expect(job.url).toContain('v=abc123');
    await h2.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('R3: redacts sensitive params on disk and tells the user to re-paste after restart instead of replaying a redacted URL', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    const h1 = makeHarness(dataDir, outDir);
    await h1.svc.init();
    await h1.svc.updateSettings({ autoDownload: false });
    const ingest = await h1.svc.ingestUrls(`${base}/page.html?token=SECRET777&v=keep1`, 'manual');
    expect(ingest.ok).toBe(true);
    await h1.svc.waitForIdle(30_000);
    expect(jobOf(h1.svc, ingest.jobIds[0]).state).toBe('ready');
    const jobsJson = readFileSync(join(dataDir, 'jobs.json'), 'utf8');
    expect(jobsJson).not.toContain('SECRET777');
    expect(jobsJson).toContain('token=REDACTED');
    expect(jobsJson).toContain('v=keep1');
    await h1.svc.shutdown();

    const h2 = makeHarness(dataDir, outDir);
    await h2.svc.init();
    await h2.svc.waitForIdle(15_000);
    const job = jobOf(h2.svc, ingest.jobIds[0]);
    expect(job.state).toBe('failed');
    expect(job.error?.message ?? '').toContain('敏感参数');
    expect(job.error?.hint ?? '').toContain('重新粘贴');
    expect(job.notice ?? '').toContain('重新粘贴');
    expect(job.candidates).toEqual([]);
    await h2.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('pending scoop list: clipboard URLs wait in the list, the explicit scoop auto-downloads even with autoDownload=false and clears consumed items', async () => {
    const h = await newHarness();
    await h.svc.updateSettings({ autoDownload: false });
    // Empty list scoop: visible feedback, no job created.
    const empty = await h.svc.scoopPending();
    expect(empty.ok).toBe(false);
    expect(empty.submitted).toBe(0);
    expect(empty.jobIds).toEqual([]);
    expect(empty.message).toContain('待扫货列表为空');
    expect(h.svc.getSnapshot().jobs).toHaveLength(0);
    expect(h.svc.getSnapshot().lastScoop?.ok).toBe(false);

    const added = await h.svc.addPendingUrls(`${base}/page.html`, 'clipboard', { fromClipboardSeq: 1 });
    expect(added.ok).toBe(true);
    expect(added.accepted).toBe(1);
    expect(added.message).toContain('已加入待扫货列表 1 个');
    let snap = h.svc.getSnapshot();
    expect(snap.pendingCount).toBe(1);
    expect(snap.pending[0].source).toBe('clipboard');
    expect(snap.pending[0].fromClipboardSeq).toBe(1);
    // Nothing is analysed/downloaded until the scoop is explicit.
    expect(snap.jobs).toHaveLength(0);

    // A second copy adds to the same list without creating a job.
    const addedAgain = await h.svc.addPendingUrls(`${base}/page.html`, 'clipboard', { fromClipboardSeq: 2 });
    expect(addedAgain.accepted).toBe(0);
    expect(addedAgain.message).toContain('已在待扫货列表中');
    expect(h.svc.getSnapshot().pendingCount).toBe(1);
    expect(h.svc.getSnapshot().jobs).toHaveLength(0);
    const scoop = await h.svc.scoopPending();
    expect(scoop.ok).toBe(true);
    expect(scoop.submitted).toBe(1);
    expect(scoop.remaining).toBe(0);
    expect(scoop.message).toContain('扫货：已提交 1 个任务');
    snap = h.svc.getSnapshot();
    expect(snap.pendingCount).toBe(0);
    expect(snap.lastScoop?.ok).toBe(true);
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, scoop.jobIds[0]);
    expect(job.source).toBe('scoop');
    expect(job.scoop).toBe(true);
    expect(job.state).toBe('completed');
    expect(job.outputPath).toBeTruthy();
    expect(existsSync(job.outputPath!)).toBe(true);
    expect(job.outputPath!.endsWith('.mp4')).toBe(true);
    expect(h.svc.getSnapshot().settings.autoDownload).toBe(false);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 90_000);

  it('pending scoop list persists across restart with redacted URLs, rejects replayed sensitive items and still serves newer items', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const dataDir = join(root, 'data');
    const outDir = join(root, 'out');
    const h1 = makeHarness(dataDir, outDir);
    await h1.svc.init();
    const added = await h1.svc.addPendingUrls(`${base}/page.html?token=SECRETPENDING&v=keep1`, 'manual');
    expect(added.accepted).toBe(1);
    expect(h1.svc.getSnapshot().pendingCount).toBe(1);
    // Display snapshot is redacted, but the in-memory list can still be scooped before restart.
    expect(h1.svc.getSnapshot().pending[0].url).not.toContain('SECRETPENDING');
    expect(h1.svc.getSnapshot().pending[0].url).toContain('token=REDACTED');
    await h1.svc.shutdown();
    const pendingJson = readFileSync(join(dataDir, 'pending.json'), 'utf8');
    expect(pendingJson).not.toContain('SECRETPENDING');
    expect(pendingJson).toContain('token=REDACTED');
    expect(pendingJson).toContain('v=keep1');

    const h2 = makeHarness(dataDir, outDir);
    await h2.svc.init();
    await h2.svc.waitForIdle(10_000);
    const snap = h2.svc.getSnapshot();
    expect(snap.pendingCount).toBe(1);
    expect(snap.pending[0].url).toContain('token=REDACTED');

    // A redacted item is consumed with a visible rejection instead of replaying the redacted URL.
    const rejected = await h2.svc.scoopPending();
    expect(rejected.ok).toBe(false);
    expect(rejected.submitted).toBe(0);
    expect(rejected.rejected[0]?.reason).toContain('敏感参数');
    expect(rejected.message).toContain('扫货未提交任何任务');
    expect(h2.svc.getSnapshot().pendingCount).toBe(0);
    expect(h2.svc.getSnapshot().jobs).toHaveLength(0);

    // New copies after the scoop land in a fresh list and download normally.
    const addedNew = await h2.svc.addPendingUrls(`${base}/page.html?token=SECRETNEW&v=keep2`, 'clipboard', { fromClipboardSeq: 5 });
    expect(addedNew.accepted).toBe(1);
    expect(h2.svc.getSnapshot().pendingCount).toBe(1);
    // Scoop before restart uses the live (unredacted) URL.
    const live = await h2.svc.scoopPending();
    expect(live.ok).toBe(true);
    expect(live.submitted).toBe(1);
    await h2.svc.waitForIdle(30_000);
    const job = jobOf(h2.svc, live.jobIds[0]);
    expect(job.state).toBe('completed');
    // Snapshots redact sensitive query params; the scoop itself used the live in-memory URL.
    expect(job.url).not.toContain('SECRETNEW');
    expect(job.outputPath).toBeTruthy();
    expect(existsSync(job.outputPath!)).toBe(true);
    expect(h2.svc.getSnapshot().pendingCount).toBe(0);
    await h2.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 90_000);

  it('pending scoop list: 25 pending URLs submit 20 in the first scoop and keep 5 for the next one', async () => {
    const h = await newHarness();
    await h.svc.updateSettings({ autoDownload: false, embedBrowserFallback: false });
    const urls = Array.from({ length: 25 }, (_, i) => `${base}/missing-${i + 1}.mp4`);
    const added = await h.svc.addPendingUrls(urls.join('\n'), 'batch');
    expect(added.accepted).toBe(25);
    expect(added.message).toContain('25 个');
    expect(h.svc.getSnapshot().pendingCount).toBe(25);
    const first = await h.svc.scoopPending();
    expect(first.submitted).toBe(20);
    expect(first.remaining).toBe(5);
    expect(first.jobIds).toHaveLength(20);
    expect(first.message).toContain('扫货：已提交 20 个任务');
    expect(first.message).toContain('剩余 5 个');
    expect(h.svc.getSnapshot().pendingCount).toBe(5);
    // The jobs really exist and start analysis (one failing item never blocks the rest).
    expect(h.svc.getSnapshot().jobs.filter((j) => first.jobIds.includes(j.id))).toHaveLength(20);
    const second = await h.svc.scoopPending();
    expect(second.submitted).toBe(5);
    expect(second.remaining).toBe(0);
    expect(h.svc.getSnapshot().pendingCount).toBe(0);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 90_000);

  it('main-media filtering end-to-end: only the page video is auto-downloaded; ad/iframe/audio candidates stay visible but filtered', async () => {
    const h = await newHarness();
    await h.svc.updateSettings({ autoDownload: false });
    const ingest = await h.svc.ingestUrls(`${base}/main-ad.html`, 'manual');
    const jobId = ingest.jobIds[0];
    await h.svc.waitForIdle(30_000);
    const job = jobOf(h.svc, jobId);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe('ready');
    const primary = job.candidates.find((c) => c.id === 'html-primary')!;
    expect(primary.main).toBe(true);
    expect(job.selectedCandidateId).toBe('html-primary');
    expect(job.selectedVariantId).toBe(primary.variants[0].id);
    const filtered = job.candidates.filter((c) => c.main === false);
    expect(filtered.length).toBeGreaterThanOrEqual(2);
    expect(job.filteredCount).toBe(filtered.length);
    expect(filtered.some((c) => c.id === 'html-audio-1' && c.filterReasons?.includes('unrelated-audio'))).toBe(true);
    expect(filtered.some((c) => c.filterReasons?.includes('ad-keyword') || c.filterReasons?.includes('ad-host') || c.filterReasons?.includes('iframe-ad'))).toBe(true);
    expect(job.notice ?? '').toContain('已过滤');
    expect(job.notice ?? '').toContain('显示全部媒体');
    // Filtered candidates are not deleted: they can be manually chosen via "显示全部媒体" even
    // while the job is in a selectable state (autoDownload off keeps it at 'ready').
    const adCandidate = filtered.find((c) => c.id.startsWith('html-inline-')) ?? filtered[0];
    const chosen = await h.svc.choose(jobId, adCandidate.id, adCandidate.variants[0].id);
    expect(chosen.ok).toBe(true);
    let after = jobOf(h.svc, jobId);
    expect(after.selectedCandidateId).toBe(adCandidate.id);
    expect(after.autoSelected).toBe(false);
    // Selecting the main candidate again and starting the job downloads the main video only.
    const back = await h.svc.choose(jobId, 'html-primary', primary.variants[0].id);
    expect(back.ok).toBe(true);
    const started = await h.svc.startJob(jobId);
    expect(started.ok).toBe(true);
    await h.svc.waitForIdle(30_000);
    after = jobOf(h.svc, jobId);
    expect(after.state).toBe('completed');
    expect(after.outputPath!.endsWith('.mp4')).toBe(true);
    expect(after.selectedCandidateId).toBe('html-primary');

    // With autoDownload on, the same page auto-downloads the main video and picks it.
    await h.svc.updateSettings({ autoDownload: true });
    const autoIngest = await h.svc.ingestUrls(`${base}/main-ad.html`, 'manual');
    await h.svc.waitForIdle(30_000);
    const autoJob = jobOf(h.svc, autoIngest.jobIds[0]);
    expect(autoJob.state).toBe('completed');
    expect(autoJob.selectedCandidateId).toBe('html-primary');
    expect(autoJob.outputPath!.endsWith('.mp4')).toBe(true);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 90_000);

  it('MP4-first selection end-to-end: picks the 720p MP4 over a 1080p WebM source, and falls back with a note when no MP4 exists', async () => {
    const h = await newHarness();
    await h.svc.updateSettings({ autoDownload: false });
    const mp4Ingest = await h.svc.ingestUrls(`${base}/mp4-priority.html`, 'manual');
    await h.svc.waitForIdle(30_000);
    const mp4Job = jobOf(h.svc, mp4Ingest.jobIds[0]);
    const mp4Primary = mp4Job.candidates.find((c) => c.id === 'html-primary')!;
    // Candidate media URLs are stripped from snapshots; the selected variant must be the MP4
    // source (html-2) and never the higher-resolution WebM source (html-1).
    expect(mp4Job.state).toBe('ready');
    expect(mp4Job.selectedCandidateId).toBe('html-primary');
    expect(mp4Job.selectedVariantId).toBe('html-2');
    const selected = mp4Primary.variants.find((v) => v.id === mp4Job.selectedVariantId)!;
    expect(selected.ext).toBe('mp4');
    expect(mp4Job.notice ?? '').not.toContain('没有可用的 MP4 变体');
    // Starting the job downloads the MP4 variant (not the 1080p WebM).
    const started = await h.svc.startJob(mp4Ingest.jobIds[0]);
    expect(started.ok).toBe(true);
    await h.svc.waitForIdle(30_000);
    expect(jobOf(h.svc, mp4Ingest.jobIds[0]).state).toBe('completed');

    const noMp4Ingest = await h.svc.ingestUrls(`${base}/no-mp4.html`, 'manual');
    await h.svc.waitForIdle(30_000);
    const noMp4Job = jobOf(h.svc, noMp4Ingest.jobIds[0]);
    const noMp4Primary = noMp4Job.candidates.find((c) => c.id === 'html-primary')!;
    const fallback = noMp4Primary.variants.find((v) => v.id === noMp4Job.selectedVariantId)!;
    // Only the 1080p WebM source exists (html-1); it is selected as the fallback.
    expect(noMp4Job.selectedVariantId).toBe('html-1');
    expect(fallback.ext).toBe('webm');
    expect(noMp4Job.notice ?? '').toContain('没有可用的 MP4 变体');
    expect(noMp4Job.notice ?? '').toContain('回退');
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 120_000);

  it('HLS height caps end-to-end: 720p/1080p presets select the matching RESOLUTION variant (MP4 container)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'netscoop-svc-'));
    const missingYtdlp = join(root, 'no-such-yt-dlp.exe');
    const h = makeHarness(join(root, 'data'), join(root, 'out'), null, { ytdlpPath: missingYtdlp });
    await h.svc.init();
    await h.svc.updateSettings({ autoDownload: false, qualityPreset: '720p' });
    const i720 = await h.svc.ingestUrls(`${base}/hls/master-cap.m3u8?case=720`, 'manual');
    await h.svc.waitForIdle(30_000);
    const j720 = jobOf(h.svc, i720.jobIds[0]);
    expect(j720.error).toBeUndefined();
    expect(j720.state).toBe('ready');
    const c720 = j720.candidates[0];
    expect(c720.engine).toBe('hls');
    // Real heights parsed from RESOLUTION=1920x1080 / 1280x720.
    expect(c720.variants.map((v) => v.height).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([720, 1080]);
    const v720 = c720.variants.find((v) => v.id === j720.selectedVariantId)!;
    expect(v720.height).toBe(720);
    expect(v720.container).toBe('mp4');
    expect(j720.notice ?? '').not.toContain('没有可用的 MP4 变体');

    await h.svc.updateSettings({ qualityPreset: '1080p' });
    const i1080 = await h.svc.ingestUrls(`${base}/hls/master-cap.m3u8?case=1080`, 'manual');
    await h.svc.waitForIdle(30_000);
    const j1080 = jobOf(h.svc, i1080.jobIds[0]);
    expect(j1080.state).toBe('ready');
    const v1080 = j1080.candidates[0].variants.find((v) => v.id === j1080.selectedVariantId)!;
    expect(v1080.height).toBe(1080);
    expect(v1080.container).toBe('mp4');
    await h.svc.shutdown();
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  it('serializes concurrent scoopPending calls (one batch, no duplicate jobs) and never drops concurrent addPendingUrls', async () => {
    const h = await newHarness();
    await h.svc.updateSettings({ autoDownload: false, embedBrowserFallback: false });
    const added = await h.svc.addPendingUrls(
      [`${base}/a.mp4?concurrent=1`, `${base}/a.mp4?concurrent=2`].join('\n'),
      'batch',
    );
    expect(added.ok).toBe(true);
    expect(added.accepted).toBe(2);

    // Two triggers at once share the in-flight promise: one batch of jobs, same jobIds.
    const [r1, r2] = await Promise.all([h.svc.scoopPending(), h.svc.scoopPending()]);
    expect(r1.ok).toBe(true);
    expect(r1.submitted).toBe(2);
    expect(r2.submitted).toBe(2);
    expect(r2.jobIds).toEqual(r1.jobIds);
    const afterScoop = h.svc.getSnapshot();
    const scoopJobs = afterScoop.jobs.filter((j) => j.source === 'scoop');
    expect(scoopJobs).toHaveLength(2);
    expect(new Set(scoopJobs.map((j) => j.normalizedUrl)).size).toBe(2);
    expect(afterScoop.pendingCount).toBe(0);
    await h.svc.waitForIdle(30_000);

    // Concurrent addPendingUrls calls both land in the list (no lost update).
    const [a, b] = await Promise.all([
      h.svc.addPendingUrls(`${base}/a.mp4?parallel=1`, 'clipboard'),
      h.svc.addPendingUrls(`${base}/a.mp4?parallel=2`, 'clipboard'),
    ]);
    expect(a.accepted).toBe(1);
    expect(b.accepted).toBe(1);
    expect(h.svc.getSnapshot().pendingCount).toBe(2);

    // A URL added while a scoop is awaiting validation must survive (never overwritten by the
    // pre-batch snapshot): the batch is consumed atomically up front, the new item stays pending.
    const scoopInFlight = h.svc.scoopPending();
    const lateAdd = await h.svc.addPendingUrls(`${base}/a.mp4?late=1`, 'clipboard');
    expect(lateAdd.accepted).toBe(1);
    const scoopResult = await scoopInFlight;
    expect(scoopResult.ok).toBe(true);
    expect(scoopResult.submitted).toBe(2);
    const finalSnap = h.svc.getSnapshot();
    expect(finalSnap.pendingCount).toBe(1);
    expect(finalSnap.pending[0].url).toContain('late=1');
    expect(scoopResult.jobIds).toHaveLength(2);
    const allScoopJobs = finalSnap.jobs.filter((j) => j.source === 'scoop');
    expect(allScoopJobs).toHaveLength(4);
    expect(new Set(allScoopJobs.map((j) => j.normalizedUrl)).size).toBe(4);
    await h.svc.waitForIdle(30_000);
    await h.svc.shutdown();
    rmSync(h.root, { recursive: true, force: true });
  }, 120_000);
});
