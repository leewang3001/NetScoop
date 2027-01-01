// Run the network-dependent real-sample tests (P1 capture / P2 yt-dlp / merge).
// These are intentionally excluded from `pnpm test` so the default suite is offline/deterministic.
// Usage: node scripts/run-real-tests.mjs [test-file-filter]
// Env: NETSCOOP_REAL_SAMPLE_URL (optional override), HTTPS_PROXY/HTTP_PROXY honored by Node 24
//      when NODE_USE_ENV_PROXY=1 is set.
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// vitest 4 does not export ./vitest.mjs through package "exports"; use the bin file directly.
const vitest = join(root, 'node_modules', 'vitest', 'vitest.mjs');
const args = [vitest, 'run', 'tests/real', '--reporter=verbose'];
const filter = process.argv[2];
if (filter) args.push('-t', filter);
const r = spawnSync(process.execPath, args, {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, NETSCOOP_REAL: '1' },
});
process.exit(r.status ?? 1);
