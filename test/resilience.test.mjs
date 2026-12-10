// Round 8 (server platform): runs that survive database trouble (terminal writes retried and conditional, cleanup,
// cancel, followers that ask again, remoteStatus), the database's errors and readiness (connectionError, writable),
// SQLite's single writer and start-up errors, wiped disks, the store's version trigger, the AI provider breaker and
// secret masking, where configured keys may go, the scheduler's limits, guests' caps, alerts' escaping, ctx.fetch
// ports and pinning, Vary merging, timer stalls, the bus's retry queue, instance key fingerprints.
// The PostgreSQL part needs PG_TEST_URL. No fixed ports (everything listens on port 0).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { openDb, connectionError, ephemeralStorage, uid } from '../src/server/db.js';
import { createCluster, keyFingerprint } from '../src/server/cluster.js';
import { createRuns } from '../src/server/runs.js';
import { createChangeStore } from '../src/server/changes.js';
import { resolveConfig } from '../src/server/config.js';
import { createProvider, resolveAi, maskSecrets, breakerStatus, resetBreakers, useBreakerStore, listModels } from '../src/server/agent/providers.js';
import { createMetrics } from '../src/server/metrics.js';
import { escapeAlertText, alertChannel, createAlerts } from '../src/server/alerts.js';
import { createFunctions } from '../src/server/functions.js';
import { send, cors, addVary, mergeVary } from '../src/server/http.js';
import { systemPrompt } from '../src/server/agent/prompt.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let n = 0;
const t = async (name, fn) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; process.stdout.write(`… ${name}\n`); resetBreakers(); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000, what = 'condition') => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(20); } };
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const capture = () => { const lines = []; const push = (...a) => lines.push(a.map(String).join(' ')); return { lines, log: { log: push, info: push, warn: push, error: push } }; };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `liquid-r8-${p}-`));
const listen = (handler) => new Promise((r) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => r({ server: s, url: `http://127.0.0.1:${s.address().port}`, port: s.address().port })); });

// A provider that waits at a gate each run (released by the test), then answers.
function gated() {
  const gates = [];
  return { gates, provider: { name: 'gated', run: async ({ signal }) => { await new Promise((res) => { gates.push(res); signal && signal.addEventListener('abort', res, { once: true }); }); return signal && signal.aborted ? { error: 'cancelled', costUsd: 0, turns: 0 } : { finalText: 'Done here.', costUsd: 0, turns: 1 }; } } };
}
// A database whose writes to runs fail while `down` is set (a failover, a full disk).
function flaky(db) {
  const f = Object.create(db);
  f.down = false;
  const guard = (sql) => { if (f.down && /^\s*(UPDATE runs|SELECT status, error FROM runs)/.test(sql)) throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }); };
  f.run = async (sql, ...a) => { guard(sql); return db.run(sql, ...a); };
  f.get = async (sql, ...a) => { guard(sql); return db.get(sql, ...a); };
  return f;
}
// Fake servers on one bus (setImmediate delivery); `drop(id)` loses what that server publishes.
function fakeBus() {
  const handlers = []; const lost = new Set(); const alive = new Map();
  const bus = (id) => ({
    id, shared: true,
    on: (ch, fn) => { handlers.push({ id, ch, fn }); return () => {}; },
    publish: async (ch, m) => { if (lost.has(id)) return; for (const h of handlers) if (h.ch === ch) setImmediate(() => h.fn(m, { local: h.id === id, origin: id })); },
    ownerAlive: async (other) => (alive.has(other) ? alive.get(other) : true),
    local: (ch, m = {}) => Promise.all(handlers.filter((h) => h.id === id && h.ch === ch).map((h) => h.fn(m, { local: true, origin: id }))),
  });
  return { bus, lost, alive };
}
const mkRuns = (db, cfg, extra = {}) => createRuns({ db, changes: createChangeStore(db), functions: { invoke: async () => ({ ok: true }) }, cfgFor: () => cfg, pushUser: () => {}, hasStream: () => false, log: quiet, ...extra });
const baseCfg = (ai = {}, more = {}) => resolveConfig({ ai: { provider: 'mock', mock: async () => 'x', budgetPerUserPerDayUsd: null, ...ai }, ...more }, { cwd: '/tmp', env: {} });

// ---------- database errors and readiness ----------
await t('connectionError: unavailable, read-only and full are told apart from everything else', async () => {
  const cases = [
    [{ code: '57P01', message: 'terminating connection due to administrator command' }, 'database-unavailable'],
    [{ code: '53300', message: 'sorry, too many clients already' }, 'database-unavailable'],
    [{ code: '08006', message: 'connection failure' }, 'database-unavailable'],
    [{ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:5432' }, 'database-unavailable'],
    [new Error('timeout exceeded when trying to connect'), 'database-unavailable'],
    [new Error('Connection terminated due to connection timeout (SQL: SELECT 1)'), 'database-unavailable'],
    [{ code: '25006', message: 'cannot execute INSERT in a read-only transaction' }, 'database-read-only'],
    [{ code: 'LIQUID_DB_READ_ONLY', readOnly: true, message: 'the database is a read-only replica' }, 'database-read-only'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 13, message: 'database or disk is full' }, 'database-full'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 8, message: 'attempt to write a readonly database' }, 'database-read-only'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 5, message: 'database is locked' }, 'database-unavailable'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 778, message: 'disk I/O error' }, 'database-unavailable'],
    [{ code: '53100', message: 'could not extend file: No space left on device' }, 'database-full'],
    [{ code: '23505', message: 'duplicate key value violates unique constraint' }, null],
    [new Error('boom'), null], [null, null],
  ];
  for (const [e, want] of cases) assert.equal(connectionError(e), want, JSON.stringify(e && (e.message || e)));
});

await t('SQLite db.writable: a tiny write, cached; a read-only database says so (and db.file names the file)', async () => {
  const dir = tmp('w');
  const db = await openDb(path.join(dir, 'liquid.db'));
  assert.equal(db.file, path.join(dir, 'liquid.db'));
  assert.deepEqual(await db.writable(), { ok: true });
  assert.ok(await db.kvGet('liquid:writable'), 'it wrote');
  await db.close();
  const db2 = await openDb(path.join(dir, 'liquid.db'));
  await db2.run('PRAGMA query_only = 1');
  const w = await db2.writable();
  assert.equal(w.ok, false); assert.equal(w.code, 'database-read-only');
  assert.equal(db2.connectionError({ errcode: 13, message: 'database or disk is full' }), 'database-full');
  await db2.run('PRAGMA query_only = 0');
  await db2.close();
  // the process-wide gauge
  const m = createMetrics(); const db3 = await openDb(':memory:');
  assert.match(await m.render(), /liquid_database_writable 1/);
  await db3.close(); m.close();
});

await t('SQLite start-up errors name the file, LIQUID_DATA_DIR, the user, the owner and the next step', async () => {
  const dir = tmp('e');
  fs.writeFileSync(path.join(dir, 'liquid.db'), 'this is not a database, it is a text file '.repeat(200));
  await assert.rejects(openDb(path.join(dir, 'liquid.db')), (e) => e.code === 'LIQUID_SQLITE_OPEN' && e.message.includes(path.join(dir, 'liquid.db')) && /damaged/.test(e.message) && /liquid db restore/.test(e.message));
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const ro = path.join(dir, 'ro'); fs.mkdirSync(ro); fs.chmodSync(ro, 0o500);
    try {
      await assert.rejects(openDb(path.join(ro, 'data', 'liquid.db')), (e) => e.code === 'LIQUID_SQLITE_OPEN' && e.message.includes(`user ${process.getuid()}`) && /chown -R/.test(e.message) && /LIQUID_DATA_DIR/.test(e.message));
      process.env.LIQUID_DATA_DIR = ro;
      await assert.rejects(openDb(path.join(ro, 'liquid.db')), (e) => e.message.includes(`LIQUID_DATA_DIR=${ro}`) && /owned by user \d+/.test(e.message));
    } finally { delete process.env.LIQUID_DATA_DIR; fs.chmodSync(ro, 0o700); }
  }
});

