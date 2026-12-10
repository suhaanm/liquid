// The schema as a list (TABLES, in copy order), migrate(db), LIQUID_DB_MIGRATE=off (never change the schema: check it
// and stop with "run liquid db migrate"), and a permission error during an upgrade that says which privilege is
// missing (PostgreSQL, with PG_TEST_URL: a read-write role that doesn't own the tables). Also the columns added for
// run idempotency (runs.request_id, unique per person) and versioned store writes (store.version).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate, TABLES, EPHEMERAL_TABLES, BASE_COLUMNS, OUT_OF_DATE } from '../src/server/db.js';

let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-migrate-'));

await t('TABLES lists every table in an order a copy can follow, newer tables included', async () => {
  assert.deepEqual(TABLES, Array.from(BASE_COLUMNS.keys()));
  for (const tb of ['users', 'changes', 'versions', 'runs', 'store', 'kv', 'jobs', 'hook_outbox', 'liquid_audit', 'liquid_revocations']) assert.ok(TABLES.includes(tb), tb);
  assert.ok(TABLES.indexOf('changes') < TABLES.indexOf('versions'), 'versions reference changes');
  assert.ok(EPHEMERAL_TABLES.every((x) => TABLES.includes(x)));
  const db = await openDb(':memory:');
  for (const tb of TABLES) await db.get(`SELECT COUNT(*) AS n FROM ${tb}`); // every one exists
  await db.close();
});

await t('SQLite: LIQUID_DB_MIGRATE=off refuses an out-of-date schema with the fix; migrate brings it up to date, idempotently', async () => {
  const file = path.join(dir, 'old.db');
  { // a database from before this release: no runs.request_id, no store.version
    const db = await openDb(file);
    await db.close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP INDEX IF EXISTS runs_request; DROP TRIGGER IF EXISTS liquid_store_version; ALTER TABLE runs DROP COLUMN request_id; ALTER TABLE store DROP COLUMN version; ALTER TABLE instances DROP COLUMN keys; ALTER TABLE instances DROP COLUMN skeys;');
    raw.close();
  }
  await assert.rejects(openDb(file, { migrate: false }), (e) => e.code === 'LIQUID_SCHEMA_OUT_OF_DATE' && e.message.startsWith(OUT_OF_DATE) && /runs\.request_id/.test(e.message));
  process.env.LIQUID_DB_MIGRATE = 'off';
  try { await assert.rejects(openDb(file), /The database schema is out of date: run `liquid db migrate`/); } finally { delete process.env.LIQUID_DB_MIGRATE; }
  const db = await openDb(file, { migrate: true });
  assert.deepEqual(await migrate(db), { tables: TABLES.length, indexes: (await migrate(db)).indexes }, 'migrate twice is fine');
  await db.close();
  const ok = await openDb(file, { migrate: false });
  // liquid_audit.seq is PostgreSQL's alone (SQLite follows the audit log by rowid): never asked for here
  assert.ok(!(await ok.all('PRAGMA table_info(liquid_audit)')).some((c) => c.name === 'seq'));
  await ok.run("INSERT INTO store (project, user_id, change_id, key, value, version) VALUES ('p', 'u', 'c', 'k', '1', 1)");
  assert.equal((await ok.get('SELECT version FROM store')).version, 1);
  // D6: an older server's upsert (value only) still moves the version; Liquid's own (version + 1) moves it once
  await ok.run("INSERT INTO store (project, user_id, change_id, key, value) VALUES ('p', 'u', 'c', 'k', '2') ON CONFLICT (project, user_id, change_id, key) DO UPDATE SET value = excluded.value");
  assert.equal((await ok.get('SELECT version FROM store')).version, 2, 'the trigger bumped it');
  await ok.run("UPDATE store SET value = '3', version = COALESCE(version, 0) + 1");
  assert.equal((await ok.get('SELECT version FROM store')).version, 3, 'an explicit bump is not bumped again');
  assert.ok((await ok.all('PRAGMA table_info(instances)')).some((c) => c.name === 'keys'), 'instances.keys added');
  await ok.close();
});

