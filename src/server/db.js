// Storage. Two backends behind one small async API:
//   - SQLite (Node's built-in node:sqlite): one file, the default (.liquid/liquid.db). One Liquid server.
//   - PostgreSQL: set database.url / LIQUID_DATABASE_URL to postgres://…. Several Liquid servers can share it, and it
//     suits platforms whose disk is wiped on every deploy.
// SQL is written once, in the subset both understand, with "?" placeholders (rewritten to $1, $2… for Postgres).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { wellFormed } from '../shared/text.js';
import { processMetric } from './metrics.js';

const SCHEMA = `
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
CREATE TABLE IF NOT EXISTS hook_outbox (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, hook TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER DEFAULT 0,
  next_at INTEGER, locked_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER
);
CREATE TABLE IF NOT EXISTS liquid_audit (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, tenant TEXT, at INTEGER NOT NULL, action TEXT, target TEXT, actor TEXT, detail TEXT
);
CREATE TABLE IF NOT EXISTS liquid_revocations (project TEXT NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, user_id));
`;
// (Tables added later carry a liquid_ prefix where an app sharing the schema might well have its own of that name:
// a same-named table that isn't Liquid's stops Liquid from starting.)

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
  // who an audience reaches (gradual rollout), JSON; NULL = everyone the change is for
  ['changes', 'audience', 'TEXT'],
  // who supplied a page snapshot (it was inside the context JSON before; old rows are read from there)
  ['snapshots', 'supplied_by', 'TEXT'],
  ['snapshots', 'supplied_by_owner', 'INTEGER'],
  // a client-made id for POST /v1/runs: a retried request answers with the run it started (unique per person)
  ['runs', 'request_id', 'TEXT'],
  // a counter per stored value, so a stale replayed write can be refused (NULL on older rows: read it as 0)
  ['store', 'version', 'INTEGER'],
  // who asked and from where, for each audit entry (a security log system correlates them with its own records)
  ['liquid_audit', 'request_id', 'TEXT'],
  ['liquid_audit', 'ip', 'TEXT'],
  // the order audit entries were written in, for GET /v1/admin/audit?after= (PostgreSQL only; SQLite's rowid does the
  // same job). An identity column, not BIGSERIAL: a runtime role with INSERT on the table needs no grant on its sequence.
  // The rows already there are numbered in the order they were read before (time, then id).
  // (A fourth item names the only database a column is for; a fifth is SQL run once, right after the column is added.)
  // which session secrets (and settings keys) each server accepts: short fingerprints, JSON (NULL: an older server)
  ['instances', 'keys', 'TEXT'],
  ['instances', 'skeys', 'TEXT'],
  ['liquid_audit', 'seq', 'BIGINT GENERATED BY DEFAULT AS IDENTITY', 'postgres',
    "UPDATE liquid_audit SET seq = o.n FROM (SELECT id, row_number() OVER (ORDER BY at, id) AS n FROM liquid_audit) o WHERE o.id = liquid_audit.id; SELECT setval(pg_get_serial_sequence('liquid_audit', 'seq'), (SELECT COALESCE(MAX(seq), 0) FROM liquid_audit) + 1, false)"],
];
const migrationsFor = (dialect) => MIGRATIONS.filter((m) => !m[3] || m[3] === dialect);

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
  // a person's own changes (the page-load list, the people list's counts): with only (project, user_id) and
  // (project, scope) the planners of both databases often pick the latter and read every change of a big project
  'changes_user_scope ON changes(project, user_id, scope)',
  // one person's records, for export and erasure
  'health_user ON health(user_id)',
  'data_log_user ON data_log(project, user_id)',
  'fn_runs_user ON fn_runs(project, user_id)',
  'requests_user ON requests(project, user_id)',
  'snapshots_supplied ON snapshots(supplied_by)',
  'hook_outbox_due ON hook_outbox(status, next_at)',
  'hook_outbox_created ON hook_outbox(created_at)',
  // each receiver's oldest undelivered event (strict order per receiver: the head of its queue)
  'hook_outbox_head ON hook_outbox(project, hook, status, created_at)',
  'liquid_audit_project ON liquid_audit(project, at)',
  'liquid_audit_tenant ON liquid_audit(project, tenant, at)',
  'liquid_audit_at ON liquid_audit(at)',
  // one run per client request id (POST /v1/runs requestId), and a person's spend across every project
  'UNIQUE runs_request ON runs(project, user_id, request_id) WHERE request_id IS NOT NULL',
  'runs_person ON runs(user_id, started_at)',
];
// PostgreSQL's too: following the audit log in write order (?after=), for one project and for every project.
const PG_INDEXES = [...INDEXES, 'liquid_audit_seq ON liquid_audit(seq)', 'liquid_audit_project_seq ON liquid_audit(project, seq)'];
// "name ON table(…)" or "UNIQUE name ON …" -> its CREATE INDEX statement (concurrently: built without blocking writes).
const indexSql = (ix, concurrently = false) => (ix.startsWith('UNIQUE ') ? `CREATE UNIQUE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS ${ix.slice(7)}` : `CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS ${ix}`);
const indexName = (ix) => ix.replace(/^UNIQUE /, '').split(/\s+/)[0];

const SCHEMA_LOCK = 72635401; // pg advisory lock id: one server sets up the schema at a time

