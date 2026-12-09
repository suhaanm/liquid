// Storage. Two backends behind one small async API:
//   - SQLite (Node's built-in node:sqlite): one file, the default (.liquid/liquid.db). One Liquid server.
//   - PostgreSQL: set database.url / LIQUID_DATABASE_URL to postgres://…. Several Liquid servers can share it, and it
//     suits platforms whose disk is wiped on every deploy.
// SQL is written once, in the subset both understand, with "?" placeholders (rewritten to $1, $2… for Postgres).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const TABLES = `
CREATE TABLE IF NOT EXISTS users (
  project TEXT NOT NULL, id TEXT NOT NULL, name TEXT, email TEXT, owner INTEGER DEFAULT 0, anonymous INTEGER DEFAULT 0,
  timezone TEXT, first_seen INTEGER, last_seen INTEGER, PRIMARY KEY (project, id)
);
CREATE TABLE IF NOT EXISTS changes (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, user_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'user',
  title TEXT NOT NULL, intent TEXT, summary TEXT, status TEXT NOT NULL DEFAULT 'draft', enabled INTEGER NOT NULL DEFAULT 1,
  current_version INTEGER, source_change TEXT, suggested INTEGER DEFAULT 0, last_url TEXT, last_ok_at INTEGER, repair_attempts INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS versions (
  change_id TEXT NOT NULL REFERENCES changes(id) ON DELETE CASCADE, version INTEGER NOT NULL,
  css TEXT, js TEXT, routes TEXT, anchors TEXT, checks TEXT, server TEXT, summary TEXT, reason TEXT, verified INTEGER DEFAULT 0,
  report TEXT, run_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (change_id, version)
);
CREATE TABLE IF NOT EXISTS hidden (project TEXT NOT NULL, user_id TEXT NOT NULL, change_id TEXT NOT NULL, PRIMARY KEY (project, user_id, change_id));
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, change_id TEXT, prompt TEXT,
  status TEXT NOT NULL, events TEXT, error TEXT, cost_usd REAL DEFAULT 0, turns INTEGER DEFAULT 0, model TEXT,
  started_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS store (
  project TEXT NOT NULL, user_id TEXT NOT NULL, change_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT, updated_at INTEGER,
  PRIMARY KEY (project, user_id, change_id, key)
);
CREATE TABLE IF NOT EXISTS health (
  id INTEGER PRIMARY KEY AUTOINCREMENT, change_id TEXT NOT NULL, version INTEGER, user_id TEXT, status TEXT, details TEXT, url TEXT, at INTEGER
);
CREATE TABLE IF NOT EXISTS snapshots (change_id TEXT PRIMARY KEY, url TEXT, context TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, user_id TEXT, text TEXT NOT NULL, url TEXT, run_id TEXT, status TEXT DEFAULT 'open', created_at INTEGER
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT, source TEXT, change_id TEXT, read INTEGER DEFAULT 0, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, user_id TEXT, to_addr TEXT, subject TEXT, text TEXT, html TEXT, change_id TEXT, status TEXT, error TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS fn_runs (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, user_id TEXT, change_id TEXT, name TEXT, trigger TEXT, status TEXT, ms INTEGER, logs TEXT, error TEXT, result TEXT, at INTEGER
);
CREATE TABLE IF NOT EXISTS promotions (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, change_id TEXT NOT NULL, branch TEXT, status TEXT, summary TEXT, diffstat TEXT, patch TEXT, error TEXT, events TEXT, created_at INTEGER, finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS data_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, connector TEXT, op TEXT, tables TEXT, rows INTEGER, ms INTEGER,
  user_id TEXT, change_id TEXT, source TEXT, dry_run INTEGER DEFAULT 0, ok INTEGER, error TEXT, at INTEGER
);
CREATE TABLE IF NOT EXISTS settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT, updated_at INTEGER, PRIMARY KEY (scope, key));
CREATE TABLE IF NOT EXISTS instances (id TEXT PRIMARY KEY, host TEXT, pid INTEGER, version TEXT, started_at INTEGER, seen_at INTEGER);
CREATE TABLE IF NOT EXISTS presence (instance_id TEXT NOT NULL, project TEXT NOT NULL, user_id TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (instance_id, project, user_id));
CREATE TABLE IF NOT EXISTS claims (key TEXT PRIMARY KEY, instance_id TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS bus (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, origin TEXT, payload TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, tenant TEXT, kind TEXT NOT NULL, status TEXT NOT NULL, input TEXT, result TEXT, error TEXT,
  created_by TEXT, instance_id TEXT, started_at INTEGER, finished_at INTEGER
);
`;

// Columns added after the first release; each is applied once to older databases.
const MIGRATIONS = [
  ['users', 'claims', 'TEXT'],
  ['runs', 'input_tokens', 'INTEGER'],
  ['runs', 'output_tokens', 'INTEGER'],
  ['runs', 'provider', 'TEXT'],
  ['runs', 'instance_id', 'TEXT'],
  ['users', 'tenant', 'TEXT'],
  ['changes', 'tenant', 'TEXT'],
  ['outbox', 'attempts', 'INTEGER'],
  ['promotions', 'pr_url', 'TEXT'],
  ['changes', 'has_schedule', 'INTEGER'],
];

const INDEXES = [
  'changes_user ON changes(project, user_id)',
  'changes_scope ON changes(project, scope)',
  'changes_source ON changes(source_change)',
  'runs_user ON runs(project, user_id, started_at)',
  'runs_project ON runs(project, started_at)',
  'runs_change ON runs(change_id)',
  'runs_status ON runs(status)',
  'store_change ON store(change_id)',
  'health_change ON health(change_id, at)',
  'health_at ON health(at)',
  'requests_project ON requests(project, created_at)',
  'notifications_user ON notifications(project, user_id, created_at)',
  'outbox_user ON outbox(project, user_id, created_at)',
  'outbox_project ON outbox(project, created_at)',
  'fn_runs_change ON fn_runs(change_id, at)',
  'fn_runs_project ON fn_runs(project, at)',
  'promotions_project ON promotions(project, created_at)',
  'data_log_project ON data_log(project, at)',
  'users_seen ON users(project, last_seen)',
  'jobs_project ON jobs(project, started_at)',
  'claims_at ON claims(at)',
  'bus_at ON bus(at)',
  // background work stays cheap on large tables: cleanup, schedules, email retries and retention
  "changes_repairing ON changes(status) WHERE status = 'repairing'",
  "changes_draft ON changes(updated_at) WHERE status = 'draft'",
  'changes_sched ON changes(has_schedule) WHERE has_schedule = 1',
  "outbox_failed ON outbox(created_at) WHERE status = 'failed'",
  'runs_started ON runs(started_at)',
  'fn_runs_at ON fn_runs(at)',
  'data_log_at ON data_log(at)',
  'outbox_created ON outbox(created_at)',
  'notifications_created ON notifications(created_at)',
  'requests_created ON requests(created_at)',
];

const SCHEMA_LOCK = 72635401; // pg advisory lock id: one server sets up the schema at a time

export const isPostgresUrl = (u) => /^postgres(ql)?:\/\//i.test(String(u || ''));

// Values both drivers accept: undefined → NULL, booleans → 1/0, objects → JSON.
function param(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Uint8Array)) return JSON.stringify(v);
  return v;
}

// "?" placeholders → "$1, $2…", leaving quoted strings and identifiers alone.
export function toPgPlaceholders(sql) {
  let out = ''; let n = 0; let quote = null;
  for (const ch of sql) {
    if (quote) { out += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    out += ch === '?' ? `$${++n}` : ch;
  }
  return out;
}

export async function openDb(target, opts = {}) {
  const t = typeof target === 'object' && target ? target.url : target;
  if (isPostgresUrl(t)) return openPostgres(t, { ...(typeof target === 'object' ? target : {}), ...opts });
  return openSqlite(String(t || ':memory:').replace(/^sqlite:(\/\/)?/i, ''), opts);
}

// Network filesystems (NFS and so EFS, SMB/CIFS and so Azure Files) don't give SQLite the locking WAL mode needs.
const NETWORK_FS = new Map([[0x6969, 'NFS'], [0x517b, 'SMB'], [0xff534d42, 'CIFS'], [0xfe534d42, 'SMB2'], [0x01021997, 'a 9P share'], [0x65735546, 'FUSE']]);
export function networkFilesystem(dir) {
  if (process.platform !== 'linux') return null;
  try { const t = fs.statfsSync(dir).type >>> 0; return NETWORK_FS.get(t) || null; } catch (_) { return null; }
}

// ---------- SQLite ----------
function openSqlite(file, { log = console } = {}) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const net = networkFilesystem(path.dirname(file));
    if (net && process.env.LIQUID_SQLITE_NETWORK_OK !== '1') log.warn(`[liquid] the SQLite file ${file} is on ${net}. SQLite can corrupt data on network storage (EFS, Azure Files, NFS shares); use PostgreSQL (LIQUID_DATABASE_URL), or a local disk.`);
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  db.exec(TABLES);
  let addedSchedule = false;
  for (const [table, column, type] of MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`); if (column === 'has_schedule') addedSchedule = true; }
  }
  for (const ix of INDEXES) db.exec(`CREATE INDEX IF NOT EXISTS ${ix}`);
  void addedSchedule;
  backfillSchedules(db);
  const stmts = new Map();
  const prep = (sql) => { let s = stmts.get(sql); if (!s) { s = db.prepare(sql); stmts.set(sql, s); } return s; };
  const exec = {
    run: (sql, p) => ({ changes: Number(prep(sql).run(...p.map(param)).changes) }),
    get: (sql, p) => prep(sql).get(...p.map(param)),
    all: (sql, p) => prep(sql).all(...p.map(param)),
  };
  // One connection: while a transaction is open, other queries wait for it so they never land inside it.
  let gate = null;
  const free = async () => { while (gate) await gate; };
  const inTx = { run: async (sql, ...p) => exec.run(sql, p), get: async (sql, ...p) => exec.get(sql, p), all: async (sql, ...p) => exec.all(sql, p) };
  const api = {
    dialect: 'sqlite', shared: false, label: file === ':memory:' ? 'SQLite (in memory)' : `SQLite (${file})`,
    async run(sql, ...p) { if (gate) await free(); return exec.run(sql, p); },
    async get(sql, ...p) { if (gate) await free(); return exec.get(sql, p); },
    async all(sql, ...p) { if (gate) await free(); return exec.all(sql, p); },
    async tx(fn) {
      await free();
      let release; gate = new Promise((r) => { release = r; });
      db.exec('BEGIN IMMEDIATE');
      try { const out = await fn(inTx); db.exec('COMMIT'); return out; } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; } finally { gate = null; release(); }
    },
    async ping() { exec.get('SELECT 1 AS ok', []); return true; },
    listen: null, notify: null,
    async close() { db.close(); },
  };
  return withHelpers(api);
}

