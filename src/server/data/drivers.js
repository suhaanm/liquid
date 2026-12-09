// Built-in SQL drivers. Each exposes the same small surface: exec(text, params, opts) inside a
// transaction (READ ONLY for reads, rolled back for dry runs), introspect() and close(). sqlConnector()
// turns a driver into a full connector (the same interface plugins implement).
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
  const pool = new Pool({ connectionString: conn.url, max: Number(conn.options.poolSize) || 4, idleTimeoutMillis: 30000, connectionTimeoutMillis: Number(conn.options.connectTimeoutMs) || 5000, application_name: 'liquid', keepAlive: true, keepAliveInitialDelayMillis: 10000, query_timeout: Math.max(Number(conn.timeoutMs) || 10000, 15000) + 10000, ...(ssl !== undefined ? { ssl } : {}) });
  pool.on('error', () => {});
  const schema = conn.schema || 'public';
  return {
    dialect: 'postgres', schema,
    async exec(text, params = [], { readOnly = true, timeoutMs = conn.timeoutMs, dryRun = false, maxChanged = Infinity } = {}) {
      const client = await pool.connect();
      // A connection that drops while checked out (failover, restart, pg_terminate_backend) emits 'error' on the
      // client; without a listener that would crash the server. It is thrown away instead of going back to the pool.
      let broken = null; const onErr = (e) => { broken = e; };
      client.on('error', onErr);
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
        if (!e.code || /^(08|57P0)/.test(String(e.code))) broken ||= e; // connection-level failure
        throw new DataError(cleanDbError(e), e.code === '57014' ? 408 : 400);
      } finally { client.off('error', onErr); client.release(broken || undefined); }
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
  await import('node:sqlite'); // fail early, with Node's own message, where node:sqlite is missing
  let file = conn.file || String(conn.url || '').replace(/^sqlite:(\/\/)?/i, '');
  if (!file) throw new DataError('the SQLite connector needs a file');
  if (file !== ':memory:' && !path.isAbsolute(file)) file = path.resolve(root || process.cwd(), file);
  // Queries run in a child process that is killed (and replaced) when one runs past its time limit.
  let worker = null; let seq = 0; const pending = new Map();
  // Only the queries a process was running fail with it (a killed process exits after its replacement started).
  const failAll = (err, w = null) => {
    for (const [id, p] of pending) if (!w || p.w === w) { clearTimeout(p.timer); p.reject(err); pending.delete(id); }
    if (w && w.channel && ![...pending.values()].some((p) => p.w === w)) w.channel.unref();
  };
  const start = () => {
    const w = fork(fileURLToPath(new URL('./sqlite-worker.js', import.meta.url)), [], { env: { ...process.env, LIQUID_SQLITE_FILE: file }, execArgv: ['--no-warnings'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced' });
    w.on('message', (m) => { const p = pending.get(m.id); if (!p) return; pending.delete(m.id); clearTimeout(p.timer); if (w.channel && ![...pending.values()].some((x) => x.w === w)) w.channel.unref(); if (m.ok) p.resolve(m.result); else p.reject(new DataError(cleanDbError({ message: m.error }))); });
    w.on('error', (e) => { if (worker === w) worker = null; failAll(new DataError(cleanDbError(e)), w); });
    w.on('exit', () => { if (worker === w) worker = null; failAll(new DataError('the SQLite query was stopped'), w); });
    w.unref(); if (w.channel) w.channel.unref();
    w.terminate = () => { try { w.kill('SIGKILL'); } catch (_) {} return Promise.resolve(); };
    return w;
  };
  const call = (msg, timeoutMs) => new Promise((resolve, reject) => {
    if (!worker) worker = start();
    const id = ++seq; const w = worker;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new DataError(`the query took longer than ${Math.round(timeoutMs)} ms and was stopped`, 408));
      if (worker === w) worker = null;
      if (w.channel) w.channel.unref();
      w.terminate().catch(() => {});
    }, Math.max(100, Number(timeoutMs) || 10000));
    pending.set(id, { resolve, reject, timer, w });
    if (w.channel) w.channel.ref(); // keep the answer coming while a query runs
    w.send({ id, ...msg });
  });
  return {
    dialect: 'sqlite', schema: null,
    async exec(text, params = [], { readOnly = true, dryRun = false, maxChanged = Infinity, returning = false, timeoutMs = conn.timeoutMs } = {}) {
      return call({ op: 'exec', text, params, readOnly, dryRun, maxChanged: Number.isFinite(maxChanged) ? maxChanged : null, returning }, timeoutMs);
    },
    async introspect() {
      const r = await call({ op: 'introspect' }, 30000);
      return assemble(r.tables, r.cols, r.fks, r.est);
    },
    async close() { const w = worker; worker = null; failAll(new DataError('the connector was closed')); if (w) await w.terminate().catch(() => {}); },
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
      // Always wrapped, so a query's own LIMIT can't fetch more rows than maxRows into memory.
      const wrapped = `SELECT * FROM (${t}) AS liquid_q LIMIT ${maxRows + 1}`;
      let r;
      try { r = await driver.exec(wrapped, p, { readOnly: true, timeoutMs }); }
      catch (e) { if (d === 'mysql' && /duplicate column/i.test(e.message)) throw new DataError('two result columns have the same name; give them different names with AS'); throw e; }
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
