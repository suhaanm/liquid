// npm test: fast tests that need no browser, model or running apps.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
// cluster.test.mjs needs PostgreSQL (PG_TEST_URL or localhost:5433) and skips itself without it.
for (const f of ['unit.test.mjs', 'sandbox.test.mjs', 'anthropic-provider.test.mjs', 'api-edge.test.mjs', 'data.test.mjs', 'install.test.mjs', 'ai.test.mjs', 'models.test.mjs', 'identity.test.mjs', 'storage.test.mjs', 'platform.test.mjs', 'backends.test.mjs', 'variants.test.mjs', 'governance.test.mjs', 'admin.test.mjs', 'admin-api.test.mjs', 'budgets.test.mjs', 'migrate.test.mjs', 'lifecycle.test.mjs', 'integrations.test.mjs', 'cli.test.mjs', 'selectors.test.mjs', 'deploy-features.test.mjs', 'code-tools.test.mjs', 'operations.test.mjs', 'security.test.mjs', 'client-lint.test.mjs', 'change-lint.test.mjs', 'server-safety.test.mjs', 'resilience.test.mjs', 'cluster.test.mjs']) {
  const r = spawnSync(process.execPath, [path.join(here, f)], { stdio: 'inherit' });
  if (r.status !== 0) failed++;
}
console.log(failed ? `\n${failed} test file(s) failed` : '\nall fast tests passed');
process.exit(failed ? 1 : 0);
