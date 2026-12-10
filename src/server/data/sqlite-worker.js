// SQLite connector queries run here, in a child process: node:sqlite is synchronous, so a slow query (a big join, a
// missing index) would otherwise hold the server's event loop, and SQLite has no way to interrupt a query from
// JavaScript (a worker thread can't be stopped mid-query either). The server kills this process when a query runs
// past its time limit, and starts a new one for the next query.
import { DatabaseSync } from 'node:sqlite';

const file = process.env.LIQUID_SQLITE_FILE;
let ro = null; let rw = null;
const open = (readOnly) => (readOnly ? (ro ||= new DatabaseSync(file, { readOnly: true })) : (rw ||= new DatabaseSync(file)));
const q = (name) => `"${String(name).replace(/"/g, '""')}"`;
// Integers are read as BigInt (node:sqlite refuses to read one beyond 2^53 as a number, which made a table with a
// Twitter-style id unreadable) and come back as numbers when they fit, else as exact strings. Blobs become
// { bytes: n }: the bytes themselves would cross to the server and into JSON as an array of numbers.
const MAX = BigInt(Number.MAX_SAFE_INTEGER); const MIN = BigInt(Number.MIN_SAFE_INTEGER);
const plain = (rows) => rows.map((r) => {
  const o = {};
  for (const [k, v] of Object.entries(r)) o[k] = typeof v === 'bigint' ? (v <= MAX && v >= MIN ? Number(v) : String(v)) : v instanceof Uint8Array ? { bytes: v.byteLength } : v;
  return o;
});
const prep = (db, text) => { const st = db.prepare(text); st.setReadBigInts(true); return st; };

function exec({ text, params = [], readOnly = true, dryRun = false, maxChanged = Infinity, returning = false }) {
  const db = open(readOnly);
  if (readOnly) { const rows = plain(prep(db, text).all(...params)); return { rows, rowCount: rows.length }; }
  db.exec('BEGIN');
  try {
    const st = prep(db, text);
    let rows = []; let changed = 0; let insertId;
    if (returning) { rows = plain(st.all(...params)); changed = rows.length; } else { const r = st.run(...params); changed = Number(r.changes); insertId = typeof r.lastInsertRowid === 'bigint' && (r.lastInsertRowid > MAX || r.lastInsertRowid < MIN) ? String(r.lastInsertRowid) : Number(r.lastInsertRowid); }
    if (changed > (maxChanged ?? Infinity)) throw Object.assign(new Error(`that would change ${changed} rows; the limit is ${maxChanged}`), { dataError: true });
    db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    return { rows, rowCount: changed, insertId };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}

function introspect() {
  const db = open(true);
  const tables = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all();
  const cols = []; const fks = []; const est = {};
  for (const t of tables) {
    for (const c of db.prepare(`PRAGMA table_info(${q(t.name)})`).all()) cols.push({ table: t.name, name: c.name, type: String(c.type || '').toLowerCase() || 'any', nullable: !c.notnull });
    for (const f of db.prepare(`PRAGMA foreign_key_list(${q(t.name)})`).all()) fks.push({ table: t.name, column: f.from, refTable: f.table, refColumn: f.to || 'rowid' });
    // MAX(rowid) is an index lookup, unlike COUNT(*) (a full scan of every table): close enough for an estimate, except
    // where the ids are snowflake-style (an id of 1.2e18 says nothing about the row count).
    if (t.type === 'table') { try { const n = Number(prep(db, `SELECT MAX(rowid) AS n FROM ${q(t.name)}`).get().n) || 0; est[t.name] = n > 2 ** 31 ? null : n; } catch (_) { est[t.name] = null; } }
  }
  return { tables: tables.map((t) => ({ name: t.name, view: t.type === 'view' })), cols, fks, est };
}

process.on('message', (m) => {
  try {
    const result = m.op === 'introspect' ? introspect() : exec(m);
    process.send({ id: m.id, ok: true, result });
  } catch (e) {
    process.send({ id: m.id, ok: false, error: String((e && e.message) || e).split('\n')[0].slice(0, 300), dataError: !!(e && e.dataError) });
  }
});
process.on('disconnect', () => process.exit(0)); // the server went away
