// Package the app via electron-builder's programmatic API (no yargs argv parsing).
//
// Note for this workspace: the `node` on PATH may be a wrapper around Electron
// (ELECTRON_RUN_AS_NODE=1). electron-builder writes `resources/default_app.asar`, and Electron's
// patched fs rejects opening/writing .asar paths ("Invalid package"), so packaging must run on a
// stock Node.js runtime. If we detect Electron's Node, re-exec this script with a real node.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.versions.electron) {
  const local = process.env.LOCALAPPDATA ?? '';
  const candidates = [
    process.env.NETSCOOP_NODE,
    process.env.NETSCOOP_REAL_NODE,
    local && path.join(local, 'Temp', 'xdownload-node', 'node-v24.17.0-win-x64', 'node.exe'),
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\Program Files (x86)\\nodejs\\node.exe',
  ].filter(Boolean);
  const realNode = candidates.find((p) => existsSync(p));
  if (!realNode) {
    console.error(
      '[package] detected Electron-as-node runtime; set NETSCOOP_NODE to a stock node.exe (v20+) and re-run `pnpm run package`.',
    );
    process.exit(1);
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  console.log(`[package] re-exec with real Node: ${realNode}`);
  const r = spawnSync(realNode, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env,
    cwd: process.cwd(),
  });
  process.exit(r.status ?? 1);
}

const require = createRequire(import.meta.url);
const { build, Platform, createTargets } = require('electron-builder');

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = createTargets([Platform.WINDOWS], 'portable', 'x64');
const releaseDir = path.join(projectDir, 'release');
const defaultUnpacked = path.join(releaseDir, 'win-unpacked');

// If a previous `win-unpacked` is still held open by another process (antivirus/scanner/locked
// file), electron-builder fails with EBUSY while replacing resources/app.asar. In that case build
// into `release-build/` and copy the finished portable exe over release/NetScoop.exe.
let outputDir = releaseDir;
let useAltOutput = false;
try {
  if (existsSync(defaultUnpacked)) {
    rmSync(defaultUnpacked, { recursive: true, force: true, maxRetries: 2 });
  }
} catch (err) {
  console.warn(
    `[package] release/win-unpacked is locked (${err?.code || err?.message || err}); trying an alternate output directory`,
  );
  const altCandidates = [
    path.join(projectDir, 'release-build'),
    path.join(projectDir, `release-build-${Date.now()}`),
  ];
  for (const alt of altCandidates) {
    try {
      rmSync(alt, { recursive: true, force: true, maxRetries: 2 });
      outputDir = alt;
      useAltOutput = true;
      console.warn(`[package] building in ${path.basename(alt)}/ and copying release/NetScoop.exe`);
      break;
    } catch (altErr) {
      console.warn(`[package] cannot use ${path.basename(alt)}/: ${altErr?.code || altErr?.message || altErr}`);
    }
  }
  if (!useAltOutput) {
    console.error('[package] no writable output directory (release/win-unpacked, release-build* are locked)');
    process.exit(1);
  }
}

try {
  await build({
    targets,
    projectDir,
    publish: 'never',
    ...(useAltOutput ? { config: { directories: { output: outputDir } } } : {}),
  });
  if (useAltOutput) {
    const builtExe = path.join(outputDir, 'NetScoop.exe');
    const releaseExe = path.join(releaseDir, 'NetScoop.exe');
    copyFileSync(builtExe, releaseExe);
    console.log(`[package] copied ${builtExe} -> ${releaseExe}`);
  }
  console.log('[package] done: release/NetScoop.exe');
} catch (err) {
  console.error('[package] failed:', err?.stack || err);
  process.exit(1);
}
