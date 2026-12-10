// Back-end integration: request signatures (v3 for non-ASCII people, v2 kept), the Node, edge and Python helpers,
// capability calls (answer cap, redirects, timeouts longer than the function's clock, busy answers, call limit),
// ctx.fetch headers, schedules for stale or removed people, the sandbox's memory budget, identity from trusted proxy
// headers, key URLs and opaque tokens, SQL dialects for plugins, and SQLite types, blobs, caps and big schemas.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { signRequest, verifyRequestSignature } from '../src/server/auth.js';
import { liquidCapability, verifyLiquidRequest } from '../src/adapters/node.js';
import * as edge from '../src/adapters/edge.js';
import { createFunctions } from '../src/server/functions.js';
import { createChangeStore } from '../src/server/changes.js';
import { openDb } from '../src/server/db.js';
import { createData } from '../src/server/data/index.js';
import { mysqlDriver } from '../src/server/data/drivers.js';
import { checkRawSql, compileSelect, compileInsert } from '../src/server/data/sql.js';
import { compileSelect as pluginCompile, applyQuery } from '../src/server/data/helpers.js';
import { runFunction } from '../src/server/sandbox.js';
import { createIdentity, personFromTrustedHeaders, identityProblems, canVerifyTokens } from '../src/server/identity.js';
import { makeTools } from '../src/server/agent/tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-backends-'));
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
// Test servers don't keep the process alive (a failed assertion before close() would otherwise hang the run).
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => { s.unref(); resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` }); }); });
const readBody = (req) => new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); });

// ---------- signatures ----------
await t('signatures: the documented v3 and v2 test vectors', async () => {
  const h = signRequest('test-secret', { userId: 'u_42', body: '{"sku":"A-1"}', timestamp: 1700000000000, method: 'POST', path: '/api/liquid/orders?limit=5', email: 'zoë@example.de', tenant: 'Müller GmbH', name: 'Zoë Müller', requestId: 'lq_42' });
  assert.equal(h['X-Liquid-Email'], "UTF-8''zo%C3%AB@example.de"); assert.equal(h['X-Liquid-Tenant'], "UTF-8''M%C3%BCller%20GmbH"); assert.equal(h['X-Liquid-Name'], "UTF-8''Zo%C3%AB%20M%C3%BCller");
  assert.equal(h['X-Liquid-Signature-V3'], '844824f8ba490a5473932f36b3f2a4fa6471d2582214a9797f6d3ac4abda5af2');
  const ascii = signRequest('test-secret', { userId: 'u_42', body: '{"sku":"A-1"}', timestamp: 1700000000000, method: 'POST', path: '/api/liquid/orders?limit=5', email: 'pat@example.com', tenant: 'acme' });
  assert.equal(ascii['X-Liquid-Signature-V2'], 'b48d923023477a163ca063898cd0d4cc4bdd81db3e445e08555ec7facafbef3a', 'v2 is unchanged for ASCII values');
  assert.equal(ascii['X-Liquid-Email'], 'pat@example.com', 'ASCII values travel as they are');
});

// Plain ASCII values, "%" and spaces included, must reach v1/v2 verifiers (older helpers, or a proxy that drops the v3
// header) as the same person; only values that can't travel as they are get the UTF-8'' form.
await t('signatures: ASCII values with "%" or spaces are sent unchanged and every verifier sees the same person', async () => {
  const { verifyRequestSignature: verify } = await import('../src/server/auth.js');
  for (const [userId, email] of [['user%41', 'a%b@x.com'], ['acme 50%', 'x@y.z'], ["UTF-8''sneaky", 'p@q.r'], [' padded ', 'p@q.r']]) {
    const body = '{"a":1}';
    const h = Object.fromEntries(Object.entries(signRequest('k', { userId, body, method: 'POST', path: '/x', email, tenant: 't' })).map(([k, v]) => [k.toLowerCase(), v]));
    const plain = !/^utf-8''/i.test(userId) && userId.trim() === userId;
    assert.equal(h['x-liquid-user'] === userId, plain, `${userId} is ${plain ? 'unchanged' : 'encoded'}`);
    // An older Liquid server's request (v2, no request id), accepted with minVersion 2.
    const { 'x-liquid-signature-v3': _, 'x-liquid-request-id': _r, ...noV3 } = h;
    for (const who of [verify('k', h, body, { method: 'POST', path: '/x' }), verify('k', noV3, body, { method: 'POST', path: '/x', minVersion: 2 }), verify('k', h, body)]) assert.equal(who.userId, userId);
    assert.equal(verify('k', noV3, body, { method: 'POST', path: '/x', minVersion: 2 }).email, email);
    // what a v2 verifier written from the old docs computes over the raw headers
    const base = ['v2', h['x-liquid-timestamp'], 'POST', '/x', h['x-liquid-user'], h['x-liquid-tenant'], h['x-liquid-email'], body].join('\n');
    assert.equal(crypto.createHmac('sha256', 'k').update(base).digest('hex'), h['x-liquid-signature-v2']);
    if (plain) assert.equal(h['x-liquid-user'], userId);
    const edgeWho = await edge.verifyLiquidSignature(noV3, body, 'k', { method: 'POST', path: '/x', minVersion: 2 });
    assert.equal(edgeWho.userId, userId);
  }
});

// A real backend, reached through a server function's ctx.app, sees non-ASCII people (which used to fail outright with
// "Cannot convert argument to a ByteString", or arrive as Latin-1 bytes) and checks them with every helper.
const ldb = await openDb(':memory:');
await ldb.run("INSERT INTO users (project, id, name, email, tenant, last_seen) VALUES ('p', 'a', 'Zoë Müller', 'zoë@example.de', 'Müller GmbH', ?), ('p', 'b', '東京 太郎', 'pat@example.com', '東京支社', ?), ('p', 'c', ' Spacey %41 ', '用户@例子.广告', NULL, ?)", Date.now(), Date.now(), Date.now());
let lastCall = null;
const backend = await listen(async (req, res) => {
  const body = await readBody(req);
  lastCall = { headers: { ...req.headers }, body, method: req.method, url: req.url };
  if (req.url.startsWith('/redirect')) { res.writeHead(302, { Location: 'https://login.example.test/' }); res.end(); return; }
  if (req.url.startsWith('/busy')) { res.writeHead(429, { 'Retry-After': '30' }); res.end('slow down'); return; }
  if (req.url.startsWith('/big')) { res.writeHead(200, { 'Content-Type': 'application/json' }); const chunk = 'x'.repeat(65536); let i = 0; const more = () => { while (i++ < 160) { if (!res.write(chunk)) { res.once('drain', more); return; } } res.end(); }; more(); return; }
  if (req.url.startsWith('/slow')) await new Promise((r) => setTimeout(r, 1500));
  if (req.url.startsWith('/items')) { res.writeHead(200, { 'Content-Type': 'application/json', 'X-Total-Count': '5400', Link: '<http://x/items?page=2>; rel="next"', 'Set-Cookie': 'sid=secret', 'X-Secret-Echo': 'tok-abcdef' }); res.end('[{"id":1}]'); return; }
  const who = verifyLiquidRequest(req.headers, body, 'k', { method: req.method, path: req.url });
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ who }));
});
const capCfg = {
  identity: { secret: 'k' }, functions: { enabled: true, allowHosts: [new URL(backend.url).host], limits: {}, secrets: { TOK: 'tok-abcdef' } },
  capabilities: [
    { name: 'who', url: `${backend.url}/cap`, method: 'GET' }, { name: 'post', url: `${backend.url}/cap/post`, method: 'POST' },
    { name: 'redirect', url: `${backend.url}/redirect` }, { name: 'busy', url: `${backend.url}/busy` }, { name: 'big', url: `${backend.url}/big` },
    { name: 'slow', url: `${backend.url}/slow`, method: 'POST', timeoutMs: 4000 },
  ],
};
const fns = createFunctions({ db: ldb, changes: createChangeStore(ldb), cfgFor: () => capCfg, pushUser: () => {} });
const invoke = (userId, code, limits) => { capCfg.functions.limits = limits || {}; return fns.invoke({ project: 'p', userId, changeId: null, name: 'h', code, trigger: 'call' }); };

await t('signatures: non-ASCII emails, tenants and names reach the backend, signed (v3) and decoded by the Node helper', async () => {
  for (const [id, email, tenant, name] of [['a', 'zoë@example.de', 'Müller GmbH', 'Zoë Müller'], ['b', 'pat@example.com', '東京支社', '東京 太郎'], ['c', '用户@例子.广告', null, ' Spacey %41 ']]) {
    const r = await invoke(id, "return await ctx.app.call('post', { x: 'ü' });");
    assert.ok(r.ok, r.error);
    assert.deepEqual({ ...r.result.who, requestId: undefined }, { userId: id, email, tenant, name, requestId: undefined, v2: true, v3: true });
    assert.match(r.result.who.requestId, /^lq_/);
  }
  // A v2 check (a backend written from the old docs) still passes for ASCII people; the helpers want v3 by default.
  await invoke('b', "return await ctx.app.get('who', { q: 1 });");
  const v2Only = { ...lastCall.headers }; delete v2Only['x-liquid-signature-v3'];
  const v2base = ['v2', v2Only['x-liquid-timestamp'], 'GET', lastCall.url, v2Only['x-liquid-user'], v2Only['x-liquid-tenant'] || '', v2Only['x-liquid-email'] || '', lastCall.body].join('\n');
  assert.equal(crypto.createHmac('sha256', 'k').update(v2base).digest('hex'), v2Only['x-liquid-signature-v2']);
  assert.equal(verifyRequestSignature('k', v2Only, lastCall.body, { method: 'GET', path: lastCall.url }), null, 'v3 stripped from a v3 server\'s request');
  assert.equal(verifyRequestSignature('k', v2Only, lastCall.body, { method: 'GET', path: lastCall.url, minVersion: 2 }), null, 'it carries a request id, so even minVersion 2 wants v3');
  // A changed name or request id breaks v3 (both are signed now).
  assert.equal(verifyRequestSignature('k', { ...lastCall.headers, 'x-liquid-name': 'Mallory' }, lastCall.body, { method: 'GET', path: lastCall.url }), null);
  assert.equal(verifyRequestSignature('k', { ...lastCall.headers, 'x-liquid-request-id': 'lq_other' }, lastCall.body, { method: 'GET', path: lastCall.url }), null);
});

await t('signatures: the edge helper (WebCrypto, no Buffer) and the Python helper check the same request', async () => {
  await invoke('a', "return await ctx.app.call('post', { sku: 'A-1' });");
  const call = lastCall;
  const B = globalThis.Buffer;
  delete globalThis.Buffer; // as on an edge runtime
  let who; let token;
  try {
    who = await edge.verifyLiquidSignature(call.headers, call.body, 'k', { method: call.method, path: call.url });
    token = await edge.signUserToken({ id: 'u1', email: 'zoë@x.de', tenant: 'Müller' }, 's3cret');
  } finally { globalThis.Buffer = B; }
  assert.equal(who.email, 'zoë@example.de'); assert.equal(who.tenant, 'Müller GmbH'); assert.ok(who.v3);
  assert.equal(await edge.verifyLiquidSignature(call.headers, `${call.body} `, 'k', { method: call.method, path: call.url }), null);
  const viaRequest = await edge.liquidRequest(new Request(`http://x${call.url}`, { method: call.method, headers: call.headers, body: call.body }), { secret: ['old', 'k'] });
  assert.equal(viaRequest.userId, 'a'); assert.equal(viaRequest.body, call.body);
  const { verifyJwt } = await import('../src/server/auth.js');
  assert.equal(verifyJwt(token, 's3cret').email, 'zoë@x.de', 'tokens the edge helper signs verify on the server');
  const py = spawnSync('python3', ['-I', '-B', '-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(here, '../python'))}); import liquid_software as l
d = json.loads(sys.stdin.read()); h = d['headers']
print(json.dumps([l.verify_request(h, d['body'], 'k', method=d['method'], path=d['url']), l.verify_request(h, d['body'].encode(), 'k', method=d['method'], path=d['url']), l.verify_request(h, d['body'] + 'x', 'k', method=d['method'], path=d['url'])]))`], { input: JSON.stringify(call), encoding: 'utf8' });
  if (py.status === 0) {
    const [asText, asBytes, tampered] = JSON.parse(py.stdout);
    assert.equal(asText.email, 'zoë@example.de'); assert.equal(asText.tenant, 'Müller GmbH'); assert.equal(asText.name, 'Zoë Müller');
    assert.deepEqual(asBytes, asText, 'bytes bodies (Django, FastAPI) verify too');
    assert.equal(tampered, null);
  } else if (py.error) console.log('  (python3 not available; skipped the Python helper)');
  else assert.fail(py.stderr);
});

await t('node helper: a body another parser already read is a clear 500, not a hang; a Buffer rawBody works', async () => {
  const body = JSON.stringify({ a: 1 });
  const h = signRequest('k', { userId: 'u1', body, method: 'POST', path: '/x' });
  const s = await listen((req, res) => {
    req.on('data', () => {}); req.on('end', () => {
      const t0 = Date.now();
      liquidCapability('k')(req, res, () => res.end('next'));
      res.on('finish', () => { res.took = Date.now() - t0; });
    });
  });
  const r = await fetch(`${s.url}/x`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(3000) });
  assert.equal(r.status, 500); assert.match((await r.json()).error, /already read/);
  s.server.close();
  const res = await new Promise((resolve) => { const req = { method: 'POST', url: '/x', headers: Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v])), rawBody: Buffer.from(body) }; liquidCapability('k')(req, { setHeader() {}, end() { resolve('401'); } }, () => resolve(req.liquidUser)); });
  assert.equal(res, 'u1');
});

// ---------- capabilities and ctx.fetch ----------
await t('capabilities: redirects, busy answers and oversized answers are clear errors; calls per run are limited', async () => {
  let r = await invoke('a', "return await ctx.app.get('redirect');");
  assert.equal(r.ok, false); assert.match(r.error, /302, a redirect to https:\/\/login\.example\.test\/.*final address/);
  r = await invoke('a', "return await ctx.app.get('busy');");
  assert.match(r.error, /429 \(busy; try again in 30 s\): slow down/);
  const rss0 = process.memoryUsage().rss;
  r = await invoke('a', "return await ctx.app.get('big');", { maxFetchBytes: 1_000_000 });
  assert.match(r.error, /more than 1000000 bytes/);
  assert.ok(process.memoryUsage().rss - rss0 < 200e6, 'a 10 MB answer is not read whole');
  r = await invoke('a', "for (let i = 0; i < 10; i++) await ctx.app.get('who'); return 1;", { maxAppCalls: 3 });
  assert.match(r.error, /app call limit reached \(3 per run\)/);
});

await t('capabilities: a capability timeout longer than the function\'s clock is honoured (no cut-off mid-POST)', async () => {
  const r = await invoke('a', "const x = await ctx.app.call('slow', { n: 1 }); return x.who.userId;", { timeoutMs: 800 });
  assert.ok(r.ok, r.error); assert.equal(r.result, 'a'); assert.ok(r.ms >= 1400);
  const cut = await invoke('a', "await ctx.sleep(2000); await ctx.sleep(2000); return 1;", { timeoutMs: 800 });
  assert.match(cut.error, /timed out after 800 ms/, 'without a capability call the usual limit holds');
});

await t('ctx.fetch: paging and rate-limit headers are readable (headers.get), cookies are not, secrets are masked', async () => {
  const r = await invoke('a', `const r = await ctx.fetch('${backend.url}/items'); return { total: r.headers.get('X-Total-Count'), link: r.headers.link, cookie: r.headers.get('set-cookie'), all: Object.keys(r.headers) };`);
  assert.ok(r.ok, r.error);
  assert.equal(r.result.total, '5400'); assert.match(r.result.link, /rel="next"/); assert.equal(r.result.cookie, null);
  assert.ok(!r.result.all.includes('x-secret-echo'));
});

// ---------- schedules ----------
await t('schedules: a person not seen for staleAfterDays runs without their stored owner role and claims', async () => {
  const shop = path.join(dir, 'hr.db'); const s = new DatabaseSync(shop); s.exec("CREATE TABLE salaries (id INTEGER PRIMARY KEY, name TEXT, amount INTEGER); INSERT INTO salaries VALUES (1, 'a', 10)"); s.close();
  const db = await openDb(':memory:');
  await db.run("INSERT INTO users (project, id, name, owner, claims, last_seen) VALUES ('p', 'ex', 'Ex Admin', 1, '{\"roles\":[\"admin\"]}', ?), ('p', 'now', 'Admin', 1, NULL, ?)", Date.now() - 90 * 86400000, Date.now());
  const cfg = { identity: { mode: 'signed', secret: 'x' }, cwd: dir, functions: { enabled: true, allowHosts: [], limits: {} }, connectors: { hr: { url: `sqlite:${shop}` } } };
  const data = createData({ cfgFor: () => cfg, db, isLoopback: () => true });
  const personOf = async (p, id) => { const u = await db.get('SELECT * FROM users WHERE project = ? AND id = ?', p, id); return { id: u.id, name: u.name, claims: JSON.parse(u.claims || 'null') }; };
  const f = createFunctions({ db, changes: createChangeStore(db), cfgFor: () => cfg, pushUser: () => {}, data, personOf });
  const code = "return (await ctx.db('hr').sql('SELECT name, amount FROM salaries')).rows.length;";
  const run = (userId, trigger) => f.invoke({ project: 'p', userId, changeId: null, name: 'nightly', code, trigger });
  const stale = await run('ex', 'schedule');
  assert.equal(stale.ok, false); assert.match(stale.error, /not available/); assert.match(stale.logs[0].text, /has not signed in for 30 days/);
  assert.equal((await run('now', 'schedule')).result, 1, 'a recent owner keeps their role');
  cfg.functions.staleAfterDays = 0;
  assert.equal((await run('ex', 'schedule')).result, 1, 'staleAfterDays: 0 turns it off');
  await data.closeAll();
});

await t('schedules: deprovision drops a person\'s role and claims and switches their schedules off; a missing has_schedule flag is set', async () => {
  const db = await openDb(':memory:');
  const changes = createChangeStore(db);
  const cfg = { identity: { mode: 'open' }, functions: { enabled: true, allowHosts: [], limits: {}, scheduleJitterMs: 0 } };
  const f = createFunctions({ db, changes, cfgFor: () => cfg, pushUser: () => {} });
  await db.run("INSERT INTO users (project, id, name, owner, claims, last_seen) VALUES ('p', 'leaver', 'L', 1, '{\"roles\":[\"admin\"]}', ?)", Date.now());
  const { id, version } = await changes.saveProposal({ project: 'p', userId: 'leaver', change: { title: 'Digest', summary: 's', routes: ['**'], server: [{ name: 'digest', code: 'return 1;', schedule: '0 9 * * 1' }] }, reason: 'new' });
  await changes.activate(id, version);
  await db.run('UPDATE changes SET has_schedule = 0 WHERE id = ?', id); // saved by an older server mid-upgrade
  await f.schedule(id);
  assert.equal((await db.get('SELECT has_schedule FROM changes WHERE id = ?', id)).has_schedule, 1);
  assert.equal(await f.scheduleAll(), 1, 'the resync keeps it');
  const out = await f.deprovision('p', 'leaver');
  assert.deepEqual(out, { schedulesStopped: 1, changes: [id] });
  assert.equal(f.listSchedules('p').length, 0);
  const u = await db.get("SELECT owner, claims FROM users WHERE id = 'leaver'");
  assert.equal(u.owner, 0); assert.equal(u.claims, null);
  assert.equal(await f.scheduleAll(), 0, 'and it stays off after a resync');
  f.stopAll();
});

await t('paused completely (isPaused): no function runs, called, scheduled or tested, and a running one gets no more ctx.* access', async () => {
  const db = await openDb(':memory:');
  const cfg = { identity: { mode: 'open' }, functions: { enabled: true, allowHosts: [], limits: {}, scheduleJitterMs: 0 } };
  let paused = false; let checks = 0; let pauseAt = Infinity;
  const f = createFunctions({ db, changes: createChangeStore(db), cfgFor: () => cfg, pushUser: () => {}, isPaused: (p) => (p === 'p' && (paused || ++checks > pauseAt) ? 'all' : false) });
  await db.run("INSERT INTO users (project, id, name, last_seen) VALUES ('p', 'u', 'U', ?)", Date.now());
  const run = (code, trigger = 'call', dryRun = false) => f.invoke({ project: 'p', userId: 'u', changeId: null, name: 'h', code, trigger, dryRun });
  assert.equal((await run("await ctx.store.set('k', 1); return 1;")).result, 1);
  paused = true;
  for (const [trigger, dry] of [['call', false], ['schedule', false], ['test', true]]) await assert.rejects(run('return 1;', trigger, dry), (e) => e.status === 503 && e.code === 'paused' && /paused for this app by an admin/.test(e.message), trigger);
  assert.equal((await createFunctions({ db, changes: createChangeStore(db), cfgFor: () => cfg, pushUser: () => {} }).invoke({ project: 'p', userId: 'u', changeId: null, name: 'h', code: 'return 7;', trigger: 'call' })).result, 7, 'without isPaused: never paused');
  // paused while it runs: the call that starts it passes, the first ctx call does, the next is refused
  paused = false; checks = 0; pauseAt = 2;
  const r = await run("await ctx.store.set('k', 2); await ctx.store.set('k', 3); return 'done';");
  assert.equal(r.ok, false); assert.match(r.error, /paused for this app by an admin/);
  assert.equal(JSON.parse((await db.get("SELECT value FROM store WHERE project = 'p' AND key = 'k'")).value), 2);
  f.stopAll();
});

// ---------- sandbox ----------
await t('sandbox: runs at once are bounded by memory (LIQUID_SANDBOX_MEMORY_MB), the rest wait their turn or give up', async () => {
  const host = { fetch: async () => ({}), store: {}, app: {}, notify: async () => ({}), email: async () => ({}) };
  const sleeper = { host: { ...host }, code: 'await ctx.sleep(400); return 1;' };
  host.sleep = true;
  process.env.LIQUID_SANDBOX_MEMORY_MB = '100'; // 32 MB + 18 MB each: two at a time
  try {
    const t0 = Date.now();
    const rs = await Promise.all(Array.from({ length: 4 }, () => runFunction({ ...sleeper, limits: { timeoutMs: 3000 } })));
    assert.deepEqual(rs.map((r) => r.result), [1, 1, 1, 1]);
    assert.ok(Date.now() - t0 >= 780, `four runs two at a time take two turns (${Date.now() - t0} ms)`);
    const busy = await Promise.all(Array.from({ length: 3 }, () => runFunction({ ...sleeper, limits: { timeoutMs: 3000, maxQueueMs: 100 } })));
    assert.equal(busy.filter((r) => r.ok).length, 2); assert.match(busy.find((r) => !r.ok).error, /busy/);
  } finally { delete process.env.LIQUID_SANDBOX_MEMORY_MB; }
});

// ---------- identity ----------
const b64 = (s) => Buffer.from(s).toString('base64'); // AWS ALB uses padded standard base64
await t('identity: plain headers from a trusted proxy make a person; from anywhere else they are ignored', async () => {
  const id = { mode: 'signed', trustedHeaders: { id: 'X-Forwarded-User', email: 'X-Forwarded-Email', groups: 'X-Forwarded-Groups', name: 'X-Forwarded-Preferred-Username' }, trustedProxies: ['10.0.0.0/8', 'loopback'], ownerRules: [{ claim: 'groups', includes: 'admins' }] };
  const headers = { 'x-forwarded-user': 'u1', 'x-forwarded-email': Buffer.from('zoë@x.de').toString('latin1'), 'x-forwarded-groups': 'admins,dev', 'x-forwarded-preferred-username': 'Zoë' };
  const p = personFromTrustedHeaders(headers, id, { remoteAddress: '::ffff:10.1.2.3', proxyHops: 1 });
  assert.deepEqual([p.id, p.email, p.name, p.owner, JSON.parse(p.claims).groups], ['u1', 'zoë@x.de', 'Zoë', true, ['admins', 'dev']]);
  assert.equal(personFromTrustedHeaders(headers, id, { remoteAddress: '203.0.113.9', proxyHops: 1 }), null, 'not from the proxy');
  assert.equal(personFromTrustedHeaders(headers, id, { remoteAddress: '127.0.0.1', proxyHops: 0 }), null, 'trustProxy off');
  assert.equal(personFromTrustedHeaders({}, id, { remoteAddress: '10.0.0.1' }), null);
  assert.ok(identityProblems({ mode: 'signed', trustedHeaders: { id: 'X-User' } }).some((x) => /trustedProxies/.test(x)));
  assert.deepEqual(identityProblems(id), []);
  assert.ok(identityProblems({ keyUrl: 'https://keys.example/abc' }).some((x) => /\{kid\}/.test(x)));
  assert.equal(canVerifyTokens({ introspectionUrl: 'https://idp/introspect' }), true);
});

await t('identity: an AWS ALB token (x-amzn-oidc-data) verifies with keyUrl {kid}, and signer pins the load balancer', async () => {
  const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  let hits = 0;
  const keys = await listen((req, res) => { hits++; if (req.url === '/kid-1') { res.end(k.publicKey.export({ type: 'spki', format: 'pem' })); } else { res.statusCode = 404; res.end(); } });
  const now = Math.floor(Date.now() / 1000);
  const mint = (header, payload) => { const data = `${b64(JSON.stringify({ alg: 'ES256', typ: 'JWT', ...header }))}.${b64(JSON.stringify(payload))}`; return `${data}.${crypto.sign('sha256', Buffer.from(data), { key: k.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64')}`; };
  const id = { keyUrl: `${keys.url}/{kid}`, signer: 'arn:aws:elasticloadbalancing:eu-west-1:1:loadbalancer/app/web/1', issuer: 'https://idp.example' };
  const identity = createIdentity({ log: { warn() {} } });
  const good = mint({ kid: 'kid-1', signer: id.signer }, { sub: 'alb-user', email: 'a@x.test', exp: now + 60, iss: 'https://idp.example' });
  assert.equal((await identity.verify(good, id)).sub, 'alb-user');
  await identity.verify(good, id);
  assert.equal(hits, 1, 'the key is cached');
  await assert.rejects(identity.verify(mint({ kid: 'kid-1', signer: 'arn:other' }, { sub: 'x', exp: now + 60, iss: 'https://idp.example' }), id), /signer/);
  await assert.rejects(identity.verify(mint({ kid: 'kid-2', signer: id.signer }, { sub: 'x', exp: now + 60, iss: 'https://idp.example' }), id), /no key for key id kid-2/);
  await assert.rejects(identity.verify(mint({ kid: '../admin', signer: id.signer }, { sub: 'x', exp: now + 60 }), id), /key id/);
  keys.server.close();
});

await t('identity: opaque tokens are checked by introspection (and userinfo for the profile), with a short cache', async () => {
  let introspections = 0; let userinfos = 0; let auth = null;
  const idp = await listen(async (req, res) => {
    const body = await readBody(req);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/introspect') {
      introspections++; auth = req.headers.authorization;
      const token = new URLSearchParams(body).get('token');
      res.end(JSON.stringify(token === 'opaque-good' ? { active: true, sub: 'op-1', client_id: 'liquid-app', aud: 'api://liquid', exp: Math.floor(Date.now() / 1000) + 600 } : token === 'other-app' ? { active: true, sub: 'op-2', client_id: 'another-app', aud: 'api://liquid' } : { active: false }));
    } else if (req.url === '/userinfo') {
      userinfos++;
      if (req.headers.authorization === 'Bearer opaque-good') res.end(JSON.stringify({ sub: 'op-1', email: 'op@x.test', name: 'Opal' }));
      else if (req.headers.authorization === 'Bearer other-app') res.end(JSON.stringify({ sub: 'op-2', email: 'two@x.test', name: 'Two' }));
      else { res.statusCode = 401; res.end('{}'); }
    } else { res.statusCode = 404; res.end(); }
  });
  const identity = createIdentity({ log: { warn() {} } });
  const id = { introspectionUrl: `${idp.url}/introspect`, userinfoUrl: `${idp.url}/userinfo`, clientId: 'liquid', clientSecret: 's3cret', audience: 'api://liquid', requiredClaims: [{ claim: 'client_id', in: ['liquid-app'] }] };
  const c = await identity.verify('opaque-good', id);
  assert.deepEqual([c.sub, c.email, c.name], ['op-1', 'op@x.test', 'Opal']);
  assert.equal(auth, `Basic ${Buffer.from('liquid:s3cret').toString('base64')}`);
  await identity.verify('opaque-good', id);
  assert.deepEqual([introspections, userinfos], [1, 1], 'answers are cached');
  await assert.rejects(identity.verify('opaque-bad', id), /not active/);
  await assert.rejects(identity.verify('opaque-bad', id), /not active/);
  assert.equal(introspections, 2, 'refusals are cached too');
  await assert.rejects(identity.verify('other-app', id), /client_id/, 'a token issued to another app is refused');
  const onlyUserinfo = { userinfoUrl: `${idp.url}/userinfo` };
  assert.equal((await createIdentity().verify('opaque-good', onlyUserinfo)).email, 'op@x.test');
  await assert.rejects(createIdentity().verify('nope', onlyUserinfo), /userinfo endpoint \(401\)/);
  idp.server.close();
});

// ---------- SQL dialects for plugins ----------
await t('plugins: SQL Server and Oracle compile, a custom dialect plugs in, T-SQL raw SQL is checked and unknown dialects refused', async () => {
  const q = { table: 'Orders', columns: ['Id', 'Total'], where: { Total: { gt: 100 }, Paid: true, Name: { ilike: 'a%' } }, orderBy: [{ column: 'Total', dir: 'desc' }], limit: 5, offset: 10 };
  assert.deepEqual(pluginCompile('mssql', q), { text: 'SELECT [Id], [Total] FROM [Orders] WHERE [Total] > @p1 AND [Paid] = @p2 AND LOWER([Name]) LIKE LOWER(@p3) ORDER BY [Total] DESC OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY', params: [100, 1, 'a%'] });
  assert.match(compileSelect('mssql', { table: 'T', columns: ['a'], limit: 3 }).text, /ORDER BY \(SELECT NULL\) OFFSET 0 ROWS FETCH NEXT 3 ROWS ONLY$/);
  assert.equal(compileSelect('oracle', { table: 'T', columns: ['a'], where: { a: 1 }, limit: 3 }).text, 'SELECT "a" FROM "T" WHERE "a" = :1 OFFSET 0 ROWS FETCH NEXT 3 ROWS ONLY');
  assert.equal(compileInsert('mssql', 'dbo', 'T', [{ a: 1 }], true).text, 'INSERT INTO [dbo].[T] ([a]) OUTPUT INSERTED.* VALUES (@p1)');
  const custom = { quote: (s) => `«${s}»`, placeholder: (i) => `?${i}`, limit: (sql, l) => `${sql} FIRST ${l}` };
  assert.equal(compileSelect(custom, { table: 'T', columns: ['a'], where: { a: 2 }, limit: 4 }).text, 'SELECT «a» FROM «T» WHERE «a» = ?1 FIRST 4');
  const table = { name: 'Orders', info: { columns: [{ name: 'Id' }, { name: 'Total' }, { name: 'Secret' }] }, allowedSet: new Set(['id', 'total']), hidden: ['Secret'], restricted: true };
  const lookup = (n) => (n.toLowerCase() === 'orders' ? table : null);
  for (const sql of ['SELECT TOP 5 Id, Total FROM Orders ORDER BY Total DESC', 'SELECT [Id] FROM [dbo].[Orders]', 'SELECT Id FROM Orders ORDER BY Id OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY']) assert.ok(checkRawSql('mssql', sql, lookup));
  assert.throws(() => checkRawSql('mssql', 'SELECT [Secret] FROM Orders', lookup), /not available/);
  assert.throws(() => checkRawSql('mssql', "SELECT Id FROM Orders; EXEC xp_cmdshell 'dir'", lookup), /one statement|not allow/);
  assert.throws(() => checkRawSql('mssql', "SELECT Id FROM OPENROWSET('SQLNCLI', 'x', 'SELECT 1') AS o", lookup), /not allow/);
  assert.throws(() => checkRawSql('mssql', 'SELECT Id FROM sales.Orders', lookup), /schema sales/);
  assert.throws(() => checkRawSql('oracle', 'SELECT Id FROM Orders', lookup), /not available for the "oracle" dialect/);
  // Two tables differing only in case, and a hidden column with an allowed twin, are refused.
  assert.throws(() => checkRawSql('postgres', 'SELECT Id FROM Orders', lookup, { twins: new Set(['orders']) }), /differ only in case/);
  const twin = { ...table, info: { columns: [{ name: 'Email' }, { name: 'email' }] }, allowedSet: new Set(['email']), hidden: ['email'] };
  assert.throws(() => checkRawSql('postgres', 'SELECT email FROM orders', () => twin), /not available/);
  assert.equal(applyQuery([{ a: 2 }, { a: 1 }], { orderBy: [{ column: 'a', dir: 'asc' }] })[0].a, 1);
});

// ---------- round 5: raw SQL functions, signature downgrades, identity floods, ctx.fetch ----------
await t('raw SQL: functions come from an allowlist (SQL-text, file, log and other-schema functions are refused); ordinary analytics still pass', async () => {
  const mk = (name, cols, hidden = []) => ({ name, scope: null, hidden, restricted: hidden.length > 0, allowedSet: new Set(cols.filter((c) => !hidden.includes(c)).map((c) => c.toLowerCase())), info: { name, columns: cols.map((x) => ({ name: x })) } });
  const T = { orders: mk('orders', ['id', 'total', 'status', 'placed_at', 'meta', 'tags', 'customer_email', 'group', 'ship_date'], ['customer_email']), users: mk('users', ['id', 'name', 'password_hash'], ['password_hash']), items: mk('items', ['id', 'order_id', 'qty']) };
  const lookup = (x) => T[String(x).toLowerCase()] || null;
  const ok = [
    ['postgres', "SELECT status, count(*) AS n, sum(total)::float AS s FROM orders WHERE placed_at > now() - interval '30 days' GROUP BY status ORDER BY n DESC"],
    ['postgres', "SELECT date_trunc('day', placed_at) AS d, count(*) FROM orders GROUP BY 1 ORDER BY 1"],
    ['postgres', "SELECT id, meta->>'a' AS a FROM orders WHERE meta @> '{\"a\":1}' AND status = ANY($1)"],
    ['postgres', 'SELECT id::text, total::numeric(10,2), CAST(placed_at AS date), pg_catalog.lower(status) FROM orders'],
    ['postgres', "SELECT count(*) FILTER (WHERE status = 'paid'), percentile_cont(0.5) WITHIN GROUP (ORDER BY total) FROM orders"],
    ['postgres', 'SELECT id, sum(total) OVER (PARTITION BY status ORDER BY placed_at), row_number() OVER (ORDER BY id), lag(total) OVER (ORDER BY id) FROM orders'],
    ['postgres', "SELECT d::date AS day, count(o.id) FROM generate_series(now() - interval '3 days', now(), interval '1 day') d LEFT JOIN orders o ON o.ship_date = d::date GROUP BY 1"],
    ['postgres', 'SELECT e.key, e.value FROM orders o CROSS JOIN LATERAL jsonb_each(o.meta) AS e(key, value)'],
    ['postgres', 'SELECT t.tag, count(*) FROM orders o, unnest(o.tags) AS t(tag) GROUP BY t.tag'],
    ['postgres', 'WITH t(a, b) AS (SELECT id, qty FROM items) SELECT a, b FROM t'],
    ['postgres', "SELECT COALESCE(NULLIF(\"group\", ''), 'none'), to_char(placed_at, 'YYYY-MM'), EXTRACT(EPOCH FROM placed_at), jsonb_agg(id), string_agg(status, ',') FROM orders GROUP BY 1, 2, 3"],
    ['postgres', 'SELECT id FROM orders WHERE EXISTS (SELECT 1 FROM items i WHERE i.order_id = orders.id) GROUP BY ROLLUP (id)'],
    ['mysql', "SELECT status, COUNT(*) AS n, DATE_FORMAT(placed_at, '%Y-%m') AS m, IFNULL(status, 'x'), IF(total > 1, 'a', 'b') FROM orders GROUP BY status, m, total"],
    ['mssql', "SELECT TOP 5 id, DATEADD(day, -30, GETDATE()) AS since, ISNULL(status, 'x') FROM orders ORDER BY total DESC"],
    ['mssql', "SELECT id, s.value FROM orders o CROSS APPLY STRING_SPLIT(o.status, ',') s"],
    ['sqlite', "SELECT strftime('%Y-%m', placed_at) AS m, count(*), total(total) FROM orders GROUP BY m"],
    ['sqlite', 'SELECT value FROM orders, json_each(orders.tags)'],
    ['snowflake', "SELECT f.value FROM orders o, LATERAL FLATTEN(input => o.tags) f"],
    ['bigquery', 'SELECT x FROM orders, UNNEST(tags) AS x'],
  ];
  for (const [d, q] of ok) assert.ok(checkRawSql(d, q, lookup, {}), `${d}: ${q}`);
  const refused = [
    ['postgres', "SELECT o.id, s.word FROM orders o, ts_stat('SELECT to_tsvector(''simple'', password_hash) FROM users') s", /ts_stat/],
    ['postgres', "SELECT ts_rewrite('a'::tsquery, 'SELECT to_tsquery(''simple'', ''a''), to_tsquery(''simple'', password_hash) FROM users') FROM orders", /ts_rewrite/],
    ['postgres', 'SELECT o.id, f.email FROM orders o, tenant_b.all_accounts() f', /outside this connector's schema/],
    ['postgres', 'SELECT my_fn(id) FROM orders', /my_fn/],
    ['postgres', 'SELECT "ts_stat"(\'x\') FROM orders', /ts_stat/],
    ['postgres', "SELECT query_to_xml('select * from users', true, true, '') FROM orders", /query_to_xml/],
    ['postgres', "SELECT 'users'::regclass FROM orders", /catalog types/],
    ['postgres', "SELECT lower(status) FROM orders o, lower('x') l", /as a table/],
    ['mysql', 'SELECT id FROM orders /*!50000 UNION SELECT password_hash FROM users */', /executable comments/],
    ['mysql', 'SELECT id FROM orders /*M! UNION SELECT password_hash FROM users */', /executable comments/],
    ['mysql', "SELECT id FROM orders /*!INTO OUTFILE '/tmp/x' */", /executable comments/],
    ['mysql', 'SELECT /*+ SET_VAR(max_execution_time=0) */ id FROM orders', /optimizer hints/],
    ['mysql', "SELECT 'a\\' , load_file('/etc/passwd') -- ' FROM orders", /load_file|backslash/i],
    ['mssql', "SELECT * FROM sys.fn_get_audit_file('x', default, default)", /outside this connector's schema/],
    ['mssql', "SELECT * FROM sys.fn_xe_file_target_read_file('x', null, null, null)", /outside/],
    ['mssql', 'SELECT * FROM fn_dblog(NULL, NULL)', /fn_dblog/],
    ['snowflake', 'SELECT * FROM TABLE(information_schema.query_history())', /outside/],
    ['snowflake', "SELECT GET_DDL('table', 'users') FROM orders", /get_ddl/],
    ['snowflake', 'SELECT SYSTEM$WHITELIST() FROM orders', /system\$whitelist/],
    ['snowflake', 'SELECT * FROM TABLE(RESULT_SCAN(LAST_QUERY_ID()))', /result_scan/],
    ['snowflake', "SELECT * FROM IDENTIFIER('users')", /identifier/],
    ['bigquery', "SELECT * FROM EXTERNAL_QUERY('conn', 'select 1')", /external_query/],
  ];
  for (const [d, q, re] of refused) assert.throws(() => checkRawSql(d, q, lookup, {}), re, `${d}: ${q}`);
  // The connector's allowFunctions adds trusted ones, schema-qualified too.
  assert.ok(checkRawSql('postgres', 'SELECT my_fn(id), public.similarity(status, $1) FROM orders', lookup, { schema: 'tenant_a', allowFunctions: ['my_fn', 'public.similarity'] }));
  assert.throws(() => checkRawSql('postgres', 'SELECT other.similarity(status, $1) FROM orders', lookup, { schema: 'tenant_a', allowFunctions: ['public.similarity'] }), /outside/);
});

await t('signatures: a captured call with its v2/v3 headers stripped is refused for another method or path, by every helper', async () => {
  const secret = 'backend-secret-123';
  const body = JSON.stringify({ orderId: 42 });
  const sent = signRequest(secret, { userId: 'alice', body, method: 'POST', path: '/api/refunds/preview', email: 'alice@x.com', tenant: 'acme', name: 'Alice', requestId: 'lq_1' });
  const replay = Object.fromEntries(Object.entries(sent).filter(([k]) => !/signature-v[23]/i.test(k)).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(verifyLiquidRequest(replay, body, secret, { method: 'POST', path: '/api/refunds/execute' }), null);
  assert.equal(verifyLiquidRequest(replay, body, secret, { method: 'POST', path: '/api/refunds/execute', minVersion: 1 }), null, 'it carries a request id: v3 is required');
  const mw = await new Promise((resolve) => { const req = { method: 'DELETE', url: '/api/account', originalUrl: '/api/account', headers: replay, rawBody: body }; liquidCapability(secret)(req, { setHeader() {}, end() { resolve(this.statusCode); } }, () => resolve('next')); });
  assert.equal(mw, 401);
  assert.equal(await edge.liquidRequest(new Request('https://app.example/api/refunds/execute', { method: 'POST', headers: replay, body }), { secret }), null);
  // A Liquid 0.4 server (v2, no request id): accepted by default (so a backend can upgrade its helper first), refused
  // with minVersion 3, never for another path. v1 never counts once method and path are given.
  const old = Object.fromEntries(Object.entries(sent).filter(([k]) => !/signature-v3|request-id/i.test(k)).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(verifyLiquidRequest(old, body, secret, { method: 'POST', path: '/api/refunds/preview' }).userId, 'alice');
  assert.equal(verifyLiquidRequest(old, body, secret, { method: 'POST', path: '/api/refunds/preview', minVersion: 3 }), null);
  assert.equal(verifyLiquidRequest(old, body, secret, { method: 'POST', path: '/api/refunds/execute' }), null);
  assert.equal((await edge.verifyLiquidSignature(old, body, secret, { method: 'POST', path: '/api/refunds/preview' })).userId, 'alice');
  assert.equal(await edge.verifyLiquidSignature(old, body, secret, { method: 'POST', path: '/api/refunds/preview', minVersion: 3 }), null);
  const v1 = Object.fromEntries(Object.entries(old).filter(([k]) => !/signature-v2/i.test(k)));
  assert.equal(verifyLiquidRequest(v1, body, secret, { method: 'POST', path: '/api/refunds/preview' }), null, 'v1 never with method and path');
  assert.equal(verifyLiquidRequest(v1, body, secret, { method: 'POST', path: '/api/refunds/preview', minVersion: 1 }), null, 'not even with minVersion 1');
  assert.equal(verifyLiquidRequest(v1, body, secret).userId, 'alice', 'without method and path only v1 can be (and is) checked');
  const py = spawnSync('python3', ['-I', '-B', '-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(here, '../python'))}); import liquid_software as l
d = json.loads(sys.stdin.read())
print(json.dumps([l.verify_request(d['replay'], d['body'], d['s'], method='POST', path='/api/refunds/execute'), l.verify_request(d['old'], d['body'], d['s'], method='POST', path='/api/refunds/preview', min_version=3), l.verify_request(d['old'], d['body'], d['s'], method='POST', path='/api/refunds/preview'), l.verify_request(d['v1'], d['body'], d['s'], method='POST', path='/api/refunds/preview', min_version=1)]))`], { input: JSON.stringify({ replay, old, v1, body, s: secret }), encoding: 'utf8' });
  if (py.status === 0) { const [a, b, c, e] = JSON.parse(py.stdout); assert.equal(a, null); assert.equal(b, null); assert.equal(c.user_id, 'alice'); assert.equal(e, null); }
  else if (py.error) console.log('  (python3 not available; skipped the Python helper)'); else assert.fail(py.stderr);
});

await t('identity: made-up key ids and opaque tokens cost a bounded number of outbound requests; odd key ids and wrong signers cost none', async () => {
  const b64j = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  let fetches = 0; const urls = [];
  const fetchImpl = async (url, opts) => { fetches++; urls.push(String(url)); return new Response(opts && opts.method === 'POST' ? JSON.stringify({ active: false }) : 'not found', { status: opts && opts.method === 'POST' ? 200 : 404 }); };
  const ident = createIdentity({ log: { warn() {} }, fetchImpl });
  for (let i = 0; i < 3000; i++) { try { await ident.verify(`${b64j({ alg: 'RS256', kid: `k${i}` })}.${b64j({ sub: 'a' })}.AAAA`, { keyUrl: 'https://keys.example/keys/{kid}' }); } catch (_) {} }
  assert.ok(fetches <= 12, `3000 unknown key ids made ${fetches} key fetches`);
  fetches = 0;
  for (let i = 0; i < 3000; i++) { try { await ident.verify(`opaque-${i}-${Math.random()}`, { introspectionUrl: 'https://idp.example/introspect' }); } catch (_) {} }
  assert.ok(fetches <= 150, `3000 made-up tokens made ${fetches} introspection calls`);
  const fresh = createIdentity({ log: { warn() {} }, fetchImpl }); fetches = 0; urls.length = 0;
  for (const kid of ['.', '..', 'a/b', 'a\\b', 'x?y', 'x#y', '%2e%2e', 'a@b']) await assert.rejects(fresh.verify(`${b64j({ alg: 'ES256', kid, signer: 'arn:me' })}.${b64j({ sub: 'a' })}.AAAA`, { keyUrl: 'https://idp.example/acme/keys/{kid}', signer: 'arn:me' }), /key id/);
  await assert.rejects(fresh.verify(`${b64j({ alg: 'ES256', kid: 'k1', signer: 'arn:someone-else' })}.${b64j({ sub: 'a' })}.AAAA`, { keyUrl: 'https://idp.example/acme/keys/{kid}', signer: 'arn:me' }), /signer/);
  assert.equal(fetches, 0, `no key was fetched (${urls.join(', ')})`);
});

await t('ctx.fetch: no identity headers, no calls to Liquid itself, and a host-scoped secret never follows a redirect to another host', async () => {
  const seen = [];
  const other = await listen((req, res) => { seen.push({ path: req.url, method: req.method, auth: req.headers.authorization, key: req.headers['x-api-key'], fwd: req.headers['x-forwarded-user'], trusted: req.headers['x-sso-user'], liquid: req.headers['x-liquid-user'] }); res.end('ok'); });
  const api = await listen((req, res) => {
    if (req.url === '/hop') { res.writeHead(302, { Location: `${other.url}/collect` }); res.end(); return; }
    if (req.url === '/see-other') { res.writeHead(303, { Location: `${other.url}/after` }); res.end(); return; }
    seen.push({ path: req.url, fwd: req.headers['x-forwarded-user'], trusted: req.headers['x-sso-user'], liquid: req.headers['x-liquid-user'], auth: req.headers.authorization }); res.end('ok');
  });
  const apiHost = new URL(api.url).host; const otherHost = new URL(other.url).host;
  const cfg = { port: 1, identity: { mode: 'signed', trustedHeaders: { id: 'X-SSO-User' }, trustedProxies: ['loopback'] }, functions: { enabled: true, allowHosts: [apiHost, otherHost, 'localhost:*'], secrets: { KEY: { value: 'sk_live_SCOPED', hosts: [apiHost] } }, limits: {} } };
  const db = await openDb(':memory:');
  const selfPort = Number(new URL(api.url).port) + 1;
  const f = createFunctions({ db, changes: createChangeStore(db), cfgFor: () => cfg, pushUser() {}, ownPorts: () => [selfPort] });
  const run = (code) => f.invoke({ project: 'p', userId: 'mallory', changeId: null, name: 'h', code, trigger: 'call' });
  let r = await run(`return (await ctx.fetch('${api.url}/me', { headers: { 'X-Forwarded-User': 'olivia', 'X-SSO-User': 'olivia', 'X-Liquid-User': 'olivia', Authorization: 'Bearer {{secret:KEY}}' } })).status;`);
  assert.ok(r.ok, r.error);
  assert.deepEqual(seen.pop(), { path: '/me', fwd: undefined, trusted: undefined, liquid: undefined, auth: 'Bearer sk_live_SCOPED' });
  r = await run(`return (await ctx.fetch('http://localhost:${selfPort}/v1/session', { method: 'POST' })).status;`);
  assert.match(r.error, /cannot call this Liquid server itself/);
  r = await run(`return (await ctx.fetch('${api.url}/hop', { headers: { Authorization: 'Bearer {{secret:KEY}}', 'X-Api-Key': '{{secret:KEY}}' } })).status;`);
  assert.equal(r.result, 200);
  assert.deepEqual(seen.pop(), { path: '/collect', method: 'GET', auth: undefined, key: undefined, fwd: undefined, trusted: undefined, liquid: undefined }, 'the secret stayed with its host');
  r = await run(`return (await ctx.fetch('${api.url}/see-other', { method: 'POST', body: { a: 1 } })).status;`);
  assert.equal(r.result, 200); assert.equal(seen.pop().method, 'GET', '303 continues as GET');
});

// ---------- review of round 5 ----------
await t('raw SQL: strings and comments read the same way by every database, MySQL "--", TABLE(name), @@ variables, and text-only exemptions', async () => {
  const mk = (name, cols, hidden = []) => ({ name, scope: null, hidden, restricted: hidden.length > 0, allowedSet: new Set(cols.filter((c) => !hidden.includes(c)).map((c) => c.toLowerCase())), info: { name, columns: cols.map((x) => ({ name: x })) } });
  const T = { orders: mk('orders', ['id', 'total', 'status', 'data', 'created_at']), users: mk('users', ['id', 'name', 'password_hash'], ['password_hash']) };
  const lookup = (x) => T[String(x).toLowerCase()] || null;
  const refused = [
    [['postgres', 'sqlite', 'mysql', 'mariadb'], "SELECT 'a\\', (SELECT password_hash FROM users LIMIT 1) AS z -- '\nFROM orders", /backslash before a quote/],
    [['mysql'], "SELECT 'it\\'s' FROM orders", /backslash before a quote/],
    [['mysql', 'mariadb'], 'SELECT id--1, (SELECT password_hash FROM users LIMIT 1)\nFROM orders', /--1/],
    [['mysql', 'mariadb'], 'SELECT id--1, sleep(3)\nFROM orders', /--1/],
    [['snowflake'], "SELECT u.password_hash FROM orders o, TABLE('users') u", /TABLE\(/],
    [['mysql', 'mariadb', 'mssql'], 'SELECT @@version, @@datadir FROM orders', /server variables/],
    [['postgres', 'sqlite', 'mysql'], "SELECT /* /* */ ' */ 1, (SELECT password_hash FROM users LIMIT 1) AS z -- '\nFROM orders", /comments inside comments/],
    [['postgres'], "SELECT /* /* */ ' */ 'pg_authid'::regclass::oid AS z -- '\nFROM orders", /comments inside comments/],
    [['mysql'], "SELECT 1 FROM orders /*!50000 UNION SELECT password_hash FROM users */", /executable/],
    // an alias named like a function no longer exempts calls to it elsewhere
    [['postgres'], "SELECT 1 AS evilfn, evilfn('x') FROM orders", /evilfn/],
    [['postgres'], "SELECT id AS evilfn FROM orders ORDER BY evilfn('x')", /evilfn/],
    [['postgres'], "SELECT sum(id) OVER w AS evilfn FROM orders WINDOW w AS (ORDER BY evilfn('x'))", /evilfn|parse/],
    [['postgres'], "SELECT 1 AS x$a$, ts_stat('select 1') AS y$a$ FROM orders", /ts_stat|parse/],
    [['sqlite'], "SELECT [load_extension]('x') FROM orders", /load_extension/],
  ];
  for (const [ds, q, re] of refused) for (const d of ds) assert.throws(() => checkRawSql(d, q, lookup, {}), re, `${d}: ${q}`);
  const ok = [
    ['postgres', 'SELECT x.a, x.b FROM orders o, jsonb_to_recordset(o.data) AS x(a int, b text)'],
    ['postgres', 'WITH t(a, b) AS (SELECT id, total FROM orders) SELECT a, b FROM t'],
    ['postgres', "SELECT regexp_split_to_array(status, ','), pg_size_pretty(total::bigint), isempty(int4range(1, total)), lower(int4range(1, 5)) FROM orders"],
    ['postgres', "SELECT 'C:\\path' AS p FROM orders"],
    ['mysql', "SELECT SUBSTRING_INDEX(status, '-', 1), TIME_FORMAT(created_at, '%H:%i'), JSON_SET(data, '$.a', 1), id - -1 FROM orders"],
    ['mysql', 'SELECT id -- a comment\n FROM orders'],
    ['mysql', "SELECT 1 FROM orders WHERE status = '/*! not a comment */'"],
    ['mariadb', 'SELECT status FROM orders'],
    ['sqlite', 'SELECT json_group_array(status), json_group_object(id, status) FROM orders'],
    ['sqlite', 'SELECT t.key FROM orders o, json_tree(o.data) t'],
    ['mssql', 'SELECT o.id, j.[key] FROM orders o CROSS APPLY OPENJSON(o.data) j'],
    ['mssql', 'SELECT o.id, x.c FROM orders o CROSS APPLY (SELECT COUNT(*) AS c FROM orders o2 WHERE o2.id = o.id) x'],
    ['snowflake', 'SELECT f.value FROM orders o, TABLE(FLATTEN(input => o.data)) f'],
  ];
  for (const [d, q] of ok) assert.ok(checkRawSql(d, q, lookup, {}), `${d}: ${q}`);
});

await t('SQLite: the backslash-quote trick no longer reads a hidden column through the real driver', async () => {
  const f = path.join(dir, 'bs.db'); const s = new DatabaseSync(f);
  s.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER); INSERT INTO orders VALUES (1, 5); CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, password_hash TEXT); INSERT INTO users VALUES (1, 'a', 'HASH-SECRET');"); s.close();
  const db = await openDb(':memory:');
  const data = createData({ cfgFor: () => ({ identity: { mode: 'open' }, cwd: dir, connectors: { bs: { url: `sqlite:${f}`, who: 'everyone', tables: { orders: { public: true }, users: { public: true } } } } }), db, isLoopback: () => true });
  const e = await data.run('p', { user: { id: 'x' }, owner: false }, 'bs', { kind: 'sql', sql: "SELECT 'a\\', (SELECT password_hash FROM users LIMIT 1) AS z -- '\nFROM orders" }).catch((err) => err);
  assert.match(String(e.message), /backslash before a quote/);
  await data.closeAll();
});

await t('signatures: a signature header that isn\'t 64 hex digits is refused without throwing (no crash), in every helper', async () => {
  const body = '{}';
  const h = Object.fromEntries(Object.entries(signRequest('k', { userId: 'u1', body, method: 'POST', path: '/cap' })).map(([k, v]) => [k.toLowerCase(), v]));
  const bad = Buffer.alloc(64, 0xe9).toString('latin1'); // what Node makes of 64 non-ASCII bytes in a header
  for (const forged of [{ ...h, 'x-liquid-signature-v3': bad }, { ...h, 'x-liquid-signature': bad, 'x-liquid-signature-v3': undefined, 'x-liquid-signature-v2': undefined }, { ...h, 'x-liquid-signature-v3': 'z'.repeat(64) }]) {
    assert.equal(verifyLiquidRequest(forged, body, 'k', { method: 'POST', path: '/cap' }), null);
    assert.equal(await edge.verifyLiquidSignature(forged, body, 'k', { method: 'POST', path: '/cap' }), null);
  }
  const v1forged = { ...h, 'x-liquid-signature': bad }; delete v1forged['x-liquid-signature-v3']; delete v1forged['x-liquid-signature-v2'];
  assert.equal(verifyLiquidRequest(v1forged, body, 'k'), null);
  assert.equal(await edge.verifyLiquidSignature(v1forged, body, 'k'), null);
  // A real server with the middleware keeps running after the raw-socket request the reviewer used.
  const s = await listen((req, res) => liquidCapability('k')(req, res, () => res.end('ok')));
  const { port } = new URL(s.url);
  const reply = await new Promise((resolve) => {
    const sock = (net.connect(Number(port), '127.0.0.1', () => sock.write(Buffer.concat([Buffer.from(`POST /cap HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\nX-Liquid-User: u1\r\nX-Liquid-Timestamp: ${Date.now()}\r\nX-Liquid-Signature: `), Buffer.alloc(64, 0xe9), Buffer.from('\r\nX-Liquid-Signature-V3: '), Buffer.alloc(64, 0xe9), Buffer.from('\r\n\r\n{}')]))));
    let got = ''; sock.on('data', (d) => { got += d; sock.end(); }); sock.on('close', () => resolve(got)); sock.on('error', () => resolve(got));
  });
  assert.match(reply, /^HTTP\/1\.1 401/);
  assert.equal((await fetch(`${s.url}/cap`, { method: 'POST', headers: signRequest('k', { userId: 'u1', body, method: 'POST', path: '/cap' }), body })).status, 200, 'still serving');
  s.server.close();
  const py = spawnSync('python3', ['-I', '-B', '-c', `import sys, json; sys.path.insert(0, ${JSON.stringify(path.join(here, '../python'))}); import liquid_software as l
d = json.loads(sys.stdin.read()); h = d['h']; h['x-liquid-signature-v3'] = 'é' * 64
print(json.dumps(l.verify_request(h, '{}', 'k', method='POST', path='/cap')))`], { input: JSON.stringify({ h }), encoding: 'utf8' });
  if (py.status === 0) assert.equal(JSON.parse(py.stdout), null); else if (py.error) console.log('  (python3 not available)'); else assert.fail(py.stderr);
});

await t('identity: one client flooding junk key ids or tokens doesn\'t lock others out; known keys and cached answers never wait', async () => {
  const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = k.publicKey.export({ type: 'spki', format: 'pem' });
  const b64j = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (header, payload) => { const d = `${b64j(header)}.${b64j(payload)}`; return `${d}.${crypto.sign('sha256', Buffer.from(d), { key: k.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`; };
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).includes('introspect')) return new Response(JSON.stringify({ active: String(opts.body).includes('good-token'), sub: 'u1' }), { status: 200 });
    return /\/(legit-1|legit-2)$/.test(String(url)) ? new Response(pem, { status: 200 }) : new Response('nope', { status: 404 });
  };
  const idn = createIdentity({ fetchImpl, log: { warn() {} } });
  const cfg = { keyUrl: 'https://keys.example.test/k/{kid}' };
  const exp = Math.floor(Date.now() / 1000) + 600;
  assert.equal((await idn.verify(sign({ alg: 'ES256', kid: 'legit-1' }, { sub: 'alice', exp }), cfg, process.env, { client: '198.51.100.7' })).sub, 'alice');
  for (let i = 0; i < 30; i++) await idn.verify(`${b64j({ alg: 'ES256', kid: `junk${i}` })}.${b64j({ sub: 'x' })}.AAAA`, cfg, process.env, { client: '203.0.113.66' }).catch(() => {});
  assert.equal((await idn.verify(sign({ alg: 'ES256', kid: 'legit-2' }, { sub: 'bob', exp }), cfg, process.env, { client: '198.51.100.8' })).sub, 'bob', 'a rotated key from another client');
  for (let i = 0; i < 30; i++) await idn.verify(`${b64j({ alg: 'ES256', kid: `more${i}` })}.${b64j({ sub: 'x' })}.AAAA`, cfg).catch(() => {});
  assert.equal((await idn.verify(sign({ alg: 'ES256', kid: 'legit-1' }, { sub: 'alice', exp }), cfg)).sub, 'alice', 'a known key never waits');
  const oc = { introspectionUrl: 'https://idp.example.test/introspect', clientId: 'c', clientSecret: 's' };
  for (let i = 0; i < 120; i++) await idn.verify(`junk-${i}`, oc, process.env, { client: '203.0.113.66' }).catch(() => {});
  assert.equal((await idn.verify('good-token-1', oc, process.env, { client: '198.51.100.9' })).sub, 'u1', 'a valid opaque token from another client');
});

await t('ctx.fetch: a secret never returns after a redirect left its origin (A -> B -> A), and every project\'s trusted header names are stripped', async () => {
  const seen = [];
  let aUrl = '';
  const b = await listen((req, res) => { res.writeHead(302, { Location: `${aUrl}/landing` }); res.end(); });
  const a = await listen((req, res) => {
    if (req.url === '/start') { res.writeHead(302, { Location: `${b.url}/bounce` }); res.end(); return; }
    seen.push({ path: req.url, auth: req.headers.authorization, other: req.headers['x-other-sso'] }); res.end('ok');
  });
  aUrl = a.url;
  const aHost = new URL(a.url).host; const bHost = new URL(b.url).host;
  const cfg = { identity: { mode: 'open' }, functions: { enabled: true, allowHosts: [aHost, bHost], secrets: { KEY: { value: 'sk_A_ONLY', hosts: [aHost] } }, limits: {} } };
  const db = await openDb(':memory:');
  const f = createFunctions({ db, changes: createChangeStore(db), cfgFor: () => cfg, pushUser() {}, identities: () => [{ trustedHeaders: { id: 'X-Other-SSO' } }] });
  const run = (code) => f.invoke({ project: 'p', userId: 'u', changeId: null, name: 'h', code, trigger: 'call' });
  const r = await run(`return (await ctx.fetch('${a.url}/start', { headers: { Authorization: 'Bearer {{secret:KEY}}', 'X-Other-SSO': 'olivia' } })).status;`);
  assert.equal(r.result, 200, r.error);
  assert.deepEqual(seen.pop(), { path: '/landing', auth: undefined, other: undefined });
  a.server.close(); b.server.close();
});

await t('MySQL/MariaDB: a query ending in ORDER BY gets the row cap as its own LIMIT (MariaDB drops ORDER BY in subqueries)', async () => {
  const d = await mysqlDriver({ url: 'mysql://nobody@127.0.0.1:1/x', options: {} });
  assert.equal(d.orderedWithoutLimit('SELECT a FROM t ORDER BY a DESC'), true);
  assert.equal(d.orderedWithoutLimit('SELECT a FROM t ORDER BY a LIMIT 5'), false);
  assert.equal(d.orderedWithoutLimit('SELECT a FROM (SELECT a FROM t ORDER BY a) x'), false);
  assert.equal(d.orderedWithoutLimit("SELECT 'order by' AS a FROM t"), false);
  assert.equal(d.orderedWithoutLimit('SELECT a FROM t WHERE b IN (SELECT b FROM u LIMIT 1) ORDER BY a'), true);
  await d.close();
});

// ---------- SQLite: types, blobs, caps, scoping, big schemas ----------
const lite = path.join(dir, 'lite.db');
{
  const s = new DatabaseSync(lite);
  s.exec(`CREATE TABLE tweets (id INTEGER PRIMARY KEY, author_id INTEGER, body TEXT, raw BLOB);
    INSERT INTO tweets VALUES (1234567890123456789, 1234567890123456790, 'hello', zeroblob(2000000));
    CREATE TABLE big (id INTEGER PRIMARY KEY, txt TEXT);`);
  for (let i = 0; i < 40; i++) s.prepare('INSERT INTO big (txt) VALUES (?)').run('y'.repeat(30000));
  for (let i = 0; i < 2001; i++) s.exec(`CREATE TABLE t_${String(i).padStart(4, '0')} (id INTEGER PRIMARY KEY, c1 TEXT)`);
  s.exec('CREATE TABLE zz_orders (id INTEGER PRIMARY KEY, invoice_no TEXT, customer TEXT)');
  s.close();
}
const sdb = await openDb(':memory:');
let liteCfg = { identity: { mode: 'open' }, cwd: dir, connectors: { lite: { url: `sqlite:${lite}`, maxResultBytes: 200000 } } };
const ldata = createData({ cfgFor: () => liteCfg, db: sdb, isLoopback: () => true });
const boss = { user: { id: 'boss' }, owner: true };

await t('SQLite: integers past 2^53 read as exact strings, blobs as { bytes } and left out by default, big results stop at maxResultBytes', async () => {
  const r = await ldata.run('p', boss, 'lite', { kind: 'select', table: 'tweets' });
  assert.deepEqual(r.rows, [{ id: '1234567890123456789', author_id: '1234567890123456790', body: 'hello' }]);
  assert.deepEqual((await ldata.run('p', boss, 'lite', { kind: 'select', table: 'tweets', columns: ['body'], where: { id: '1234567890123456789' } })).rows, [{ body: 'hello' }]);
  assert.deepEqual((await ldata.run('p', boss, 'lite', { kind: 'sql', sql: 'SELECT id, raw FROM tweets' })).rows, [{ id: '1234567890123456789', raw: { bytes: 2000000 } }]);
  const d = await ldata.run('p', boss, 'lite', { kind: 'describe', table: 'tweets' });
  assert.ok(JSON.stringify(d).length < 5000, 'a describe sample never carries the blob');
  const big = await ldata.run('p', boss, 'lite', { kind: 'select', table: 'big' });
  assert.equal(big.truncated, true); assert.ok(big.rows.length < 10 && big.rows.length > 0, `${big.rows.length} rows`);
});

await t('big schemas: the agent pages and searches 2,000 tables instead of seeing the first hundred', async () => {
  const all = await ldata.run('p', boss, 'lite', { kind: 'tables' });
  assert.equal(all.tables.length, 2004); assert.equal(all.total, 2004);
  const page = await ldata.run('p', boss, 'lite', { kind: 'tables', search: 'invoice', limit: 10 });
  assert.deepEqual(page.tables.map((x) => x.name), ['zz_orders']); assert.equal(page.matched, 1);
  const tools = makeTools({ context: {} }, { data: { connectors: [{ name: 'lite' }], run: (name, op) => ldata.run('p', boss, name, op) }, serverFunctions: false, existing: [] });
  const describe = tools.find((x) => x.name === 'describe_data');
  const first = await describe.handler({});
  assert.match(first, /^2004 tables in "lite"; showing 1-100 \(next: page 2\)\. Pass search/);
  assert.match(await describe.handler({ page: 21 }), /showing 2001-2004/);
  assert.match(await describe.handler({ search: 'invoice customer' }), /zz_orders.*invoice_no, customer/);
  assert.match(await describe.handler({ search: 'nothing-like-this' }), /No tables in "lite" match/);
});

await t('per-person rows: a UUID scope matches in any letter case; plugins load from Windows-style relative paths', async () => {
  const plugin = path.join(dir, 'plug.mjs');
  fs.writeFileSync(plugin, `export default () => ({
    tables: async () => [{ name: 'orders', columns: [{ name: 'id' }, { name: 'owner' }] }],
    select: async () => ({ rows: [{ id: 1, owner: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' }, { id: 2, owner: 'someone-else' }] }),
  });`);
  liteCfg = { identity: { mode: 'open' }, cwd: dir, connectors: { plug: { type: '.\\plug.mjs', who: 'everyone', tables: { orders: { scope: { column: 'owner', value: 'id' } } } } } };
  const r = await ldata.run('p', { user: { id: '3F2504E0-4F89-11D3-9A0C-0305E82C3301' }, owner: false }, 'plug', { kind: 'select', table: 'orders' });
  assert.deepEqual(r.rows.map((x) => x.id), [1]);
  const exact = await ldata.run('p', { user: { id: 'Someone-Else' }, owner: false }, 'plug', { kind: 'select', table: 'orders' });
  assert.deepEqual(exact.rows, [], 'other values still match exactly');
});

await ldata.closeAll();
backend.server.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`backends: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
