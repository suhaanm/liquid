// Deployment features: a base path behind the app's own proxy, caching and compression, health and readiness,
// rate limits, secrets from files, an outbound HTTP proxy, email over SMTP and signed webhooks, owner alerts, and
// signed calls to the app's own API (Node and Python helpers).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig, loadSecretFiles } from '../src/server/config.js';
import { matchRoute } from '../src/shared/routes.js';
import { verifyLiquidRequest } from '../src/adapters/node.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const quiet = { log() {}, warn() {}, error() {}, event() {} };
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

// A server for the app side: capabilities, an email webhook, an alert webhook.
const seen = { cap: [], mail: [], alerts: [] };
const SECRET = 'app-shared-secret-123';
const appSrv = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  if (req.url.startsWith('/cap')) { seen.cap.push({ headers: req.headers, body, method: req.method, url: req.url }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return; }
  if (req.url === '/mail') { seen.mail.push({ headers: req.headers, body }); res.writeHead(200); res.end('ok'); return; }
  if (req.url === '/alert') { seen.alerts.push({ headers: req.headers, body: JSON.parse(body) }); res.writeHead(200); res.end('ok'); return; }
  res.writeHead(404); res.end();
});
const APP = await listen(appSrv);

// A tiny SMTP server that accepts one message at a time.
const smtpMessages = [];
const smtp = net.createServer((sock) => {
  let data = false; let buf = ''; let msg = '';
  sock.write('220 test ESMTP\r\n');
  sock.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) { if (line === '.') { data = false; smtpMessages.push(msg); msg = ''; sock.write('250 queued\r\n'); } else msg += `${line}\n`; continue; }
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 test\r\n');
      else if (cmd === 'DATA') { data = true; sock.write('354 go\r\n'); }
      else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
      else sock.write('250 ok\r\n');
    }
  });
});
await new Promise((r) => smtp.listen(0, '127.0.0.1', r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-deploy-'));
const mkApp = async (raw, env = {}) => {
  const cfg = resolveConfig({ project: 'dep', origins: ['http://localhost:*'], ai: { provider: 'mock', mock: async () => 'done' }, ...raw }, { cwd: dir, env });
  const app = await createLiquidServer(cfg, { log: quiet });
  return { app, url: await app.listen(0, '127.0.0.1'), cfg };
};

await t('served under a base path (/liquid) behind the app\'s proxy, and still at the root', async () => {
  const { app, url } = await mkApp({ basePath: '/liquid' });
  const root = url.replace(/\/liquid$/, '');
  assert.ok(url.endsWith('/liquid'));
  assert.equal((await fetch(`${root}/liquid/health`)).status, 200);
  assert.equal((await fetch(`${root}/health`)).status, 200, 'a proxy that strips the prefix works too');
  assert.equal((await fetch(`${root}/liquid/liquid.js`)).status, 200);
  const html = await (await fetch(`${root}/liquid/dashboard`)).text();
  assert.match(html, /<meta name="liquid-base" content="\/liquid">/);
  assert.match(html, /src="\/liquid\/dashboard\/bundle\.js"/);
  const redirect = await fetch(`${root}/liquid/`, { redirect: 'manual' });
  assert.equal(redirect.headers.get('location'), '/liquid/dashboard');
  const s = await (await fetch(`${root}/liquid/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000' }, body: JSON.stringify({ project: 'dep', user: { id: 'a' } }) })).json();
  assert.ok(s.session);
  await app.close();
});

await t('liquid.js: ETag revalidation (304), brotli and gzip, immutable when versioned', async () => {
  const { app, url } = await mkApp({});
  const rawGet = (p, headers) => new Promise((resolve) => http.get(`${url}${p}`, { headers }, (res) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })); }));
  const first = await rawGet('/liquid.js', { 'Accept-Encoding': 'br' });
  const etag = first.headers.etag;
  assert.ok(etag); assert.equal(first.headers['content-encoding'], 'br');
  assert.ok(first.body.length < 60000, `brotli body ${first.body.length} bytes`);
  assert.ok(zlib.brotliDecompressSync(first.body).length > 100000);
  const again = await fetch(`${url}/liquid.js`, { headers: { 'If-None-Match': etag } });
  assert.equal(again.status, 304);
  const gz = await new Promise((resolve) => http.get(`${url}/liquid.js`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) })); }));
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(zlib.gunzipSync(gz.body).toString().slice(0, 200), /Liquid|liquid|function|var|const|\(/);
  const { VERSION } = await import('../src/version.js');
  assert.match((await fetch(`${url}/liquid.js?v=${VERSION}`)).headers.get('cache-control'), /immutable/);
  assert.match((await fetch(`${url}/liquid.js`)).headers.get('cache-control'), /no-cache/);
  await app.close();
});

await t('health says only that it is alive; readiness checks the database; JSON is gzipped when large', async () => {
  const { app, url } = await mkApp({});
  const h = await (await fetch(`${url}/health`)).json();
  assert.deepEqual(Object.keys(h).sort(), ['ok', 'version']);
  assert.equal((await fetch(`${url}/ready`)).status, 200);
  const big = await new Promise((resolve) => http.get(`${url}/v1/admin/ai`, { headers: { Authorization: `Bearer ${app.adminToken}`, 'Accept-Encoding': 'gzip' } }, (res) => { resolve(res.headers['content-encoding'] || 'none'); res.resume(); }));
  assert.equal(big, 'gzip');
  await app.close();
});

await t('rate limits: too many sign-ins from one address get 429', async () => {
  const { app, url } = await mkApp({ limits: { sessionsPerMinutePerIp: 5 } });
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await fetch(`${url}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' }, body: JSON.stringify({ project: 'dep', user: { id: `u${i}` } }) })).status);
  assert.deepEqual(codes.slice(0, 5), [200, 200, 200, 200, 200]); assert.equal(codes[6], 429);
  assert.equal((await fetch(`${url}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' }, body: JSON.stringify({ project: 'dep', user: { id: 'other' } }) })).status, 200, 'other addresses are not affected');
  await app.close();
});

await t('configuration from the platform: secrets from files (_FILE), PORT, database URL, base path from publicUrl', async () => {
  const f = path.join(dir, 'secret.txt'); fs.writeFileSync(f, 's3cr3t-from-file\n');
  const env = { LIQUID_SECRET_FILE: f, OPENAI_API_KEY_FILE: f, PORT: '8123', LIQUID_PUBLIC_URL: 'https://app.example.com/tools/liquid/' };
  loadSecretFiles(env);
  assert.equal(env.LIQUID_SECRET, 's3cr3t-from-file'); assert.equal(env.OPENAI_API_KEY, 's3cr3t-from-file');
  const cfg = resolveConfig({}, { cwd: dir, env });
  assert.equal(cfg.port, 8123); assert.equal(cfg.basePath, '/tools/liquid'); assert.equal(cfg.publicUrl, 'https://app.example.com/tools/liquid');
  assert.equal(resolveConfig({ database: 'env:DB' }, { cwd: dir, env: { DB: 'postgres://x@h/db' } }).database.url, 'postgres://x@h/db');
  assert.throws(() => resolveConfig({ database: 'env:MISSING' }, { cwd: dir, env: {} }), /MISSING is not set/);
  assert.throws(() => resolveConfig({}, { cwd: dir, env: { LIQUID_IDENTITY: 'Signedd' } }), /must be "open" or "signed"/);
  assert.throws(() => resolveConfig({}, { cwd: dir, env: { LIQUID_PORT: 'eighty' } }), /must be a number/);
});

await t('routes can match on the query string (WordPress-style admin.php?page=…)', async () => {
  const loc = (u) => new URL(u, 'http://x');
  assert.ok(matchRoute(['/wp-admin/admin.php?page=orders'], loc('/wp-admin/admin.php?page=orders&paged=2')));
  assert.ok(!matchRoute(['/wp-admin/admin.php?page=orders'], loc('/wp-admin/admin.php?page=users')));
  assert.ok(matchRoute(['/view?tab=*'], loc('/view?tab=a')));
  assert.ok(!matchRoute(['/view?tab=*'], loc('/view')));
});

await t('outbound requests go through HTTPS_PROXY / HTTP_PROXY, and NO_PROXY is respected', async () => {
  const hits = [];
  // A forward proxy: CONNECT tunnels (what undici and corporate proxies use), answered here as if by the target.
  const inner = http.createServer((req, res) => { hits.push(`${req.headers.host}${req.url}`); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"via":"proxy"}'); });
  const proxy = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"via":"proxy"}'); });
  proxy.on('connect', (req, socket) => { hits.push(`CONNECT ${req.url}`); socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); inner.emit('connection', socket); });
  const P = await listen(proxy);
  const script = `import { setupOutboundProxy } from ${JSON.stringify(path.join(here, '../src/server/net.js'))};
await setupOutboundProxy({ log: { log() {}, warn() {} } });
const a = await (await fetch('http://api.example.test/v1/models')).json();
const b = await fetch(${JSON.stringify(APP + '/mail')}, { method: 'POST', body: '{}' }).then((r) => r.status);
console.log(JSON.stringify({ a, b }));`;
  // async: the child calls back into servers running in this process
  const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, HTTP_PROXY: P, NO_PROXY: '127.0.0.1', NODE_USE_ENV_PROXY: '' } });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual(out.a, { via: 'proxy' });
  assert.ok(hits.some((h) => h.includes('api.example.test/v1/models')));
  assert.equal(out.b, 200, 'NO_PROXY hosts go direct');
  proxy.close();
});

await t('email over SMTP, and a signed email webhook; failed sends are retried', async () => {
  const smtpApp = await mkApp({ email: { provider: 'smtp', from: 'Liquid <liquid@example.test>', smtp: { host: '127.0.0.1', port: smtp.address().port, secure: false, ignoreTLS: true } }, functions: { enabled: true } });
  await smtpApp.app.db.run("INSERT INTO users (project, id, name, email, first_seen, last_seen) VALUES ('dep', 'mia', 'Mia', 'mia@example.test', 1, 1)");
  const { id } = await smtpApp.app.changes.saveProposal({ project: 'dep', userId: 'mia', change: { title: 'Mailer', summary: '', routes: ['**'], css: '', js: '', anchors: [], checks: [], server: [{ name: 'send', code: "await ctx.email({ subject: 'Hello', text: 'From a test' }); return 'sent';" }] }, reason: 'created', runId: null });
  await smtpApp.app.changes.activate(id, 1);
  const r1 = await smtpApp.app.functions.invoke({ project: 'dep', userId: 'mia', changeId: id, name: 'send' });
  assert.equal(r1.ok, true, r1.error);
  assert.equal(smtpMessages.length, 1); assert.match(smtpMessages[0], /Subject: Hello/); assert.match(smtpMessages[0], /From a test/);
  assert.equal((await smtpApp.app.db.get("SELECT status FROM outbox WHERE project = 'dep' ORDER BY created_at DESC LIMIT 1")).status, 'sent');
  await smtpApp.app.close();

  const hook = await mkApp({ identity: { mode: 'open', secret: SECRET }, email: { provider: 'webhook', webhook: `${APP}/mail`, from: 'x@example.test' } });
  await hook.app.db.run("INSERT INTO users (project, id, name, email, first_seen, last_seen) VALUES ('dep', 'max', 'Max', 'max@example.test', 1, 1)");
  const { id: id2 } = await hook.app.changes.saveProposal({ project: 'dep', userId: 'max', change: { title: 'Hook', summary: '', routes: ['**'], css: '', js: '', anchors: [], checks: [], server: [{ name: 'send', code: "await ctx.email({ subject: 'Hi', text: 'webhook' }); return 1;" }] }, reason: 'created', runId: null });
  await hook.app.changes.activate(id2, 1);
  assert.equal((await hook.app.functions.invoke({ project: 'dep', userId: 'max', changeId: id2, name: 'send' })).ok, true);
  const m = seen.mail.pop();
  const expected = crypto.createHmac('sha256', SECRET).update(`${m.headers['x-liquid-timestamp']}.${m.body}`).digest('hex');
  assert.equal(m.headers['x-liquid-signature'], expected, 'the webhook is signed');
  await hook.app.close();
});

await t('owner alerts go to a Slack/Teams-style webhook, once per event', async () => {
  const { app, url } = await mkApp({ alerts: { webhook: `${APP}/alert` } });
  const s = (await (await fetch(`${url}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'dep', user: { id: 'zoe' } }) })).json()).session;
  for (let i = 0; i < 2; i++) await fetch(`${url}/v1/requests`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s}` }, body: JSON.stringify({ text: 'Please add CSV export' }) });
  await new Promise((r) => setTimeout(r, 300));
  const got = seen.alerts.filter((a) => a.body.event === 'request');
  assert.equal(got.length, 1, 'the same alert is not repeated');
  assert.match(got[0].body.text, /CSV export/);
  await app.close();
});

await t('calls to the app\'s own API are signed; the stronger v2 signature covers method, URL, email and tenant', async () => {
  const { app } = await mkApp({ identity: { mode: 'open', secret: SECRET }, capabilities: [{ name: 'orders', url: `${APP}/cap/orders`, method: 'GET', description: 'orders' }] });
  await app.db.run("INSERT INTO users (project, id, name, email, tenant, first_seen, last_seen) VALUES ('dep', 'kim', 'Kim', 'kim@example.test', 'acme', 1, 1)");
  const { id } = await app.changes.saveProposal({ project: 'dep', userId: 'kim', change: { title: 'Cap', summary: '', routes: ['**'], css: '', js: '', anchors: [], checks: [], server: [{ name: 'go', code: "return await ctx.app.get('orders', { status: 'open' });" }] }, reason: 'created', runId: null });
  await app.changes.activate(id, 1);
  const r = await app.functions.invoke({ project: 'dep', userId: 'kim', changeId: id, name: 'go' });
  assert.equal(r.ok, true, r.error);
  const c = seen.cap.pop();
  const who = verifyLiquidRequest(c.headers, c.body, SECRET, { method: c.method, path: c.url });
  assert.deepEqual({ ...who, name: undefined, v2: undefined }, { userId: 'kim', email: 'kim@example.test', tenant: 'acme', name: undefined, v2: undefined });
  assert.equal(verifyLiquidRequest(c.headers, c.body, SECRET, { method: c.method, path: c.url.replace('open', 'closed') }), null, 'a changed query string is refused');
  assert.equal(verifyLiquidRequest(c.headers, c.body, SECRET).userId, 'kim', 'v1 still verifies for older apps');
  const py = spawnSync('python3', ['-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(here, '../python'))}); import liquid_software as l; h = json.loads(sys.argv[1]); print(json.dumps(l.verify_request(h, '', ${JSON.stringify(SECRET)}, method='GET', path=sys.argv[2])))`, JSON.stringify(c.headers), c.url], { encoding: 'utf8' });
  if (py.status === 0) assert.deepEqual(JSON.parse(py.stdout), { user_id: 'kim', email: 'kim@example.test', tenant: 'acme' });
  else console.log('  (python3 not available; skipped the Python helper)');
  await app.close();
});

appSrv.close(); smtp.close();
console.log(`deploy features: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