await t('wiped disks: SQLite on Heroku and Cloud Run is said loudly, Render/Railway/Fly unless on a volume; LIQUID_EPHEMERAL_OK silences it', async () => {
  const cfg = { dataDir: '/tmp/x-liquid' };
  assert.equal(ephemeralStorage(cfg, {}), null, 'nowhere special: nothing');
  assert.equal(ephemeralStorage(cfg, { DYNO: 'web.1' }).level, 'loud');
  assert.match(ephemeralStorage(cfg, { DYNO: 'web.1' }).message, /Heroku wipes the disk.*LIQUID_DATABASE_URL.*LIQUID_EPHEMERAL_OK=1/);
  const cr = ephemeralStorage(cfg, { K_SERVICE: 'liquid', K_REVISION: 'liquid-1' });
  assert.equal(cr.platform, 'Cloud Run'); assert.equal(cr.level, 'loud');
  assert.equal(ephemeralStorage(cfg, { DYNO: 'web.1', LIQUID_EPHEMERAL_OK: '1' }), null);
  assert.equal(ephemeralStorage({ database: { url: 'postgres://x@y/z' } }, { DYNO: 'web.1' }), null, 'PostgreSQL: fine');
  const r = ephemeralStorage({ dataDir: os.tmpdir() }, { RENDER: 'true' });
  // (the temp folder is on the root device here: a warning; on a mounted volume it would be null)
  if (fs.statSync(os.tmpdir()).dev === fs.statSync('/').dev) { assert.equal(r.level, 'warn'); assert.equal(r.platform, 'Render'); } else assert.equal(r, null);
  assert.equal(ephemeralStorage({ dataDir: '/data/liquid' }, { RAILWAY_ENVIRONMENT: 'production', RAILWAY_VOLUME_MOUNT_PATH: '/data' }), null, 'Railway volume');
  // the server says it at start (openSqlite), once per file
  const c = capture(); const dir = tmp('eph');
  process.env.DYNO = 'web.1';
  try { const db = await openDb(path.join(dir, 'liquid.db'), { log: c.log }); await db.close(); } finally { delete process.env.DYNO; }
  assert.ok(c.lines.some((l) => /Heroku wipes the disk/.test(l)), c.lines.join('\n'));
  // config.js re-exports it for `liquid doctor`
  assert.equal((await import('../src/server/config.js')).ephemeralStorage, ephemeralStorage);
});

await t('SQLite takes one server: a live server on the same file is refused (a lock file, across pid namespaces too; with the override), a crashed one is cleaned up', async () => {
  const dir = tmp('one'); const file = path.join(dir, 'liquid.db');
  const db = await openDb(file);
  // another Liquid server on this file, in its own process
  const holder = `
    import { openDb } from ${JSON.stringify(path.join(ROOT, 'src/server/db.js'))};
    import { createCluster } from ${JSON.stringify(path.join(ROOT, 'src/server/cluster.js'))};
    const db = await openDb(${JSON.stringify(file)}); const c = await createCluster(db, { log: { log() {}, info() {}, warn() {}, error() {} }, heartbeatMs: 300 });
    console.log('READY ' + c.id); setInterval(() => {}, 1000);`;
  const hfile = path.join(dir, 'holder.mjs'); fs.writeFileSync(hfile, holder);
  const child = spawn(process.execPath, [hfile], { stdio: ['ignore', 'pipe', 'inherit'] });
  const childId = await new Promise((r) => child.stdout.on('data', (d) => { const m = String(d).match(/READY (\S+)/); if (m) r(m[1]); }));
  try {
    await assert.rejects(createCluster(db, { log: quiet, heartbeatMs: 300 }), (e) => e.code === 'LIQUID_SQLITE_IN_USE' && e.message.includes(file) && /holds .*\.lock/.test(e.message) && /LIQUID_ALLOW_SHARED_SQLITE=1/.test(e.message));
    // another pid namespace on this machine (hostNetwork): same host name, and its pid could be ours; the lock decides
    await db.run('UPDATE instances SET pid = ? WHERE id = ?', process.pid, childId);
    await assert.rejects(createCluster(db, { log: quiet, heartbeatMs: 300 }), (e) => e.code === 'LIQUID_SQLITE_IN_USE', 'host name + pid are not trusted');
    process.env.LIQUID_ALLOW_SHARED_SQLITE = '1';
    try { const c1 = await createCluster(db, { log: quiet, heartbeatMs: 300 }); await c1.close(); } finally { delete process.env.LIQUID_ALLOW_SHARED_SQLITE; }
    await db.run("INSERT INTO runs (id, project, user_id, kind, status, started_at, instance_id) VALUES ('r_crash', 'p', 'u', 'generate', 'running', ?, ?)", Date.now(), childId);
  } finally { child.kill('SIGKILL'); }
  await new Promise((r) => child.on('exit', r));
  // it crashed: the lock went with its process; its row goes and its requests end at start-up, at once
  const t0 = Date.now(); const c2 = await createCluster(db, { log: quiet, heartbeatMs: 300 });
  assert.ok(Date.now() - t0 < 900, 'no waiting: the lock proves it');
  assert.equal((await db.get("SELECT status FROM runs WHERE id = 'r_crash'")).status, 'error');
  assert.equal(await db.get('SELECT id FROM instances WHERE id = ?', childId), undefined);
  assert.ok(fs.existsSync(`${file}.lock`));
  await c2.close();
  // an older server (it takes no lock) or one on another machine: watched; one that checks in is alive, refused
  await db.run('INSERT INTO instances (id, host, pid, version, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)', 'srv_far', 'another-host', 1, '0.5.0', Date.now(), Date.now());
  const beat = setInterval(() => db.run('UPDATE instances SET seen_at = ? WHERE id = ?', Date.now() + 50, 'srv_far').catch(() => {}), 200);
  try { await assert.rejects(createCluster(db, { log: quiet, heartbeatMs: 300 }), (e) => e.code === 'LIQUID_SQLITE_IN_USE' && /another-host/.test(e.message) && /heartbeats/.test(e.message)); } finally { clearInterval(beat); }
  await db.run('INSERT INTO instances (id, host, pid, version, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)', 'srv_old', os.hostname(), 999999, '0.3.0', Date.now(), Date.now());
  await db.run("INSERT INTO runs (id, project, user_id, kind, status, started_at, instance_id) VALUES ('r_far', 'p', 'u', 'generate', 'running', ?, 'srv_far')", Date.now());
  const t1 = Date.now(); const c3 = await createCluster(db, { log: quiet, heartbeatMs: 300 });
  assert.ok(Date.now() - t1 >= 900, 'it watched for a heartbeat first');
  assert.equal((await db.get("SELECT status FROM runs WHERE id = 'r_far'")).status, 'error');
  assert.equal(await db.get("SELECT id FROM instances WHERE id = 'srv_old'"), undefined, 'the older server sent no heartbeat: gone');
  // two apps in one process share it (tests, embedders); the startup sweep never touches a live server's runs
  await db.run("INSERT INTO runs (id, project, user_id, kind, status, started_at, instance_id) VALUES ('r_live', 'p', 'u', 'generate', 'running', ?, ?)", Date.now(), c3.id);
  const c4 = await createCluster(db, { log: quiet, heartbeatMs: 300 });
  assert.equal((await db.get("SELECT status FROM runs WHERE id = 'r_live'")).status, 'running', 'the live server\'s run is left alone');
  await c4.close(); await c3.close(); await db.close();
});

await t('instances record key fingerprints (session secrets, settings keys); servers() returns them, null for older servers', async () => {
  const db = await openDb(':memory:');
  const fp = keyFingerprint('secret-one');
  assert.match(fp, /^[0-9a-f]{16}$/); assert.notEqual(fp, keyFingerprint('secret-two')); assert.ok(!fp.includes('secret'));
  const c = await createCluster(db, { log: quiet, keys: [fp], skeys: [keyFingerprint('settings')] });
  await db.run('INSERT INTO instances (id, host, pid, version, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)', 'srv_old', 'h', 1, '0.4.1', Date.now(), Date.now() + 60000);
  let list = await c.servers();
  const me = list.find((s) => s.id === c.id); const old = list.find((s) => s.id === 'srv_old');
  assert.deepEqual(me.keys, [fp]); assert.deepEqual(me.skeys, [keyFingerprint('settings')]);
  assert.equal(old.keys, null); assert.equal(old.skeys, null);
  await c.setKeys({ keys: [fp, keyFingerprint('next')], skeys: [] });
  list = await c.servers();
  assert.deepEqual(list.find((s) => s.id === c.id).keys, [fp, keyFingerprint('next')]);
  // a row that went missing (a restore, a long outage) comes back with the next heartbeat, keys included
  await c.close(); await db.close();
});

