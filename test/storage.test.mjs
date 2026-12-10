// Liquid's storage on real databases: text PostgreSQL refuses (NUL, half an emoji), a database shared with the app
// (tables with Liquid's names, a pooler that drops the schema), a database that turns read-only after a failover,
// connection lifetimes, and several servers starting together on one database (indexes built by one of them, in the
// background, never two at once). The PostgreSQL part needs PG_TEST_URL (or localhost:5433, user liquid).
// Uses ports 4741-4746.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/server/db.js';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'index.js');
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000, what = 'condition') => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(100); } };
const capture = () => { const lines = []; const push = (...a) => lines.push(a.map(String).join(' ')); return { lines, log: { log: push, info: push, warn: push, error: push, event: push } }; };

await t('SQLite: NUL characters and lone surrogates are stored as U+FFFD; the ping says the database is writable', async () => {
  const db = await openDb(':memory:');
  await db.run('INSERT INTO kv (key, value) VALUES (?, ?)', 'k', 'a\u0000b\ud83dc\ude00d😀');
  assert.equal(await db.kvGet('k'), 'a�b�c�d😀');
  await db.run('INSERT INTO kv (key, value) VALUES (?, ?)', 'j', { text: 'x\u0000y' });
  assert.deepEqual(JSON.parse(await db.kvGet('j')), { text: 'x\u0000y' }, 'JSON keeps them, escaped');
  assert.deepEqual(await db.ping(), { ok: true, readOnly: false });
  await db.close();
});

const PG = process.env.PG_TEST_URL || 'postgres://liquid@localhost:5433/postgres';
let pg = null;
await t('a repair left behind by a stopped server: the change is broken again, its updated_at moves and its browsers are told', async () => {
  const { createCluster } = await import('../src/server/cluster.js');
  const db = await openDb(':memory:');
  const old = Date.now() - 60000;
  await db.run("INSERT INTO changes (id, project, user_id, scope, title, status, current_version, created_at, updated_at, enabled) VALUES ('c1', 'p', 'u', 'user', 'T', 'repairing', 2, ?, ?, 1), ('c2', 'p', 'u', 'global', 'G', 'repairing', 1, ?, ?, 1), ('c3', 'p', 'u', 'user', 'K', 'repairing', 1, ?, ?, 1)", old, old, old, old, old, old);
  await db.run("INSERT INTO runs (id, project, user_id, kind, status, change_id, started_at) VALUES ('r3', 'p', 'u', 'repair', 'running', 'c3', ?)", Date.now());
  const cluster = await createCluster(db, { log: { log() {}, info() {}, warn() {}, error() {} } });
  const pushes = []; cluster.on('push', (m) => pushes.push(m));
  // the run of c3 belongs to no living server: reaped first, then c3 is swept too; c1 and c2 were already without one
  await db.run("UPDATE changes SET status = 'repairing', updated_at = ? WHERE id IN ('c1', 'c2')", old);
  await db.run("UPDATE runs SET status = 'running', instance_id = NULL WHERE id = 'r3'");
  await db.run("UPDATE changes SET status = 'repairing', updated_at = ? WHERE id = 'c3'", old);
  await cluster.reap();
  const rows = await db.all("SELECT id, status, updated_at FROM changes ORDER BY id");
  for (const r of rows) { assert.equal(r.status, 'broken', r.id); assert.ok(Number(r.updated_at) > old, `${r.id}: updated_at moved`); }
  const byId = Object.fromEntries(pushes.map((m) => [m.data.id, m]));
  assert.deepEqual(Object.keys(byId).sort(), ['c1', 'c2', 'c3']);
  assert.equal(byId.c1.userId, 'u'); assert.equal(byId.c1.type, 'changes'); assert.equal(byId.c1.data.version, 2); assert.equal(Number(byId.c1.data.stamp), Number(rows[0].updated_at));
  assert.equal(byId.c2.userId, null, 'a change for everyone: every browser of the project');
  await cluster.close?.(); await db.close();
});

try { pg = (await import('pg')).default; const c = new pg.Client({ connectionString: PG, connectionTimeoutMillis: 1500 }); await c.connect(); await c.end(); } catch (_) { pg = null; }
if (!pg) { console.log(`storage: ${n} groups passed (PostgreSQL part skipped: no PostgreSQL at PG_TEST_URL or localhost:5433)`); process.exit(process.exitCode || 0); }