// ---------- PostgreSQL ----------
export function pgSsl(mode, ca) {
  const m = String(mode || '').toLowerCase();
  const caText = ca ? (String(ca).includes('BEGIN CERTIFICATE') ? String(ca) : fs.readFileSync(String(ca), 'utf8')) : null;
  if (caText) return { ca: caText, rejectUnauthorized: m !== 'no-verify' };
  if (!m || m === 'auto') return undefined;
  if (['off', 'disable', 'false', '0'].includes(m)) return false;
  if (['require', 'no-verify', 'true', '1', 'prefer'].includes(m)) return { rejectUnauthorized: false };
  if (['verify', 'verify-full', 'verify-ca'].includes(m)) return { rejectUnauthorized: true };
  throw new Error(`database ssl must be off, require, no-verify or verify (got "${mode}")`);
}

async function openPostgres(url, { schema = null, poolSize = 10, ssl = null, ca = null, connectTimeoutMs = 10000, startupWaitMs = 60000, queryTimeoutMs = Number(process.env.LIQUID_DB_QUERY_TIMEOUT_MS) || 60000, statementTimeoutMs = Number(process.env.LIQUID_DB_STATEMENT_TIMEOUT_MS) || 0, log = console } = {}) {
  const pg = (await import('pg')).default;
  const u = new URL(url);
  // ?schema=… (ours) and ?sslmode=… are read here; pg gets a clean connection string.
  schema = schema || u.searchParams.get('schema') || null;
  const sslmode = ssl || u.searchParams.get('sslmode') || u.searchParams.get('ssl');
  for (const k of ['schema', 'sslmode', 'ssl', 'sslrootcert']) u.searchParams.delete(k);
  if (schema && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) throw new Error(`database schema "${schema}" must be a plain identifier`);
  const sslOpt = pgSsl(sslmode, ca);
  // Our own type parsers (not the pg-wide defaults, which data connectors also use): BIGINT and NUMERIC as numbers.
  const num = (v) => (v === null ? null : Number(v));
  const types = { getTypeParser: (oid, format) => (oid === 20 || oid === 1700 ? num : pg.types.getTypeParser(oid, format)) };
  const config = {
    connectionString: u.toString(), max: Math.max(2, Number(poolSize) || 10), types, application_name: 'liquid',
    connectionTimeoutMillis: connectTimeoutMs, idleTimeoutMillis: 30000, keepAlive: true, keepAliveInitialDelayMillis: 10000,
    // A database that stops answering (a failover that leaves dead connections behind) fails requests after this
    // long instead of hanging them; statement_timeout is optional because poolers may refuse startup options.
    query_timeout: queryTimeoutMs,
    ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs, idle_in_transaction_session_timeout: Math.max(statementTimeoutMs, 60000) } : {}),
    ...(sslOpt !== undefined ? { ssl: sslOpt } : {}),
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  };
  const pool = new pg.Pool(config);
  pool.on('error', (e) => log.warn('[liquid] database connection dropped:', e.message));
  const where = `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}${schema ? ` (schema ${schema})` : ''}`;

  // A database that is still starting (common in Kubernetes and docker compose) gets a minute before we give up.
  const started = Date.now(); let client;
  for (let attempt = 1; ; attempt++) {
    try { client = await pool.connect(); break; } catch (e) {
      if (Date.now() - started > startupWaitMs || /password|authentication|does not exist|no pg_hba|certificate|SSL/i.test(e.message)) throw new Error(`Could not connect to PostgreSQL at ${where}: ${e.message}`);
      if (attempt === 1 || attempt % 5 === 0) log.warn(`[liquid] waiting for PostgreSQL at ${where}: ${e.message}`);
      await new Promise((r) => setTimeout(r, Math.min(5000, 500 * attempt)));
    }
  }
  // Schema setup. Only what is missing is created, so a normal start takes no table locks at all (ALTER TABLE and
  // CREATE INDEX lock even when there is nothing to do, and would queue behind a long report or pg_dump). Tables and
  // columns are created in one transaction under a transaction-scoped advisory lock (safe through PgBouncer) with a
  // lock timeout and retries; new indexes are built CONCURRENTLY, so a large table stays writable meanwhile.
  let broken = null; const onErr = (e) => { broken = e; };
  client.on('error', onErr);
  try {
    if (schema && !(await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema])).rows.length) await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    const ddl = TABLES.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'BIGSERIAL PRIMARY KEY').replace(/\bINTEGER\b/g, 'BIGINT').replace(/\bREAL\b/g, 'DOUBLE PRECISION');
    const wantTables = Array.from(TABLES.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)).map((m) => m[1]);
    const missing = async (q) => {
      const tables = new Set((await q.query('SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()')).rows.map((r) => r.table_name));
      const cols = new Set((await q.query('SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()')).rows.map((r) => `${r.table_name}.${r.column_name}`));
      return { tables: wantTables.filter((t) => !tables.has(t)), columns: MIGRATIONS.filter(([t, c]) => !cols.has(`${t}.${c}`)) };
    };
    let need = await missing(client);
    for (let attempt = 1; need.tables.length || need.columns.length; attempt++) {
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`);
        need = await missing(client); // another server may have just done it
        if (need.tables.length) await client.query(ddl);
        for (const [table, column, type] of need.columns) await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type === 'INTEGER' ? 'BIGINT' : type}`);
        await client.query('COMMIT');
        break;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        if (broken || attempt >= 12 || !/lock timeout|deadlock|could not obtain lock|55P03|40P01/i.test(`${e.code} ${e.message}`)) throw e;
        log.warn(`[liquid] database tables are busy (${e.message}); setting up the schema again in a few seconds`);
        await new Promise((r) => setTimeout(r, Math.min(10000, 1000 * attempt)));
      }
    }
    // (an index left INVALID by an interrupted concurrent build is dropped and built again)
    const ixRows = (await client.query("SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema()")).rows;
    const haveIx = new Set(ixRows.filter((r) => r.valid).map((r) => r.name));
    for (const r of ixRows) if (!r.valid) { try { await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${r.name.replace(/"/g, '')}"`); } catch (e) { if (broken) throw e; } }
    for (const ix of INDEXES) {
      const name = ix.split(/\s+/)[0];
      if (haveIx.has(name)) continue;
      try { await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ix}`); }
      catch (e) { if (broken) throw e; log.warn(`[liquid] could not create index ${name} (${e.message}); it will be tried again on the next start`); }
    }
    await backfillSchedules(client);
  } finally {
    client.off('error', onErr);
    client.release(broken || undefined);
  }

  const texts = new Map();
  const text = (sql) => { let t = texts.get(sql); if (!t) { t = toPgPlaceholders(sql); texts.set(sql, t); } return t; };
  const q = async (c, sql, p) => {
    try { return await c.query(text(sql), p.map(param)); } catch (e) { e.message = `${e.message} (SQL: ${sql.replace(/\s+/g, ' ').slice(0, 140)})`; throw e; }
  };
  const bind = (c) => ({
    run: async (sql, ...p) => ({ changes: (await q(c, sql, p)).rowCount }),
    get: async (sql, ...p) => (await q(c, sql, p)).rows[0],
    all: async (sql, ...p) => (await q(c, sql, p)).rows,
  });
  const listeners = [];
  const api = {
    dialect: 'postgres', shared: true, label: `PostgreSQL (${where})`,
    ...bind(pool),
    async tx(fn) {
      const c = await pool.connect();
      // A connection lost mid-transaction emits 'error' on the client (unhandled, it would crash the server); the
      // client is then thrown away instead of going back to the pool.
      let broken = null; const onErr = (e) => { broken = e; };
      c.on('error', onErr);
      try { await c.query('BEGIN'); const out = await fn(bind(c)); await c.query('COMMIT'); return out; }
      catch (e) { if (!broken) { try { await c.query('ROLLBACK'); } catch (re) { broken = re; } } throw e; }
      finally { c.off('error', onErr); c.release(broken || undefined); }
    },
    async ping() { await pool.query({ text: 'SELECT 1', query_timeout: 3000 }); return true; },
    // LISTEN needs a session of its own. Through a transaction-mode pooler (PgBouncer, Supabase :6543) it can't work;
    // callers fall back to polling, so this only makes things faster.
    async listen(channel, onNotify, onState = () => {}) {
      let stopped = false; let c = null; let delay = 1000; let misses = 0;
      const connect = async () => {
        if (stopped) return;
        c = new pg.Client({ ...config, types: undefined, query_timeout: undefined });
        c.on('notification', (m) => { if (m.channel === channel && !String(m.payload).startsWith('__liquid_ping__')) onNotify(m.payload); });
        c.on('error', () => {});
        c.on('end', () => { if (stopped) return; onState(false); setTimeout(connect, delay = Math.min(delay * 2, 30000)).unref(); });
        try {
          await c.connect(); await c.query(`LISTEN ${channel}`);
          // Through a transaction-mode pooler LISTEN "works" but nothing ever arrives: prove it with a ping first.
          const token = `__liquid_ping__${Math.random().toString(36).slice(2)}`;
          const heard = new Promise((resolve) => { const on = (m) => { if (m.payload === token) { c.off('notification', on); resolve(true); } }; c.on('notification', on); setTimeout(() => { c.off('notification', on); resolve(false); }, 3000).unref?.(); });
          await pool.query('SELECT pg_notify($1, $2)', [channel, token]);
          if (!(await heard)) {
            // Through a pooler this never works; a slow database may just be recovering: try again later, less often.
            misses++;
            onState(false, new Error('notifications do not arrive (a transaction-mode pooler?)'));
            try { c.removeAllListeners('end'); await c.end(); } catch (_) {}
            if (!stopped) setTimeout(connect, Math.min(60000 * misses, 15 * 60000)).unref();
            return;
          }
          misses = 0;
          delay = 1000; onState(true);
        } catch (e) { onState(false, e); try { await c.end(); } catch (_) {} }
      };
      await connect();
      const stop = async () => { stopped = true; try { if (c) await c.end(); } catch (_) {} };
      listeners.push(stop);
      return stop;
    },
    async notify(channel, payload = '') { await pool.query('SELECT pg_notify($1, $2)', [channel, String(payload)]); },
    async close() { for (const stop of listeners.splice(0)) await stop(); await pool.end(); },
  };
  return withHelpers(api);
}

