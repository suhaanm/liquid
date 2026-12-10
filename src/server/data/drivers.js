// Built-in SQL drivers. Each exposes the same small surface: exec(text, params, opts) inside a
// transaction (READ ONLY for reads, rolled back for dry runs), introspect() and close(). sqlConnector()
// turns a driver into a full connector (the same interface plugins implement).
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sslOption, DataError } from './policy.js';
import { compileSelect, compileInsert, compileUpdate, compileDelete, convertPlaceholders, quoteIdent, codeOnly } from './sql.js';

async function optional(name, hint) {
  try { const m = await import(name); return m.default || m; } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find (module|package)/.test(e.message)) throw new DataError(`this connector needs the "${name}" package: ${hint}`, 501);
    throw e;
  }
}

class TooManyRows extends DataError {}

// Values a person or the agent can read as they are stored: DATE and TIMESTAMP (without time zone) stay strings
// (as Date objects they would shift by the Liquid server's own time zone), integers in JSON beyond 2^53 stay exact
// (as strings, like BIGINT columns), and binary columns become { bytes: n } instead of a Buffer that serialises to a
// JSON array four times its size.
const exactJson = (s) => JSON.parse(s, (k, v, ctx) => (typeof v === 'number' && !Number.isSafeInteger(v) && ctx && typeof ctx.source === 'string' && /^-?\d+$/.test(ctx.source) ? ctx.source : v));
function pgTypes(pg) {
  const types = pg.types || (pg.default && pg.default.types);
  const raw = (s) => s;
  const textArray = types.getTypeParser(1009, 'text'); // text[]: an array of strings
  const parsers = { 17: (s) => ({ bytes: s.startsWith('\\x') ? (s.length - 2) / 2 : Buffer.byteLength(s) }), 1082: raw, 1114: raw, 1182: textArray, 1115: textArray, 114: exactJson, 3802: exactJson };
  return { getTypeParser: (oid, format) => (format !== 'binary' && parsers[oid]) || types.getTypeParser(oid, format) };
}

// information_schema hides materialized views, so the catalog is read directly: tables, views, materialized views,
// foreign tables and partitioned tables (their partitions are left out: they are read through the parent), with the
// same visibility rule as information_schema (the role must have some privilege on them).
const PG_REL = "c.relkind IN ('r', 'v', 'm', 'p', 'f') AND NOT c.relispartition";
const PG_VISIBLE = "(pg_has_role(c.relowner, 'USAGE') OR has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') OR has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))";

