// Data connectors: changes reach real data (Postgres, MySQL, SQLite, or any source a plugin wraps)
// through one policy layer. The same rules apply whether the call comes from change code in the
// browser, a sandboxed server function or the agent exploring the data while it writes a change.
//
// A connector plugin is a module whose default export is (options, env) => connector, where connector has
//   tables()                         → [{ name, columns: [{ name, type, nullable }], references?, rowEstimate?, view? }]
//   select(query, { timeoutMs })     → { rows }   query = { table, columns, where, orderBy, limit, offset, groupBy, aggregates }
//   sql?(text, params, opts)         → { rows, truncated }   (set `dialect` to 'postgres' | 'mysql' | 'sqlite' to enable)
//   insert?(table, rows, opts)       → { count, rows? }       opts = { dryRun, maxChanged }
//   update?(table, where, patch, opts) → { count }
//   delete?(table, where, opts)      → { count }
//   close?()
// Liquid validates every table, column and condition before calling the plugin and filters what comes back.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeConnector, resolveTable, personValue, DataError } from './policy.js';
import { checkRawSql } from './sql.js';
import { postgresDriver, mysqlDriver, sqliteDriver, sqlConnector } from './drivers.js';

export { DataError } from './policy.js';

const BUILTIN = { postgres: postgresDriver, postgresql: postgresDriver, mysql: mysqlDriver, mariadb: mysqlDriver, sqlite: sqliteDriver };
const SCHEMA_TTL = 5 * 60 * 1000;
const AGG = new Set(['count', 'sum', 'avg', 'min', 'max', 'count_distinct']);
const ALIAS = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
const WRITE_OPS = new Set(['insert', 'update', 'delete']);