await t('runs.request_id is unique per person; requests without an id are unaffected', async () => {
  const db = await openDb(':memory:');
  const ins = (id, user, rid) => db.run("INSERT INTO runs (id, project, user_id, kind, status, started_at, request_id) VALUES (?, 'p', ?, 'generate', 'queued', 1, ?)", id, user, rid);
  await ins('r1', 'u', 'req_aaaaaaaaaaaaaaaa'); await ins('r2', 'u', null); await ins('r3', 'u', null); await ins('r4', 'other', 'req_aaaaaaaaaaaaaaaa');
  await assert.rejects(ins('r5', 'u', 'req_aaaaaaaaaaaaaaaa'), /UNIQUE|constraint/i);
  await db.close();
});

const PG = process.env.PG_TEST_URL;
if (PG) {
  await t('PostgreSQL: a role that can\'t alter the tables gets an actionable error; with LIQUID_DB_MIGRATE=off the check says to migrate; migrate() builds missing indexes', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG }); await admin.connect();
    await admin.query('DROP DATABASE IF EXISTS liquid_migrate_test');
    await admin.query('CREATE DATABASE liquid_migrate_test');
    await admin.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'liquid_rw_test') THEN CREATE ROLE liquid_rw_test LOGIN; END IF; END $$"); await admin.query("ALTER ROLE liquid_rw_test PASSWORD 'liquid-test-pw'");
    await admin.end();
    const url = PG.replace(/\/[^/?]*(\?|$)/, '/liquid_migrate_test$1');
    const rwUrl = (() => { const u = new URL(url); u.username = 'liquid_rw_test'; u.password = 'liquid-test-pw'; return u.toString(); })();
    try {
      const owner = await openDb(url, { log: quiet });
      await owner.indexesReady; await owner.close();
      const c = new pg.Client({ connectionString: url }); await c.connect();
      // rows only, like a production runtime role; then an "upgrade" that needs a new column and index
      await c.query('GRANT CONNECT ON DATABASE liquid_migrate_test TO liquid_rw_test; GRANT USAGE ON SCHEMA public TO liquid_rw_test; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO liquid_rw_test; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO liquid_rw_test; REVOKE CREATE ON SCHEMA public FROM PUBLIC');
      await c.query('DROP INDEX IF EXISTS runs_request; ALTER TABLE runs DROP COLUMN request_id; DROP INDEX IF EXISTS runs_person');
      await c.end();
      await assert.rejects(openDb(rwUrl, { log: quiet }), (e) => e.code === 'LIQUID_SCHEMA_PERMISSION' && /ownership of table runs/.test(e.message) && /liquid db migrate/.test(e.message) && /LIQUID_DB_MIGRATE=off/.test(e.message));
      await assert.rejects(openDb(rwUrl, { log: quiet, migrate: false }), (e) => e.code === 'LIQUID_SCHEMA_OUT_OF_DATE' && /runs\.request_id/.test(e.message));
      // what `liquid db migrate` does, as the owner: columns at open, indexes now
      const m = await openDb(url, { log: quiet, migrate: true, indexes: false });
      const r = await migrate(m);
      assert.equal(r.indexesReady, true);
      const idx = (await m.all("SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN ('runs_request', 'runs_person')")).map((x) => x.indexname).sort();
      assert.deepEqual(idx, ['runs_person', 'runs_request']);
      await m.close();
      const rw = await openDb(rwUrl, { log: quiet, migrate: false });
      await rw.run("INSERT INTO runs (id, project, user_id, kind, status, started_at, request_id) VALUES ('r1', 'p', 'u', 'generate', 'queued', 1, 'req_bbbbbbbbbbbbbbbb')");
      await rw.close();
    } finally {
      const c = new pg.Client({ connectionString: PG }); await c.connect();
      await c.query('DROP DATABASE IF EXISTS liquid_migrate_test'); await c.query('DROP ROLE IF EXISTS liquid_rw_test'); await c.end();
    }
  });
  await t('PostgreSQL: liquid_audit.seq numbers entries in write order (older rows by time, then id), with its indexes; a runtime role needs no sequence grant', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG }); await admin.connect();
    await admin.query('DROP DATABASE IF EXISTS liquid_seq_test'); await admin.query('CREATE DATABASE liquid_seq_test');
    await admin.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'liquid_seq_rw') THEN CREATE ROLE liquid_seq_rw LOGIN; END IF; END $$"); await admin.query("ALTER ROLE liquid_seq_rw PASSWORD 'liquid-test-pw'");
    await admin.end();
    const url = PG.replace(/\/[^/?]*(\?|$)/, '/liquid_seq_test$1');
    const rwUrl = (() => { const u = new URL(url); u.username = 'liquid_seq_rw'; u.password = 'liquid-test-pw'; return u.toString(); })();
    const ins = (db, id, at) => db.run("INSERT INTO liquid_audit (id, project, at, action) VALUES (?, 'p', ?, 'x')", id, at);
    try {
      let db = await openDb(url, { log: quiet });
      await db.indexesReady;
      const ix = (await db.all("SELECT indexname FROM pg_indexes WHERE tablename = 'liquid_audit' AND indexname LIKE 'liquid_audit%seq'")).map((r) => r.indexname).sort();
      assert.deepEqual(ix, ['liquid_audit_project_seq', 'liquid_audit_seq'], 'a new database gets them with its tables');
      await ins(db, 'a1', 500); await ins(db, 'a2', 100); // written in this order, whatever their times say
      assert.deepEqual((await db.all('SELECT id FROM liquid_audit ORDER BY seq')).map((r) => r.id), ['a1', 'a2']);
      // an older database: no seq column yet, entries in an order the table doesn't keep
      await db.run('DROP INDEX liquid_audit_seq; DROP INDEX liquid_audit_project_seq; ALTER TABLE liquid_audit DROP COLUMN seq');
      await db.run('DELETE FROM liquid_audit');
      for (const [id, at] of [['e3', 300], ['e1', 100], ['e2b', 200], ['e2a', 200]]) await ins(db, id, at);
      await db.run('GRANT CONNECT ON DATABASE liquid_seq_test TO liquid_seq_rw; GRANT USAGE ON SCHEMA public TO liquid_seq_rw; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO liquid_seq_rw');
      await db.close();
      db = await openDb(url, { log: quiet });
      await db.indexesReady;
      assert.deepEqual((await db.all('SELECT id, seq FROM liquid_audit ORDER BY seq')).map((r) => `${r.id}:${r.seq}`), ['e1:1', 'e2a:2', 'e2b:3', 'e3:4'], 'numbered by time, then id');
      assert.equal((await db.all("SELECT indexname FROM pg_indexes WHERE tablename = 'liquid_audit' AND indexname LIKE 'liquid_audit%seq'")).length, 2, 'the indexes are built after the upgrade');
      await db.close();
      // the servers' own role (rows only, no grant on any sequence) still writes audit entries
      const rw = await openDb(rwUrl, { log: quiet, migrate: false });
      await ins(rw, 'n1', 50);
      assert.equal(Number((await rw.get("SELECT seq FROM liquid_audit WHERE id = 'n1'")).seq), 5, 'after the numbered ones, whatever its time');
      await rw.close();
    } finally {
      const c = new pg.Client({ connectionString: PG }); await c.connect();
      await c.query('DROP DATABASE IF EXISTS liquid_seq_test'); await c.query('DROP ROLE IF EXISTS liquid_seq_rw'); await c.end();
    }
  });
} else console.log('… PostgreSQL part skipped (set PG_TEST_URL)');

fs.rmSync(dir, { recursive: true, force: true });
console.log(`migrate: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
