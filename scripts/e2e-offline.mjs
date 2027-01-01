// Offline e2e: runs the isolated service-level tests (tests/e2e) against a loopback fixture
// server and the bundled LGPL ffmpeg. No network access required.
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// vitest 4 does not export ./vitest.mjs through package "exports"; use the bin file directly.
const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
const r = spawnSync(process.execPath, [vitest, 'run', 'tests/e2e', '--reporter=verbose'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NETSCOOP_E2E: '1' },
});
process.exit(r.status ?? 1);