export function createData({ cfgFor, db, log = console, env = process.env, isLoopback = () => false }) {
  const live = new Map();
  const buckets = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, b] of buckets) if (t > b.reset) buckets.delete(k); }, 60000).unref();

  function configsFor(project) {
    const pc = cfgFor(project);
    if (!pc) return { mode: 'none', list: [], pc: null };
    if (pc.dataAccess === 'app-api-only') return { mode: 'app-api-only', list: [], pc };
    const list = Object.entries(pc.connectors || {}).map(([n, c]) => normalizeConnector(n, c, { env }));
    return { mode: 'connectors', list, pc };
  }

  const signature = (c) => JSON.stringify([c.type, c.url, c.file, c.options, c.schema, c.role]);

  async function instantiate(conn, pc) {
    if (!conn.type) throw new DataError(`connector "${conn.name}" needs a "type" or a database "url"`);
    const builtin = BUILTIN[String(conn.type).toLowerCase()];
    if (builtin) return sqlConnector(await builtin(conn, { root: pc.cwd }));
    const spec = /^(\.{1,2}\/|\/)/.test(conn.type) ? pathToFileURL(path.resolve(pc.cwd || process.cwd(), conn.type)).href : conn.type;
    let mod;
    try { mod = await import(spec); } catch (e) { throw new DataError(`could not load connector plugin "${conn.type}": ${e.message.split('\n')[0]}`, 500); }
    const factory = mod.default || mod.createConnector;
    if (typeof factory !== 'function') throw new DataError(`connector plugin "${conn.type}" must export a default function`, 500);
    const opts = { ...conn.options };
    if (conn.url) opts.url = conn.url;
    if (conn.file) opts.file = conn.file;
    const c = await factory(opts, { log, root: pc.cwd, readOnly: conn.readOnly, name: conn.name });
    if (!c || typeof c.tables !== 'function' || typeof c.select !== 'function') throw new DataError(`connector plugin "${conn.type}" must provide tables() and select()`, 500);
    return c;
  }

  async function load(project, name, { fresh = false } = {}) {
    const { mode, list, pc } = configsFor(project);
    if (mode === 'app-api-only') throw new DataError('this app is set to "app API only": data connectors are turned off', 403);
    const conn = list.find((c) => c.name === name);
    if (!conn) throw new DataError(`no data connector named "${name}"${list.length ? ` (available: ${list.map((c) => c.name).join(', ')})` : ''}`, 404);
    const key = `${project}\u0000${name}`;
    let e = live.get(key);
    if (e && e.sig !== signature(conn)) { try { await e.connector.close?.(); } catch (_) {} live.delete(key); e = null; }
    if (!e) { e = { sig: signature(conn), connector: await instantiate(conn, pc), tables: null, at: 0 }; live.set(key, e); }
    e.conn = conn; e.pc = pc;
    if (fresh || !e.tables || Date.now() - e.at > SCHEMA_TTL) {
      if (!e.loading) e.loading = Promise.resolve(e.connector.tables()).finally(() => { e.loading = null; });
      const tables = await e.loading;
      if (!Array.isArray(tables)) throw new DataError(`connector "${name}" returned no table list`, 500);
      e.tables = tables; e.at = Date.now();
    }
    return e;
  }

  function limit(project, userId) {
    const key = `${project}\u0000${userId}`; const t = Date.now();
    const b = buckets.get(key) || { n: 0, reset: t + 60000 };
    if (t > b.reset) { b.n = 0; b.reset = t + 60000; }
    if (++b.n > 240) throw new DataError('too many data requests; try again in a minute', 429);
    buckets.set(key, b);
  }

  function audit(project, req, name, op, tables, rows, ms, error) {
    try {
      Promise.resolve(db.run('INSERT INTO data_log (project, connector, op, tables, rows, ms, user_id, change_id, source, dry_run, ok, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        project, name, op, tables.join(','), rows, ms, req.user ? req.user.id : null, req.changeId || null, req.source || 'change', req.dryRun ? 1 : 0, error ? 0 : 1, error ? String(error).slice(0, 300) : null, Date.now())).catch((e) => log.warn('[liquid] could not write the data log:', e.message));
    } catch (_) {}
  }

  function view(e, req) {
    return (name) => {
      const info = e.tables.find((t) => t.name === name) || e.tables.find((t) => t.name.toLowerCase() === String(name).toLowerCase());
      return info ? resolveTable(e.conn, info, req) : null;
    };
  }

  const colOf = (t, c, { any = false } = {}) => {
    const lc = String(c).toLowerCase();
    const hit = t.info.columns.find((x) => x.name.toLowerCase() === lc);
    if (!hit || (!any && !t.allowedSet.has(lc))) throw new DataError(`column ${t.name}.${c} is not available`, 403);
    return hit.name;
  };

  function checkWhere(t, where, depth = 0) {
    if (where == null) return undefined;
    if (depth > 6) throw new DataError('conditions are nested too deeply');
    if (typeof where !== 'object' || Array.isArray(where)) throw new DataError('where must be an object like { column: value }');
    const out = {};
    for (const [k, v] of Object.entries(where)) {
      if (k === '$or' || k === '$and') { if (!Array.isArray(v)) throw new DataError(`${k} needs an array`); out[k] = v.map((w) => checkWhere(t, w, depth + 1)); continue; }
      out[colOf(t, k)] = v;
    }
    return out;
  }

  function scopeWhere(t, req, where) {
    if (!t.scope) return where;
    const v = personValue(t.scope.value, req.user);
    if (v === undefined || v === null || v === '') throw new DataError(`${t.name} is per-person and Liquid does not know this person's ${t.scope.value}`, 403);
    const col = colOf(t, t.scope.column, { any: true });
    const cond = { [col]: v };
    return where && Object.keys(where).length ? { $and: [where, cond] } : cond;
  }

  function normOrder(t, orderBy, aliases) {
    if (!orderBy) return [];
    const list = Array.isArray(orderBy) ? orderBy : String(orderBy).split(',');
    return list.map((o) => {
      let column; let dir = 'asc';
      if (typeof o === 'string') { const s = o.trim(); const m = s.match(/^(-)?([^\s]+)(\s+(asc|desc))?$/i); if (!m) throw new DataError(`bad orderBy "${o}"`); column = m[2]; dir = m[1] ? 'desc' : (m[4] || 'asc').toLowerCase(); }
      else if (o && typeof o === 'object') { column = o.column; dir = String(o.dir || o.direction || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc'; }
      if (aliases.has(column)) return { column, dir };
      return { column: colOf(t, column), dir };
    });
  }

  async function doSelect(e, req, q) {
    const t = view(e, req)(q.table);
    if (!t) throw new DataError(`table ${q.table} is not available${req.owner ? '' : ' to this person'}`, 403);
    const aggregates = {};
    for (const [alias, a] of Object.entries(q.aggregates || {})) {
      if (!ALIAS.test(alias)) throw new DataError(`bad aggregate name "${alias}"`);
      const spec = typeof a === 'string' ? { fn: a } : a || {};
      const fn = String(spec.fn || '').toLowerCase();
      if (!AGG.has(fn)) throw new DataError(`aggregate ${alias} needs fn: count, count_distinct, sum, avg, min or max`);
      if (fn !== 'count' && !spec.column) throw new DataError(`aggregate ${alias} needs a column`);
      aggregates[alias] = { fn, column: spec.column ? colOf(t, spec.column) : undefined };
    }
    const groupBy = (q.groupBy ? [].concat(q.groupBy) : []).map((c) => colOf(t, c));
    const isAgg = groupBy.length > 0 || Object.keys(aggregates).length > 0;
    const columns = (q.columns && q.columns.length ? [].concat(q.columns) : t.allowed).map((c) => colOf(t, c));
    const where = scopeWhere(t, req, checkWhere(t, q.where));
    const orderBy = normOrder(t, q.orderBy, new Set(Object.keys(aggregates)));
    const max = e.conn.maxRows;
    const lim = Math.max(1, Math.min(Number(q.limit) || max, max));
    const offset = Math.max(0, Math.min(Number(q.offset) || 0, 1_000_000));
    // For plugins, also fetch the scope column so every row can be verified after the fact.
    const scopeCol = t.scope ? colOf(t, t.scope.column, { any: true }) : null;
    const fetchCols = scopeCol && !isAgg && !columns.includes(scopeCol) ? [...columns, scopeCol] : columns;
    const r = await e.connector.select({ table: t.info.name, columns: fetchCols, where, orderBy, limit: lim, offset, groupBy, aggregates }, { timeoutMs: e.conn.timeoutMs });
    let rows = Array.isArray(r && r.rows) ? r.rows.slice(0, lim) : [];
    if (!isAgg) {
      const want = scopeCol ? personValue(t.scope.value, req.user) : undefined;
      if (scopeCol) rows = rows.filter((row) => String(row[scopeCol]) === String(want));
      rows = rows.map((row) => Object.fromEntries(columns.map((c) => [c, row[c] === undefined ? null : row[c]])));
    }
    return { table: t.name, tables: [t.name], rows, count: rows.length, truncated: rows.length === lim };
  }

  async function doSql(e, req, op) {
    const c = e.connector;
    if (!e.conn.sql || typeof c.sql !== 'function' || !c.dialect) throw new DataError(`raw SQL is not available on "${e.conn.name}"; use select()`, 400);
    const { text, tables } = checkRawSql(c.dialect, op.sql, view(e, req), { schema: e.conn.schema });
    const maxRows = Math.max(1, Math.min(Number(op.limit) || e.conn.maxRows, e.conn.maxRows));
    const r = await c.sql(text, Array.isArray(op.params) ? op.params : [], { maxRows, timeoutMs: e.conn.timeoutMs });
    return { tables: tables.map((t) => t.name), rows: r.rows, count: r.rows.length, truncated: !!r.truncated };
  }

  async function doWrite(e, req, op) {
    if (e.conn.readOnly) throw new DataError(`"${e.conn.name}" is read-only (set "access": "write" on the connector and "write": true on a table to allow changes)`, 403);
    const t = view(e, req)(op.table);
    if (!t) throw new DataError(`table ${op.table} is not available${req.owner ? '' : ' to this person'}`, 403);
    if (!t.writable) throw new DataError(`${t.name} is read-only for changes (add "write": true to it in the connector's tables)`, 403);
    if (typeof e.connector[op.kind] !== 'function') throw new DataError(`"${e.conn.name}" does not support ${op.kind}`, 400);
    const opts = { dryRun: !!req.dryRun, maxChanged: e.conn.maxWriteRows };
    const scopeCol = t.scope ? colOf(t, t.scope.column, { any: true }) : null;
    const who = scopeCol ? personValue(t.scope.value, req.user) : undefined;
    if (scopeCol && (who === undefined || who === null || who === '')) throw new DataError(`${t.name} is per-person and Liquid does not know this person's ${t.scope.value}`, 403);
    const clean = (obj, what) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new DataError(`${what} must be an object of column: value`);
      const out = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== null && typeof v === 'object' && !(v instanceof Date)) throw new DataError(`value for ${k} must be a string, number, boolean or null`);
        out[colOf(t, k)] = v;
      }
      return out;
    };
    if (op.kind === 'insert') {
      const rows = [].concat(op.rows || op.row || []);
      if (!rows.length || rows.length > 100) throw new DataError('insert takes 1 to 100 rows');
      const prepared = rows.map((r) => { const row = clean(r, 'each row'); if (scopeCol) row[scopeCol] = who; return row; });
      const r = await e.connector.insert(t.info.name, prepared, opts);
      const back = Array.isArray(r && r.rows) ? r.rows.map((row) => Object.fromEntries(t.allowed.filter((c) => c in row).map((c) => [c, row[c]]))) : undefined;
      return { table: t.name, tables: [t.name], count: (r && r.count) ?? prepared.length, rows: back, insertId: r && r.insertId, dryRun: opts.dryRun };
    }
    const where = checkWhere(t, op.where);
    if (!where || !Object.keys(where).length) throw new DataError(`${op.kind} needs a where condition (Liquid never changes a whole table)`);
    const scoped = scopeWhere(t, req, where);
    if (op.kind === 'update') {
      const patch = clean(op.patch || op.set, 'patch');
      if (!Object.keys(patch).length) throw new DataError('update needs a patch of columns to change');
      if (scopeCol && scopeCol in patch) throw new DataError(`${scopeCol} cannot be changed`);
      const r = await e.connector.update(t.info.name, scoped, patch, opts);
      return { table: t.name, tables: [t.name], count: (r && r.count) || 0, dryRun: opts.dryRun };
    }
    const r = await e.connector.delete(t.info.name, scoped, opts);
    return { table: t.name, tables: [t.name], count: (r && r.count) || 0, dryRun: opts.dryRun };
  }

  function tableSummary(t) {
    return {
      name: t.name, view: !!t.info.view, rowEstimate: t.info.rowEstimate ?? null,
      columns: t.allowed.map((c) => { const col = t.info.columns.find((x) => x.name === c); return { name: c, type: col ? col.type : 'unknown', nullable: col ? col.nullable !== false : true }; }),
      hiddenColumns: t.hidden.length,
      references: (t.info.references || []).filter((r) => t.allowedSet.has(String(r.column).toLowerCase())).map((r) => ({ column: r.column, table: r.table, refColumn: r.refColumn })),
      perPerson: t.scope ? { column: t.scope.column, matches: t.scope.value } : null,
      writable: t.writable, description: t.rule.description || '',
    };
  }

  // req: { user: { id, email, name, claims }, owner, changeId, dryRun, source }
  async function run(project, req, name, op = {}) {
    const t0 = Date.now();
    const kind = String(op.kind || op.op || 'select');
    let tables = []; let rows = 0;
    try {
      if (!req || !req.user || !req.user.id) throw new DataError('data requests need a person', 401);
      limit(project, req.user.id);
      const { pc } = configsFor(project);
      if (pc && pc.identity && pc.identity.mode !== 'signed' && !isLoopback()) throw new DataError('data connectors need signed identity (identity.mode "signed") when Liquid is reachable from other machines, so people cannot pretend to be someone else', 403);
      const e = await load(project, name);
      let result;
      if (kind === 'tables') {
        const v = view(e, req);
        result = { tables: e.tables.map((info) => v(info.name)).filter(Boolean).map(tableSummary) };
      } else if (kind === 'describe') {
        const t = view(e, req)(op.table);
        if (!t) throw new DataError(`table ${op.table} is not available${req.owner ? '' : ' to this person'}`, 403);
        result = { table: tableSummary(t) };
        if (op.sample !== false) { try { result.sample = (await doSelect(e, req, { table: t.name, limit: Math.min(Number(op.sample) || 3, 10) })).rows; } catch (err) { result.sampleError = err.message; } }
        tables = [t.name];
      } else if (kind === 'select') result = await doSelect(e, req, op);
      else if (kind === 'sql') result = await doSql(e, req, op);
      else if (WRITE_OPS.has(kind)) result = await doWrite(e, req, { ...op, kind });
      else throw new DataError(`unknown data operation "${kind}"`);
      if (result.tables) tables = result.tables;
      rows = result.count || (result.rows ? result.rows.length : 0);
      if (kind !== 'tables') audit(project, req, name, kind, tables, rows, Date.now() - t0, null);
      return result;
    } catch (err) {
      const e = err instanceof DataError ? err : new DataError(String(err.message || err), 500);
      audit(project, req || {}, name, kind, tables, 0, Date.now() - t0, e.message);
      throw e;
    }
  }

  // What the agent and the person can use here (no URLs or secrets).
  async function available(project, req) {
    const { mode, list } = configsFor(project);
    if (mode !== 'connectors') return { mode, connectors: [] };
    const out = [];
    for (const conn of list) {
      if (!req.owner && conn.who !== 'everyone') continue;
      try {
        const e = await load(project, conn.name);
        const v = view(e, req);
        const visible = e.tables.map((info) => v(info.name)).filter(Boolean);
        if (!visible.length) continue;
        out.push({ name: conn.name, type: conn.type, description: conn.description, readOnly: conn.readOnly, sql: !!(conn.sql && e.connector.sql && e.connector.dialect), dialect: e.connector.dialect || null, tables: visible.length, writableTables: visible.filter((t) => t.writable).map((t) => t.name), perPersonTables: visible.filter((t) => t.scope).map((t) => t.name), sampleTables: visible.slice(0, 40).map((t) => t.name) });
      } catch (err) { out.push({ name: conn.name, type: conn.type, description: conn.description, error: err.message }); }
    }
    return { mode, connectors: out };
  }

  async function status(project) {
    const { mode, list } = configsFor(project);
    const out = [];
    for (const conn of list) {
      const t0 = Date.now();
      try {
        const e = await load(project, conn.name, { fresh: true });
        const all = e.tables.map((info) => resolveTable(conn, info, { owner: true })).filter(Boolean);
        out.push({ name: conn.name, type: conn.type, description: conn.description, who: conn.who, readOnly: conn.readOnly, sql: conn.sql, ok: true, ms: Date.now() - t0, tables: all.length, perPerson: all.filter((t) => t.rule.scope).map((t) => t.name), writable: all.filter((t) => t.writable).map((t) => t.name), hiddenColumns: all.reduce((n, t) => n + t.hidden.length, 0) });
      } catch (err) { out.push({ name: conn.name, type: conn.type, description: conn.description, who: conn.who, readOnly: conn.readOnly, ok: false, error: err.message, ms: Date.now() - t0 }); }
    }
    return { mode, connectors: out };
  }

  async function closeAll() { for (const e of live.values()) { try { await e.connector.close?.(); } catch (_) {} } live.clear(); }

  return { run, available, status, closeAll, configsFor };
}