// Each table's columns as first created (later ones come from MIGRATIONS): how a table is told apart from an app's
// own table of the same name when Liquid shares a database (and schema) with the app.
const splitTop = (s) => { const out = []; let depth = 0; let cur = ''; for (const ch of s) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && !depth) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out; };
export const BASE_COLUMNS = new Map(Array.from(SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\);\n/g)).map(([, t, body]) => [t, splitTop(body).map((s) => s.trim().split(/\s+/)[0]).filter((c) => c && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)$/i.test(c))]));
const indexTable = (ix) => (ix.match(/ ON (\w+)\(/) || [])[1];
// Every table, in an order a copy can follow (a table comes after the ones it references), for `liquid db copy`,
// backups and checks. EPHEMERAL_TABLES hold only what servers use while they run (claims, the bus, presence,
// instances): a copy may skip them.
export const TABLES = Array.from(BASE_COLUMNS.keys());
export const EPHEMERAL_TABLES = ['instances', 'presence', 'claims', 'bus'];

// LIQUID_DB_MIGRATE=off: this server never changes the schema (a role that may read and write rows but not own the
// tables); it checks the schema and refuses to start when anything is missing.
export const OUT_OF_DATE = 'The database schema is out of date: run `liquid db migrate` with a role that owns the tables.';
const migrateFromEnv = () => !/^(off|0|false|no)$/i.test(String(process.env.LIQUID_DB_MIGRATE || '').trim());
// A permission error while changing the schema, said in terms of what to do about it.
function permissionHint(e, where) {
  const m = String((e && e.message) || e);
  if (!(e && (e.code === '42501' || /must be owner|permission denied/i.test(m)))) return null;
  const owner = m.match(/must be owner of (?:table|relation|index) (\S+)/i);
  const denied = m.match(/permission denied for (schema|database|table|relation) (\S+)/i);
  const need = owner ? `ownership of table ${owner[1]} (ALTER TABLE and CREATE INDEX need the table's owner)` : denied ? `${/schema|database/i.test(denied[1]) ? 'CREATE' : 'ALL'} privilege on ${denied[1].toLowerCase()} ${denied[2]}` : 'the right to change the schema';
  return new Error(`Liquid could not update its database schema at ${where}: ${m.split(' (SQL:')[0]}. The database user lacks ${need}. Run \`liquid db migrate\` once with a role that owns Liquid's tables, then start the server with LIQUID_DB_MIGRATE=off so it never changes the schema itself.`);
}

export const isPostgresUrl = (u) => /^postgres(ql)?:\/\//i.test(String(u || ''));

// Values both drivers accept: undefined → NULL, booleans → 1/0, objects → JSON. Every value written goes through
// here, so text is made storable once for both: NUL characters (PostgreSQL refuses them in text) and lone surrogates
// (half an emoji, from a cut string) become U+FFFD. JSON.stringify already escapes both.
function param(v) {
  if (v === undefined) return null;
  if (typeof v === 'string') return v.includes('\u0000') || !v.isWellFormed() ? wellFormed(v) : v;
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

// What a database error means for the request that met it: null (a bug, a constraint: a plain 500), or the database
// being away ('database-unavailable': refused, reset, timed out, too many connections, an admin shutdown, a failover;
// SQLite busy after its retries, an I/O error, a file it can't open), read-only (a write reached a replica, a provider's
// read-only mode, a read-only SQLite file) or full (no disk space). app.js answers those with 503 + Retry-After.
const PG_UNAVAILABLE = new Set(['53300', '57P01', '57P02', '57P03', '53000', '58000', '58030']);
const NET_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED']);
export function connectionError(e) {
  if (!e || typeof e !== 'object') return null;
  const code = String(e.code || '');
  const msg = String(e.message || '');
  const sqlite = Number.isInteger(e.errcode) ? e.errcode & 0xff : null; // node:sqlite: the (extended) result code
  if (code === '25006' || code === 'LIQUID_DB_READ_ONLY' || e.readOnly === true || sqlite === 8 || /SQLITE_READONLY|readonly database|read-only transaction/i.test(msg)) return 'database-read-only';
  if (code === '53100' || code === 'ENOSPC' || sqlite === 13 || /SQLITE_FULL|database or disk is full|no space left on device/i.test(msg)) return 'database-full';
  if (PG_UNAVAILABLE.has(code) || /^08/.test(code) || NET_CODES.has(code) || (e.cause && NET_CODES.has(String(e.cause.code || '')))) return 'database-unavailable';
  if (sqlite === 5 || sqlite === 6 || sqlite === 10 || sqlite === 14 || /SQLITE_(BUSY|LOCKED|IOERR|CANTOPEN)|database is locked|disk I\/O error|unable to open database file/i.test(msg)) return 'database-unavailable';
  if (/Connection terminated|timeout exceeded when trying to connect|Query read timeout|Connection ended unexpectedly|server closed the connection unexpectedly|Client has encountered a connection error|the database system is (starting up|shutting down|in recovery mode)|terminating connection due to administrator command|too many clients|remaining connection slots are reserved|Cannot use a pool after calling end/i.test(msg)) return 'database-unavailable';
  return null;
}

// SQLite on a disk that a platform wipes (every deploy, every restart) loses every change, setting and person. Heroku
// (DYNO) and Cloud Run (K_SERVICE: in memory, one per instance) always do; Render, Railway and Fly.io unless the data
// folder is a mounted volume (another device than /, or Railway's volume path). null when the storage is safe, is
// PostgreSQL, or LIQUID_EPHEMERAL_OK=1 says the operator knows; else { platform, level: 'loud' | 'warn', message }.
// The server logs it at start (openSqlite); `liquid doctor` reports it (config.js re-exports it).
export function ephemeralStorage(cfg = {}, env = process.env) {
  const db = cfg && cfg.database;
  const url = db && typeof db === 'object' ? db.url : db;
  if (url && isPostgresUrl(url)) return null;
  if (/^(1|true|yes|on)$/i.test(String(env.LIQUID_EPHEMERAL_OK || '').trim())) return null;
  const file = path.resolve(String((cfg && cfg.dataFile) || (url && !isPostgresUrl(url) ? String(url).replace(/^sqlite:(\/\/)?/i, '') : path.join((cfg && cfg.dataDir) || '.liquid', 'liquid.db'))));
  if (file === path.resolve(':memory:') || /:memory:$/.test(file)) return null;
  const dir = path.dirname(file);
  const fix = 'Use PostgreSQL (LIQUID_DATABASE_URL) or a persistent volume for LIQUID_DATA_DIR; LIQUID_EPHEMERAL_OK=1 silences this.';
  if (env.DYNO) return { platform: 'Heroku', level: 'loud', message: `[liquid] Liquid keeps its data in SQLite at ${file}, but Heroku wipes the disk on every deploy and restart (at least once a day): every change, setting and person would be lost. ${fix}` };
  if (env.K_SERVICE) return { platform: 'Cloud Run', level: 'loud', message: `[liquid] Liquid keeps its data in SQLite at ${file}, but Cloud Run's disk is in memory and belongs to one instance: it is lost on every restart and deploy, and each instance has its own (a session from one is refused by another). ${fix}` };
  const platform = env.RENDER ? 'Render' : (env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID) ? 'Railway' : env.FLY_APP_NAME ? 'Fly.io' : null;
  if (!platform) return null;
  let at = dir; while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  const vol = env.RAILWAY_VOLUME_MOUNT_PATH ? path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH) : null;
  if (vol && (dir === vol || dir.startsWith(vol + path.sep))) return null;
  try { if (fs.statSync(at).dev !== fs.statSync(path.parse(at).root).dev) return null; } catch (_) { return null; }
  return { platform, level: 'warn', message: `[liquid] Liquid keeps its data in SQLite at ${file}, which is not on a mounted volume: ${platform} replaces the disk on every deploy, so every change, setting and person would be lost. ${fix}` };
}
const ephemeralWarned = new Set();

// A SQLite file that can't be opened, said in terms of what to do: the file, LIQUID_DATA_DIR, the user Liquid runs as,
// who owns the folder, and the next step (OpenShift's random user, a volume owned by root, a damaged file, a full disk).
function sqliteStartError(e, file) {
  const m = String((e && e.message) || e);
  const sqlite = e && Number.isInteger(e.errcode) ? e.errcode & 0xff : null;
  const dir = path.dirname(file);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null; const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const who = uid != null ? `user ${uid}, group ${gid}` : 'the current user';
  let owner = ''; try { const st = fs.statSync(fs.existsSync(file) ? file : dir); owner = ` is owned by user ${st.uid}, group ${st.gid}`; } catch (_) { owner = ' does not exist'; }
  const where = process.env.LIQUID_DATA_DIR ? `LIQUID_DATA_DIR=${process.env.LIQUID_DATA_DIR}` : 'set LIQUID_DATA_DIR to choose another folder';
  let next;
  if (sqlite === 11 || sqlite === 26 || /malformed|not a database|file is encrypted|SQLITE_(CORRUPT|NOTADB)/i.test(m)) next = `The file is damaged: restore it from a backup (\`liquid db restore <backup>\`), or move it aside to start with an empty database.`;
  else if (sqlite === 13 || /disk is full|ENOSPC|no space/i.test(m)) next = 'The disk is full: free some space on it, or point LIQUID_DATA_DIR at a bigger volume.';
  else next = `Give the folder to that user (\`chown -R ${uid != null ? `${uid}:${gid}` : '<user>'} ${dir}\`; in Kubernetes set securityContext.fsGroup, on OpenShift use a volume its random user can write), or point LIQUID_DATA_DIR at a writable folder.`;
  return Object.assign(new Error(`Liquid could not open its SQLite database ${file} (${where}): ${m}. Liquid runs as ${who}; ${fs.existsSync(file) ? 'the file' : `the folder ${dir}`}${owner}. ${next}`), { code: 'LIQUID_SQLITE_OPEN', cause: e });
}

// Every open database, for the process-wide liquid_database_writable gauge (metrics.js).
const openDbs = new Set();
processMetric('liquid_database_writable', 'gauge', '1 when the database takes writes (SQLite: a tiny write at most every 30 s), 0 when it is unavailable, read-only or full', async () => {
  if (!openDbs.size) return [];
  const all = await Promise.all(Array.from(openDbs, (d) => d.writable().catch(() => ({ ok: false }))));
  return [{ value: all.every((r) => r && r.ok) ? 1 : 0 }];
});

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
// D6: a write that doesn't move a stored value's version (an older Liquid's upsert, a script) still bumps it, so a
// write based on what was read before it is refused as stale instead of overwriting it. Liquid's own writes set the
// version themselves (version = version + 1) and are left alone.
const SQLITE_STORE_TRIGGER = 'CREATE TRIGGER IF NOT EXISTS liquid_store_version AFTER UPDATE ON store FOR EACH ROW WHEN NEW.version IS OLD.version BEGIN UPDATE store SET version = COALESCE(OLD.version, 0) + 1 WHERE rowid = NEW.rowid; END';
const PG_STORE_TRIGGER = [
  'CREATE OR REPLACE FUNCTION liquid_store_version() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN IF NEW.version IS NOT DISTINCT FROM OLD.version THEN NEW.version := COALESCE(OLD.version, 0) + 1; END IF; RETURN NEW; END $fn$',
  'CREATE TRIGGER liquid_store_version BEFORE UPDATE ON store FOR EACH ROW EXECUTE PROCEDURE liquid_store_version()',
];
const PG_HAS_STORE_TRIGGER = "SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE t.tgname = 'liquid_store_version' AND c.relname = 'store' AND n.nspname = current_schema()";

function openSqlite(file, { log = console, migrate = migrateFromEnv() } = {}) {
  let db;
  const sqliteMigrate = () => {
    db.exec(SCHEMA);
    for (const [table, column, type] of migrationsFor('sqlite')) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    for (const ix of INDEXES) db.exec(indexSql(ix));
    db.exec(SQLITE_STORE_TRIGGER);
    backfillSchedules(db);
  };
  try {
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const net = networkFilesystem(path.dirname(file));
      if (net && process.env.LIQUID_SQLITE_NETWORK_OK !== '1') log.warn(`[liquid] the SQLite file ${file} is on ${net}. SQLite can corrupt data on network storage (EFS, Azure Files, NFS shares); use PostgreSQL (LIQUID_DATABASE_URL), or a local disk.`);
      // a disk the platform wipes: said loudly at every start, by every entry point (the CLI, embedders)
      const eph = ephemeralStorage({ dataFile: file }, process.env);
      if (eph && !ephemeralWarned.has(file)) { ephemeralWarned.add(file); log.warn(eph.message); }
    }
    db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    if (migrate) sqliteMigrate();
  } catch (e) {
    try { if (db) db.close(); } catch (_) {}
    if (file === ':memory:' || (e && e.code === 'LIQUID_SCHEMA_OUT_OF_DATE')) throw e;
    throw sqliteStartError(e, path.resolve(file));
  }
  if (!migrate) {
    const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const missingTables = TABLES.filter((t) => !have.has(t));
    const missingCols = migrationsFor('sqlite').filter(([t, c]) => have.has(t) && !db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c));
    if (missingTables.length || missingCols.length) { db.close(); throw Object.assign(new Error(`${OUT_OF_DATE} (missing: ${[...missingTables, ...missingCols.map(([t, c]) => `${t}.${c}`)].slice(0, 8).join(', ')})`), { code: 'LIQUID_SCHEMA_OUT_OF_DATE' }); }
  }
  // Query planner statistics: without them SQLite picks the wrong index for a person's changes on a big project (and
  // reads every change of it on each page load). Cheap (analysis_limit samples), at open and hourly (app.js).
  const optimize = () => { try { db.exec('PRAGMA analysis_limit = 1000; PRAGMA optimize = 0x10002;'); } catch (_) {} };
  optimize();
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
  // Can it take writes? A tiny write at most every 30 s (a failure is checked again after 5 s): a full disk or a file
  // that turned read-only shows up here, where a read (ping) would still succeed.
  let wrote = null; let writing = null;
  const writable = async () => {
    if (wrote && Date.now() - wrote.at < (wrote.r.ok ? 30000 : 5000)) return wrote.r;
    if (writing) return writing;
    writing = (async () => {
      let r;
      try { if (gate) await free(); exec.run("INSERT INTO kv (key, value) VALUES ('liquid:writable', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [String(Date.now())]); r = { ok: true }; }
      catch (e) { r = { ok: false, code: connectionError(e) || 'database-unavailable', message: e.message }; }
      wrote = { at: Date.now(), r }; writing = null;
      return r;
    })();
    return writing;
  };
  const api = {
    dialect: 'sqlite', shared: false, label: file === ':memory:' ? 'SQLite (in memory)' : `SQLite (${file})`,
    file: file === ':memory:' ? null : path.resolve(file),
    connectionError, writable,
    async run(sql, ...p) { if (gate) await free(); return exec.run(sql, p); },
    async get(sql, ...p) { if (gate) await free(); return exec.get(sql, p); },
    async all(sql, ...p) { if (gate) await free(); return exec.all(sql, p); },
    async tx(fn) {
      // (the wait and taking the gate in one step: with `await free()` two transactions waiting for a third could both
      // see it free and the second BEGIN would fail with "cannot start a transaction within a transaction")
      while (gate) await gate;
      let release; gate = new Promise((r) => { release = r; });
      db.exec('BEGIN IMMEDIATE');
      try { const out = await fn(inTx); db.exec('COMMIT'); return out; } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; } finally { gate = null; release(); }
    },
    async ping() { exec.get('SELECT 1 AS ok', []); return { ok: true, readOnly: false }; },
    async optimize() { if (gate) await free(); optimize(); },
    // `liquid db migrate`: the schema, columns and indexes (idempotent).
    async migrate() { if (gate) await free(); sqliteMigrate(); return { tables: TABLES.length, indexes: INDEXES.length }; },
    // node:sqlite is synchronous: a long job (retention, an erasure, an import) gives the event loop a turn between
    // statements with this, so other requests are served meanwhile.
    pause: () => new Promise((r) => setImmediate(r)),
    indexesReady: Promise.resolve(true),
    listen: null, notify: null,
    async close() { openDbs.delete(api); db.close(); },
  };
  openDbs.add(api);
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

// A URL that looks like a transaction pooler (Supabase's :6543, Neon's -pooler hosts, PgBouncer): LISTEN never hears
// anything through one, and session settings leak between clients.
export const looksPooled = (url) => { try { const u = new URL(url); return u.port === '6543' || /pooler|pgbouncer/i.test(u.hostname) || /pgbouncer|pooler/i.test(u.search); } catch (_) { return false; } };
let poolerHinted = false;

async function openPostgres(url, { schema = null, poolSize = 10, ssl = null, ca = null, connectTimeoutMs = 10000, startupWaitMs = 60000, queryTimeoutMs = Number(process.env.LIQUID_DB_QUERY_TIMEOUT_MS) || 60000, statementTimeoutMs = Number(process.env.LIQUID_DB_STATEMENT_TIMEOUT_MS) || 0, maxLifetimeSeconds = Number(process.env.LIQUID_DB_MAX_LIFETIME_S) || 300, indexes = true, migrate = migrateFromEnv(), directUrl = process.env.LIQUID_DATABASE_DIRECT_URL || null, log = console } = {}) {
  const pg = (await import('pg')).default;
  const u = new URL(url);
  // ?schema=… (ours) and ?sslmode=… are read here; pg gets a clean connection string.
  // (unquoted, as PostgreSQL reads search_path: "Liquid" means liquid)
  schema = (schema || u.searchParams.get('schema') || '').toLowerCase() || null;
  const sslmode = ssl || u.searchParams.get('sslmode') || u.searchParams.get('ssl');
  for (const k of ['schema', 'sslmode', 'ssl', 'sslrootcert']) u.searchParams.delete(k);
  if (schema && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`database schema "${schema}" must be a plain lowercase identifier`);
  const sslOpt = pgSsl(sslmode, ca);
  // Our own type parsers (not the pg-wide defaults, which data connectors also use): BIGINT and NUMERIC as numbers.
  const num = (v) => (v === null ? null : Number(v));
  const types = { getTypeParser: (oid, format) => (oid === 20 || oid === 1700 ? num : pg.types.getTypeParser(oid, format)) };
  const config = {
    connectionString: u.toString(), max: Math.max(2, Number(poolSize) || 10), types, application_name: 'liquid',
    connectionTimeoutMillis: connectTimeoutMs, idleTimeoutMillis: 30000, keepAlive: true, keepAliveInitialDelayMillis: 10000,
    // Connections are replaced every few minutes: after a failover whose DNS name moved to the new primary, no
    // connection stays on the old one (now a replica) for long.
    maxLifetimeSeconds,
    // A database that stops answering (a failover that leaves dead connections behind) fails requests after this
    // long instead of hanging them; statement_timeout is optional because poolers may refuse startup options.
    query_timeout: queryTimeoutMs,
    ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs, idle_in_transaction_session_timeout: Math.max(statementTimeoutMs, 60000) } : {}),
    ...(sslOpt !== undefined ? { ssl: sslOpt } : {}),
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  };
  const makePool = () => { const p = new pg.Pool(config); p.on('error', (e) => log.warn('[liquid] database connection dropped:', e.message)); return p; };
  let pool = makePool();
  const where = `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}${schema ? ` (schema ${schema})` : ''}`;
  // database.directUrl / LIQUID_DATABASE_DIRECT_URL: a direct (unpooled) connection to the same database, for what needs
  // a session of its own: LISTEN, schema changes and the background index builds. Everything else uses the pool (url).
  let direct = config; let directWhere = where;
  if (directUrl && directUrl !== url) {
    const d = new URL(directUrl);
    const dssl = d.searchParams.get('sslmode') || d.searchParams.get('ssl');
    for (const k of ['schema', 'sslmode', 'ssl', 'sslrootcert']) d.searchParams.delete(k);
    const dsslOpt = dssl ? pgSsl(dssl, ca) : sslOpt;
    direct = { ...config, connectionString: d.toString(), max: undefined, ...(dsslOpt !== undefined ? { ssl: dsslOpt } : {}) };
    directWhere = `${d.hostname}${d.port ? `:${d.port}` : ''}${d.pathname}`;
  } else if (looksPooled(url) && !poolerHinted) {
    poolerHinted = true;
    log.warn(`[liquid] the database URL (${u.hostname}${u.port ? `:${u.port}` : ''}) looks like a connection pooler: instant messages between servers (LISTEN) can't work through a transaction pooler, and background index builds may be cut off by its timeouts. Set LIQUID_DATABASE_DIRECT_URL (database.directUrl) to a direct connection to the same database (Supabase: the "Direct connection" string on port 5432; Neon: the host without -pooler) for those.`);
  }
  const usesDirect = direct !== config;

  // A database that is still starting (common in Kubernetes and docker compose) gets a minute before we give up.
  const started = Date.now(); let client;
  for (let attempt = 1; ; attempt++) {
    try { client = await pool.connect(); break; } catch (e) {
      if (Date.now() - started > startupWaitMs || /password|authentication|does not exist|no pg_hba|certificate|SSL/i.test(e.message)) throw new Error(`Could not connect to PostgreSQL at ${where}: ${e.message}`);
      if (attempt === 1 || attempt % 5 === 0) log.warn(`[liquid] waiting for PostgreSQL at ${where}: ${e.message}`);
      await new Promise((r) => setTimeout(r, Math.min(5000, 500 * attempt)));
    }
  }
  // With a direct URL the schema is set up through it (a pooler may drop session settings mid-transaction).
  if (usesDirect) {
    client.release();
    const dc = new pg.Client(direct);
    try { await dc.connect(); } catch (e) { await dc.end().catch(() => {}); await pool.end().catch(() => {}); throw new Error(`Could not connect to PostgreSQL at ${directWhere} (LIQUID_DATABASE_DIRECT_URL): ${e.message}`); }
    dc.release = () => { dc.end().catch(() => {}); };
    client = dc;
  }
  // Schema setup. Only what is missing is created, so a normal start takes no table locks at all (ALTER TABLE and
  // CREATE INDEX lock even when there is nothing to do, and would queue behind a long report or pg_dump). Tables and
  // columns are created in one transaction under a transaction-scoped advisory lock (safe through PgBouncer) with a
  // lock timeout and retries. A fresh database gets its indexes in that same transaction (its tables are empty and
  // nobody sees them yet); indexes added by an upgrade are built CONCURRENTLY in the background, by one server.
  let broken = null; const onErr = (e) => { broken = e; };
  client.on('error', onErr);
  let fresh = false;
  try {
    if (schema && !(await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema])).rows.length) await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    // A pooler that drops startup options (PgBouncer's ignore_startup_parameters = options) would silently put
    // Liquid's tables next to the app's: refuse instead.
    const cur = (await client.query('SELECT current_schema() AS s')).rows[0].s;
    if (schema && cur !== schema) throw new Error(`PostgreSQL at ${where}: the schema "${schema}" was not applied (the connection's schema is ${cur ? `"${cur}"` : 'unset'}). A connection pooler between Liquid and the database (PgBouncer with ignore_startup_parameters = options, a transaction pooler) drops it. Connect Liquid to the database directly or through a session pool, or, if the database user is Liquid's alone, run ALTER ROLE <user> SET search_path = ${schema}. See docs/troubleshooting.md.`);
    const ddl = SCHEMA.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'BIGSERIAL PRIMARY KEY').replace(/\bINTEGER\b/g, 'BIGINT').replace(/\bREAL\b/g, 'DOUBLE PRECISION');
    // Every relation in the schema (from the catalog, which also lists tables Liquid's user has no rights on), and
    // its columns.
    const catalog = async (q) => {
      const rels = new Map();
      for (const r of (await q.query("SELECT c.relname AS t, a.attname AS col FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped WHERE n.nspname = current_schema()")).rows) {
        if (!rels.has(r.t)) rels.set(r.t, new Set());
        if (r.col) rels.get(r.t).add(r.col);
      }
      return rels;
    };
    const missing = async (q) => {
      const rels = await catalog(q);
      // A table with one of Liquid's names but without its columns belongs to the app: Liquid would add columns to it
      // and write into it. A schema where Liquid never ran (no changes or versions of its own) must hold none of
      // Liquid's names at all.
      const foreign = Array.from(BASE_COLUMNS).filter(([t]) => rels.has(t)).map(([t, cols]) => ({ t, lacking: cols.filter((c) => !rels.get(t).has(c)) }));
      const ours = (t) => foreign.some((f) => f.t === t && !f.lacking.length);
      const firstRun = !ours('changes') || !ours('versions');
      const clash = foreign.filter((f) => f.lacking.length || firstRun);
      if (clash.length) {
        const list = clash.map((f) => (f.lacking.length ? `${f.t} (no ${f.lacking.slice(0, 3).map((c) => `"${c}"`).join(', ')} column${f.lacking.length > 1 ? 's' : ''})` : f.t)).join(', ');
        const here = firstRun ? '' : ` Liquid's own tables here can move with it: CREATE SCHEMA liquid; then ALTER TABLE <table> SET SCHEMA liquid; for ${foreign.filter((f) => !f.lacking.length).map((f) => f.t).join(', ')}.`;
        throw new Error(`PostgreSQL at ${where} already has ${clash.length === 1 ? 'a table' : 'tables'} named like Liquid's that ${clash.length === 1 ? 'is' : 'are'} not Liquid's: ${list}. Liquid would change ${clash.length === 1 ? 'it' : 'them'}, so it did not start. Give Liquid a schema of its own (LIQUID_DATABASE_SCHEMA=liquid, or ?schema=liquid in the URL) or a database of its own.${here} See docs/troubleshooting.md.`);
      }
      return { tables: Array.from(BASE_COLUMNS.keys()).filter((t) => !rels.has(t)), columns: migrationsFor('postgres').filter(([t, c]) => !(rels.get(t) || new Set()).has(c)) };
    };
    let need = await missing(client);
    if (!migrate && (need.tables.length || need.columns.length)) throw Object.assign(new Error(`${OUT_OF_DATE} (missing: ${[...need.tables, ...need.columns.map(([t, c]) => `${t}.${c}`)].slice(0, 8).join(', ')}; LIQUID_DB_MIGRATE=off)`), { code: 'LIQUID_SCHEMA_OUT_OF_DATE' });
    for (let attempt = 1; need.tables.length || need.columns.length; attempt++) {
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`);
        need = await missing(client); // another server may have just done it
        if (need.tables.length) await client.query(ddl);
        for (const [table, column, type, , then] of need.columns) {
          await client.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${type === 'INTEGER' ? 'BIGINT' : type}`);
          if (then && !need.tables.includes(table)) await client.query(then);
        }
        // indexes of the tables created just now: instant on empty tables, and nobody else can see them yet
        for (const ix of PG_INDEXES) if (need.tables.includes(indexTable(ix))) await client.query(indexSql(ix));
        await client.query('COMMIT');
        fresh = need.tables.length === BASE_COLUMNS.size;
        break;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        const hint = permissionHint(e, where);
        if (hint) throw Object.assign(hint, { code: 'LIQUID_SCHEMA_PERMISSION', cause: e });
        if (broken || attempt >= 12 || !/lock timeout|deadlock|could not obtain lock|55P03|40P01/i.test(`${e.code} ${e.message}`)) throw e;
        log.warn(`[liquid] database tables are busy (${e.message}); setting up the schema again in a few seconds`);
        await new Promise((r) => setTimeout(r, Math.min(10000, 1000 * attempt)));
      }
    }
    await backfillSchedules(client);
    // the store's version trigger (D6): checked without locks; added under the schema lock when missing
    if (migrate && !(await client.query(PG_HAS_STORE_TRIGGER)).rows.length) {
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`);
        if (!(await client.query(PG_HAS_STORE_TRIGGER)).rows.length) for (const sql of PG_STORE_TRIGGER) await client.query(sql);
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        if (broken) throw e;
        log.warn(`[liquid] could not add the store's version trigger (${e.message}); it is tried again at the next start (or run \`liquid db migrate\`)`);
      }
    }
  } catch (e) {
    // the start failed: close the pool too, or its idle connections keep the process (and the database) busy
    client.off('error', onErr);
    client.release(broken || undefined); client = null;
    await pool.end().catch(() => {});
    throw e;
  } finally {
    if (client) { client.off('error', onErr); client.release(broken || undefined); }
  }

  // A database that turned read-only (a failover left these connections on the old primary, now a replica, or the
  // provider set it read-only): every pooled connection is replaced, so the next ones look the address up again and
  // reach the new primary. At most every few seconds, backing off while it stays read-only.
  const retired = new Set(); let recycledAt = 0; let recycleGap = 5000;
  const recycle = (why) => {
    if (Date.now() - recycledAt < recycleGap) return false;
    recycleGap = recycledAt && Date.now() - recycledAt < recycleGap * 3 ? Math.min(recycleGap * 2, 60000) : 5000;
    recycledAt = Date.now();
    log.warn(`[liquid] ${why}: reconnecting to the database`);
    const old = pool; pool = makePool();
    retired.add(old); old.end().catch(() => {}).finally(() => retired.delete(old));
    return true;
  };
  const READ_ONLY = '25006'; // read_only_sql_transaction: a write reached a replica

  const texts = new Map();
  const text = (sql) => { let t = texts.get(sql); if (!t) { t = toPgPlaceholders(sql); texts.set(sql, t); } return t; };
  const q = async (c, sql, p) => {
    try { return await c.query(text(sql), p.map(param)); } catch (e) {
      if (e.code === READ_ONLY) recycle('a write reached a read-only database (a failover?)');
      e.message = `${e.message} (SQL: ${sql.replace(/\s+/g, ' ').slice(0, 140)})`; throw e;
    }
  };
  const bind = (c) => ({
    run: async (sql, ...p) => ({ changes: (await q(c, sql, p)).rowCount }),
    get: async (sql, ...p) => (await q(c, sql, p)).rows[0],
    all: async (sql, ...p) => (await q(c, sql, p)).rows,
  });
  const current = { query: (...a) => pool.query(...a) }; // always the pool in use now (it is replaced after a failover)
  const listeners = [];
  // With LIQUID_DB_MIGRATE=off this server builds no indexes either (CREATE INDEX needs the table's owner).
  const builder = indexes && migrate ? indexBuilder({ pg, config: direct, pool: current, log, skipFirstPass: fresh, resetAfter: !usesDirect }) : { ready: Promise.resolve(true), stop: async () => {}, buildAll: null };
  // Takes writes? ping() (it checks for a read-only database), at most 3 s, never throwing; concurrent callers share one.
  let pinging = null;
  const writable = () => {
    if (pinging) return pinging;
    pinging = Promise.race([api.ping().then(() => ({ ok: true })), new Promise((_, rej) => { const tm = setTimeout(() => rej(Object.assign(new Error('the database did not answer within 3 s'), { code: 'ETIMEDOUT' })), 3000); tm.unref?.(); })])
      .catch((e) => ({ ok: false, code: connectionError(e) || 'database-unavailable', message: e.message }))
      .finally(() => { pinging = null; });
    return pinging;
  };
  const api = {
    dialect: 'postgres', shared: true, label: `PostgreSQL (${where})`,
    connectionError, writable, direct: usesDirect,
    ...bind(current),
    async tx(fn) {
      const c = await pool.connect();
      // A connection lost mid-transaction emits 'error' on the client (unhandled, it would crash the server); the
      // client is then thrown away instead of going back to the pool. So is one that turned out to be read-only.
      let broken = null; const onErr = (e) => { broken = e; };
      c.on('error', onErr);
      try { await c.query('BEGIN'); const out = await fn(bind(c)); await c.query('COMMIT'); return out; }
      catch (e) { if (!broken && e && e.code === READ_ONLY) broken = e; if (!broken) { try { await c.query('ROLLBACK'); } catch (re) { broken = re; } } throw e; }
      finally { c.off('error', onErr); c.release(broken || undefined); }
    },
    // For readiness and metrics: resolves { ok: true, readOnly: false } when the database takes writes. A database
    // that answers but is read-only (a replica, recovery after a failover, a provider's read-only mode) gets one retry
    // on fresh connections, then rejects with an error whose readOnly is true (code LIQUID_DB_READ_ONLY).
    async ping() {
      const check = async () => (await pool.query({ text: "SELECT pg_is_in_recovery() AS recovery, current_setting('transaction_read_only') AS ro", query_timeout: 3000 })).rows[0];
      let r = await check();
      if ((r.recovery || r.ro === 'on') && recycle('the database answers as read-only')) r = await check();
      if (r.recovery || r.ro === 'on') {
        const e = new Error(r.recovery ? 'the database is a read-only replica (in recovery)' : 'the database is read-only (transaction_read_only is on)');
        e.code = 'LIQUID_DB_READ_ONLY'; e.readOnly = true; throw e;
      }
      recycleGap = 5000;
      return { ok: true, readOnly: false };
    },
    // Settles when the background index build has finished its first pass (true: every index is in place).
    indexesReady: builder.ready,
    // LISTEN needs a session of its own. Through a transaction-mode pooler (PgBouncer, Supabase :6543) it can't work;
    // callers fall back to polling, so this only makes things faster.
    async listen(channel, onNotify, onState = () => {}) {
      let stopped = false; let c = null; let delay = 1000; let misses = 0;
      const connect = async () => {
        if (stopped) return;
        c = new pg.Client({ ...direct, types: undefined, query_timeout: undefined, max: undefined });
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
    async optimize() {}, // autovacuum keeps PostgreSQL's statistics
    // `liquid db migrate`: tables and columns were brought up to date when this connection opened (with migrate on);
    // the indexes are built here and now (concurrently), instead of in the background.
    async migrate() {
      // a builder of its own (its own lease): the background one may be mid-pass
      const b = indexBuilder({ pg, config: direct, pool: current, log, skipFirstPass: true, resetAfter: !usesDirect });
      try { const ok = await b.buildAll(); return { tables: TABLES.length, indexes: PG_INDEXES.length, indexesReady: ok }; } catch (e) { throw permissionHint(e, where) || e; }
    },
    pause: () => Promise.resolve(),
    async close() {
      openDbs.delete(api);
      await builder.stop();
      for (const stop of listeners.splice(0)) await stop();
      await Promise.all([pool.end(), ...Array.from(retired, (p) => p.end().catch(() => {}))]);
    },
  };
  openDbs.add(api);
  return withHelpers(api);
}

// Indexes added by an upgrade are built CONCURRENTLY (the table stays writable), in the background (the server
// listens meanwhile), by one server at a time: concurrent builds by several servers starting together deadlock on each
// other and leave INVALID indexes behind. The builder holds a lease (a row in claims, renewed while it works, taken
// over two minutes after its server died). An INVALID index (a build that was interrupted) is dropped and built again,
// unless a build of it is in progress right now (pg_stat_progress_create_index), maybe by an older server mid-deploy.
const INDEX_LEASE = 'liquid:index-build';
const LEASE_MS = 120000;
function indexBuilder({ pg, config, pool, log, skipFirstPass = false, resetAfter = false }) {
  const NOW = '(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint';
  const me = crypto.randomUUID();
  let stopped = false; let client = null; let timer = null; let renew = null; let attempts = 0; let running = null;
  const warned = new Set();
  // What is left to do: indexes that are missing, INVALID, or (only reported) taken by a same-named index elsewhere.
  const pending = async () => {
    const rows = (await pool.query("SELECT c.relname AS name, i.indisvalid AS valid, t.relname AS tbl, c.oid AS oid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema()")).rows;
    const have = new Map(rows.map((r) => [r.name, r]));
    return PG_INDEXES.filter((ix) => {
      const r = have.get(indexName(ix));
      if (r && r.tbl !== indexTable(ix)) { if (!warned.has(r.name)) { warned.add(r.name); log.warn(`[liquid] an index named ${r.name} already exists on table ${r.tbl}, so Liquid's index on ${indexTable(ix)} is not created (give Liquid a schema of its own)`); } return false; }
      return !r || !r.valid;
    }).map((ix) => ({ ix, name: indexName(ix), row: have.get(indexName(ix)) || null }));
  };
  const building = async (oid) => {
    // Without the view (or the right to read it), assume it is being built: never drop someone else's build.
    try { return (await pool.query('SELECT 1 FROM pg_stat_progress_create_index WHERE index_relid = $1', [oid])).rows.length > 0; } catch (_) { return true; }
  };
  const takeLease = async () => (await pool.query(`INSERT INTO claims (key, instance_id, at) VALUES ($1, $2, ${NOW}) ON CONFLICT (key) DO UPDATE SET instance_id = excluded.instance_id, at = excluded.at WHERE claims.at < ${NOW} - ${LEASE_MS} OR claims.instance_id = excluded.instance_id RETURNING instance_id`, [INDEX_LEASE, me])).rows.length > 0;
  const dropLease = () => pool.query('DELETE FROM claims WHERE key = $1 AND instance_id = $2', [INDEX_LEASE, me]).catch(() => {});
  async function pass() {
    let todo = await pending();
    if (!todo.length || stopped) return true;
    if (!(await takeLease())) return false; // another server is building them
    renew = setInterval(() => { pool.query(`UPDATE claims SET at = ${NOW} WHERE key = $1 AND instance_id = $2`, [INDEX_LEASE, me]).catch(() => {}); }, 30000);
    renew.unref();
    let done = true;
    try {
      client = new pg.Client({ ...config, types: undefined, query_timeout: undefined, statement_timeout: undefined, idle_in_transaction_session_timeout: undefined });
      client.on('error', () => {});
      await client.connect();
      // a build may take long on a big table; it gives up waiting for a lock after 30 s (and is tried again later)
      await client.query("SET statement_timeout = 0; SET lock_timeout = '30s'");
      log.log(`[liquid] building ${todo.length} database index${todo.length === 1 ? '' : 'es'} in the background`);
      todo = await pending(); // fresh: another server may have finished some just before we took the lease
      for (const { ix, name, row } of todo) {
        if (stopped) { done = false; break; }
        try {
          if (row && !row.valid) {
            if (await building(row.oid)) { done = false; continue; }
            await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
          }
          await client.query(indexSql(ix, true));
        } catch (e) {
          done = false;
          if (!stopped) log.warn(`[liquid] could not build the database index ${name} (${e.message}); it will be tried again later`);
        }
      }
    } finally {
      clearInterval(renew); renew = null;
      const c = client; client = null;
      // (through a pooler without a direct URL, the session settings above must not stay on a pooled server connection)
      if (c && resetAfter) await c.query('RESET statement_timeout; RESET lock_timeout').catch(() => {});
      if (c) await c.end().catch(() => {});
      await dropLease();
    }
    return done && !(await pending()).length;
  }
  // First pass at once (a fresh database has nothing to do: its indexes came with its tables), then again later while
  // anything is left: another server held the lease, or a build gave up waiting for a lock.
  const ready = new Promise((resolve) => {
    const run = async () => {
      timer = null;
      let ok = false;
      try { ok = await (running = pass()); } catch (e) { if (!stopped) log.warn(`[liquid] database index check failed: ${e.message}`); } finally { running = null; }
      if (resolve) { resolve(ok); resolve = null; }
      if (!ok && !stopped && ++attempts < 20) { timer = setTimeout(run, Math.min(15 * 60000, 30000 * 2 ** Math.min(attempts, 5))); timer.unref(); }
    };
    if (skipFirstPass) { resolve(true); resolve = null; } else { timer = setTimeout(run, 0); timer.unref(); }
  });
  return {
    ready,
    // every index now (`liquid db migrate`), waiting for another server's builder if it holds the lease
    async buildAll() {
      for (let i = 0; i < 30; i++) { if (await pass()) return true; await new Promise((r) => setTimeout(r, 2000)); }
      return false;
    },
    async stop() {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
      // a build in progress is cancelled (its INVALID index is dropped and built again by the next builder)
      const c = client;
      if (c && c.processID) await pool.query('SELECT pg_cancel_backend($1)', [c.processID]).catch(() => {});
      if (running) await running.catch(() => {});
      if (renew) { clearInterval(renew); renew = null; }
    },
  };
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

// The schema, columns and indexes, brought up to date (idempotent): what `liquid db migrate` runs. Open the database
// with { migrate: true } (the default unless LIQUID_DB_MIGRATE=off), then call this to build the indexes too.
export async function migrate(db) { return db.migrate(); }

export const uid = (prefix = '') => prefix + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
export const now = () => Date.now();
export const j = (v) => (v === undefined ? null : JSON.stringify(v));
export const pj = (s, fallback = null) => { if (s == null) return fallback; try { return JSON.parse(s); } catch (_) { return fallback; } };
