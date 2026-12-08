// Runs before `npm start`: installs dependencies on first run so one command is enough.
import { existsSync } from 'node:fs';
import { execSync } from 'node:child_process';

const root = new URL('..', import.meta.url);
if (!existsSync(new URL('node_modules/vite/package.json', root)) || !existsSync(new URL('node_modules/lit/package.json', root))) {
  console.log('[ops-desk-lit] installing dependencies (first run)...');
  execSync('npm install --no-audit --no-fund', { cwd: root, stdio: 'inherit' });
}
