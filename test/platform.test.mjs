// `liquid start` as platforms run it: the port they assign (PORT) on every interface, IPv4 and IPv6; Kubernetes'
// service-link LIQUID_PORT ignored; SIGHUP stopping gracefully (not dying with 129); shutdown fitted to the
// platform's grace period; startup errors as JSON lines when logs are JSON; slow request bodies cut off.
// Uses ports 4850-4856 and 6303.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'src', 'cli', 'index.js');
const MOCK = path.join(here, 'mock-agent.mjs');
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000, what = 'condition') => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(50); } };

// A server process in a folder of its own, configured by environment alone (as on a platform).
function start(env, args = ['start']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-platform-'));
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LIQUID_|PORT$|WEBSITES_PORT$|K_SERVICE$|K_REVISION$|FLY_APP_NAME$|DYNO$|KUBERNETES_|RENDER$|RAILWAY_|CONTAINER_APP_NAME$|ECS_CONTAINER_METADATA|WEBSITE_SITE_NAME$)/.test(k)));
  const p = spawn(process.execPath, [CLI, ...args], { cwd: dir, env: { ...clean, LIQUID_MOCK: MOCK, LIQUID_PROJECT: 'plat', LIQUID_ADMIN_TOKEN: 'tok', LIQUID_DATA_DIR: path.join(dir, 'data'), NO_COLOR: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.err = '';
  p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.err += d; });
  p.exited = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
  p.json = () => `${p.out}\n${p.err}`.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  return p;
}
const started = (p) => until(() => p.json().find((l) => l.msg === 'liquid started') || (p.exitCode !== null && Promise.reject(new Error(`exited: ${p.out}${p.err}`))), 15000, 'the server to start');
const get = (url) => new Promise((resolve) => { fetch(url).then((r) => resolve(r.status), (e) => resolve(e.cause ? e.cause.code : e.message)); });
const hasIpv6 = Object.values(os.networkInterfaces()).flat().some((i) => i && i.family === 'IPv6' && i.internal);

// A non-loopback IPv4 address of this machine, to see whether another machine could connect.
const lanAddress = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
const connects = (host, port) => new Promise((resolve) => { const s = net.connect(port, host); s.setTimeout(1500); s.on('connect', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); s.on('timeout', () => { s.destroy(); resolve(false); }); });

await t('PORT from the platform: listens on every interface, IPv4 and IPv6 (dual stack), with JSON logs that carry a severity', async () => {
  const p = start({ PORT: '4850', DYNO: 'web.1', LIQUID_LOG_FORMAT: 'json' });
  try {
    const s = await started(p);
    assert.equal(s.severity, 'INFO');
    assert.equal(await get('http://127.0.0.1:4850/health'), 200);
    if (hasIpv6) assert.equal(await get('http://[::1]:4850/health'), 200, 'IPv6 too');
    if (lanAddress) assert.equal(await connects(lanAddress, 4850), true, `reachable on ${lanAddress}`);
  } finally { p.kill('SIGTERM'); assert.equal((await p.exited).code, 0); }
});

await t('a PORT left in a developer\'s shell, with open identity and no platform, keeps Liquid on this machine (with a hint)', async () => {
  for (const env of [{ PORT: '4856' }, { LIQUID_PORT: '4856', PORT: '3000', DYNO: 'web.1' }]) {
    const p = start({ ...env, LIQUID_LOG_FORMAT: 'json' });
    try {
      const s = await started(p);
      assert.equal(s.url, 'http://127.0.0.1:4856', JSON.stringify(env));
      assert.equal(await get('http://127.0.0.1:4856/health'), 200);
      if (lanAddress) assert.equal(await connects(lanAddress, 4856), false, `reachable on ${lanAddress} with ${JSON.stringify(env)}`);
      if (env.PORT === '4856') assert.ok(p.json().some((l) => l.level === 'warn' && /PORT=4856 sets the port, but Liquid stays on this machine/.test(l.msg)), 'the hint is logged');
    } finally { p.kill('SIGTERM'); assert.equal((await p.exited).code, 0); }
  }
});

await t('Kubernetes service links (LIQUID_PORT=tcp://…) are not mistaken for the port', async () => {
  const p = start({ LIQUID_PORT: 'tcp://10.96.0.12:80', PORT: '4851', LIQUID_LOG_FORMAT: 'json' });
  try { await started(p); assert.equal(await get('http://127.0.0.1:4851/ready'), 200); } finally { p.kill('SIGTERM'); await p.exited; }
});

await t('SIGHUP (the terminal closed) stops the server gracefully: exit code 0, not 129', async () => {
  const p = start({ LIQUID_PORT: '4852', LIQUID_LOG_FORMAT: 'json' });
  await started(p);
  p.kill('SIGHUP');
  const end = await p.exited;
  assert.deepEqual(end, { code: 0, signal: null });
  assert.equal(p.json().find((l) => l.msg === 'liquid stopping').signal, 'SIGHUP');
});

await t('the shutdown fits the platform\'s grace period (Fly.io: 5 s) and says so in the log', async () => {
  const p = start({ PORT: '4853', FLY_APP_NAME: 'liquid-test', LIQUID_LOG_FORMAT: 'json' });
  await started(p);
  const t0 = Date.now(); p.kill('SIGTERM');
  assert.equal((await p.exited).code, 0);
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  const stopping = p.json().find((l) => l.msg === 'liquid stopping');
  assert.equal(stopping.platform, 'Fly.io'); assert.equal(stopping.graceMs, 5000);
  assert.ok(stopping.delayMs + stopping.runDrainMs + stopping.timeoutMs < 5000, JSON.stringify(stopping));
});

