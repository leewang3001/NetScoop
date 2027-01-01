// P4 verification: launch the packaged single-file portable exe (release/NetScoop.exe)
// against a loopback fixture, let it analyze → download → remux → verify → save, then
// record size/SHA256/cold-start/exit-code evidence in verify/e2e-p4/result.json.
//
// Flow: NETSCOOP_SELFTEST_URL makes the real GUI process ingest one URL; NETSCOOP_SELFTEST_QUIT=1
// makes it quit after the job reaches a terminal state (see src/main/main.ts).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(root, 'release', 'NetScoop.exe');
const outDir = join(root, 'verify', 'e2e-p4');
if (!existsSync(exe)) {
  console.error(`[e2e-p4] missing ${exe}; run \`pnpm run package\` first`);
  process.exit(1);
}
if (!existsSync(join(root, 'vendor', 'bin', 'ffmpeg.exe'))) {
  console.error('[e2e-p4] missing vendor/bin/ffmpeg.exe; run `node scripts/fetch-deps.mjs` first');
  process.exit(1);
}

// Fresh isolated directories for this run.
const runDir = join(outDir, 'run');
rmSync(runDir, { recursive: true, force: true });
const userData = join(runDir, 'userData');
const outputDir = join(runDir, 'output');
const binDir = join(runDir, 'bin');
const cookiesDir = join(runDir, 'cookies');
for (const d of [userData, outputDir, binDir, cookiesDir]) mkdirSync(d, { recursive: true });

// Real sample fixture (mpeg4 + aac, 6s, 640x360, >200KB so it is not filtered as a tiny tracker).
const fixture = join(outDir, 'sample.mp4');
if (!existsSync(fixture)) {
  const r = spawnSync(
    join(root, 'vendor', 'bin', 'ffmpeg.exe'),
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24:duration=6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'mpeg4', '-q:v', '4', '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart', fixture,
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (r.status !== 0) {
    console.error('[e2e-p4] fixture generation failed');
    process.exit(1);
  }
}
const sample = readFileSync(fixture);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const server = createServer((req, res) => {
  const url = (req.url ?? '').split('?')[0];
  if (url === '/page.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>P4 打包自检页</title></head><body>` +
        `<video muted autoplay playsinline src="/sample.mp4"></video></body></html>`,
    );
    return;
  }
  if (url === '/sample.mp4') {
    const range = req.headers.range;
    if (range && /bytes=(\d+)-/.test(range)) {
      const start = Number(/bytes=(\d+)-/.exec(range)[1]);
      const chunk = sample.subarray(start);
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${sample.length - 1}/${sample.length}`,
        'Content-Length': String(chunk.length),
      });
      res.end(chunk);
    } else {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(sample.length) });
      res.end(sample);
    }
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
});
await new Promise((res) => server.listen(0, '127.0.0.1', res));
const port = server.address().port;
const pageUrl = `http://127.0.0.1:${port}/page.html`;

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_USE_ENV_PROXY;
for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k];
Object.assign(env, {
  NETSCOOP_USER_DATA: userData,
  NETSCOOP_OUTPUT_DIR: outputDir,
  NETSCOOP_BIN_DIR: binDir,
  NETSCOOP_COOKIES_DIR: cookiesDir,
  NETSCOOP_ALLOW_LOOPBACK: '1',
  NETSCOOP_START_HIDDEN: '1',
  NETSCOOP_DISABLE_YTDLP_UPDATE: '1',
  NETSCOOP_SELFTEST_URL: pageUrl,
  NETSCOOP_SELFTEST_QUIT: '1',
});

const logFile = join(userData, 'logs', 'netscoop.log');
const t0 = Date.now();
const child = spawn(exe, [], { cwd: runDir, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
let childStderr = '';
child.stderr.on('data', (d) => {
  childStderr += String(d);
});
let serviceReadyMs = null;
const readyPoll = setInterval(() => {
  try {
    if (serviceReadyMs === null && existsSync(logFile) && readFileSync(logFile, 'utf8').includes('服务已启动')) {
      serviceReadyMs = Date.now() - t0;
    }
  } catch {
    /* ignore transient read errors */
  }
}, 100);

const exited = await new Promise((resolveExit) => {
  const timer = setTimeout(() => {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* ignore */
    }
    resolveExit({ code: null, timedOut: true });
  }, 240_000);
  child.on('exit', (code) => {
    clearTimeout(timer);
    resolveExit({ code, timedOut: false });
  });
  child.on('error', (err) => {
    clearTimeout(timer);
    resolveExit({ code: null, error: String(err) });
  });
});
clearInterval(readyPoll);
const totalMs = Date.now() - t0;
server.close();

const exeStat = statSync(exe);
const exeSha = sha256(readFileSync(exe));
let jobs = [];
try {
  jobs = JSON.parse(readFileSync(join(userData, 'jobs.json'), 'utf8')).jobs ?? [];
} catch {
  /* ignore */
}
const job = jobs[0] ?? {};
const outputs = existsSync(outputDir) ? readdirSync(outputDir).filter((f) => !f.startsWith('.')) : [];
const binFiles = existsSync(binDir) ? readdirSync(binDir).sort() : [];
let logText = '';
try {
  logText = readFileSync(logFile, 'utf8');
} catch {
  /* ignore */
}
const result = {
  exe,
  exeBytes: exeStat.size,
  exeMB: Math.round((exeStat.size / (1024 * 1024)) * 10) / 10,
  exeSha256: exeSha,
  node: process.version,
  startedAt: new Date(t0).toISOString(),
  sample: { page: pageUrl, fixture: join('verify', 'e2e-p4', 'sample.mp4'), bytes: sample.length },
  exitCode: exited.code,
  timedOut: exited.timedOut,
  error: exited.error,
  coldStartMsToServiceReady: serviceReadyMs,
  totalMs,
  job: { state: job.state, error: job.error, outputPath: job.outputPath, bytes: job.bytes, site: job.site, title: job.title },
  outputs,
  binFiles,
  binSizes: Object.fromEntries(binFiles.map((f) => [f, statSync(join(binDir, f)).size])),
  logTail: logText.split(/\r?\n/).filter(Boolean).slice(-8).map((l) => l.replace(/https?:\/\/[^\s]+/g, '<url>')),
  pass:
    exited.timedOut === false &&
    exited.code === 0 &&
    job.state === 'completed' &&
    outputs.some((f) => f.endsWith('.mp4')) &&
    ['ffmpeg.exe', 'ffprobe.exe', 'yt-dlp.exe', 'ClipWatch.exe'].every((f) => binFiles.includes(f)),
  stderrTail: childStderr.slice(-800),
};
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
console.log('[e2e-p4]', JSON.stringify({ pass: result.pass, exitCode: result.exitCode, exeMB: result.exeMB, exeBytes: result.exeBytes, coldStartMs: result.coldStartMsToServiceReady, totalMs: result.totalMs, jobState: result.job.state, outputs: result.outputs, binFiles: result.binFiles }));
process.exit(result.pass ? 0 : 1);