export async function postgresDriver(conn) {
  const pg = await optional('pg', 'npm i pg');
  const Pool = pg.Pool || (pg.default && pg.default.Pool);
  const ssl = sslOption(conn.options.ssl);
  const pool = new Pool({ connectionString: conn.url, max: Number(conn.options.poolSize) || 4, idleTimeoutMillis: 30000, connectionTimeoutMillis: Number(conn.options.connectTimeoutMs) || 5000, application_name: 'liquid', keepAlive: true, keepAliveInitialDelayMillis: 10000, query_timeout: Math.max(Number(conn.timeoutMs) || 10000, 15000) + 10000, types: pgTypes(pg), ...(ssl !== undefined ? { ssl } : {}) });
  pool.on('error', () => {});
  const schema = conn.schema || 'public';
  // Every query resolves unqualified names in the connector's schema only, the one its tables were read from and the
  // policy checks against. Without it, raw SQL would follow the role's search_path ("$user", public…): with "schema":
  // "tenant_acme", SELECT * FROM accounts would read public.accounts (another tenant's rows, columns the policy never
  // saw). pg_catalog is always searched; functions in other schemas need their schema named (public.similarity(…)).
  const searchPath = `SET LOCAL search_path TO ${quoteIdent('postgres', schema)}`;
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
        await client.query(searchPath);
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
      try { return await catalogIntrospect(q); } catch (e) {
        // Postgres-compatible databases with an older catalog (Redshift has no relispartition, some lack the privilege
        // functions): information_schema, as before (no materialized views there).
        if (!/does not exist|not supported|unsupported|unknown function|undefined/i.test(e.message)) throw e;
        return legacyIntrospect(q);
      }
    },
    async close() { await pool.end().catch(() => {}); },
  };
  async function legacyIntrospect(q) {
    const [tables, cols, fks, est] = await Promise.all([
      q("SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = $1 AND table_type IN ('BASE TABLE', 'VIEW')", [schema]),
      q('SELECT table_name, column_name, data_type, udt_name, is_nullable FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position', [schema]),
      q(`SELECT kcu.table_name, kcu.column_name, ccu.table_name AS ref_table, ccu.column_name AS ref_column
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
         JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
         WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`, [schema]),
      q("SELECT c.relname, c.reltuples::bigint AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = $1 AND c.relkind IN ('r', 'v', 'm', 'p')", [schema]).catch(() => ({ rows: [] })),
    ]);
    const type = (c) => (c.data_type === 'USER-DEFINED' ? c.udt_name : c.data_type === 'ARRAY' ? `${String(c.udt_name).replace(/^_/, '')}[]` : c.data_type);
    return assemble(tables.rows.map((t) => ({ name: t.table_name, view: t.table_type === 'VIEW' })), cols.rows.map((c) => ({ table: c.table_name, name: c.column_name, type: type(c), nullable: c.is_nullable === 'YES' })), fks.rows.map((f) => ({ table: f.table_name, column: f.column_name, refTable: f.ref_table, refColumn: f.ref_column })), Object.fromEntries(est.rows.map((r) => [r.relname, Math.max(0, Number(r.n))])));
  }
  async function catalogIntrospect(q) {
    {
      const [tables, cols, fks] = await Promise.all([
        // A partitioned table's estimate is the sum of its partitions' (its own stays -1 or 0).
        q(`SELECT c.relname AS name, c.relkind AS kind,
             (CASE WHEN c.relkind = 'p' THEN (SELECT COALESCE(sum(GREATEST(ch.reltuples, 0)), 0) FROM pg_inherits i JOIN pg_class ch ON ch.oid = i.inhrelid WHERE i.inhparent = c.oid) ELSE GREATEST(c.reltuples, 0) END)::bigint AS n
           FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = $1 AND ${PG_REL} AND ${PG_VISIBLE}`, [schema]),
        // format_type names enums and arrays (order_status, text[]) where information_schema says USER-DEFINED / ARRAY.
        q(`SELECT c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS d, NOT a.attnotnull AS nl
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
           WHERE ns.nspname = $1 AND ${PG_REL} AND a.attnum > 0 AND NOT a.attisdropped
             AND (pg_has_role(c.relowner, 'USAGE') OR has_column_privilege(c.oid, a.attnum, 'SELECT, INSERT, UPDATE, REFERENCES'))
           ORDER BY c.relname, a.attnum`, [schema]),
        // From pg_constraint (information_schema's constraint views only show tables the role owns), one row per
        // column pair, so composite keys don't multiply.
        q(`SELECT c.relname AS t, a.attname AS c, rc.relname AS rt, ra.attname AS rc
           FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
           JOIN pg_class rc ON rc.oid = k.confrelid
           CROSS JOIN LATERAL unnest(k.conkey, k.confkey) AS u(a1, a2)
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.a1
           JOIN pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = u.a2
           WHERE k.contype = 'f' AND ns.nspname = $1`, [schema]),
      ]);
      return assemble(tables.rows.map((t) => ({ name: t.name, view: t.kind === 'v' || t.kind === 'm', materialized: t.kind === 'm' || undefined })), cols.rows.map((c) => ({ table: c.t, name: c.c, type: c.d, nullable: c.nl })), fks.rows.map((f) => ({ table: f.t, column: f.c, refTable: f.rt, refColumn: f.rc })), Object.fromEntries(tables.rows.map((r) => [r.name, Math.max(0, Number(r.n))])));
    }
  }
}

// Does the statement end in ORDER BY with no LIMIT after it (at paren depth 0)? MariaDB ignores
// ORDER BY inside a derived table that has no LIMIT, so the row cap's wrapper (SELECT * FROM (…) LIMIT n) would lose
// the query's order there; giving the inner query the cap as its own LIMIT keeps it.
function orderedWithoutLimit(text) {
  const code = codeOnly(text, 'mysql');
  let depth = 0; let top = '';
  for (const ch of code) { if (ch === '(') depth++; else if (ch === ')') depth--; else if (depth === 0) top += ch; }
  return /\border\s+by\b/i.test(top) && !/\blimit\b/i.test(top.slice(top.search(/\border\s+by\b/i)));
}

