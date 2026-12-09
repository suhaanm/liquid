// npm test: fast tests that need no browser, model or running apps.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
// cluster.test.mjs needs PostgreSQL (PG_TEST_URL or localhost:5433) and skips itself without it.
for (const f of ['unit.test.mjs', 'sandbox.test.mjs', 'anthropic-provider.test.mjs', 'api-edge.test.mjs', 'data.test.mjs', 'install.test.mjs', 'ai.test.mjs', 'identity.test.mjs', 'deploy-features.test.mjs', 'code-tools.test.mjs', 'operations.test.mjs', 'security.test.mjs', 'cluster.test.mjs']) {
  const r = spawnSync(process.execPath, [path.join(here, f)], { stdio: 'inherit' });
  if (r.status !== 0) failed++;
}
console.log(failed ? `\n${failed} test file(s) failed` : '\nall fast tests passed');
process.exit(failed ? 1 : 0);