const admin = new pg.Client({ connectionString: PG }); await admin.connect();
const dbUrl = (name) => PG.replace(/\/[^/?]*(\?.*)?$/, `/${name}`);
const freshDb = async (name) => { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.query(`CREATE DATABASE ${name}`); return dbUrl(name); };
const sql = async (url, text, values) => { const c = new pg.Client({ connectionString: url }); await c.connect(); try { return (await c.query(text, values)).rows; } finally { await c.end(); } };
const LIQUID_INDEXES = 48; // (db.js PG_INDEXES: runs_request and runs_person were added in round 6, liquid_audit_seq and liquid_audit_project_seq in its review, hook_outbox_head in round 7)
const indexState = async (url) => (await sql(url, "SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = current_schema() AND c.relname NOT LIKE '%_pkey'"));
const quiet = { log() {}, warn() {}, error() {}, event() {} };

await t('PostgreSQL: NUL characters and lone surrogates no longer fail a write (a person\'s name, a request\'s prompt)', async () => {
  const url = await freshDb('liquid_st_text');
  const db = await openDb(url, { log: quiet });
  await db.run('INSERT INTO kv (key, value) VALUES (?, ?)', 'k', 'a\u0000b\ud83dc😀');
  assert.equal(await db.kvGet('k'), 'a�b�c😀');
  await db.tx(async (q) => { await q.run('UPDATE kv SET value = ? WHERE key = ?', 'in\u0000tx', 'k'); });
  assert.equal(await db.kvGet('k'), 'in�tx');
  await db.close();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-st-'));
  const app = await createLiquidServer(resolveConfig({ project: 'st', database: { url }, origins: ['http://localhost:*'], ai: { provider: 'mock', mock: async () => 'ok' } }, { cwd: dir, env: {} }), { log: quiet });
  const base = await app.listen(4744, '127.0.0.1');
  try {
    const s = await fetch(`${base}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'st', user: { id: 'kim', name: 'Kim\u0000 \ud83d' } }) });
    assert.equal(s.status, 200);
    const { session } = await s.json();
    const r = await fetch(`${base}/v1/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session}` }, body: JSON.stringify({ prompt: 'make it \u0000 bigger \ud83d', context: { url: 'http://localhost:3000/' } }) });
    assert.ok(r.status < 300, `runs: ${r.status} ${await r.text()}`);
    assert.equal((await app.db.get('SELECT name FROM users WHERE id = ?', 'kim')).name, 'Kim� �');
  } finally { await app.close(); }
});

await t('several servers starting together on a fresh database: tables and every index in one go, no deadlocks', async () => {
  const url = await freshDb('liquid_st_fresh');
  const logs = [capture(), capture(), capture()];
  const dbs = await Promise.all(logs.map((c) => openDb(url, { log: c.log })));
  assert.deepEqual(await Promise.all(dbs.map((d) => d.indexesReady)), [true, true, true]);
  const ix = await indexState(url);
  assert.equal(ix.length, LIQUID_INDEXES); assert.ok(ix.every((r) => r.valid));
  assert.deepEqual(logs.flatMap((c) => c.lines), [], 'nothing to warn about');
  await Promise.all(dbs.map((d) => d.close()));
});

// An upgrade that adds indexes to tables full of rows: the starts take no time, one server builds them in the
// background while the others wait for its lease, and nothing deadlocks or is left INVALID.
const upgradeDb = async (name, rows = 30000) => {
  const url = await freshDb(name);
  const db = await openDb(url, { log: quiet }); await db.close();
  await sql(url, `INSERT INTO runs (id, project, user_id, kind, status, started_at) SELECT 'r' || g, 'p' || (g % 7), 'u' || (g % 100), 'agent', 'done', g FROM generate_series(1, ${rows}) g`);
  await sql(url, `INSERT INTO changes (id, project, user_id, title, status, created_at, updated_at) SELECT 'c' || g, 'p', 'u' || (g % 100), 't', 'kept', g, g FROM generate_series(1, ${rows}) g`);
  for (const r of await indexState(url)) await sql(url, `DROP INDEX "${r.name}"`);
  return url;
};

await t('an upgrade that adds indexes: three servers start at once, exactly one builds them in the background, none INVALID', async () => {
  const url = await upgradeDb('liquid_st_upgrade');
  const logs = [capture(), capture(), capture()];
  const started = Date.now();
  const dbs = await Promise.all(logs.map((c) => openDb(url, { log: c.log })));
  assert.ok(Date.now() - started < 5000, `starting took ${Date.now() - started} ms`);
  const ready = await Promise.all(dbs.map((d) => d.indexesReady));
  assert.equal(ready.filter(Boolean).length, 1, `exactly one server built them (${ready})`);
  const all = logs.flatMap((c) => c.lines);
  assert.equal(all.filter((l) => /building \d+ database index/.test(l)).length, 1, all.join('\n'));
  assert.ok(!all.some((l) => /deadlock|could not build/i.test(l)), all.join('\n'));
  const ix = await indexState(url);
  assert.equal(ix.length, LIQUID_INDEXES); assert.ok(ix.every((r) => r.valid), JSON.stringify(ix.filter((r) => !r.valid)));
  assert.equal((await sql(url, "SELECT count(*)::int AS n FROM claims WHERE key = 'liquid:index-build'"))[0].n, 0, 'the lease is given back');
  await Promise.all(dbs.map((d) => d.close()));
});

await t('separate server processes starting together on an upgraded database: all listen, indexes built once, no deadlocks', async () => {
  const url = await upgradeDb('liquid_st_procs', 20000);
  const procs = [4741, 4742, 4743].map((port) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-st-proc-'));
    const p = spawn(process.execPath, [CLI, 'start'], { cwd: dir, env: { ...process.env, LIQUID_DATABASE_URL: url, LIQUID_PORT: String(port), LIQUID_HOST: '127.0.0.1', LIQUID_MOCK: path.join(path.dirname(CLI), '..', '..', 'test', 'mock-agent.mjs'), LIQUID_LOG_FORMAT: 'json', LIQUID_PROJECT: 'procs', LIQUID_ADMIN_TOKEN: 'tok' }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.out = ''; p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
    p.exited = new Promise((r) => p.on('exit', (code, signal) => r({ code, signal })));
    return p;
  });
  try {
    await until(async () => procs.every((p) => /"liquid started"/.test(p.out)), 20000, 'every server to start');
    await until(async () => { const ix = await indexState(url); return ix.length === LIQUID_INDEXES && ix.every((r) => r.valid); }, 60000, 'every index to be built');
    const out = procs.map((p) => p.out).join('\n');
    assert.equal((out.match(/building \d+ database index/g) || []).length, 1, out);
    assert.ok(!/deadlock|could not build/i.test(out), out);
    for (const port of [4741, 4742, 4743]) assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 200);
  } finally {
    for (const p of procs) p.kill('SIGTERM');
    const ends = await Promise.all(procs.map((p) => p.exited));
    assert.deepEqual(ends.map((e) => e.code), [0, 0, 0], 'every server stopped cleanly');
  }
});

await t('an index left INVALID by an interrupted build is rebuilt; one being built right now (by another server) is left alone', async () => {
  const url = await freshDb('liquid_st_invalid');
  let db = await openDb(url, { log: quiet }); await db.close();
  // interrupted: a unique build that failed on duplicates leaves an INVALID index under one of Liquid's names
  await sql(url, 'DROP INDEX runs_status');
  await sql(url, "INSERT INTO runs (id, project, user_id, kind, status, started_at) VALUES ('a', 'p', 'u', 'agent', 'done', 1), ('b', 'p', 'u', 'agent', 'done', 2)");
  await assert.rejects(sql(url, 'CREATE UNIQUE INDEX CONCURRENTLY runs_status ON runs(status)'));
  assert.equal((await indexState(url)).find((r) => r.name === 'runs_status').valid, false);
  const c = capture();
  db = await openDb(url, { log: c.log });
  assert.equal(await db.indexesReady, true, c.lines.join('\n'));
  assert.equal((await indexState(url)).find((r) => r.name === 'runs_status').valid, true);
  await db.close();
  // in progress: a concurrent build waits for an open transaction, so its index sits INVALID meanwhile
  await sql(url, 'DROP INDEX runs_status');
  const holder = new pg.Client({ connectionString: url }); await holder.connect();
  await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ'); await holder.query('SELECT count(*) FROM kv');
  const other = new pg.Client({ connectionString: url }); await other.connect();
  const building = other.query('CREATE INDEX CONCURRENTLY runs_status ON runs(status)');
  try {
    await until(async () => (await indexState(url)).some((r) => r.name === 'runs_status' && !r.valid), 5000, 'the build to start');
    db = await openDb(url, { log: quiet });
    assert.equal(await db.indexesReady, false, 'not finished: someone else is building one');
    assert.ok((await indexState(url)).some((r) => r.name === 'runs_status'), 'the build in progress was not dropped');
    await db.close();
  } finally { await holder.query('COMMIT'); await holder.end(); await building; await other.end(); }
  assert.equal((await indexState(url)).find((r) => r.name === 'runs_status').valid, true);
});

await t('sharing the app\'s database: tables with Liquid\'s names that are the app\'s stop the start, untouched; a schema works', async () => {
  const url = await freshDb('liquid_st_shared');
  await sql(url, 'CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL)');
  await sql(url, 'CREATE TABLE jobs (id bigserial PRIMARY KEY, queue text, payload text, attempts smallint)'); // Laravel's
  await assert.rejects(openDb(url, { log: quiet }), (e) => /already has tables named like Liquid's.*users \(no "project".*jobs.*LIQUID_DATABASE_SCHEMA=liquid/s.test(e.message));
  assert.deepEqual((await sql(url, "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' ORDER BY ordinal_position")).map((r) => r.column_name), ['id', 'email'], 'the app\'s table was not altered');
  assert.equal((await sql(url, "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'"))[0].n, 2, 'no Liquid tables were created next to them');
  // even a same-named table with matching columns is refused where Liquid never ran: it is not Liquid's
  const url2 = await freshDb('liquid_st_shared2');
  await sql(url2, 'CREATE TABLE kv (key text PRIMARY KEY, value text)');
  await assert.rejects(openDb(url2, { log: quiet }), /tables? named like Liquid's.*: kv\b/s);
  // with a schema of its own, Liquid starts beside the app
  const db = await openDb(`${url}?schema=liquid`, { log: quiet });
  assert.ok(db.label.includes('schema liquid'));
  await db.run('INSERT INTO users (project, id, name) VALUES (?, ?, ?)', 'p', 'u', 'U');
  assert.equal((await sql(url, 'SELECT count(*)::int AS n FROM liquid.users'))[0].n, 1);
  await db.close();
  // an existing install that would gain a table the app already has: refused, with how to move Liquid's tables
  const url3 = await freshDb('liquid_st_shared3');
  const d3 = await openDb(url3, { log: quiet }); await d3.close();
  await sql(url3, 'DROP TABLE jobs'); await sql(url3, 'CREATE TABLE jobs (id bigserial PRIMARY KEY, queue text, payload text)');
  await assert.rejects(openDb(url3, { log: quiet }), /jobs \(no "project".*ALTER TABLE <table> SET SCHEMA liquid.*changes/s);
});

// A stand-in for PgBouncer with ignore_startup_parameters = options: it forwards everything but drops "options" from
// the startup message, which is where the schema (search_path) travels.
function optionDroppingPooler(port, target) {
  const server = net.createServer((client) => {
    let buf = Buffer.alloc(0); let upstream = null;
    client.on('error', () => {});
    client.on('data', (d) => {
      if (upstream) return upstream.write(d);
      buf = Buffer.concat([buf, d]);
      if (buf.length < 4 || buf.length < buf.readInt32BE(0)) return;
      const len = buf.readInt32BE(0); const rest = buf.subarray(len);
      const parts = buf.subarray(8, len - 1).toString('utf8').split('\0');
      const kept = []; for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i] !== 'options') kept.push(parts[i], parts[i + 1]);
      const body = Buffer.from(`${kept.join('\0')}\0\0`, 'utf8');
      const head = Buffer.alloc(8); head.writeInt32BE(body.length + 8, 0); buf.copy(head, 4, 4, 8);
      upstream = net.connect(target.port, target.host, () => { upstream.write(Buffer.concat([head, body, rest])); });
      upstream.on('error', () => client.destroy()); client.on('close', () => upstream.destroy());
      upstream.pipe(client);
    });
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

await t('a pooler that drops the schema option is noticed: the server refuses to start instead of using the app\'s schema', async () => {
  const url = await freshDb('liquid_st_pooler');
  const u = new URL(url);
  const pooler = await optionDroppingPooler(4746, { host: u.hostname, port: Number(u.port || 5432) });
  try {
    const via = `postgres://${u.username}${u.password ? `:${u.password}` : ''}@127.0.0.1:4746${u.pathname}`;
    // (a schema named after the database user would still be found, through search_path's "$user": not this one)
    await assert.rejects(openDb(`${via}?schema=liquid_app`, { log: quiet }), /schema "liquid_app" was not applied.*pooler/s);
    assert.equal((await sql(url, "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'"))[0].n, 0, 'nothing was created in public');
    const db = await openDb(via, { log: quiet }); // the stand-in works: without a schema, through it
    assert.deepEqual(await db.ping(), { ok: true, readOnly: false });
    await db.close();
  } finally { pooler.close(); }
});

