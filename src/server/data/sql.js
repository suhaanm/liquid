// SQL helpers shared by the built-in drivers (and exported for plugin authors through useliquid/connectors):
// identifier quoting, placeholder conversion, compiling structured queries to parameterised SQL in several dialects,
// and checking raw SELECTs against the policy.
import { createRequire } from 'node:module';
import { DataError } from './policy.js';
import { SAFE_FUNCTIONS, TABLE_FUNCTIONS, NOT_CALLS } from './functions.js';

const require = createRequire(import.meta.url);
let parser = null;
const getParser = () => { if (!parser) { const { Parser } = require('node-sql-parser'); parser = new Parser(); } return parser; };
// Raw SQL is only run where Liquid can parse it (an unparsed dialect can't be checked against the policy).
// (MariaDB is parsed as MySQL: the parser's own MariaDB grammar refuses even SELECT status FROM orders.)
const PARSER_DB = { postgres: 'Postgresql', postgresql: 'Postgresql', mysql: 'MySQL', mariadb: 'MySQL', sqlite: 'Sqlite', mssql: 'TransactSQL', sqlserver: 'TransactSQL', tsql: 'TransactSQL', snowflake: 'Snowflake', bigquery: 'BigQuery', redshift: 'Redshift', trino: 'Trino', db2: 'DB2' };
// The schema a dialect reads unqualified names from by default (schema-qualified names elsewhere are refused).
const DEFAULT_SCHEMA = { postgres: 'public', postgresql: 'public', redshift: 'public', sqlite: 'main', mssql: 'dbo', sqlserver: 'dbo', tsql: 'dbo' };