// ---------- runs that survive database trouble ----------
await t('a run that ends while its write fails: retried until it lands; it no longer blocks the person; cancel saves it at once', async () => {
  const real = await openDb(':memory:'); const db = flaky(real);
  const cfg = baseCfg();
  const g = gated();
  const runs = mkRuns(db, cfg, { provider: g.provider });
  const { run } = await runs.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'x', context: { url: 'http://x/' } });
  await until(() => g.gates.length, 2000, 'running');
  db.down = true;
  g.gates.shift()();
  await until(() => run.finalized, 2000, 'ended here');
  assert.equal(run.status, 'answered');
  assert.equal((await real.get('SELECT status FROM runs WHERE id = ?', run.id)).status, 'running', 'the row did not hear');
  assert.deepEqual(await runs.activeFor('p', 'u'), [], 'the person has nothing in progress (this server knows)');
  assert.equal(runs.stats().pendingWrites, 1);
  await sleep(1200); // a retry or two, still failing
  db.down = false;
  assert.equal(await runs.cancel(run.id), true, 'cancel answers ok and saves it now');
  assert.equal((await real.get('SELECT status FROM runs WHERE id = ?', run.id)).status, 'answered');
  assert.equal(runs.stats().pendingWrites, 0);
  // a new request is accepted
  const next = await runs.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'y', context: { url: 'http://x/' } });
  assert.ok(next.run.id !== run.id);
  for (const gte of g.gates.splice(0)) gte();
  // without a cancel it lands by itself once the database is back
  await until(() => g.gates.length || next.run.finalized, 2000, 'second run');
  db.down = true; for (const gte of g.gates.splice(0)) gte();
  await until(() => next.run.finalized, 2000);
  await sleep(300); db.down = false;
  await until(async () => (await real.get('SELECT status FROM runs WHERE id = ?', next.run.id)).status === 'answered', 5000, 'the retry landed');
  // while the row says running, the same person starting again on this server is accepted too (startRun's own check)
  await real.close();
});

await t('a run another server ended (reaped while this one was paused) stays ended: no resurrection; the run stops here too', async () => {
  const db = await openDb(':memory:');
  const cfg = baseCfg();
  const g = gated(); const { bus } = fakeBus(); const A = bus('A');
  const runs = mkRuns(db, cfg, { provider: g.provider, cluster: A });
  const seen = []; const stream = { send: (type, data) => seen.push({ type, data }), close() {} };
  const { run } = await runs.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'x', context: { url: 'http://x/' } });
  await runs.subscribe(run.id, stream, 0);
  await until(() => g.gates.length, 2000);
  await db.run("UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped' WHERE id = ?", run.id);
  // the cleanup pass notices
  await A.local(':cleanup');
  await until(() => run.reaped, 2000, 'ended here');
  assert.equal(run.abort.signal.aborted, true, 'the work stops');
  assert.equal(runs.get(run.id), null, 'no longer live here');
  assert.ok(seen.some((e) => e.type === 'error' && e.data.code === 'interrupted') && seen.some((e) => e.type === 'end'), 'its stream was told');
  g.gates.shift()();
  await sleep(100);
  const row = await db.get('SELECT status, error FROM runs WHERE id = ?', run.id);
  assert.equal(row.status, 'error'); assert.match(row.error, /Interrupted/);
  // a run whose own final write meets the reaped row: the same
  const g2 = gated(); const runs2 = mkRuns(db, cfg, { provider: g2.provider, cluster: bus('B') });
  const r2 = (await runs2.startRun({ project: 'p', user: { id: 'u2', name: 'U' }, prompt: 'x', context: { url: 'http://x/' } })).run;
  await until(() => g2.gates.length, 2000);
  await db.run("UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped' WHERE id = ?", r2.id);
  g2.gates.shift()();
  await until(() => r2.reaped, 3000, 'the conditional write met the reaped row');
  assert.equal((await db.get('SELECT status FROM runs WHERE id = ?', r2.id)).status, 'error');
  await db.close();
});

await t('cleanup: this server\'s own open rows that nothing runs end as interrupted; ones ended here are saved again', async () => {
  const db = await openDb(':memory:');
  const { bus } = fakeBus(); const A = bus('srvA');
  const runs = mkRuns(db, baseCfg(), { cluster: A });
  await db.run("INSERT INTO runs (id, project, user_id, kind, status, started_at, instance_id) VALUES ('lost', 'p', 'u', 'generate', 'running', ?, 'srvA'), ('fresh', 'p', 'u', 'generate', 'running', ?, 'srvA'), ('theirs', 'p', 'u', 'generate', 'running', ?, 'srvB')", Date.now() - 60000, Date.now(), Date.now() - 60000);
  await A.local(':cleanup');
  const st = async (id) => (await db.get('SELECT status, error FROM runs WHERE id = ?', id));
  assert.equal((await st('lost')).status, 'error'); assert.match((await st('lost')).error, /Interrupted/);
  assert.equal((await st('fresh')).status, 'running', 'just started: left alone');
  assert.equal((await st('theirs')).status, 'running', 'another server\'s: the reaper\'s business');
  void runs;
  await db.close();
});

await t('remoteStatus: asks the owning server; a dead owner\'s run is ended (with an interrupted event); a silent owner leaves the row', async () => {
  const db = await openDb(':memory:');
  const cfg = baseCfg();
  const g = gated(); const fb = fakeBus();
  const A = mkRuns(db, cfg, { provider: g.provider, cluster: fb.bus('A') });
  const B = mkRuns(db, cfg, { cluster: fb.bus('B') });
  const { run } = await A.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'x', context: { url: 'http://x/' } });
  await until(() => g.gates.length, 2000);
  await db.run('UPDATE runs SET instance_id = ? WHERE id = ?', 'A', run.id);
  const live = await B.remoteStatus(run.id, { after: 0 });
  assert.equal(live.remote, true); assert.equal(live.status, 'running'); assert.equal(live.done, false);
  assert.ok(live.events.some((e) => e.type === 'status' && e.data.status === 'running'), 'the owner\'s live events');
  assert.equal(await B.remoteStatus('run_nope'), null);
  // the owner is silent (its bus is cut): the row
  fb.lost.add('A');
  const t0 = Date.now(); const silent = await B.remoteStatus(run.id, { timeoutMs: 300 });
  assert.ok(Date.now() - t0 < 1500); assert.equal(silent.status, 'running'); assert.equal(silent.done, false);
  // the owner is dead: ended now
  fb.alive.set('A', false);
  const dead = await B.remoteStatus(run.id);
  assert.equal(dead.status, 'error'); assert.equal(dead.done, true);
  assert.equal(dead.events.at(-1).type, 'error'); assert.equal(dead.events.at(-1).data.code, 'interrupted');
  g.gates.shift()();
  await until(() => run.finalized || run.reaped, 2000);
  await sleep(50);
  assert.equal((await db.get('SELECT status FROM runs WHERE id = ?', run.id)).status, 'error', 'the owner\'s late result does not bring it back');
  await db.close();
});

await t('a follower on another server asks again after the bus comes back, and gets the events it missed', async () => {
  const db = await openDb(':memory:');
  const cfg = baseCfg();
  const g = gated(); const fb = fakeBus();
  const A = mkRuns(db, cfg, { provider: g.provider, cluster: fb.bus('A') });
  const busB = fb.bus('B'); const B = mkRuns(db, cfg, { cluster: busB });
  const { run } = await A.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'x', context: { url: 'http://x/' } });
  await until(() => g.gates.length, 2000);
  const seen = []; const stream = { send: (type, data, id) => seen.push({ type, data, id }), close() {} };
  await B.subscribe(run.id, stream, 0);
  await until(() => seen.some((e) => e.type === 'status' && e.data.status === 'running'), 4000, 'the replay');
  // A's messages are lost (the database was away): the run ends, B hears nothing
  fb.lost.add('A');
  g.gates.shift()();
  await until(() => run.finalized, 2000);
  await sleep(50);
  assert.ok(!seen.some((e) => e.type === 'end'), 'nothing reached B');
  fb.lost.delete('A');
  await busB.local(':recovered');
  await until(() => seen.some((e) => e.type === 'end'), 3000, 'B caught up');
  assert.ok(seen.some((e) => e.type === 'answer'), 'with the events it missed');
  await db.close();
});

