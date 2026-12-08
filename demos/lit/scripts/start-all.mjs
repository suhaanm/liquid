// Convenience: start the shared API (demos/api, port 5100) and the Vite dev server together.
// `npm start` alone starts only Vite and expects the API to be running already.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('..', import.meta.url));
const api = fileURLToPath(new URL('../../api/server.mjs', import.meta.url));
const children = [
  spawn(process.execPath, [api], { stdio: 'inherit', env: process.env }),
  spawn('npm', ['start'], { cwd: here, stdio: 'inherit', env: process.env, shell: process.platform === 'win32' }),
];
const stop = () => { for (const c of children) c.kill('SIGTERM'); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children) c.on('exit', (code) => { if (code) stop(); });