// Changes with scheduled functions are flagged, so the periodic schedule sync reads a few rows instead of joining
// every change with its version. Existing installs fill the flag once, when the column is added.
// It runs on every start and only touches rows not decided yet (NULL), so an upgrade interrupted half-way (or a server
// that lost the race to add the column) still ends up with every change flagged.
async function backfillSchedules(q) {
  const sql = "UPDATE changes SET has_schedule = CASE WHEN current_version IS NOT NULL AND EXISTS (SELECT 1 FROM versions v WHERE v.change_id = changes.id AND v.version = changes.current_version AND v.server LIKE '%\"schedule\"%') THEN 1 ELSE 0 END WHERE has_schedule IS NULL AND current_version IS NOT NULL";
  if (q.query) await q.query(sql); else q.exec(sql);
}

function withHelpers(api) {
  return Object.assign(api, {
    async kvGet(key) { const r = await api.get('SELECT value FROM kv WHERE key = ?', key); return r ? r.value : null; },
    async kvSet(key, value) { await api.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value); },
    // Store a value only if none exists, and return whichever value won (several servers may start at once).
    async kvInit(key, value) {
      await api.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', key, value);
      return api.kvGet(key);
    },
    // True for exactly one caller per key: how several servers agree on who runs a scheduled job or a cleanup.
    async claim(key, instanceId = null) {
      const r = await api.run('INSERT INTO claims (key, instance_id, at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING', key, instanceId, Date.now());
      return r.changes === 1;
    },
  });
}

export const uid = (prefix = '') => prefix + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
export const now = () => Date.now();
export const j = (v) => (v === undefined ? null : JSON.stringify(v));
export const pj = (s, fallback = null) => { if (s == null) return fallback; try { return JSON.parse(s); } catch (_) { return fallback; } };