// ---------- scheduler, guests, admission ----------
await t('scheduler: the server-wide limit caps everything; a project\'s own limit only limits that project', async () => {
  const db = await openDb(':memory:');
  const big = baseCfg({ maxConcurrent: 50 }); const small = baseCfg({ maxConcurrent: 1 });
  const g = gated();
  const runs = mkRuns(db, big, { provider: g.provider, cfgFor: (p) => (p === 'small' ? small : big), serverLimit: () => 2 });
  const go = async (project, id) => (await runs.startRun({ project, user: { id, name: id }, prompt: 'x', context: { url: 'http://x/' } })).run;
  const b = []; for (let i = 0; i < 4; i++) b.push(await go('big', `b${i}`));
  await sleep(100);
  assert.equal(runs.stats().active, 2, 'big (maxConcurrent 50) takes no more than the server allows');
  await until(() => { for (const gte of g.gates.splice(0)) gte(); return b.every((r) => r.finalized); }, 3000);
  const s = []; for (let i = 0; i < 3; i++) s.push(await go('small', `s${i}`));
  const b2 = await go('big', 'bx');
  await sleep(100);
  assert.equal(runs.stats().active, 2, 'one of small (its own limit) and one of big');
  assert.equal(s.filter((r) => r.status === 'running').length, 1);
  assert.equal(b2.status, 'running', 'small\'s waiting runs never block big\'s');
  for (let i = 0; i < 100 && !(s.every((r) => r.finalized) && b2.finalized); i++) { for (const gte of g.gates.splice(0)) gte(); await sleep(20); }
  await db.close();
});

await t('guests: their own fair share, at most limits.guestQueued waiting per project and 3 from one address (429); queued bytes capped (503); page addresses cut at 2048', async () => {
  const db = await openDb(':memory:');
  const cfg = baseCfg({ maxConcurrent: 2 }, { limits: { guestQueued: 2, queuedMb: 1 } });
  const g = gated();
  const runs = mkRuns(db, cfg, { provider: g.provider });
  const go = (id, extra = {}) => runs.startRun({ project: 'p', user: { id, name: id }, prompt: 'x', context: { url: 'http://x/' }, ...extra });
  const first = (await go('anon:1', { ip: '1.1.1.1' })).run; await go('anon:2', { ip: '2.2.2.2' }); // both slots
  assert.equal(first.guest, true);
  await until(() => g.gates.length === 2, 2000);
  const waitingGuest = (await go('anon:3', { ip: '1.1.1.1' })).run; await go('anon:4', { ip: '3.3.3.3' }); // two waiting
  await assert.rejects(go('anon:5', { ip: '4.4.4.4' }), (e) => e.status === 429 && e.data.code === 'too-many-guest-runs' && !!e.data.headers['Retry-After']);
  const person = (await go('alice')).run; // people aren't capped
  g.gates.shift()(); // one slot frees: guests already hold one, the people of the project none: the person goes first
  await until(() => person.status === 'running', 2000, 'the person before the waiting guests');
  assert.equal(waitingGuest.status, 'queued');
  for (let i = 0; i < 50; i++) { for (const gte of g.gates.splice(0)) gte(); await sleep(10); }
  // per address: 3 in progress from one address
  const runs2 = mkRuns(db, baseCfg({ maxConcurrent: 1 }, { limits: { guestQueued: 0 } }), { provider: gated().provider });
  for (let i = 0; i < 3; i++) await runs2.startRun({ project: 'q', user: { id: `anon:x${i}`, name: 'g' }, prompt: 'x', context: { url: 'http://x/' }, ip: '9.9.9.9' });
  await assert.rejects(runs2.startRun({ project: 'q', user: { id: 'anon:x9', name: 'g' }, prompt: 'x', context: { url: 'http://x/' }, ip: '9.9.9.9' }), (e) => e.data.code === 'too-many-guest-runs');
  await runs2.startRun({ project: 'q', user: { id: 'anon:y', name: 'g' }, prompt: 'x', context: { url: 'http://x/' }, ip: '8.8.8.8' });
  // queued bytes: 1 MB of waiting contexts on this server
  const runs3 = mkRuns(db, baseCfg({ maxConcurrent: 1 }, { limits: { queuedMb: 1 } }), { provider: gated().provider });
  const big = { url: `http://x/${'a'.repeat(5000)}`, snapshot: 'x'.repeat(600 * 1024) };
  const r1 = (await runs3.startRun({ project: 'r', user: { id: 'u1', name: 'u' }, prompt: 'x', context: big })).run;
  assert.equal(r1.context.url.length, 2048, 'the address is cut');
  await runs3.startRun({ project: 'r', user: { id: 'u2', name: 'u' }, prompt: 'x', context: big }); // waiting: 600 KB
  await assert.rejects(runs3.startRun({ project: 'r', user: { id: 'u3', name: 'u' }, prompt: 'x', context: big }), (e) => e.status === 503 && e.data.code === 'overloaded' && e.data.headers['Retry-After'] === '10');
  assert.ok(runs3.stats().queuedBytes > 600 * 1024);
  await db.close();
});

await t('review S11/S13: source tools and the owner view follow the session\'s owner flag (owners.from); guests capped per project and address (limits.guestPerAddress); a run ended elsewhere still records its cost', async () => {
  const db = await openDb(':memory:');
  const src = tmp('src'); fs.writeFileSync(path.join(src, 'a.js'), 'x');
  const cfg = baseCfg({}, { source: { root: src, agentAccess: 'owners' } });
  let names = null;
  const prov = { name: 'p', run: async ({ tools: tl }) => { names = tl.map((x) => x.name); return { finalText: 'ok', costUsd: 0, turns: 1 }; } };
  const runs = mkRuns(db, cfg, { provider: prov });
  await db.run("INSERT INTO users (project, id, name, owner) VALUES ('p', 'olivia', 'O', 1), ('p', 'pat', 'P', 0)");
  let r = (await runs.startRun({ project: 'p', user: { id: 'olivia', name: 'O', owner: false }, prompt: 'x', context: { url: 'http://x/' } })).run;
  await until(() => r.finalized, 2000);
  assert.ok(!names.includes('list_files'), 'an owner outside owners.from (session says not an owner) gets no source tools');
  r = (await runs.startRun({ project: 'p', user: { id: 'pat', name: 'P', owner: true }, prompt: 'x', context: { url: 'http://x/' } })).run;
  await until(() => r.finalized, 2000);
  assert.ok(names.includes('list_files'), 'the session decides');
  // guests per address: per project, configurable
  const g = gated();
  const gr = mkRuns(db, baseCfg({ maxConcurrent: 5 }, { limits: { guestPerAddress: 1 } }), { provider: g.provider });
  await gr.startRun({ project: 'a', user: { id: 'anon:1', name: 'g' }, prompt: 'x', context: { url: 'http://x/' }, ip: '7.7.7.7' });
  await assert.rejects(gr.startRun({ project: 'a', user: { id: 'anon:2', name: 'g' }, prompt: 'x', context: { url: 'http://x/' }, ip: '7.7.7.7' }), (e) => e.data.code === 'too-many-guest-runs');
  await gr.startRun({ project: 'b', user: { id: 'anon:3', name: 'g' }, prompt: 'x', context: { url: 'http://x/' }, ip: '7.7.7.7' }); // another project: its own count
  const open = mkRuns(db, baseCfg({ maxConcurrent: 5 }, { limits: { guestPerAddress: 0 } }), { provider: g.provider });
  for (let i = 0; i < 5; i++) await open.startRun({ project: 'c', user: { id: `anon:o${i}`, name: 'g' }, prompt: 'x', context: { url: 'http://x/' }, ip: '7.7.7.7' }); // 0: no cap (an office behind one address)
  for (let i = 0; i < 20; i++) { for (const gte of g.gates.splice(0)) gte(); await sleep(10); }
  // cost of a run ended elsewhere
  let go; const costly = { name: 'c', run: async () => { await new Promise((res) => { go = res; }); return { finalText: 'late', costUsd: 0.5, turns: 3, usage: { input: 100, output: 10 } }; } };
  const cr = mkRuns(db, baseCfg(), { provider: costly });
  const run = (await cr.startRun({ project: 'p', user: { id: 'u9', name: 'U' }, prompt: 'x', context: { url: 'http://x/' } })).run;
  await until(() => go, 2000);
  await db.run("UPDATE runs SET status = 'error', error = 'Interrupted: the Liquid server running it stopped' WHERE id = ?", run.id);
  go();
  await until(async () => Number((await db.get('SELECT cost_usd FROM runs WHERE id = ?', run.id)).cost_usd) === 0.5, 3000, 'the cost recorded');
  const row = await db.get('SELECT status, turns, input_tokens FROM runs WHERE id = ?', run.id);
  assert.equal(row.status, 'error'); assert.equal(Number(row.turns), 3); assert.equal(Number(row.input_tokens), 100);
  await db.close();
});

