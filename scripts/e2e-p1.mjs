// P1: embedded Chromium capture verification.
// 1. Generates a small real MP4 fixture with the bundled LGPL ffmpeg (mpeg4 + aac, no GPU).
// 2. Bundles src/e2e/p1.ts for Node and runs it inside the real Electron runtime.
// 3. Records verify/e2e-p1/result.json.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'verify', 'e2e-p1');
mkdirSync(outDir, { recursive: true });

const ffmpeg = join(root, 'vendor', 'bin', 'ffmpeg.exe');
const fixture = join(outDir, 'fixture.mp4');
if (!existsSync(fixture)) {
  if (!existsSync(ffmpeg)) {
    console.error('[e2e-p1] missing vendor/bin/ffmpeg.exe; run `node scripts/fetch-deps.mjs` first');
    process.exit(1);
  }
  const r = spawnSync(
    ffmpeg,
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart', fixture,
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (r.status !== 0) {
    console.error('[e2e-p1] fixture generation failed');
    process.exit(1);
  }
}

const bundle = join(outDir, 'p1.cjs');
await build({
  entryPoints: [join(root, 'src', 'e2e', 'p1.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: bundle,
  external: ['electron'],
  logLevel: 'warning',
});

const electron = require('electron');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// Electron must not route loopback fixture traffic through the environment proxy.
delete env.HTTPS_PROXY;
delete env.HTTP_PROXY;
delete env.https_proxy;
delete env.http_proxy;
delete env.ALL_PROXY;
delete env.all_proxy;

rmSync(join(outDir, 'result.json'), { force: true });
const r = spawnSync(electron, [bundle], { cwd: root, env, stdio: 'inherit', timeout: 180_000 });
if (r.error) console.error('[e2e-p1] spawn error:', r.error.message);
const resultFile = join(outDir, 'result.json');
if (!existsSync(resultFile)) {
  console.error('[e2e-p1] no result.json written');
  process.exit(1);
}
const result = JSON.parse((await import('node:fs')).readFileSync(resultFile, 'utf8'));
console.log('[e2e-p1] result:', JSON.stringify({ pass: result.pass, capture: result.capture && { found: result.capture.found, title: result.capture.title, mediaCount: result.capture.media?.length, elapsedMs: result.capture.elapsedMs }, gated: result.gated, sessionIsolation: result.sessionIsolation }));
process.exit(r.status === 0 && result.pass === true ? 0 : 1);
