// Fetch and verify the pinned third-party binaries (yt-dlp, ffmpeg/ffprobe) into vendor/bin.
// Versions, URLs and SHA256 are declared in deps.json. No-op when files already match.
// Usage: node scripts/fetch-deps.mjs [--force]
// Set HTTPS_PROXY / NODE_USE_ENV_PROXY=1 when a proxy is required.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, copyFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const deps = JSON.parse(readFileSync(join(root, 'deps.json'), 'utf8'));
const binDir = join(root, 'vendor', 'bin');
const dlDir = join(root, 'vendor', 'downloads');
const force = process.argv.includes('--force');
mkdirSync(binDir, { recursive: true });
mkdirSync(dlDir, { recursive: true });

function sha256File(path) {
  const hash = createHash('sha256');
  hash.update(readFileSync(path));
  return hash.digest('hex');
}

async function download(url, dest) {
  const tmp = `${dest}.download`;
  console.log(`[deps] downloading ${url}`);
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'netscoop-build' } });
  if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  renameSync(tmp, dest);
  console.log(`[deps] downloaded ${(statSync(dest).size / 1048576).toFixed(1)} MB -> ${dest}`);
}

async function ensureDownload(url, expectedSha, dest) {
  if (!force && existsSync(dest) && sha256File(dest) === expectedSha) {
    console.log(`[deps] cached ${dest}`);
    return;
  }
  await download(url, dest);
  const actual = sha256File(dest);
  if (actual !== expectedSha) {
    rmSync(dest, { force: true });
    throw new Error(`SHA256 mismatch for ${url}: expected ${expectedSha}, got ${actual}`);
  }
  console.log(`[deps] verified sha256 ${actual}`);
}

let extractedArchiveDir = null;

function extractZipMembers(zip) {
  // tar.exe (bsdtar, shipped with Win10 1803+) extracts the zip silently.
  if (extractedArchiveDir) return extractedArchiveDir;
  const tmpDir = join(dlDir, 'extract');
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  const r = spawnSync('tar.exe', ['-xf', zip, '-C', tmpDir], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`tar.exe failed to extract ${zip}`);
  extractedArchiveDir = tmpDir;
  return tmpDir;
}

function findMember(dir, baseName) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findMember(full, baseName);
      if (hit) return hit;
    } else if (entry.name.toLowerCase() === baseName.toLowerCase()) {
      return full;
    }
  }
  return null;
}

// --- yt-dlp ---
const ytDest = join(binDir, 'yt-dlp.exe');
await ensureDownload(deps.ytdlp.url, deps.ytdlp.sha256, join(dlDir, 'yt-dlp.exe'));
copyFileSync(join(dlDir, 'yt-dlp.exe'), ytDest);

// --- ffmpeg / ffprobe (LGPL static build) ---
const zipPath = join(dlDir, 'ffmpeg-lgpl.zip');
await ensureDownload(deps.ffmpeg.url, deps.ffmpeg.sha256, zipPath);
for (const member of deps.ffmpeg.members) {
  const name = member.toLowerCase().endsWith('license.txt') ? 'FFMPEG-LICENSE.txt' : member;
  const target = join(binDir, name);
  if (!force && existsSync(target) && statSync(target).size > 0) {
    console.log(`[deps] cached ${target}`);
    continue;
  }
  const archiveDir = extractZipMembers(zipPath);
  const found = findMember(archiveDir, member);
  if (!found) throw new Error(`member not found in archive: ${member}`);
  copyFileSync(found, target);
  console.log(`[deps] extracted ${found} -> ${target}`);
}
if (extractedArchiveDir) rmSync(extractedArchiveDir, { recursive: true, force: true });

// --- versions manifest seeded next to the binaries ---
const manifest = {
  schemaVersion: 1,
  fetchedAt: new Date().toISOString(),
  ytdlp: { version: deps.ytdlp.version, source: deps.ytdlp.source, url: deps.ytdlp.url, sha256: deps.ytdlp.sha256, license: deps.ytdlp.license },
  ffmpeg: { version: deps.ffmpeg.version, buildTag: deps.ffmpeg.buildTag, source: deps.ffmpeg.source, url: deps.ffmpeg.url, sha256: deps.ffmpeg.sha256, license: deps.ffmpeg.license },
};
writeFileSync(join(binDir, 'versions.json'), JSON.stringify(manifest, null, 2), 'utf8');

// --- ClipWatch helper (Windows clipboard sequence-number watcher) ---
const clipwatch = join(root, 'vendor', 'tools', 'ClipWatch.exe');
const clipwatchSrc = join(root, 'tools', 'ClipWatch.cs');
const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
if (existsSync(clipwatchSrc) && (force || !existsSync(clipwatch)) && existsSync(csc)) {
  mkdirSync(dirname(clipwatch), { recursive: true });
  const r = spawnSync(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${clipwatch}`, clipwatchSrc], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.warn('[deps] ClipWatch helper build failed; app falls back to Electron clipboard polling');
  } else {
    console.log(`[deps] built ${clipwatch}`);
  }
}

console.log('[deps] ok');