await t('errors that stop the server at startup are JSON lines when logs are JSON (and red text otherwise)', async () => {
  const bad = start({ LIQUID_LOG_FORMAT: 'json', LIQUID_IDENTITY: 'signed', LIQUID_PORT: '4854' });
  assert.equal((await bad.exited).code, 1);
  const line = JSON.parse(bad.err.trim().split('\n').pop());
  assert.equal(line.level, 'error'); assert.equal(line.severity, 'ERROR'); assert.match(line.msg, /nothing can verify tokens/);
  const text = start({ LIQUID_IDENTITY: 'signed', LIQUID_PORT: '4854' });
  assert.equal((await text.exited).code, 1);
  assert.match(text.err, /^\s*identity\.mode is "signed" but nothing can verify tokens/m);
  // the port taken by another server
  const first = start({ LIQUID_PORT: '4854', LIQUID_LOG_FORMAT: 'json' });
  try {
    await started(first);
    const second = start({ LIQUID_PORT: '4854', LIQUID_LOG_FORMAT: 'json' });
    assert.equal((await second.exited).code, 1);
    assert.match(second.json().find((l) => l.level === 'error').msg, /Port 4854 is in use/);
  } finally { first.kill('SIGTERM'); await first.exited; }
});

await t('a request body trickled in byte by byte gets a 408 and its connection closed (LIQUID_BODY_TIMEOUT_MS)', async () => {
  const p = start({ LIQUID_PORT: '4855', LIQUID_HOST: '127.0.0.1', LIQUID_BODY_TIMEOUT_MS: '1500', LIQUID_LOG_FORMAT: 'json' });
  try {
    await started(p);
    const s = net.connect(4855, '127.0.0.1'); let got = ''; s.on('data', (d) => { got += d; });
    const closed = new Promise((r) => s.on('close', r)); s.on('error', () => {});
    s.write('POST /v1/session HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{');
    const drip = setInterval(() => { if (!s.destroyed) s.write(' '); }, 300);
    const t0 = Date.now();
    await Promise.race([closed, sleep(8000)]); clearInterval(drip);
    assert.ok(s.destroyed || s.closed, 'the connection was closed');
    assert.ok(Date.now() - t0 < 5000, `after ${Date.now() - t0} ms`);
    assert.match(got, /^HTTP\/1\.1 408/);
    assert.equal(await get('http://127.0.0.1:4855/health'), 200, 'the server is fine');
  } finally { p.kill('SIGTERM'); await p.exited; }
});

await t('the start banner always names the storage, SQLite included (where the data lives is the first question after a deploy that lost it)', async () => {
  const p = start({ LIQUID_PORT: '6303' });
  try {
    await until(() => /Ctrl\+C to stop/.test(p.out) || (p.exitCode !== null && Promise.reject(new Error(`exited: ${p.out}${p.err}`))), 15000, 'the banner');
    assert.match(p.out, /\n {2}Storage {5}SQLite \(.*liquid\.db\)\n/, p.out);
  } finally { p.kill('SIGTERM'); await p.exited; }
});

await t('the Kubernetes example migrates before each server starts (same image), servers never migrate themselves, and the grace periods agree', async () => {
  const y = fs.readFileSync(path.join(here, '..', 'examples', 'deploy', 'kubernetes.yaml'), 'utf8');
  const init = y.match(/initContainers:\n {8}- name: migrate\n {10}image: (\S+)[^\n]*\n {10}args: (\[[^\]]*\])/);
  assert.ok(init, 'a migrate init container');
  assert.deepEqual(JSON.parse(init[2]), ['node', 'src/cli/index.js', 'db', 'migrate']);
  const images = [...y.matchAll(/^\s+image: (\S+)/gm)].map((m) => m[1]);
  assert.equal(new Set(images).size, 1, `one Liquid version everywhere: ${images.join(', ')}`);
  assert.match(y, /- \{ name: LIQUID_DB_MIGRATE, value: "off" \}/);
  // the init container migrates the database the servers check: the same URL and the same config file (schema, TLS)
  const initBlock = y.slice(y.indexOf('initContainers:'), y.indexOf('\n      containers:'));
  const serverBlock = y.slice(y.indexOf('\n      containers:'));
  for (const name of ['LIQUID_DATABASE_URL', 'LIQUID_CONFIG']) {
    const line = (block) => (block.match(new RegExp(`- \\{ name: ${name}, [^\\n]*`)) || [null])[0];
    assert.ok(line(initBlock), `${name} in the migrate init container`);
    assert.equal(line(initBlock), line(serverBlock), `${name} as the server has it`);
  }
  assert.match(initBlock, /\{ name: config, mountPath: \/config, readOnly: true \}/, 'the config volume is mounted');
  assert.match(y, /Rolling back to 0\.4\.x: 0\.4 has no `liquid db migrate`, so delete the initContainers block/);
  assert.match(y, /readinessProbe: \{ httpGet: \{ path: \/liquid\/ready/);
  const grace = Number(y.match(/terminationGracePeriodSeconds: (\d+)/)[1]);
  assert.equal(Number(y.match(/LIQUID_SHUTDOWN_GRACE_MS, value: "(\d+)"/)[1]), grace * 1000);
  // the env names it uses are ones Liquid reads
  for (const v of new Set([...y.matchAll(/name: (LIQUID_[A-Z_]+)/g)].map((m) => m[1]))) assert.ok(fs.readFileSync(path.join(here, '..', 'docs', 'configuration.md'), 'utf8').includes(v), `${v} is documented in docs/configuration.md`);
});

console.log(`platform: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
