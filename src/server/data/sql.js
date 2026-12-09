// SQL helpers shared by the built-in drivers: identifier quoting, placeholder conversion, compiling
// structured queries to parameterised SQL, and checking raw SELECTs against the policy.
import { createRequire } from 'node:module';
import { DataError } from './policy.js';

const require = createRequire(import.meta.url);
let parser = null;
const getParser = () => { if (!parser) { const { Parser } = require('node-sql-parser'); parser = new Parser(); } return parser; };
const PARSER_DB = { postgres: 'Postgresql', mysql: 'MySQL', sqlite: 'Sqlite' };

export function quoteIdent(dialect, name) {
  const s = String(name);
  return dialect === 'mysql' ? '`' + s.replace(/`/g, '``') + '`' : '"' + s.replace(/"/g, '""') + '"';
}

// Walk SQL text, skipping string literals and comments. Quoted identifiers ("name", `name`) are code, so
// they go to onIdent and checks still see them. Backslash escapes only exist in MySQL strings and in
// Postgres E'...' strings; elsewhere a backslash is an ordinary character.
function scan(text, onCode, { dialect = 'postgres', onIdent = null } = {}) {
  let out = ''; let i = 0;
  while (i < text.length) {
    const ch = text[i]; const nx = text[i + 1];
    if (ch === "'") {
      const backslash = dialect === 'mysql' || (dialect === 'postgres' && /[eE]/.test(text[i - 1] || '') && !/[A-Za-z0-9_]/.test(text[i - 2] || ''));
      let j = i + 1;
      while (j < text.length) { if (backslash && text[j] === '\\') { j += 2; continue; } if (text[j] === "'") { if (text[j + 1] === "'") { j += 2; continue; } break; } j++; }
      out += text.slice(i, j + 1); i = j + 1; continue;
    }
    if (ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < text.length) { if (text[j] === ch) { if (text[j + 1] === ch) { j += 2; continue; } break; } j++; }
      const raw = text.slice(i, j + 1);
      if (onIdent) onIdent(raw.slice(1, -1).split(ch + ch).join(ch));
      out += raw; i = j + 1; continue;
    }
    if (ch === '-' && nx === '-') { const j = text.indexOf('\n', i); const end = j === -1 ? text.length : j; out += text.slice(i, end); i = end; continue; }
    if (ch === '#' && dialect === 'mysql') { const j = text.indexOf('\n', i); const end = j === -1 ? text.length : j; out += text.slice(i, end); i = end; continue; }
    if (ch === '/' && nx === '*') { const j = text.indexOf('*/', i + 2); const end = j === -1 ? text.length : j + 2; out += text.slice(i, end); i = end; continue; }
    if (dialect === 'postgres' && ch === '$' && (nx === '$' || /[A-Za-z_]/.test(nx || ''))) { // $tag$ ... $tag$ strings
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
  if (dialect === 'postgres') return { text, params };
  const out = [];
  const t = scan(text, (s, i) => { const m = s.slice(i).match(/^\$(\d+)/); if (!m) return null; const n = Number(m[1]); if (n < 1 || n > params.length) throw new DataError(`placeholder $${n} has no parameter`); out.push(params[n - 1]); return { text: '?', length: m[0].length }; }, { dialect });
  return { text: t, params: out };
}

// Code outside strings and comments (quoted identifiers included, unquoted), for keyword checks.
export function codeOnly(text, dialect = 'postgres') {
  let code = '';
  scan(text, (s, i) => { code += s[i]; return { text: s[i], length: 1 }; }, { dialect, onIdent: (name) => { code += ` ${name} `; } });
  return code;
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
        else if (op === 'ilike') parts.push(dialect === 'postgres' ? `${q} ILIKE ${bind(String(v))}` : `LOWER(${q}) LIKE LOWER(${bind(String(v))})`);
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

function binder(dialect) {
  const params = [];
  const bind = (v) => { params.push(v instanceof Date ? v.toISOString() : (typeof v === 'boolean' && dialect === 'sqlite' ? (v ? 1 : 0) : v)); return dialect === 'postgres' ? `$${params.length}` : '?'; };
  return { params, bind };
}

const AGG = { count: 'COUNT', sum: 'SUM', avg: 'AVG', min: 'MIN', max: 'MAX', count_distinct: 'COUNT' };

// q: { table, columns, where, orderBy, limit, offset, groupBy, aggregates } (already checked by the policy)
export function compileSelect(dialect, q) {
  const { params, bind } = binder(dialect);
  const Q = (n) => quoteIdent(dialect, n);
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
  if (q.orderBy && q.orderBy.length) text += ` ORDER BY ${q.orderBy.map((o) => `${Q(o.column)} ${o.dir === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`;
  text += ` LIMIT ${Math.floor(q.limit)}`;
  if (q.offset) text += ` OFFSET ${Math.floor(q.offset)}`;
  return { text, params };
}

export function compileInsert(dialect, schema, table, rows, returning) {
  const { params, bind } = binder(dialect);
  const Q = (n) => quoteIdent(dialect, n);
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const values = rows.map((r) => `(${cols.map((c) => (r[c] === undefined ? 'DEFAULT' : bind(r[c]))).join(', ')})`);
  if (dialect === 'sqlite' && values.some((v) => v.includes('DEFAULT'))) throw new DataError('SQLite needs every row to set the same columns');
  let text = `INSERT INTO ${schema ? Q(schema) + '.' : ''}${Q(table)} (${cols.map(Q).join(', ')}) VALUES ${values.join(', ')}`;
  if (returning && dialect !== 'mysql') text += ' RETURNING *';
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
export function checkRawSql(dialect, text, lookup, { schema } = {}) {
  const src = String(text || '').trim().replace(/;\s*$/, '');
  if (!src) throw new DataError('empty SQL');
  if (src.length > 20000) throw new DataError('SQL is limited to 20,000 characters');
  const code = codeOnly(src, dialect);
  if (code.includes(';')) throw new DataError('one statement at a time');
  if (DENY_FN.test(code)) throw new DataError(`that SQL calls a function Liquid does not allow (${code.match(DENY_FN)[1]})`);
  if (DENY_KW.test(code)) throw new DataError('locking clauses, file output and PRAGMA are not allowed');
  const opt = { database: PARSER_DB[dialect] || 'Postgresql' };
  const p = getParser();
  let ast;
  try { ast = p.astify(src, opt); } catch (e) { throw new DataError(`Liquid could not parse this SQL (${String(e.message).split('\n')[0].slice(0, 160)}). Use standard SELECT syntax, or the structured select() form.`); }
  if (Array.isArray(ast)) { if (ast.length !== 1) throw new DataError('one statement at a time'); ast = ast[0]; }
  if (!ast || ast.type !== 'select') throw new DataError('only SELECT can run as raw SQL; use insert(), update() or delete() to change data');
  for (const fn of functionNames(ast)) if (DENY_FN.test(`${fn}(`)) throw new DataError(`that SQL calls a function Liquid does not allow (${fn})`);
  if (ast.into && (ast.into.expr || ast.into.type)) throw new DataError('SELECT INTO is not allowed');
  const ctes = new Set();
  const collectCtes = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(collectCtes); return; }
    if (node.with) for (const w of [].concat(node.with)) { const n = w && w.name && (w.name.value || w.name); if (n) ctes.add(String(n).toLowerCase()); }
    for (const v of Object.values(node)) if (v && typeof v === 'object') collectCtes(v);
  };
  collectCtes(ast);
  let tableList, columnList;
  try { tableList = p.tableList(src, opt); columnList = p.columnList(src, opt); } catch (e) { throw new DataError(`Liquid could not analyse this SQL (${String(e.message).slice(0, 120)})`); }
  const real = new Map();
  for (const entry of tableList) {
    const [op, sch, name] = entry.split('::');
    if (op !== 'select') throw new DataError('only reading is allowed in raw SQL');
    if (!name) continue;
    if (ctes.has(name.toLowerCase()) && (sch === 'null' || !sch)) continue;
    if (sch && sch !== 'null' && schema && sch !== schema) throw new DataError(`schema ${sch} is not available`);
    if (sch && sch !== 'null' && !schema && !['public', 'main'].includes(sch)) throw new DataError(`schema ${sch} is not available`);
    const t = lookup(name);
    if (!t) throw new DataError(`table ${name} is not available to this change`);
    if (t.scope) throw new DataError(`${t.name} holds per-person rows; read it with select() so Liquid can limit it to the person`);
    real.set(t.name.toLowerCase(), t);
  }
  if (!real.size) throw new DataError('the query does not read any table Liquid knows');
  const tables = Array.from(real.values());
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
    if (target) { if (!target.allowedSet.has(lc)) throw new DataError(`column ${target.name}.${col} is not available`); continue; }
    if ((!tbl || tbl === 'null') && rowNames.has(lc) && !tables.some((t) => t.info.columns.some((c) => c.name.toLowerCase() === lc))) {
      const t = rowNames.get(lc);
      if (t.restricted) throw new DataError(`whole-row references to ${t.name} (such as to_jsonb(${col}) or ${col}::text) are not allowed; it has columns this change cannot read, so name the columns you need`);
    }
    // Unqualified (or from a CTE/subquery): refuse if any table read here hides a column with that name.
    for (const t of tables) if (t.info.columns.some((c) => c.name.toLowerCase() === lc) && !t.allowedSet.has(lc)) throw new DataError(`column ${col} is not available (${t.name})`);
  }
  return { text: src, tables };
}