export async function mysqlDriver(conn) {
  const mysql = await optional('mysql2/promise', 'npm i mysql2');
  const ssl = sslOption(conn.options.ssl);
  const pool = mysql.createPool({ uri: conn.url.replace(/^mariadb:/, 'mysql:'), connectionLimit: Number(conn.options.poolSize) || 4, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false, connectTimeout: Number(conn.options.connectTimeoutMs) || 5000, enableKeepAlive: true, ...(ssl ? { ssl } : {}) });
  // MySQL limits a SELECT with MAX_EXECUTION_TIME (milliseconds); MariaDB has no such variable (setting it fails) and
  // uses max_statement_time (seconds) instead, for every statement. Which one this is is asked once.
  let maria = /^mariadb:/i.test(conn.url) ? true : null;
  const isMaria = async (c) => {
    if (maria === null) { try { const [r] = await c.query('SELECT VERSION() AS v'); maria = /mariadb/i.test(String(r[0] && r[0].v)); } catch (_) { maria = false; } }
    return maria;
  };
  return {
    dialect: 'mysql', schema: null, orderedWithoutLimit,
    async exec(text, params = [], { readOnly = true, timeoutMs = conn.timeoutMs, dryRun = false, maxChanged = Infinity } = {}) {
      const c = await pool.getConnection();
      let stuck = false;
      try {
        if (await isMaria(c)) await c.query(`SET SESSION max_statement_time = ${Math.max(0.1, timeoutMs / 1000).toFixed(3)}`).catch(() => {});
        else if (readOnly) await c.query(`SET SESSION MAX_EXECUTION_TIME = ${Math.round(timeoutMs)}`).catch(() => {});
        await c.query(readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION');
        const [res, fields] = await c.query({ sql: text, timeout: Math.round(timeoutMs) + 1000 }, params);
        const isRows = Array.isArray(res);
        const changed = isRows ? 0 : res.affectedRows;
        if (!readOnly && changed > maxChanged) throw new TooManyRows(`that would change ${changed} rows; the limit is ${maxChanged}`);
        await c.query(readOnly || dryRun ? 'ROLLBACK' : 'COMMIT');
        return { rows: isRows ? res : [], rowCount: isRows ? res.length : changed, insertId: isRows ? undefined : res.insertId, fields: (fields || []).map((f) => f.name) };
      } catch (e) {
        // The driver's own timeout only stops waiting: the statement keeps running on the server and the connection
        // still expects its answer (a ROLLBACK would queue behind it). The statement is killed from another
        // connection and this one is thrown away.
        if (e && e.code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
          stuck = true;
          const id = c.threadId;
          if (id) pool.query(`KILL QUERY ${Number(id)}`).catch(() => {});
          throw new DataError(`the query took longer than ${Math.round(timeoutMs)} ms and was stopped`, 408);
        }
        try { await c.query('ROLLBACK'); } catch (_) {}
        if (e instanceof DataError) throw e;
        throw new DataError(cleanDbError(e), /timeout|max_execution_time|max_statement_time|interrupted/i.test(e.message) ? 408 : 400);
      } finally { if (stuck) { try { c.destroy(); } catch (_) {} } else c.release(); }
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
      return assemble(T.map((t) => ({ name: t.t, view: /VIEW/.test(t.k) })), C.map((c) => ({ table: c.t, name: c.c, type: String(c.d), nullable: c.nl === 'YES' })), F.map((f) => ({ table: f.t, column: f.c, refTable: f.rt, refColumn: f.rc })), Object.fromEntries(T.map((t) => [t.t, Number(t.n) || 0])));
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
  const by = new Map(tables.map((t) => [t.name, { name: t.name, view: !!t.view, ...(t.materialized ? { materialized: true } : {}), columns: [], references: [], rowEstimate: est[t.name] ?? null }]));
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
      let { text: t, params: p } = convertPlaceholders(d, text, params); // eslint-disable-line prefer-const
      if (driver.orderedWithoutLimit && driver.orderedWithoutLimit(t)) t = `${t} LIMIT ${maxRows + 1}`;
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