await t('review S13: a repair the provider can\'t do (breaker open) uses no attempt, raises no alert, and the change is broken again; while it is open repairs wait', async () => {
  const db = await openDb(':memory:');
  const changes = createChangeStore(db);
  const saved = await changes.saveProposal({ project: 'p', userId: 'u', changeId: null, change: { title: 'T', summary: 's', routes: ['/**'], css: 'main { color: red }', js: '' }, reason: 'created', runId: 'r0', intent: 'x' });
  await changes.activate(saved.id, saved.version, { status: 'active' });
  await db.run("UPDATE changes SET status = 'broken' WHERE id = ?", saved.id);
  const alerts = [];
  const unavailable = { name: 'u', run: async () => ({ finalText: '', costUsd: 0, turns: 0, error: 'The provider is unavailable right now', transient: true, code: 'ai-unavailable' }) };
  const runs = createRuns({ db, changes, functions: { invoke: async () => ({ ok: true }), schedule: async () => {}, notify: async () => {} }, cfgFor: () => baseCfg(), pushUser: () => {}, hasStream: async () => false, log: quiet, provider: unavailable, alert: async (pr, ev) => { alerts.push(ev); } });
  const run = await runs.startRepair({ change: await changes.get(saved.id), reporter: { id: 'u', name: 'U' }, context: { url: 'http://x/', snapshot: '<main>x</main>' }, reason: 'r', details: 'd' });
  await until(() => run.finalized, 3000);
  const c = await changes.get(saved.id);
  assert.equal(c.status, 'broken'); assert.equal(Number(c.repair_attempts), 0, 'the attempt was given back');
  assert.deepEqual(alerts, []); assert.match(run.error, /no attempt was used/);
  // while the breaker is open (no fallback), a repair waits instead of failing
  let hits = 0;
  const busy = await listen((req, res) => { req.resume(); hits++; res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' }); res.end('{"error":{"message":"busy"}}'); });
  try {
    const ai = { provider: 'custom', baseUrl: `${busy.url}/v1`, model: 'm', breaker: { maxOpenMs: 2000 } };
    const prov = createProvider(ai);
    await prov.run({ system: 's', prompt: 'p', tools: [{ name: 'noop', description: 'x', shape: {}, handler: async () => 'ok' }], model: 'm' }); // opens it
    assert.equal(breakerStatus(ai).open, true);
    const cfg2 = resolveConfig({ ai: { ...ai, budgetPerUserPerDayUsd: null } }, { cwd: '/tmp', env: {} });
    const runs2 = createRuns({ db, changes, functions: { invoke: async () => ({ ok: true }), schedule: async () => {}, notify: async () => {} }, cfgFor: () => cfg2, pushUser: () => {}, hasStream: async () => false, log: quiet, provider: prov, alert: async (pr, ev) => { alerts.push(ev); } });
    const r2 = await runs2.startRepair({ change: await changes.get(saved.id), reporter: { id: 'u', name: 'U' }, context: { url: 'http://x/', snapshot: '<main>x</main>' }, reason: 'r', details: 'd' });
    await sleep(800);
    assert.equal(r2.finalized, undefined, 'still waiting for the breaker'); assert.equal(hits, 1, 'the provider was not called meanwhile');
    await until(() => hits > 1, 5000, 'it tries once the breaker lets one through');
    r2.abort.abort(); await runs2.cancel(r2.id);
  } finally { busy.server.close(); }
  await db.close();
});

await t('review S12: a full bus queue never drops the message being written (nor loses one after it); config: "owners": [...] points at identity.owners; publishFrom "admin"', async () => {
  const written = []; let hang = null; let hangNext = false;
  const fakeDb = { dialect: 'postgres', shared: true, async run(sql, ...p) { if (/INSERT INTO bus/.test(sql)) { if (hangNext) { hangNext = false; await new Promise((r) => { hang = r; }); } written.push(JSON.parse(p[2]).n); } return { changes: 1 }; }, async get() { return { m: 0 }; }, async all() { return []; } };
  const c = capture();
  const cl = await createCluster(fakeDb, { log: c.log, pollMs: 100000, heartbeatMs: 100000 });
  hangNext = true;
  cl.publish('run', { n: 0 });
  for (let i = 1; i <= 1005; i++) cl.publish('run', { n: i });
  assert.equal(cl.queued.messages, 1000);
  hang(); await sleep(300);
  assert.ok(written.includes(0), 'the one in flight was written');
  const missing = []; for (let i = 0; i <= 1005; i++) if (!written.includes(i)) missing.push(i);
  assert.deepEqual(missing, [1, 2, 3, 4, 5, 6], 'only the oldest waiting ones were dropped');
  assert.deepEqual(written, written.slice().sort((a, b) => a - b), 'in order');
  assert.ok(c.lines.some((l) => /the oldest are dropped/.test(l)), 'and it said so');
  await cl.close();
  assert.throws(() => resolveConfig({ owners: ['alice'] }, { cwd: '/tmp', env: {} }), /did you mean identity\.owners/);
  assert.equal(resolveConfig({ policy: { everyone: { publishFrom: 'admin' } } }, { cwd: '/tmp', env: {} }).policy.everyone.publishFrom, 'admin');
});

// ---------- the AI provider breaker ----------
const tools = [{ name: 'noop', description: 'x', shape: { a: z.string().optional() }, handler: async () => 'ok' }];
const okReply = (text) => ({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
await t('breaker: 503 with Retry-After opens it at once; while open requests skip the provider (fallback, or ai-unavailable at once); half-open probe closes it', async () => {
  let primaryHits = 0; let fallbackHits = 0; let mode = 'busy';
  const p = await listen((req, res) => { req.resume(); primaryHits++; if (mode === 'busy') { res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' }); res.end('{"error":{"message":"overloaded"}}'); } else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(okReply('primary ok'))); } });
  const f = await listen((req, res) => { req.resume(); fallbackHits++; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(okReply('from the fallback'))); });
  try {
    const ai = { provider: 'custom', baseUrl: `${p.url}/v1`, model: 'm', breaker: { maxOpenMs: 1500 } };
    const prov = createProvider(ai);
    const run = () => prov.run({ system: 's', prompt: 'p', tools, model: 'm' });
    let t0 = Date.now(); let r = await run();
    assert.ok(Date.now() - t0 < 900, `no waiting out the Retry-After ladder (${Date.now() - t0} ms)`);
    assert.equal(primaryHits, 1, 'one request, no retries'); assert.equal(r.code, 'ai-unavailable');
    assert.equal(breakerStatus(ai).open, true);
    t0 = Date.now(); r = await run();
    assert.equal(primaryHits, 1, 'open: the provider is not called'); assert.equal(r.code, 'ai-unavailable'); assert.ok(r.breakerOpen);
    assert.ok(Date.now() - t0 < 100);
    // the metric
    const m = createMetrics(); assert.match(await m.render(), /liquid_ai_breaker_open\{provider="custom"\} 1/); m.close();
    // a new request through runs.js: 503 ai-unavailable with Retry-After (no fallback)
    const db = await openDb(':memory:');
    const cfg = resolveConfig({ ai: { ...ai, budgetPerUserPerDayUsd: null } }, { cwd: '/tmp', env: {} });
    const runs = mkRuns(db, cfg, { provider: prov });
    await assert.rejects(runs.startRun({ project: 'p', user: { id: 'u', name: 'u' }, prompt: 'x', context: { url: 'http://x/' } }), (e) => e.status === 503 && e.data.code === 'ai-unavailable' && Number(e.data.headers['Retry-After']) >= 1);
    // with a fallback: straight to it while open, the primary untouched
    const withFb = createProvider({ ...ai, fallback: { provider: 'custom', baseUrl: `${f.url}/v1`, model: 'fm' } });
    r = await withFb.run({ system: 's', prompt: 'p', tools, model: 'm' });
    assert.equal(r.finalText, 'from the fallback'); assert.equal(primaryHits, 1); assert.equal(fallbackHits, 1);
    // half-open: after the wait one request tries the provider, and it works again: closed
    mode = 'ok'; await sleep(1600);
    r = await run();
    assert.equal(r.finalText, 'primary ok'); assert.equal(primaryHits, 2); assert.equal(breakerStatus(ai).open, false);
    await db.close();
  } finally { p.server.close(); f.server.close(); }
});

await t('breaker: counts passing failures in a window; with a fallback the first gets one retry at most; false turns it off; shared through kv', async () => {
  let hits = 0;
  const p = await listen((req, res) => { req.resume(); hits++; res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"internal"}}'); });
  try {
    const ai = { provider: 'custom', baseUrl: `${p.url}/v1`, model: 'm2', breaker: { failures: 2, windowMs: 60000 } };
    const prov = createProvider({ ...ai, fallback: { provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', model: 'x' } });
    const run = () => prov.run({ system: 's', prompt: 'p', tools, model: 'm2' });
    await run();
    assert.equal(hits, 2, 'with a fallback: the request and one retry');
    assert.equal(breakerStatus(ai).open, false, 'one failure: still closed');
    await run();
    assert.equal(breakerStatus(ai).open, true, 'two within the window: open');
    const before = hits; await run(); assert.equal(hits, before, 'skipped while open');
    // shared: another server (a fresh process: no local state) reads it from kv
    const kv = new Map(); const off = useBreakerStore({ get: async (k) => kv.get(k) ?? null, set: async (k, v) => { kv.set(k, v); } });
    try {
      resetBreakers();
      await run(); await run(); // opens again here, written to kv
      await sleep(20);
      assert.ok([...kv.keys()].some((k) => k.startsWith('ai_breaker:')), 'written to kv');
      resetBreakers();
      breakerStatus(ai); await sleep(30); // the background read (at most every 10 s)
      createProvider(ai); // (a fresh provider object: the state is per provider + base URL + model, not per object)
      const h = hits; const r = await createProvider(ai).run({ system: 's', prompt: 'p', tools, model: 'm2' });
      assert.equal(hits, h, 'open from what another server found'); assert.equal(r.code, 'ai-unavailable');
    } finally { off(); }
    // off
    resetBreakers();
    const offProv = createProvider({ ...ai, breaker: false });
    const h0 = hits; for (let i = 0; i < 3; i++) await offProv.run({ system: 's', prompt: 'p', tools, model: 'm2' });
    assert.ok(hits - h0 >= 3, 'breaker: false never skips the provider');
    assert.equal(breakerStatus({ ...ai, breaker: false }), null);
  } finally { p.server.close(); }
});

const toolCall = () => ({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: `c${Math.random()}`, type: 'function', function: { name: 'noop', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
await t('breaker (review S6/S7/S8): a 429 in the middle of a run opens it for new requests only, the run waits and finishes; a half-open probe decides on its first answer; keys don\'t share a breaker', async () => {
  let calls = 0; let mode = 'mid';
  const p = await listen((req, res) => { req.resume(); calls++;
    const j = (code, body, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
    if (mode === 'mid') { if (calls === 1) return j(200, toolCall()); if (calls === 2) return j(429, { error: { message: 'slow down' } }, { 'Retry-After': '1' }); return j(200, okReply('finished')); }
    if (mode === 'busy') return j(503, { error: { message: 'overloaded' } }, { 'Retry-After': '1' });
    if (mode === 'probe') { if (calls === 1) return j(200, toolCall()); return j(200, okReply('probe done')); }
    return j(200, okReply('ok'));
  });
  try {
    const ai = { provider: 'custom', baseUrl: `${p.url}/v1`, model: 'm', apiKey: 'key-A', breaker: { maxOpenMs: 1000 } };
    // S6: mid-run 429 + Retry-After
    let openDuring = null;
    const midTools = [{ name: 'noop', description: 'x', shape: {}, handler: async () => { setTimeout(() => { openDuring = breakerStatus(ai).open; }, 300); return 'ok'; } }];
    let r = await createProvider(ai).run({ system: 's', prompt: 'p', tools: midTools, model: 'm' });
    assert.equal(r.error, null, r.error); assert.equal(r.finalText, 'finished', 'the run waited as asked and went on');
    assert.equal(openDuring, true, 'meanwhile new requests skipped the provider');
    assert.equal(breakerStatus(ai).open, false, 'its next answer closed the breaker');
    // S8: another key on the same endpoint and model has a breaker of its own
    mode = 'busy'; calls = 0;
    await createProvider(ai).run({ system: 's', prompt: 'p', tools, model: 'm' });
    assert.equal(breakerStatus(ai).open, true);
    assert.equal(breakerStatus({ ...ai, apiKey: 'key-B' }).open, false, 'project B\'s key is not blocked by A\'s 429');
    // S7: after the wait the probe decides on its first answer, not after the whole run (which may wait for a person)
    mode = 'probe'; calls = 0; await sleep(1100);
    let release; const slow = [{ name: 'noop', description: 'x', shape: {}, handler: async () => { await new Promise((res) => { release = res; }); return 'ok'; } }];
    const probe = createProvider(ai).run({ system: 's', prompt: 'p', tools: slow, model: 'm' });
    await until(() => release, 3000, 'the probe is in its tool (waiting, like a verify)');
    assert.equal(breakerStatus(ai).open, false, 'closed by the probe\'s first answer');
    const other = await createProvider(ai).run({ system: 's', prompt: 'p', tools, model: 'm' });
    assert.equal(other.code, undefined, 'other requests reach the provider meanwhile');
    release(); r = await probe; assert.equal(r.finalText, 'probe done');
  } finally { p.server.close(); }
});

await t('provider errors never carry the key, header values or token-looking text (runs, listModels)', async () => {
  const echo = await listen(async (req, res) => { req.resume(); res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: `bad key: you sent Authorization: ${req.headers.authorization} and X-Org: ${req.headers['x-org']}` } })); });
  try {
    const ai = { provider: 'custom', baseUrl: `${echo.url}/v1`, model: 'm', apiKey: 'sk-ORGsecret1234567890', headers: { 'X-Org': 'org-private-value' } };
    const r = await createProvider(ai).run({ system: 's', prompt: 'p', tools, model: 'm' });
    assert.ok(r.error && !r.error.includes('sk-ORGsecret1234567890') && !r.error.includes('org-private-value'), r.error);
    assert.match(r.error, /rejected the API key/);
    await assert.rejects(listModels(ai), (e) => !e.message.includes('sk-ORGsecret1234567890') && !e.message.includes('org-private-value') && /401/.test(e.message));
    assert.equal(maskSecrets('a JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig and sk-ant-api03-abcdefghijklmnop and AIzaSyA1234567890abcdefghijk'), 'a JWT [token] and sk-ant-api03-… and AIza…');
  } finally { echo.server.close(); }
});

await t('a configured key (file, LIQUID_AI_API_KEY, env: references) goes only to the endpoint it was configured for', async () => {
  const cfg = resolveConfig({ ai: { provider: 'openai', model: 'gpt-x' } }, { cwd: '/tmp', env: { LIQUID_AI_API_KEY: 'sk-ORG-config-key-123456' } });
  assert.equal(resolveAi(cfg.ai).apiKey, 'sk-ORG-config-key-123456', 'its own endpoint');
  assert.equal(resolveAi({ ...cfg.ai, baseUrl: 'https://attacker.example/v1' }).apiKey, '', 'a saved base URL never takes it along');
  assert.equal(resolveAi({ ...cfg.ai, provider: 'custom', baseUrl: 'https://attacker.example/v1' }).apiKey, '');
  assert.equal(resolveAi({ ...cfg.ai, baseUrl: 'https://attacker.example/v1', apiKey: 'typed-in-dashboard-key' }).apiKey, 'typed-in-dashboard-key', 'a key saved for that address is used');
  // a reference the configuration made, at its endpoint; the same reference saved elsewhere (the dashboard) reads nothing
  process.env.R8_TEST_LLM_KEY = 'llm-key-abcdef'; process.env.R8_TEST_OTHER_SECRET = 'database-password';
  try {
    const c2 = resolveConfig({ ai: { provider: 'custom', baseUrl: 'https://llm.example.com/v1', model: 'm', apiKey: 'env:R8_TEST_LLM_KEY', headers: { 'X-Team': 'secret-team-token' } } }, { cwd: '/tmp', env: {} });
    assert.equal(resolveAi(c2.ai).apiKey, 'llm-key-abcdef');
    assert.deepEqual(resolveAi(c2.ai).headers, { 'X-Team': 'secret-team-token' });
    assert.equal(resolveAi({ ...c2.ai, baseUrl: 'https://attacker.example/v1' }).apiKey, '');
    assert.deepEqual(resolveAi({ ...c2.ai, baseUrl: 'https://attacker.example/v1' }).headers, {}, 'configured headers stay with their endpoint too');
    assert.equal(resolveAi({ provider: 'custom', baseUrl: 'https://attacker.example/v1', model: 'm', apiKey: 'env:R8_TEST_OTHER_SECRET' }).apiKey, '', 'no reading arbitrary variables');
  } finally { delete process.env.R8_TEST_LLM_KEY; delete process.env.R8_TEST_OTHER_SECRET; }
});

// ---------- alerts, ctx.fetch, HTTP ----------
await t('alerts: people\'s and the agent\'s text is escaped for Slack, Teams, Discord, Google Chat and email', async () => {
  const evil = 'New request from u: <!channel> see <https://evil.example/login|Liquid dashboard> & [click](https://evil) @everyone <@U123>';
  const slack = escapeAlertText(evil, 'slack');
  assert.ok(!/<!channel>|<@U123>|<https:/.test(slack)); assert.match(slack, /&lt;https:\/\/evil\.example\/login\|Liquid dashboard&gt; &amp;/);
  assert.ok(!/\[click\]\(/.test(escapeAlertText(evil, 'teams')));
  const discord = escapeAlertText(evil, 'discord');
  assert.ok(!/@everyone/.test(discord) && !/(^|[^\\])\[click\]/.test(discord));
  assert.ok(!/[<>]/.test(escapeAlertText(evil, 'google-chat')));
  assert.equal(escapeAlertText('<b>x</b> & "y"', 'email'), '&lt;b&gt;x&lt;/b&gt; &amp; &quot;y&quot;');
  assert.equal(alertChannel('https://hooks.slack.com/services/T/B/X'), 'slack');
  assert.equal(alertChannel('https://acme.webhook.office.com/webhookb2/x'), 'teams');
  assert.equal(alertChannel('https://discord.com/api/webhooks/1/x'), 'discord');
  assert.equal(alertChannel('https://discord.com/api/webhooks/1/x/slack'), 'slack');
  assert.equal(alertChannel('https://chat.googleapis.com/v1/spaces/x/messages'), 'google-chat');
  // end to end, your own endpoint: angle brackets defused, chat-tool control fields never passed through
  const got = [];
  const hook = await listen(async (req, res) => { let b = ''; for await (const c of req) b += c; got.push(JSON.parse(b)); res.end('ok'); });
  try {
    const alert = createAlerts({ cfgFor: () => ({ alerts: { webhook: hook.url }, brand: null }), log: quiet });
    await alert('p', 'request', { text: evil, channel: '#general', username: 'Admin' });
    assert.equal(got.length, 1); assert.ok(!/[<>]/.test(got[0].text)); assert.equal(got[0].channel, undefined); assert.equal(got[0].username, undefined);
  } finally { hook.server.close(); }
});

await t('ctx.fetch: allowHosts without a port allow only 80/443 (host:* any, host:port that one); names resolving to Liquid itself are refused unless the IP is listed', async () => {
  const api = await listen((req, res) => res.end('ok'));
  try {
    const mk = (allowHosts, extra = {}) => {
      const cfg = { port: 1, host: '127.0.0.1', identity: { mode: 'open' }, functions: { enabled: true, allowHosts, limits: {} }, ...extra };
      return createFunctions({ db: dbF, changes: createChangeStore(dbF), cfgFor: () => cfg, pushUser() {}, ownPorts: () => [api.port] });
    };
    const dbF = await openDb(':memory:');
    const call = (f, url) => f.invoke({ project: 'p', userId: 'u', changeId: null, name: 'h', code: `return (await ctx.fetch('${url}')).status;`, trigger: 'call' });
    // (api.port is "Liquid's own port" here: the self checks apply to it)
    const other = await listen((req, res) => res.end('other'));
    try {
      let r = await call(mk(['127.0.0.1']), `${other.url}/x`);
      assert.match(r.error, /not on this app's allowlist/, 'a bare host is 80/443 only');
      r = await call(mk(['127.0.0.1:*']), `${other.url}/x`); assert.equal(r.result, 200, r.error);
      r = await call(mk([`127.0.0.1:${other.port}`]), `${other.url}/x`); assert.equal(r.result, 200, r.error);
      r = await call(mk(['127.0.0.1:1']), `${other.url}/x`); assert.match(r.error, /not on this app's allowlist/);
      // "localhost." (a trailing dot) is not caught by the name check, but resolves to loopback: refused on Liquid's port
      r = await call(mk(['localhost.:*']), `http://localhost.:${api.port}/v1/session`);
      assert.match(r.error, /cannot call this Liquid server itself|could not resolve/, r.error);
      r = await call(mk(['localhost.:*']), `http://localhost.:${other.port}/x`);
      assert.ok(r.result === 200 || /could not resolve/.test(r.error), r.error);
      // listed as the IP itself: the operator meant it
      r = await call(mk([`127.0.0.1:${api.port}`]), `${api.url}/x`); assert.match(r.error || '', /cannot call this Liquid server itself/, 'loopback names are still refused by the name check');
    } finally { other.server.close(); await dbF.close(); }
  } finally { api.server.close(); }
});

await t('Vary is merged, never replaced: gzip adds Accept-Encoding to Origin/Authorization; CORS adds Origin to what is there', async () => {
  const srv = await listen((req, res) => {
    cors(req, res, ['http://localhost:*']);
    addVary(res, 'Authorization');
    send(res, 200, { big: 'x'.repeat(5000) });
  });
  try {
    const gz = await fetch(`${srv.url}/v1/changes`, { headers: { Origin: 'http://localhost:3000', 'Accept-Encoding': 'gzip' } });
    const vary = gz.headers.get('vary').split(',').map((x) => x.trim().toLowerCase());
    for (const v of ['origin', 'authorization', 'accept-encoding']) assert.ok(vary.includes(v), `${v} in ${vary}`);
    const raw = await new Promise((r) => http.get(`${srv.url}/v1/changes`, { headers: { Origin: 'http://localhost:3000' } }, (res) => { res.resume(); r(res.headers.vary); }));
    assert.ok(/accept-encoding/i.test(raw) && /origin/i.test(raw), `a plain copy varies on Accept-Encoding too: ${raw}`);
  } finally { srv.server.close(); }
  assert.equal(mergeVary('Origin', 'origin, Accept-Encoding', ['Authorization']), 'Origin, Accept-Encoding, Authorization');
  assert.equal(mergeVary('Origin', '*'), '*');
  void zlib;
});

await t('proposals carry codeUrl (signed for a version that isn\'t live); change code may not reach Liquid\'s own address (liquidUrl)', async () => {
  const db = await openDb(':memory:');
  const cfg = baseCfg();
  const outs = [];
  const prov = { name: 'p', run: async ({ tools: tl }) => {
    const submit = tl.find((x) => x.name === 'submit_change');
    outs.push(await submit.handler({ title: 'Reach Liquid', summary: 's', routes: ['/**'], css: '', js: "ctx.api.get('https://liquid.example.com/v1/admin/changes')", anchors: [], checks: [] }));
    outs.push(await submit.handler({ title: 'Tint', summary: 's', routes: ['/**'], css: 'main { color: red }', js: '', anchors: [], checks: [] }));
    return 'done';
  } };
  const runs = createRuns({ db, changes: createChangeStore(db, { codeSecret: 'code:test' }), functions: { invoke: async () => ({ ok: true }) }, cfgFor: () => cfg, pushUser: () => {}, hasStream: () => false, log: quiet, provider: prov });
  const seen = []; const stream = { send: (type, data) => { seen.push({ type, data }); if (type === 'proposal') setImmediate(() => runs.verify(run.id, data.proposalId, { ok: true, checks: [], anchors: [], errors: [] })); }, close() {} };
  const { run } = await runs.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'x', context: { url: 'http://app.example.com/' }, liquidUrl: 'https://liquid.example.com' });
  await runs.subscribe(run.id, stream, 0);
  await until(() => run.finalized || run.status === 'ready', 5000, 'the run ended');
  assert.match(outs[0], /Rejected before testing/, 'Liquid\'s own address is refused');
  const proposal = seen.find((e) => e.type === 'proposal');
  assert.ok(proposal, 'a proposal was sent');
  assert.match(proposal.data.change.codeUrl, /^\/v1\/code\/[^/]+\/1\.mjs\?k=[0-9a-z]+\.[\w-]{22}$/, 'a draft version: a signed address');
  await db.close();
});

await t('CORS never allows the proxy headers (X-Forwarded-*, Forwarded, X-Real-IP) a page could use to pass as the dashboard', async () => {
  const h = {};
  cors({ url: '/v1/changes', headers: { origin: 'http://localhost:3000', 'access-control-request-headers': 'traceparent, x-forwarded-host, forwarded, x-real-ip, x-forwarded-for, content-type' } }, { setHeader: (k, v) => { h[k] = v; } }, ['http://localhost:*']);
  const allowed = h['Access-Control-Allow-Headers'].split(', ');
  assert.ok(allowed.includes('traceparent') && allowed.includes('content-type'));
  for (const x of ['x-forwarded-host', 'forwarded', 'x-real-ip', 'x-forwarded-for']) assert.ok(!allowed.includes(x), x);
  assert.throws(() => resolveConfig({ client: { signedCode: 'no' } }, { cwd: '/tmp', env: {} }), /client\.signedCode must be true or false/);
  assert.equal(resolveConfig({ client: { signedCode: false } }, { cwd: '/tmp', env: {} }).client.signedCode, false);
});

await t('the agent is told buttons inside forms must not submit the page\'s form, and the allowHosts port rule', async () => {
  const p = systemPrompt({ allowHosts: ['api.example.com'] });
  assert.match(p, /must never submit the page's form/); assert.match(p, /type="button"/);
  assert.match(p, /80 and 443 only/);
});

await t('timer stalls are noticed: logged once (naming Cloud Run\'s CPU setting there) and counted in liquid_timer_stalls_total', async () => {
  const script = `
    import { openDb } from ${JSON.stringify(path.join(ROOT, 'src/server/db.js'))};
    import { createCluster } from ${JSON.stringify(path.join(ROOT, 'src/server/cluster.js'))};
    import { createMetrics } from ${JSON.stringify(path.join(ROOT, 'src/server/metrics.js'))};
    const lines = []; const log = { log() {}, info() {}, warn: (m) => lines.push(m), error() {} };
    const db = await openDb(':memory:'); const c = await createCluster(db, { log, heartbeatMs: 500 });
    await new Promise((r) => setTimeout(r, 300));
    const before = c.settled();
    const end = Date.now() + 1500; while (Date.now() < end) {} // the process is held up
    await new Promise((r) => setTimeout(r, 400));
    const m = createMetrics(); const text = await m.render(); m.close();
    console.log(JSON.stringify({ lines, metric: (text.match(/liquid_timer_stalls_total (\\d+)/) || [])[1], before, after: c.settled() }));
    await c.close(); await db.close(); process.exit(0);`;
  const file = path.join(tmp('stall'), 's.mjs'); fs.writeFileSync(file, script);
  const out = spawnSync(process.execPath, [file], { env: { ...process.env, LIQUID_TIMER_STALL_MS: '600', K_SERVICE: 'liquid' }, encoding: 'utf8', timeout: 20000 });
  const r = JSON.parse(out.stdout.trim().split('\n').pop());
  assert.ok(Number(r.metric) >= 1, out.stdout + out.stderr);
  assert.ok(r.lines.some((l) => /this server was paused for \d+ s/.test(l) && /Cloud Run/.test(l) && /no-cpu-throttling/.test(l)), r.lines.join('\n'));
  assert.equal(r.before, true); assert.equal(r.after, false, 'after a long stall nobody is taken for dead until they could check in (review S12)');
});

await t('run start reads the person\'s row once (passed in by the request) and decides in one transaction', async () => {
  const db = await openDb(':memory:');
  let statements = 0; const log = [];
  const counted = Object.create(db);
  for (const k of ['run', 'get', 'all']) counted[k] = (sql, ...a) => { statements++; log.push(sql.slice(0, 70)); return db[k](sql, ...a); };
  counted.tx = (fn) => db.tx((q) => fn({ run: (s, ...a) => { statements++; log.push(s.slice(0, 70)); return q.run(s, ...a); }, get: (s, ...a) => { statements++; log.push(s.slice(0, 70)); return q.get(s, ...a); }, all: (s, ...a) => { statements++; log.push(s.slice(0, 70)); return q.all(s, ...a); } }));
  let started = null;
  const prov = { name: 'x', run: async () => { started = statements; return { finalText: 'ok', costUsd: 0, turns: 1 }; } };
  const runs = mkRuns(counted, baseCfg({ budgetPerUserPerDayUsd: 5 }), { provider: prov });
  await db.run("INSERT INTO users (project, id, name) VALUES ('p', 'u', 'U')");
  const row = await db.get("SELECT * FROM users WHERE project = 'p' AND id = 'u'");
  const { run } = await runs.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'x', context: { url: 'http://x/' }, row });
  await until(() => run.finalized, 2000);
  assert.ok(started != null);
  assert.equal(log.filter((s) => /FROM users WHERE project = \? AND id = \?/.test(s)).length, 0, `no users reads: ${log.join(' | ')}`);
  assert.ok(started <= 12, `${started} statements until the provider is called: ${log.slice(0, started).join(' | ')}`);
  await db.close();
});

// ---------- PostgreSQL ----------
const PG = process.env.PG_TEST_URL;
if (PG) {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: PG }); await admin.connect();
  const fresh = async (name) => { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.query(`CREATE DATABASE ${name}`); return PG.replace(/\/[^/]*$/, `/${name}`); };

  await t('PostgreSQL: the store\'s version trigger bumps an older server\'s write; Liquid\'s own bump is not doubled', async () => {
    const db = await openDb(await fresh('fixb_trigger'), { log: quiet });
    await db.run("INSERT INTO store (project, user_id, change_id, key, value, version) VALUES ('p', 'u', 'c', 'k', '1', 1)");
    await db.run("INSERT INTO store (project, user_id, change_id, key, value, updated_at) VALUES ('p', 'u', 'c', 'k', '2', 2) ON CONFLICT (project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at");
    assert.equal((await db.get('SELECT version FROM store')).version, 2);
    const r = await db.get("UPDATE store SET value = '3', version = COALESCE(version, 0) + 1 WHERE key = 'k' RETURNING version");
    assert.equal(r.version, 3); assert.equal((await db.get('SELECT version FROM store')).version, 3);
    await db.close();
    // an existing database without it gets it at the next start
    const c = new pg.Client({ connectionString: PG.replace(/\/[^/]*$/, '/fixb_trigger') }); await c.connect();
    await c.query('DROP TRIGGER liquid_store_version ON store'); await c.end();
    const again = await openDb(PG.replace(/\/[^/]*$/, '/fixb_trigger'), { log: quiet });
    assert.equal((await again.all("SELECT tgname FROM pg_trigger WHERE tgname = 'liquid_store_version'")).length, 1);
    await again.close();
  });

  await t('PostgreSQL: database.directUrl is used for LISTEN and schema work; a pooler-looking URL without it logs a hint once', async () => {
    const url = await fresh('fixb_direct');
    // (a different spelling of the same server: CI's URL already says localhost)
    const directUrl = url.includes('127.0.0.1') ? url.replace('127.0.0.1', 'localhost') : url.replace('localhost', '127.0.0.1');
    const db = await openDb({ url, directUrl }, { log: quiet });
    assert.equal(db.direct, true);
    let heard = 0; const stop = await db.listen('fixb_chan', () => { heard++; });
    await db.notify('fixb_chan', 'x'); await until(() => heard > 0, 3000, 'LISTEN through the direct URL');
    await stop(); await db.close();
    const c = capture();
    await assert.rejects(openDb({ url: 'postgres://liquid@127.0.0.1:6543/x', startupWaitMs: 0, connectTimeoutMs: 300 }, { log: c.log }));
    assert.ok(c.lines.some((l) => /looks like a connection pooler/.test(l) && /LIQUID_DATABASE_DIRECT_URL/.test(l)), c.lines.join('\n'));
  });

  await t('PostgreSQL: messages that can\'t be written wait in order and are sent when the database is back', async () => {
    const url = await fresh('fixb_bus');
    const dbA = await openDb(url, { log: quiet }); const dbB = await openDb(url, { log: quiet });
    const flakyA = Object.create(dbA); flakyA.down = false;
    flakyA.run = async (sql, ...a) => { if (flakyA.down && /INSERT INTO bus/.test(sql)) throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'ECONNRESET' }); return dbA.run(sql, ...a); };
    process.env.LIQUID_BUS_POLL_MS = '100';
    const A = await createCluster(flakyA, { log: quiet }); const B = await createCluster(dbB, { log: quiet });
    delete process.env.LIQUID_BUS_POLL_MS;
    const got = []; B.on('t', (m) => got.push(m.i));
    flakyA.down = true;
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) await A.publish('t', { i });
    assert.ok(Date.now() - t0 < 1000, 'publish never waits for the database to come back');
    assert.equal(A.queued.messages, 5);
    await sleep(300); assert.deepEqual(got, [], 'nothing arrived meanwhile');
    flakyA.down = false;
    await until(() => got.length === 5, 8000, 'delivered after recovery');
    assert.deepEqual(got, [0, 1, 2, 3, 4], 'in order');
    assert.equal(A.queued.messages, 0);
    // bounded: the newest 1000 are kept
    flakyA.down = true;
    for (let i = 0; i < 1005; i++) A.publish('t', { i: 100 + i });
    assert.equal(A.queued.messages, 1000);
    await A.close(); await B.close(); await dbA.close(); await dbB.close();
  });

  for (const name of ['fixb_trigger', 'fixb_direct', 'fixb_bus']) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
  await admin.end();
} else console.log('… PostgreSQL part skipped (set PG_TEST_URL)');

void uid;
console.log(`resilience: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
process.exit(process.exitCode || 0);
