// Built-in SQL drivers. Each exposes the same small surface: exec(text, params, opts) inside a
// transaction (READ ONLY for reads, rolled back for dry runs), introspect() and close(). sqlConnector()
// turns a driver into a full connector (the same interface plugins implement).
import path from 'node:path';
import { sslOption, DataError } from './policy.js';
import { compileSelect, compileInsert, compileUpdate, compileDelete, convertPlaceholders, quoteIdent } from './sql.js';

async function optional(name, hint) {
  try { const m = await import(name); return m.default || m; } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find (module|package)/.test(e.message)) throw new DataError(`this connector needs the "${name}" package: ${hint}`, 501);
    throw e;
  }
}

class TooManyRows extends DataError {}

export async function postgresDriver(conn) {
  const pg = await optional('pg', 'npm i pg');
  const Pool = pg.Pool || (pg.default && pg.default.Pool);
  const ssl = sslOption(conn.options.ssl);
  const pool = new Pool({ connectionString: conn.url, max: Number(conn.options.poolSize) || 4, idleTimeoutMillis: 30000, connectionTimeoutMillis: Number(conn.options.connectTimeoutMs) || 5000, application_name: 'liquid', keepAlive: true, ...(ssl !== undefined ? { ssl } : {}) });
  pool.on('error', () => {});
  const schema = conn.schema || 'public';
  return {
    dialect: 'postgres', schema,
    async exec(text, params = [], { readOnly = true, timeoutMs = conn.timeoutMs, dryRun = false, maxChanged = Infinity } = {}) {
      const client = await pool.connect();
      try {
        await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
        await client.query(`SET LOCAL statement_timeout = ${Math.round(timeoutMs)}`);
        if (conn.role) await client.query(`SET LOCAL ROLE ${quoteIdent('postgres', conn.role)}`);
        const r = await client.query(text, params);
        if (!readOnly && r.rowCount > maxChanged) throw new TooManyRows(`that would change ${r.rowCount} rows; the limit is ${maxChanged}`);
        await client.query(readOnly || dryRun ? 'ROLLBACK' : 'COMMIT');
        return { rows: r.rows || [], rowCount: r.rowCount ?? 0, fields: (r.fields || []).map((f) => f.name) };
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        if (e instanceof DataError) throw e;
        throw new DataError(cleanDbError(e), e.code === '57014' ? 408 : 400);
      } finally { client.release(); }
    },
    async introspect() {
      const q = (t, p) => this.exec(t, p, { timeoutMs: 15000 });
      const [tables, cols, fks, est] = await Promise.all([
        q("SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = $1 AND table_type IN ('BASE TABLE', 'VIEW')", [schema]),
        q('SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position', [schema]),
        q(`SELECT kcu.table_name, kcu.column_name, ccu.table_name AS ref_table, ccu.column_name AS ref_column
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
           JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
           WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`, [schema]),
        q("SELECT c.relname, c.reltuples::bigint AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = $1 AND c.relkind IN ('r', 'v', 'm', 'p')", [schema]),
      ]);
      return assemble(tables.rows.map((t) => ({ name: t.table_name, view: t.table_type === 'VIEW' })), cols.rows.map((c) => ({ table: c.table_name, name: c.column_name, type: c.data_type, nullable: c.is_nullable === 'YES' })), fks.rows.map((f) => ({ table: f.table_name, column: f.column_name, refTable: f.ref_table, refColumn: f.ref_column })), Object.fromEntries(est.rows.map((r) => [r.relname, Math.max(0, Number(r.n))])));
    },
    async close() { await pool.end().catch(() => {}); },
  };
}

