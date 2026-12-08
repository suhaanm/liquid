#!/usr/bin/env node
// Starts the Liquid "real-world zoo" apps. Usage:
//   node demos/real-world/start.mjs              # all apps
//   node demos/real-world/start.mjs docs stress  # only some
// Each app runs its own ./start.sh (installs deps on first run). Output goes to
// demos/real-world/.logs/<name>.log. Ctrl+C stops every app this script started.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const APPS = [
  { name: 'shadcn-admin', port: 5201, url: 'http://localhost:5201/' },
  { name: 'mosaic', port: 5202, url: 'http://localhost:5202/' },
  { name: 'material-kit', port: 5203, url: 'http://localhost:5203/auth/sign-in' },
  { name: 'docs', port: 5204, url: 'http://localhost:5204/' },
  { name: 'astro-blog', port: 5205, url: 'http://localhost:5205/' },
  { name: 'django-admin', port: 5206, url: 'http://127.0.0.1:5206/admin/' },
  { name: 'stress', port: 5208, url: 'http://localhost:5208/' },
  { name: 'virtual-grid', port: 5209, url: 'http://localhost:5209/' },
];

const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
const unknown = only.filter((n) => !APPS.some((a) => a.name === n));
if (unknown.length) {
  console.error(`Unknown app(s): ${unknown.join(', ')}. Known: ${APPS.map((a) => a.name).join(', ')}`);
  process.exit(1);
}
const selected = APPS.filter((a) => !only.length || only.includes(a.name));
const logDir = path.join(here, '.logs');
fs.mkdirSync(logDir, { recursive: true });

// True if something already accepts connections on the port (IPv4 or IPv6 loopback).
const portBusy = (port) =>
  Promise.all(
    ['127.0.0.1', '::1'].map(
      (host) =>
        new Promise((resolve) => {
          const s = net.connect({ host, port });
          s.setTimeout(500);
          s.once('connect', () => { s.destroy(); resolve(true); });
          s.once('timeout', () => { s.destroy(); resolve(false); });
          s.once('error', () => resolve(false));
        }),
    ),
  ).then((r) => r.some(Boolean));

const children = new Map(); // name -> ChildProcess
let stopping = false;

function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping…');
  for (const [, child] of children) {
    // Each app runs in its own process group, so this also stops grandchildren
    // (next-server, Django's autoreloader child, etc.).
    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  }
  const deadline = Date.now() + 5000;
  const timer = setInterval(() => {
    const alive = [...children.values()].filter((c) => c.exitCode === null && c.signalCode === null);
    if (!alive.length || Date.now() > deadline) {
      for (const c of alive) { try { process.kill(-c.pid, 'SIGKILL'); } catch {} }
      clearInterval(timer);
      process.exit(code);
    }
  }, 150);
}
process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
process.on('exit', () => { for (const [, c] of children) { try { process.kill(-c.pid, 'SIGTERM'); } catch {} } });

async function waitReady(app, child, timeoutMs = 180_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    try {
      const res = await fetch(app.url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      await res.arrayBuffer().catch(() => {});
      return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 750));
  }
  return false;
}

const env = {
  ...process.env,
  BROWSER: 'none',
  NO_UPDATE_NOTIFIER: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  ASTRO_TELEMETRY_DISABLED: '1',
};

for (const app of selected) {
  if (await portBusy(app.port)) {
    console.log(`${app.name.padEnd(13)} port ${app.port} is already in use; not starting it (already running?)`);
    continue;
  }
  const logFile = path.join(logDir, `${app.name}.log`);
  const out = fs.openSync(logFile, 'w');
  const child = spawn('./start.sh', [], { cwd: path.join(here, app.name), env, stdio: ['ignore', out, out], detached: true });
  children.set(app.name, child);
  child.on('exit', (code, signal) => {
    if (!stopping) console.log(`${app.name.padEnd(13)} exited (${signal || code}); see ${path.relative(process.cwd(), logFile)}`);
  });
  console.log(`${app.name.padEnd(13)} starting on ${app.url}  (log: ${path.relative(process.cwd(), logFile)})`);
}

if (!children.size) process.exit(0);
const results = await Promise.all(selected.filter((a) => children.has(a.name)).map(async (a) => [a, await waitReady(a, children.get(a.name))]));
console.log('');
for (const [a, ok] of results) console.log(`${ok ? 'ready  ' : 'FAILED '} ${a.name.padEnd(13)} ${a.url}`);
console.log('\nCtrl+C stops all of them.');
