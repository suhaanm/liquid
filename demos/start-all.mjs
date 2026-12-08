// Starts every Ops Desk demo app (and the shared API). Usage: node demos/start-all.mjs [--v2] [only...]
// Logs go to demos/.logs/<name>.log. Ctrl+C stops them all.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const v2 = args.includes('--v2');
const only = args.filter((a) => !a.startsWith('--'));
const apps = [
  ['api', 5100, 'npm', ['start']], ['vanilla', 5101, 'npm', ['start']], ['react', 5102, 'npm', ['start']], ['next', 5103, 'npm', ['start']],
  ['vue', 5104, 'npm', ['start']], ['svelte', 5105, 'npm', ['start']], ['flask', 5106, './start.sh', []], ['lit', 5107, 'npm', ['start']],
  ['angular', 5108, 'npm', ['start']], ['csp', 5109, 'npm', ['start']], ['streamlit', 5110, './start.sh', []],
];
fs.mkdirSync(path.join(here, '.logs'), { recursive: true });
const procs = [];
for (const [name, port, cmd, cmdArgs] of apps) {
  if (only.length && !only.includes(name)) continue;
  const out = fs.openSync(path.join(here, '.logs', `${name}.log`), 'a');
  const p = spawn(cmd, cmdArgs, { cwd: path.join(here, name), env: { ...process.env, ...(v2 ? { DEMO_VERSION: '2', VITE_DEMO_VERSION: '2' } : {}) }, stdio: ['ignore', out, out], detached: false });
  procs.push(p);
  console.log(`${name.padEnd(10)} http://localhost:${port}${v2 ? '  (version 2)' : ''}`);
}
const stop = () => { for (const p of procs) { try { p.kill('SIGTERM'); } catch (_) {} } process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