export async function mysqlDriver(conn) {
  const mysql = await optional('mysql2/promise', 'npm i mysql2');
  const ssl = sslOption(conn.options.ssl);
  const pool = mysql.createPool({ uri: conn.url.replace(/^mariadb:/, 'mysql:'), connectionLimit: Number(conn.options.poolSize) || 4, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false, connectTimeout: Number(conn.options.connectTimeoutMs) || 5000, enableKeepAlive: true, ...(ssl ? { ssl } : {}) });
  return {
    dialect: 'mysql', schema: null,
    async exec(text, params = [], { readOnly = true, timeoutMs = conn.timeoutMs, dryRun = false, maxChanged = Infinity } = {}) {
      const c = await pool.getConnection();
      try {
        if (readOnly) await c.query(`SET SESSION MAX_EXECUTION_TIME = ${Math.round(timeoutMs)}`).catch(() => {});
        await c.query(readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION');
        const [res, fields] = await c.query({ sql: text, timeout: Math.round(timeoutMs) }, params);
        const isRows = Array.isArray(res);
        const changed = isRows ? 0 : res.affectedRows;
        if (!readOnly && changed > maxChanged) throw new TooManyRows(`that would change ${changed} rows; the limit is ${maxChanged}`);
        await c.query(readOnly || dryRun ? 'ROLLBACK' : 'COMMIT');
        return { rows: isRows ? res : [], rowCount: isRows ? res.length : changed, insertId: isRows ? undefined : res.insertId, fields: (fields || []).map((f) => f.name) };
      } catch (e) {
        try { await c.query('ROLLBACK'); } catch (_) {}
        if (e instanceof DataError) throw e;
        throw new DataError(cleanDbError(e), /timeout|max_execution_time/i.test(e.message) ? 408 : 400);
      } finally { c.release(); }
    },
    async introspect() {
      const q = (t) => this.exec(t, [], { timeoutMs: 15000 });
      const [tables, cols, fks] = await Promise.all([
        q("SELECT table_name AS t, table_type AS k, table_rows AS n FROM information_schema.tables WHERE table_schema = DATABASE()"),
        q('SELECT table_name AS t, column_name AS c, data_type AS d, is_nullable AS nl FROM information_schema.columns WHERE table_schema = DATABASE() ORDER BY table_name, ordinal_position'),
        q('SELECT table_name AS t, column_name AS c, referenced_table_name AS rt, referenced_column_name AS rc FROM information_schema.key_column_usage WHERE table_schema = DATABASE() AND referenced_table_name IS NOT NULL'),
      ]);
      const rowsOf = (r) => r.rows.map((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toLowerCase(), v])));
      const T = rowsOf(tables); const C = rowsOf(cols); const F = rowsOf(fks);
      return assemble(T.map((t) => ({ name: t.t, view: /VIEW/.test(t.k) })), C.map((c) => ({ table: c.t, name: c.c, type: c.d, nullable: c.nl === 'YES' })), F.map((f) => ({ table: f.t, column: f.c, refTable: f.rt, refColumn: f.rc })), Object.fromEntries(T.map((t) => [t.t, Number(t.n) || 0])));
    },
    async close() { await pool.end().catch(() => {}); },
  };
}