await t('a database that turns read-only (a failover): the ping and /ready say so, writes fail fast, and it recovers', async () => {
  const url = await freshDb('liquid_st_ro');
  const c = capture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-st-ro-'));
  const app = await createLiquidServer(resolveConfig({ project: 'ro', database: { url }, ai: { provider: 'mock', mock: async () => 'ok' } }, { cwd: dir, env: {} }), { log: c.log });
  const base = await app.listen(4745, '127.0.0.1');
  try {
    assert.equal((await fetch(`${base}/ready`)).status, 200);
    // the failover: connections drop, and new ones land on what is now a replica (read-only) for a while
    await admin.query('ALTER DATABASE liquid_st_ro SET default_transaction_read_only = on');
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'liquid_st_ro' AND application_name = 'liquid'");
    await sleep(200);
    await assert.rejects(app.db.ping(), (e) => e.readOnly === true && e.code === 'LIQUID_DB_READ_ONLY');
    assert.ok(c.lines.some((l) => /read-only: reconnecting/.test(l)), 'it tried fresh connections first');
    // readiness stays up (pages keep loading Liquid) and says what is wrong; db.writable and connectionError agree
    const rr = await fetch(`${base}/ready`);
    assert.equal(rr.status, 200, 'a database failure later does not fail readiness by default');
    assert.deepEqual((await rr.json()).degraded, ['database is read-only']);
    assert.deepEqual((await app.db.writable()).code, 'database-read-only');
    await assert.rejects(app.db.run('INSERT INTO kv (key, value) VALUES (?, ?)', 'x', 'y'), (e) => e.code === '25006' && app.db.connectionError(e) === 'database-read-only');
    await admin.query('ALTER DATABASE liquid_st_ro RESET default_transaction_read_only');
    await until(async () => { const x = await fetch(`${base}/ready`); return x.status === 200 && !(await x.json()).degraded; }, 30000, 'ready again');
    await app.db.run('INSERT INTO kv (key, value) VALUES (?, ?)', 'x', 'y');
  } finally { await admin.query('ALTER DATABASE liquid_st_ro RESET default_transaction_read_only').catch(() => {}); await app.close(); }
});

await t('pooled connections are replaced after their maximum lifetime', async () => {
  const url = await freshDb('liquid_st_life');
  const db = await openDb({ url, poolSize: 2, maxLifetimeSeconds: 1 }, { log: quiet });
  const first = (await db.get('SELECT pg_backend_pid() AS pid')).pid;
  await sleep(2500);
  const later = (await db.get('SELECT pg_backend_pid() AS pid')).pid;
  assert.notEqual(later, first);
  await db.close();
});

for (const name of ['liquid_st_text', 'liquid_st_fresh', 'liquid_st_upgrade', 'liquid_st_procs', 'liquid_st_invalid', 'liquid_st_shared', 'liquid_st_shared2', 'liquid_st_shared3', 'liquid_st_pooler', 'liquid_st_ro', 'liquid_st_life']) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
await admin.end();
console.log(`storage: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
