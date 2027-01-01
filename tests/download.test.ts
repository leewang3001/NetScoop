import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadDirect } from '../src/core/download';
import { isCanceled } from '../src/core/errors';

const TOTAL = 300 * 1024;
const payload = Buffer.alloc(TOTAL);
for (let i = 0; i < TOTAL; i += 1) payload[i] = i % 251;

let server: Server;
let base = '';
let root = '';
let flakyCount = 0;

function sendVideo(req: IncomingMessage, res: ServerResponse, body: Buffer = payload, type = 'video/mp4'): void {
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
  if (start > 0) {
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` });
  } else {
    res.writeHead(200, headers);
  }
  res.end(slice);
}

async function startServer(): Promise<void> {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/video.mp4') {
      sendVideo(req, res);
      return;
    }
    if (url.pathname === '/page.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>not media</title><p>hello</p>');
      return;
    }
    if (url.pathname === '/missing') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('nope');
      return;
    }
    if (url.pathname === '/flaky') {
      flakyCount += 1;
      if (flakyCount <= 2) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('try later');
        return;
      }
      sendVideo(req, res);
      return;
    }
    if (url.pathname === '/slow') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 8 * 1024 * 1024 });
      const chunk = Buffer.alloc(16 * 1024, 7);
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed || sent >= 8 * 1024 * 1024) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(chunk);
        sent += chunk.length;
      }, 15);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (url.pathname === '/range-proof') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length });
      res.end(payload);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${addr.port}`;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'netscoop-dl-'));
  await startServer();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

describe('downloadDirect', () => {
  it('downloads a direct file and validates Content-Type/Content-Length', async () => {
    const part = join(root, 'a', 'video.part');
    const progress: number[] = [];
    const result = await downloadDirect({ allowLoopback: true,
      url: `${base}/video.mp4`,
      partPath: part,
      onProgress: (p) => progress.push(p.receivedBytes),
    });
    expect(result.bytes).toBe(TOTAL);
    expect(result.totalBytes).toBe(TOTAL);
    expect(result.contentType).toContain('video/mp4');
    expect(result.resumedFrom).toBe(0);
    expect((await readFile(part)).equals(payload)).toBe(true);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress[progress.length - 1]).toBe(TOTAL);
  });

  it('resumes an existing .part with a Range request', async () => {
    const part = join(root, 'b', 'video.part');
    await mkdir(join(root, 'b'), { recursive: true });
    await writeFile(part, payload.subarray(0, 100_000));
    const result = await downloadDirect({ allowLoopback: true, url: `${base}/video.mp4`, partPath: part });
    expect(result.resumedFrom).toBe(100_000);
    expect(result.bytes).toBe(TOTAL);
    expect((await readFile(part)).equals(payload)).toBe(true);
  });

  it('restarts from zero when the server ignores Range (200 response)', async () => {
    const part = join(root, 'c', 'video.part');
    await mkdir(join(root, 'c'), { recursive: true });
    await writeFile(part, payload.subarray(0, 50_000));
    const result = await downloadDirect({ allowLoopback: true, url: `${base}/range-proof`, partPath: part });
    expect(result.resumedFrom).toBe(0);
    expect(result.bytes).toBe(TOTAL);
    expect((await readFile(part)).equals(payload)).toBe(true);
  });

  it('rejects HTML pages instead of saving them as video and does not retry permanent errors', async () => {
    const part = join(root, 'd', 'page.part');
    await expect(downloadDirect({ allowLoopback: true, url: `${base}/page.html`, partPath: part })).rejects.toMatchObject({ code: 'E_NO_MEDIA' });
    expect(existsSync(part)).toBe(false);
  });

  it('does not retry 404', async () => {
    const part = join(root, 'e', 'x.part');
    const started = Date.now();
    await expect(downloadDirect({ allowLoopback: true, url: `${base}/missing`, partPath: part })).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('retries transient 503 responses with backoff and then succeeds', async () => {
    const part = join(root, 'f', 'video.part');
    const result = await downloadDirect({ allowLoopback: true, url: `${base}/flaky`, partPath: part });
    expect(flakyCount).toBe(3);
    expect(result.bytes).toBe(TOTAL);
    expect((await readFile(part)).equals(payload)).toBe(true);
  }, 20_000);

  it('cancels mid-download, keeps the .part for a later resume and throws E_CANCELED', async () => {
    const part = join(root, 'g', 'slow.part');
    const controller = new AbortController();
    let err: unknown;
    try {
      await downloadDirect({ allowLoopback: true,
        url: `${base}/slow`,
        partPath: part,
        signal: controller.signal,
        onProgress: (p) => {
          if (p.receivedBytes >= 32 * 1024) controller.abort();
        },
      });
    } catch (e) {
      err = e;
    }
    expect(isCanceled(err)).toBe(true);
    expect((err as { code?: string }).code).toBe('E_CANCELED');
    const st = await stat(part).catch(() => null);
    expect(st).not.toBeNull();
    expect(st!.size).toBeGreaterThan(0);
  });

  it('honours a pre-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      downloadDirect({ allowLoopback: true, url: `${base}/video.mp4`, partPath: join(root, 'h', 'x.part'), signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'E_CANCELED' });
  });
});
