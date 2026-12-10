// Helpers for connector plugin authors.
// Sources that return plain rows (a JSON file, a REST API, a spreadsheet): apply Liquid's structured query to an
// array in memory.
//   import { applyQuery, matchWhere, inferColumns } from 'useliquid/connectors';
// SQL databases Liquid has no built-in driver for (SQL Server, Oracle, Snowflake…): compile the structured query to
// parameterised SQL in that dialect, or in your own (an object with quote, placeholder and limit functions).
//   import { compileSelect } from 'useliquid/connectors';
//   const { text, params } = compileSelect('mssql', query);   // SELECT [Id] … WHERE [Total] > @p1 … FETCH NEXT 5 ROWS ONLY
// Liquid has already checked tables, columns and conditions before your connector sees a query.
export { compileSelect, compileWhere, compileInsert, compileUpdate, compileDelete, binder, quoteIdent, dialectOf } from './sql.js';

const cmp = (a, b) => (a == null && b == null ? 0 : a == null ? -1 : b == null ? 1 : typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true }));
const likeRe = (pattern, flags) => new RegExp('^' + String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', flags);
const same = (a, b) => (a == null || b == null ? a == b : typeof a === 'number' || typeof b === 'number' ? Number(a) === Number(b) : String(a) === String(b)); // eslint-disable-line eqeqeq

export function matchWhere(row, where) {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === '$or') { if (!cond.some((w) => matchWhere(row, w))) return false; continue; }
    if (key === '$and') { if (!cond.every((w) => matchWhere(row, w))) return false; continue; }
    const v = row[key];
    if (cond === null) { if (v != null) return false; continue; }
    if (Array.isArray(cond)) { if (!cond.some((c) => same(v, c))) return false; continue; }
    if (typeof cond === 'object' && !(cond instanceof Date)) {
      for (const [op, x] of Object.entries(cond)) {
        const ok = op === 'eq' ? (x === null ? v == null : same(v, x))
          : op === 'ne' ? (x === null ? v != null : !same(v, x))
          : op === 'gt' ? v != null && cmp(v, x) > 0
          : op === 'gte' ? v != null && cmp(v, x) >= 0
          : op === 'lt' ? v != null && cmp(v, x) < 0
          : op === 'lte' ? v != null && cmp(v, x) <= 0
          : op === 'in' ? x.some((c) => same(v, c))
          : op === 'nin' ? !x.some((c) => same(v, c))
          : op === 'like' ? v != null && likeRe(x, '').test(String(v))
          : op === 'ilike' ? v != null && likeRe(x, 'i').test(String(v))
          : op === 'null' ? (x ? v == null : v != null)
          : op === 'between' ? v != null && cmp(v, x[0]) >= 0 && cmp(v, x[1]) <= 0
          : false;
        if (!ok) return false;
      }
      continue;
    }
    if (!same(v, cond)) return false;
  }
  return true;
}

function aggregateRows(rows, aggregates) {
  const out = {};
  for (const [alias, { fn, column }] of Object.entries(aggregates)) {
    const vals = column ? rows.map((r) => r[column]).filter((v) => v != null) : rows;
    const nums = vals.map(Number).filter((n) => Number.isFinite(n));
    out[alias] = fn === 'count' ? vals.length
      : fn === 'count_distinct' ? new Set(vals.map(String)).size
      : fn === 'sum' ? nums.reduce((a, b) => a + b, 0)
      : fn === 'avg' ? (nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null)
      : fn === 'min' ? (vals.length ? vals.reduce((a, b) => (cmp(a, b) <= 0 ? a : b)) : null)
      : fn === 'max' ? (vals.length ? vals.reduce((a, b) => (cmp(a, b) >= 0 ? a : b)) : null)
      : null;
  }
  return out;
}

// query: { columns, where, orderBy: [{ column, dir }], limit, offset, groupBy, aggregates }
export function applyQuery(rows, query = {}) {
  let out = rows.filter((r) => matchWhere(r, query.where));
  const groupBy = query.groupBy || [];
  const aggs = query.aggregates || {};
  if (groupBy.length || Object.keys(aggs).length) {
    const groups = new Map();
    for (const r of out) { const key = JSON.stringify(groupBy.map((g) => r[g])); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(r); }
    if (!groups.size && !groupBy.length) groups.set('[]', []);
    out = Array.from(groups.values()).map((g) => ({ ...Object.fromEntries(groupBy.map((c) => [c, g[0] ? g[0][c] : null])), ...aggregateRows(g, aggs) }));
  }
  for (const o of [...(query.orderBy || [])].reverse()) out.sort((a, b) => (o.dir === 'desc' ? -1 : 1) * cmp(a[o.column], b[o.column]));
  const start = query.offset || 0;
  out = out.slice(start, start + (query.limit || out.length));
  if (query.columns && !groupBy.length && !Object.keys(aggs).length) out = out.map((r) => Object.fromEntries(query.columns.map((c) => [c, r[c] === undefined ? null : r[c]])));
  return out;
}

// Column list for tables() from sample rows.
export function inferColumns(rows) {
  const cols = new Map();
  for (const r of rows.slice(0, 200)) for (const [k, v] of Object.entries(r)) if (!cols.has(k) || cols.get(k) === 'null') cols.set(k, v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
  return Array.from(cols, ([name, type]) => ({ name, type: type === 'null' ? 'unknown' : type, nullable: true }));
}