export async function sqliteDriver(conn, { root } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  let file = conn.file || String(conn.url || '').replace(/^sqlite:(\/\/)?/i, '');
  if (!file) throw new DataError('the SQLite connector needs a file');
  if (file !== ':memory:' && !path.isAbsolute(file)) file = path.resolve(root || process.cwd(), file);
  let ro = null; let rw = null;
  const open = (readOnly) => {
    if (readOnly) return (ro ||= new DatabaseSync(file, { readOnly: true }));
    return (rw ||= new DatabaseSync(file));
  };
  return {
    dialect: 'sqlite', schema: null,
    async exec(text, params = [], { readOnly = true, dryRun = false, maxChanged = Infinity, returning = false } = {}) {
      const db = open(readOnly);
      try {
        if (readOnly) { const rows = db.prepare(text).all(...params).map((r) => ({ ...r })); return { rows, rowCount: rows.length }; }
        db.exec('BEGIN');
        try {
          const st = db.prepare(text);
          let rows = []; let changed = 0; let insertId;
          if (returning) { rows = st.all(...params).map((r) => ({ ...r })); changed = rows.length; } else { const r = st.run(...params); changed = Number(r.changes); insertId = Number(r.lastInsertRowid); }
          if (changed > maxChanged) throw new TooManyRows(`that would change ${changed} rows; the limit is ${maxChanged}`);
          db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
          return { rows, rowCount: changed, insertId };
        } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
      } catch (e) {
        if (e instanceof DataError) throw e;
        throw new DataError(cleanDbError(e));
      }
    },
    async introspect() {
      const db = open(true);
      const tables = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all();
      const cols = []; const fks = []; const est = {};
      for (const t of tables) {
        for (const c of db.prepare(`PRAGMA table_info(${quoteIdent('sqlite', t.name)})`).all()) cols.push({ table: t.name, name: c.name, type: String(c.type || '').toLowerCase() || 'any', nullable: !c.notnull });
        for (const f of db.prepare(`PRAGMA foreign_key_list(${quoteIdent('sqlite', t.name)})`).all()) fks.push({ table: t.name, column: f.from, refTable: f.table, refColumn: f.to || 'rowid' });
        try { est[t.name] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent('sqlite', t.name)}`).get().n); } catch (_) { est[t.name] = 0; }
      }
      return assemble(tables.map((t) => ({ name: t.name, view: t.type === 'view' })), cols, fks, est);
    },
    async close() { try { ro && ro.close(); } catch (_) {} try { rw && rw.close(); } catch (_) {} },
  };
}

function assemble(tables, cols, fks, est) {
  const by = new Map(tables.map((t) => [t.name, { name: t.name, view: !!t.view, columns: [], references: [], rowEstimate: est[t.name] ?? null }]));
  for (const c of cols) { const t = by.get(c.table); if (t) t.columns.push({ name: c.name, type: c.type, nullable: c.nullable }); }
  for (const f of fks) { const t = by.get(f.table); if (t) t.references.push({ column: f.column, table: f.refTable, refColumn: f.refColumn }); }
  return Array.from(by.values()).filter((t) => t.columns.length).sort((a, b) => a.name.localeCompare(b.name));
}

function cleanDbError(e) {
  const msg = String((e && e.message) || e).split('\n')[0];
  return msg.replace(/postgres(ql)?:\/\/[^\s]+/gi, '[database url]').replace(/mysql:\/\/[^\s]+/gi, '[database url]').slice(0, 300);
}

// A driver becomes a connector: structured operations compile to SQL, raw SQL passes straight through
// (the policy has already checked it), and introspection is cached by the caller.
export function sqlConnector(driver) {
  const d = driver.dialect;
  const schema = driver.schema && d === 'postgres' ? driver.schema : null;
  return {
    dialect: d,
    tables: () => driver.introspect(),
    async select(q, { timeoutMs } = {}) {
      const { text, params } = compileSelect(d, { ...q, schema });
      const r = await driver.exec(text, params, { readOnly: true, timeoutMs });
      return { rows: r.rows };
    },
    async sql(text, params, { maxRows, timeoutMs } = {}) {
      const { text: t, params: p } = convertPlaceholders(d, text, params);
      const wrapped = d === 'mysql' ? (/\blimit\s+\d+/i.test(t.slice(-40)) ? t : `${t} LIMIT ${maxRows + 1}`) : `SELECT * FROM (${t}) AS liquid_q LIMIT ${maxRows + 1}`;
      const r = await driver.exec(wrapped, p, { readOnly: true, timeoutMs });
      const truncated = r.rows.length > maxRows;
      return { rows: truncated ? r.rows.slice(0, maxRows) : r.rows, truncated };
    },
    async insert(table, rows, { dryRun, maxChanged } = {}) {
      const { text, params } = compileInsert(d, schema, table, rows, true);
      const r = await driver.exec(text, params, { readOnly: false, dryRun, maxChanged, returning: d !== 'mysql' });
      return { count: r.rowCount, rows: r.rows && r.rows.length ? r.rows : undefined, insertId: r.insertId };
    },
    async update(table, where, patch, { dryRun, maxChanged } = {}) {
      const { text, params } = compileUpdate(d, schema, table, where, patch);
      const r = await driver.exec(text, params, { readOnly: false, dryRun, maxChanged });
      return { count: r.rowCount };
    },
    async delete(table, where, { dryRun, maxChanged } = {}) {
      const { text, params } = compileDelete(d, schema, table, where);
      const r = await driver.exec(text, params, { readOnly: false, dryRun, maxChanged });
      return { count: r.rowCount };
    },
    close: () => driver.close(),
  };
}