// How each dialect quotes names, writes parameters, limits rows and returns inserted rows. A plugin for another
// database can pass its own object with the same fields (missing ones fall back to the postgres form).
const LIMIT_OFFSET = (sql, limit, offset) => `${sql} LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ''}`;
const FETCH_NEXT = (sql, limit, offset, ordered) => `${sql}${ordered ? '' : ' ORDER BY (SELECT NULL)'} OFFSET ${offset || 0} ROWS FETCH NEXT ${limit} ROWS ONLY`;
const DIALECTS = {
  postgres: { quote: (s) => '"' + s.replace(/"/g, '""') + '"', placeholder: (n) => `$${n}`, limit: LIMIT_OFFSET, ilike: true, returning: 'returning' },
  mysql: { quote: (s) => '`' + s.replace(/`/g, '``') + '`', placeholder: () => '?', limit: LIMIT_OFFSET },
  sqlite: { quote: (s) => '"' + s.replace(/"/g, '""') + '"', placeholder: () => '?', limit: LIMIT_OFFSET, booleans: 'numbers', returning: 'returning' },
  mssql: { quote: (s) => '[' + s.replace(/]/g, ']]') + ']', placeholder: (n) => `@p${n}`, limit: FETCH_NEXT, booleans: 'numbers', returning: 'output' },
  oracle: { quote: (s) => '"' + s.replace(/"/g, '""') + '"', placeholder: (n) => `:${n}`, limit: (sql, limit, offset) => `${sql} OFFSET ${offset || 0} ROWS FETCH NEXT ${limit} ROWS ONLY`, booleans: 'numbers' },
};
DIALECTS.postgresql = DIALECTS.postgres; DIALECTS.mariadb = DIALECTS.mysql; DIALECTS.sqlserver = DIALECTS.mssql; DIALECTS.tsql = DIALECTS.mssql;
export function dialectOf(d) {
  if (d && typeof d === 'object') return { ...DIALECTS.postgres, ilike: false, returning: null, ...d };
  return DIALECTS[String(d || 'postgres').toLowerCase()] || DIALECTS.postgres;
}

export function quoteIdent(dialect, name) { return dialectOf(dialect).quote(String(name)); }

// Walk SQL text, skipping string literals and comments. Quoted identifiers ("name", `name`) are code, so
// they go to onIdent and checks still see them. Backslash escapes only exist in MySQL strings and in
// Postgres E'...' strings; elsewhere a backslash is an ordinary character.
const TSQL = new Set(['mssql', 'sqlserver', 'tsql']);
const MYSQLISH = new Set(['mysql', 'mariadb']);
const BRACKETS = new Set([...TSQL, 'sqlite']); // [name] quoting (SQLite accepts it too, for compatibility)
// backslash: whether a backslash escapes inside '…' strings (MySQL, Postgres E'…'), or true / false to force it (a
// MySQL server with NO_BACKSLASH_ESCAPES reads strings the other way, so checks look at both readings).
// onComment(body) sees each /* … */ block comment.
function scan(text, onCode, { dialect = 'postgres', onIdent = null, backslash: forceBackslash = null, onComment = null } = {}) {
  let out = ''; let i = 0;
  while (i < text.length) {
    const ch = text[i]; const nx = text[i + 1];
    if (ch === "'") {
      const backslash = forceBackslash != null ? forceBackslash : dialect === 'mysql' || dialect === 'mariadb' || (dialect === 'postgres' && /[eE]/.test(text[i - 1] || '') && !/[A-Za-z0-9_]/.test(text[i - 2] || ''));
      let j = i + 1;
      while (j < text.length) { if (backslash && text[j] === '\\') { j += 2; continue; } if (text[j] === "'") { if (text[j + 1] === "'") { j += 2; continue; } break; } j++; }
      out += text.slice(i, j + 1); i = j + 1; continue;
    }
    if (ch === '"' || ch === '`' || (ch === '[' && BRACKETS.has(dialect))) {
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      while (j < text.length) { if (text[j] === close) { if (text[j + 1] === close) { j += 2; continue; } break; } j++; }
      const raw = text.slice(i, j + 1);
      if (onIdent) onIdent(raw.slice(1, -1).split(close + close).join(close));
      out += raw; i = j + 1; continue;
    }
    // MySQL and MariaDB start a -- comment only when whitespace, a control character or the end follows it: id--1 is
    // id - (-1) there, and what follows it is code.
    if (ch === '-' && nx === '-' && (!MYSQLISH.has(dialect) || i + 2 >= text.length || /[\s\x00-\x1f]/.test(text[i + 2]))) { const j = text.indexOf('\n', i); const end = j === -1 ? text.length : j; out += text.slice(i, end); i = end; continue; }
    if (ch === '#' && MYSQLISH.has(dialect)) { const j = text.indexOf('\n', i); const end = j === -1 ? text.length : j; out += text.slice(i, end); i = end; continue; }
    if (ch === '/' && nx === '*') { const j = text.indexOf('*/', i + 2); const end = j === -1 ? text.length : j + 2; if (onComment) onComment(text.slice(i + 2, j === -1 ? text.length : j)); out += text.slice(i, end); i = end; continue; }
    // $tag$ … $tag$ strings, but not a $ inside a name (x$a$ is an identifier in Postgres).
    if (dialect === 'postgres' && ch === '$' && (nx === '$' || /[A-Za-z_]/.test(nx || '')) && !/[\w$\u0080-\uffff]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (m) { const close = text.indexOf(m[0], i + m[0].length); const end = close === -1 ? text.length : close + m[0].length; out += text.slice(i, end); i = end; continue; }
    }
    const r = onCode(text, i);
    if (r) { out += r.text; i += r.length; continue; }
    out += ch; i++;
  }
  return out;
}

// Callers always write $1, $2 … ; MySQL and SQLite get ? with the parameters reordered to match.
export function convertPlaceholders(dialect, text, params = []) {
  if (!Array.isArray(params)) throw new DataError('params must be an array');
  if (dialect === 'postgres' || dialect === 'postgresql') return { text, params };
  const out = [];
  const t = scan(text, (s, i) => { const m = s.slice(i).match(/^\$(\d+)/); if (!m) return null; const n = Number(m[1]); if (n < 1 || n > params.length) throw new DataError(`placeholder $${n} has no parameter`); out.push(params[n - 1]); return { text: '?', length: m[0].length }; }, { dialect });
  return { text: t, params: out };
}

// Code outside strings and comments (quoted identifiers included, unquoted), for keyword checks.
export function codeOnly(text, dialect = 'postgres', { backslash = null, onComment = null } = {}) {
  let code = '';
  scan(text, (s, i) => { code += s[i]; return { text: s[i], length: 1 }; }, { dialect, backslash, onComment, onIdent: (name) => { code += ` ${name} `; } });
  return code;
}

// Is the "(" at index k of code the start of a column list rather than a call: a table alias's (AS g(n), unnest(x)
// u(a), x(a int, b text)), a type's (AS varchar(20)), or a CTE's (t(a, b) AS (…))? Decided from the text, so it
// can't be steered by how the parser shapes its tree.
function columnListAt(code, nameStart, k) {
  const before = code.slice(0, nameStart).replace(/\s+$/, '');
  if (/\bAS$/i.test(before) || before.endsWith(')')) return true;
  let depth = 0; let j = k;
  for (; j < code.length; j++) { if (code[j] === '(') depth++; else if (code[j] === ')') { depth--; if (!depth) break; } }
  return /^\s*AS\s+(NOT\s+)?(MATERIALIZED\s*)?\(/i.test(code.slice(j + 1)) && /(\bWITH|\bRECURSIVE|,)$/i.test(before);
}

// Every function call in the parsed query: its name, what qualifies it (schema, database) and whether it stands in
// FROM as a table function.
function functionCalls(ast) {
  const out = [];
  const text = (n) => (typeof n === 'string' ? n : n && typeof n === 'object' ? String(n.value ?? n.name ?? '') : '');
  const inFrom = new WeakSet(); const aliasOf = new WeakSet();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const x of node) visit(x); return; }
    if (Array.isArray(node.from)) for (const f of node.from) if (f && f.expr && typeof f.expr === 'object' && f.expr.name) inFrom.add(f.expr);
    // A table function's alias with column definitions (AS x(a int, b text)) is shaped like a call to x: it isn't one.
    if (node.as && typeof node.as === 'object' && /func/.test(String(node.type || ''))) aliasOf.add(node.as);
    if (node.name && (/func|flatten/.test(String(node.type || ''))) && !aliasOf.has(node)) {
      const n = node.name;
      let parts;
      if (typeof n === 'string') parts = n.split('.');
      else if (Array.isArray(n.name)) parts = n.name.map(text);
      else parts = [text(n)];
      const qual = n && typeof n === 'object' && n.schema ? [text(n.schema)] : [];
      const all = [...qual, ...parts].filter(Boolean);
      if (all.length) out.push({ name: all[all.length - 1].toLowerCase(), qualifier: all.slice(0, -1).map((x) => x.toLowerCase()), inFrom: inFrom.has(node), node });
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') visit(v);
  };
  visit(ast);
  return out;
}

function functionNames(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const n of node) functionNames(n, out); return out; }
  if ((node.type === 'function' || node.type === 'aggr_func') && node.name) {
    const flat = (n) => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(flat).join('.') : n && typeof n === 'object' ? flat(n.name ?? n.value ?? '') : '');
    const name = flat(node.name);
    if (name) out.add(name.split('.').pop().toLowerCase());
  }
  for (const v of Object.values(node)) if (v && typeof v === 'object') functionNames(v, out);
  return out;
}

const DENY_FN = /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|pg_ls_\w+|lo_import|lo_export|lo_get|lo_from_bytea|dblink\w*|pg_sleep\w*|load_file|sleep|benchmark|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|set_config|current_setting|pg_advisory\w*|query_to_xml\w*|table_to_xml\w*|database_to_xml\w*|cursor_to_xml|sys_eval|sys_exec|readfile|writefile|load_extension|fts3_tokenizer|edit|pg_logical_\w*|pg_create_\w*|pg_drop_\w*|txid_\w*|pg_current_\w*|nextval|setval)\s*\(/i;
const DENY_KW = /\b(into\s+(out|dump)file|for\s+(update|share|no\s+key\s+update|key\s+share)|lock\s+in\s+share\s+mode|attach\s+database|pragma)\b/i;
// SQL Server: extended and system procedures, ad hoc remote reads, WAITFOR.
const DENY_TSQL = /\b(xp_\w+|sp_\w+|openrowset|opendatasource|openquery|openxml|waitfor|bulk)\b/i;

const OPS = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

// where: { col: value | null | [values] | { eq, ne, gt, gte, lt, lte, in, nin, like, ilike, null, between } , $or: [where…], $and: [where…] }
export function compileWhere(dialect, where, check, bind) {
  if (where == null) return '';
  if (typeof where !== 'object' || Array.isArray(where)) throw new DataError('where must be an object like { column: value }');
  const parts = [];
  for (const [key, val] of Object.entries(where)) {
    if (key === '$or' || key === '$and') {
      if (!Array.isArray(val) || !val.length) throw new DataError(`${key} needs a non-empty array`);
      const sub = val.map((w) => compileWhere(dialect, w, check, bind)).filter(Boolean);
      if (sub.length) parts.push('(' + sub.join(key === '$or' ? ' OR ' : ' AND ') + ')');
      continue;
    }
    const col = check(key);
    const q = quoteIdent(dialect, col);
    if (val === null) { parts.push(`${q} IS NULL`); continue; }
    if (Array.isArray(val)) { if (!val.length) { parts.push('1 = 0'); continue; } parts.push(`${q} IN (${val.map((v) => bind(v)).join(', ')})`); continue; }
    if (typeof val === 'object' && !(val instanceof Date)) {
      const keys = Object.keys(val);
      if (!keys.length) throw new DataError(`empty condition for ${key}`);
      for (const op of keys) {
        const v = val[op];
        if (OPS[op]) { if (v === null) parts.push(op === 'ne' ? `${q} IS NOT NULL` : `${q} IS NULL`); else parts.push(`${q} ${OPS[op]} ${bind(v)}`); }
        else if (op === 'in' || op === 'nin') { if (!Array.isArray(v)) throw new DataError(`${op} needs an array`); if (!v.length) parts.push(op === 'in' ? '1 = 0' : '1 = 1'); else parts.push(`${q} ${op === 'in' ? 'IN' : 'NOT IN'} (${v.map((x) => bind(x)).join(', ')})`); }
        else if (op === 'like') parts.push(`${q} LIKE ${bind(String(v))}`);
        else if (op === 'ilike') parts.push(dialectOf(dialect).ilike ? `${q} ILIKE ${bind(String(v))}` : `LOWER(${q}) LIKE LOWER(${bind(String(v))})`);
        else if (op === 'null') parts.push(v ? `${q} IS NULL` : `${q} IS NOT NULL`);
        else if (op === 'between') { if (!Array.isArray(v) || v.length !== 2) throw new DataError('between needs [low, high]'); parts.push(`${q} BETWEEN ${bind(v[0])} AND ${bind(v[1])}`); }
        else throw new DataError(`unknown operator "${op}" (use eq, ne, gt, gte, lt, lte, in, nin, like, ilike, null, between)`);
      }
      continue;
    }
    parts.push(`${q} = ${bind(val)}`);
  }
  return parts.join(' AND ');
}

// bind(value) adds a parameter and returns its placeholder in this dialect.
export function binder(dialect) {
  const D = dialectOf(dialect);
  const params = [];
  const bind = (v) => { params.push(v instanceof Date ? v.toISOString() : (typeof v === 'boolean' && D.booleans === 'numbers' ? (v ? 1 : 0) : v)); return D.placeholder(params.length); };
  return { params, bind };
}

const AGG = { count: 'COUNT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', count_distinct: 'COUNT' };

// q: { table, columns, where, orderBy, limit, offset, groupBy, aggregates } (already checked by the policy)
export function compileSelect(dialect, q) {
  const D = dialectOf(dialect);
  const { params, bind } = binder(dialect);
  const Q = (n) => D.quote(String(n));
  const sel = [];
  for (const c of q.groupBy || []) sel.push(Q(c));
  for (const [alias, a] of Object.entries(q.aggregates || {})) {
    const fn = AGG[a.fn];
    const arg = a.column ? (a.fn === 'count_distinct' ? `DISTINCT ${Q(a.column)}` : Q(a.column)) : '*';
    sel.push(`${fn}(${arg}) AS ${Q(alias)}`);
  }
  if (!sel.length) for (const c of q.columns) sel.push(Q(c));
  let text = `SELECT ${sel.join(', ')} FROM ${q.schema ? Q(q.schema) + '.' : ''}${Q(q.table)}`;
  const w = compileWhere(dialect, q.where, (c) => c, bind);
  if (w) text += ` WHERE ${w}`;
  if (q.groupBy && q.groupBy.length) text += ` GROUP BY ${q.groupBy.map(Q).join(', ')}`;
  const ordered = !!(q.orderBy && q.orderBy.length);
  if (ordered) text += ` ORDER BY ${q.orderBy.map((o) => `${Q(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`;
  text = D.limit(text, Math.floor(Number(q.limit) || 200), Math.floor(Number(q.offset) || 0), ordered);
  return { text, params };
}

export function compileInsert(dialect, schema, table, rows, returning) {
  const D = dialectOf(dialect);
  const { params, bind } = binder(dialect);
  const Q = (n) => D.quote(String(n));
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const values = rows.map((r) => `(${cols.map((c) => (r[c] === undefined ? 'DEFAULT' : bind(r[c]))).join(', ')})`);
  if (dialect === 'sqlite' && values.some((v) => v.includes('DEFAULT'))) throw new DataError('SQLite needs every row to set the same columns');
  const out = returning && D.returning === 'output' ? ' OUTPUT INSERTED.*' : '';
  let text = `INSERT INTO ${schema ? Q(schema) + '.' : ''}${Q(table)} (${cols.map(Q).join(', ')})${out} VALUES ${values.join(', ')}`;
  if (returning && D.returning === 'returning') text += ' RETURNING *';
  return { text, params };
}

export function compileUpdate(dialect, schema, table, where, patch) {
  const { params, bind } = binder(dialect);
  const Q = (n) => quoteIdent(dialect, n);
  const sets = Object.entries(patch).map(([c, v]) => `${Q(c)} = ${bind(v)}`);
  const w = compileWhere(dialect, where, (c) => c, bind);
  return { text: `UPDATE ${schema ? Q(schema) + '.' : ''}${Q(table)} SET ${sets.join(', ')} WHERE ${w}`, params };
}

export function compileDelete(dialect, schema, table, where) {
  const { params, bind } = binder(dialect);
  const w = compileWhere(dialect, where, (c) => c, bind);
  return { text: `DELETE FROM ${schema ? quoteIdent(dialect, schema) + '.' : ''}${quoteIdent(dialect, table)} WHERE ${w}`, params };
}

// Check a raw SELECT against the policy. lookup(name) returns the resolved table or null.
// Returns the real tables it reads.
// allowFunctions: the connector's additions to the function allowlist, as "name" or "schema.name".
export function checkRawSql(dialect, text, lookup, { schema, twins = null, allowFunctions = [] } = {}) {
  const src = String(text || '').trim().replace(/;\s*$/, '');
  if (!src) throw new DataError('empty SQL');
  if (src.length > 20000) throw new DataError('SQL is limited to 20,000 characters');
  const mysqlish = MYSQLISH.has(dialect);
  // MySQL and MariaDB run the inside of /*! … */ and /*M! … */ "comments" as SQL (and /*+ … */ hints can change
  // session limits): the parser and the checks below would read them as comments while the server runs them.
  let executable = false;
  // Code outside strings and comments, read both ways a backslash can be taken inside a string, so nothing hides from
  // the checks in what one reading takes for a string.
  // When the two readings differ (a backslash before a quote: 'a\', … -- '), refuse: Postgres and SQLite end that string
  // at the quote while MySQL, and the parser, read on, so the checks could see a different query from the database's.
  let nested = false;
  const codes = [codeOnly(src, dialect, { onComment: (b) => { if (b.includes('/*')) nested = true; if (mysqlish && /^(!|M!|\+)/i.test(b)) executable = true; } }), codeOnly(src, dialect, { backslash: !(mysqlish) })];
  if (codes[0] !== codes[1]) throw new DataError('a backslash before a quote inside a string reads differently in different databases; pass values as $1, $2 … parameters instead');
  // Postgres and SQL Server nest /* … */ comments, MySQL, SQLite and the parser don't: a comment inside a comment would
  // hide different text from each of them.
  if (nested) throw new DataError('comments inside comments are not allowed in raw SQL');
  if (executable) throw new DataError('MySQL executable comments (/*! … */, /*M! … */) and optimizer hints (/*+ … */) are not allowed in raw SQL');
  const code = codes[0];
  if (code.includes(';')) throw new DataError('one statement at a time');
  if (mysqlish && code.includes('--')) throw new DataError('write "- -1" (with a space) rather than "--1": MySQL reads -- without a space after it as code, other tools as a comment');
  // System variables (@@version, @@datadir, @@hostname) describe the server, not the data.
  if ((mysqlish || TSQL.has(dialect)) && code.includes('@@')) throw new DataError('server variables (@@…) are not available in raw SQL');
  if (DENY_FN.test(code)) throw new DataError(`that SQL calls a function Liquid does not allow (${code.match(DENY_FN)[1]})`);
  if (DENY_KW.test(code)) throw new DataError('locking clauses, file output and PRAGMA are not allowed');
  if (TSQL.has(dialect) && DENY_TSQL.test(code)) throw new DataError(`that SQL uses something Liquid does not allow (${code.match(DENY_TSQL)[1]})`);
  // Casts to Postgres catalog types (::regclass, ::regproc…) look objects up by name in any schema.
  if (/^(postgres|postgresql|redshift)$/.test(dialect) && /\breg(class|procedure|proc|operator|oper|type|role|namespace|config|dictionary|collation)\b/i.test(code)) throw new DataError('casts to catalog types (regclass, regproc…) are not allowed in raw SQL');
  // An unknown dialect used to be parsed as Postgres, which refuses T-SQL and could misread another dialect's syntax.
  if (!PARSER_DB[dialect]) throw new DataError(`raw SQL is not available for the "${dialect}" dialect (Liquid only runs SQL it can parse and check: ${Object.keys(PARSER_DB).join(', ')}); use select()`);
  const opt = { database: PARSER_DB[dialect] };
  const homeSchema = schema || DEFAULT_SCHEMA[dialect] || null;
  const p = getParser();
  let ast;
  try { ast = p.astify(src, opt); } catch (e) { throw new DataError(`Liquid could not parse this SQL (${String(e.message).split('\n')[0].slice(0, 160)}). Use standard SELECT syntax, or the structured select() form.`); }
  if (Array.isArray(ast)) { if (ast.length !== 1) throw new DataError('one statement at a time'); ast = ast[0]; }
  if (!ast || ast.type !== 'select') throw new DataError('only SELECT can run as raw SQL; use insert(), update() or delete() to change data');
  for (const fn of functionNames(ast)) if (DENY_FN.test(`${fn}(`)) throw new DataError(`that SQL calls a function Liquid does not allow (${fn})`);
  if (ast.into && (ast.into.expr || ast.into.type)) throw new DataError('SELECT INTO is not allowed');
  // Functions: only the allowlist (functions.js) and the connector's allowFunctions; in another schema only when the
  // connector names them; in FROM only table functions such as unnest or generate_series.
  const extra = new Set(allowFunctions.map((f) => String(f).toLowerCase()));
  const home = String(homeSchema || '').toLowerCase();
  const pgFamily = /^(postgres|postgresql|redshift)$/.test(dialect);
  const fnLabel = (c) => [...c.qualifier, c.name].join('.');
  const hint = ' (the connector\'s "allowFunctions" can add it)';
  for (const c of functionCalls(ast)) {
    const full = fnLabel(c);
    if (extra.has(full)) continue;
    if (c.qualifier.length) {
      const q = c.qualifier[c.qualifier.length - 1];
      if (c.qualifier.length > 1 || !(q === home || (pgFamily && q === 'pg_catalog'))) throw new DataError(`that SQL calls ${full}(), a function outside this connector's schema${hint}`);
    }
    // Snowflake TABLE(f(…)): f is checked on its own. TABLE('users') or TABLE($1) would read any table by name.
    if (c.name === 'table' && !c.qualifier.length) {
      const args = c.node.args && Array.isArray(c.node.args.value) ? c.node.args.value : [];
      if (c.inFrom && args.length === 1 && args[0] && /func|flatten/.test(String(args[0].type || ''))) continue;
      throw new DataError('TABLE(…) is only allowed around a table function (TABLE(FLATTEN(…))) in raw SQL');
    }
    if (!c.inFrom && !c.qualifier.length && NOT_CALLS.has(c.name)) continue; // ANY (…), EXISTS (…), ROLLUP (…) parse as calls
    if (!SAFE_FUNCTIONS.has(c.name) && !extra.has(c.name)) throw new DataError(`that SQL calls ${c.name}(), which raw SQL does not allow${hint}`);
    if (c.inFrom && !TABLE_FUNCTIONS.has(c.name) && !extra.has(c.name)) throw new DataError(`${c.name}() can't be read as a table in raw SQL${hint}`);
  }
  const ctes = new Set();
  const collectCtes = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(collectCtes); return; }
    if (node.with) for (const w of [].concat(node.with)) { const n = w && w.name && (w.name.value || w.name); if (n) ctes.add(String(n).toLowerCase()); }
    for (const v of Object.values(node)) if (v && typeof v === 'object') collectCtes(v);
  };
  collectCtes(ast);
  // A second net that doesn't depend on how the parser shapes its tree: every name followed by "(" in the code must be
  // an allowed function, a keyword or type name, or (judged from the text alone) a column list.
  for (const m of code.matchAll(/([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)\s*\(/g)) {
    const w = m[1].toLowerCase();
    if (SAFE_FUNCTIONS.has(w) || NOT_CALLS.has(w) || extra.has(w) || [...extra].some((f) => f.endsWith(`.${w}`))) continue;
    if (columnListAt(code, m.index, m.index + m[0].length - 1)) continue;
    throw new DataError(`that SQL calls ${m[1]}(), which raw SQL does not allow${hint}`);
  }
  let tableList, columnList;
  try { tableList = p.tableList(src, opt); columnList = p.columnList(src, opt); } catch (e) { throw new DataError(`Liquid could not analyse this SQL (${String(e.message).slice(0, 120)})`); }
  const real = new Map();
  for (const entry of tableList) {
    const [op, sch, name] = entry.split('::');
    if (op !== 'select') throw new DataError('only reading is allowed in raw SQL');
    if (!name) continue;
    if (ctes.has(name.toLowerCase()) && (sch === 'null' || !sch)) continue;
    if (sch && sch !== 'null' && sch !== homeSchema) throw new DataError(`schema ${sch} is not available`);
    // Two tables whose names differ only in case ("Accounts" and accounts): the parser doesn't say which one an
    // unquoted name means, so the policy could check one while the database reads the other.
    if (twins && twins.has(name.toLowerCase())) throw new DataError(`more than one table is named like ${name} (they differ only in case); read it with select()`);
    const t = lookup(name);
    if (!t) throw new DataError(`table ${name} is not available to this change`);
    if (t.scope) throw new DataError(`${t.name} holds per-person rows; read it with select() so Liquid can limit it to the person`);
    real.set(t.name.toLowerCase(), t);
  }
  if (!real.size) throw new DataError('the query does not read any table Liquid knows');
  const tables = Array.from(real.values());
  // Hidden columns by lower-case name: a column allowed under one spelling ("Email") must not let a hidden twin
  // ("email") through, since the check is case-insensitive.
  const hiddenLc = new Map(tables.map((t) => [t, new Set((t.hidden || []).map((c) => String(c).toLowerCase()))]));
  // Names that stand for a whole row (a table or its alias): to_jsonb(u), row_to_json(users) or u::text would read
  // every column, hidden ones included.
  const rowNames = new Map();
  const collectFrom = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(collectFrom); return; }
    if (typeof node.table === 'string' && node.table && !node.type) {
      const t = real.get(node.table.toLowerCase());
      if (t) { rowNames.set(node.table.toLowerCase(), t); if (node.as) rowNames.set(String(node.as).toLowerCase(), t); }
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') collectFrom(v);
  };
  collectFrom(ast);
  for (const entry of columnList) {
    const [, tbl, col] = entry.split('::');
    if (!col) continue;
    const target = tbl && tbl !== 'null' ? real.get(tbl.toLowerCase()) : null;
    if (col === '(.*)') {
      const scope = target ? [target] : (tbl && tbl !== 'null' && ctes.has(tbl.toLowerCase()) ? [] : tables);
      const restricted = scope.filter((t) => t.restricted);
      if (restricted.length) throw new DataError(`list the columns you need instead of * (${restricted.map((t) => t.name).join(', ')} has columns this change cannot read)`);
      continue;
    }
    const lc = col.toLowerCase();
    if (target) { if (!target.allowedSet.has(lc) || hiddenLc.get(target).has(lc)) throw new DataError(`column ${target.name}.${col} is not available`); continue; }
    if ((!tbl || tbl === 'null') && rowNames.has(lc) && !tables.some((t) => t.info.columns.some((c) => c.name.toLowerCase() === lc))) {
      const t = rowNames.get(lc);
      if (t.restricted) throw new DataError(`whole-row references to ${t.name} (such as to_jsonb(${col}) or ${col}::text) are not allowed; it has columns this change cannot read, so name the columns you need`);
    }
    // Unqualified (or from a CTE/subquery): refuse if any table read here hides a column with that name.
    for (const t of tables) if (t.info.columns.some((c) => c.name.toLowerCase() === lc) && (!t.allowedSet.has(lc) || hiddenLc.get(t).has(lc))) throw new DataError(`column ${col} is not available (${t.name})`);
  }
  return { text: src, tables };
}
