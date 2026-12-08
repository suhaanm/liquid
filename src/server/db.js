// Storage on Node's built-in SQLite. One file per Liquid server (default .liquid/liquid.db).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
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
CREATE INDEX IF NOT EXISTS changes_user ON changes(project, user_id);
CREATE INDEX IF NOT EXISTS changes_scope ON changes(project, scope);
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
CREATE INDEX IF NOT EXISTS runs_user ON runs(project, user_id, started_at);
CREATE TABLE IF NOT EXISTS store (
  project TEXT NOT NULL, user_id TEXT NOT NULL, change_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT, updated_at INTEGER,
  PRIMARY KEY (project, user_id, change_id, key)
);
CREATE TABLE IF NOT EXISTS health (
  id INTEGER PRIMARY KEY AUTOINCREMENT, change_id TEXT NOT NULL, version INTEGER, user_id TEXT, status TEXT, details TEXT, url TEXT, at INTEGER
);
CREATE INDEX IF NOT EXISTS health_change ON health(change_id, at);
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
CREATE INDEX IF NOT EXISTS fn_runs_change ON fn_runs(change_id, at);
CREATE TABLE IF NOT EXISTS promotions (
  id TEXT PRIMARY KEY, project TEXT NOT NULL, change_id TEXT NOT NULL, branch TEXT, status TEXT, summary TEXT, diffstat TEXT, patch TEXT, error TEXT, events TEXT, created_at INTEGER, finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS data_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, connector TEXT, op TEXT, tables TEXT, rows INTEGER, ms INTEGER,
  user_id TEXT, change_id TEXT, source TEXT, dry_run INTEGER DEFAULT 0, ok INTEGER, error TEXT, at INTEGER
);
CREATE INDEX IF NOT EXISTS data_log_project ON data_log(project, at);
CREATE TABLE IF NOT EXISTS settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT, updated_at INTEGER, PRIMARY KEY (scope, key));
`;

// Columns added after the first release; each is applied once to older databases.
const MIGRATIONS = [
  ['users', 'claims', 'TEXT'],
  ['runs', 'input_tokens', 'INTEGER'],
  ['runs', 'output_tokens', 'INTEGER'],
  ['runs', 'provider', 'TEXT'],
];

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  for (const [table, column, type] of MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  const stmts = new Map();
  const prep = (sql) => { let s = stmts.get(sql); if (!s) { s = db.prepare(sql); stmts.set(sql, s); } return s; };
  const api = {
    raw: db,
    run: (sql, ...p) => prep(sql).run(...p),
    get: (sql, ...p) => prep(sql).get(...p),
    all: (sql, ...p) => prep(sql).all(...p),
    tx(fn) { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
    kvGet(key) { const r = prep('SELECT value FROM kv WHERE key = ?').get(key); return r ? r.value : null; },
    kvSet(key, value) { prep('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value); },
    close: () => db.close(),
  };
  return api;
}

export const uid = (prefix = '') => prefix + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
export const now = () => Date.now();
export const j = (v) => (v === undefined ? null : JSON.stringify(v));
export const pj = (s, fallback = null) => { if (s == null) return fallback; try { return JSON.parse(s); } catch (_) { return fallback; } };
