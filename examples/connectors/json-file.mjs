// Example connector plugin: a JSON file of tables, { "tickets": [ { … }, … ], "agents": [ … ] }.
// Use it as a template for any source that gives you rows (a REST API, a spreadsheet, a CMS).
//
// liquid.config.json:
//   "connectors": { "support": { "type": "./examples/connectors/json-file.mjs", "options": { "file": "./support.json" },
//                                 "access": "write", "tables": { "tickets": { "write": true } } } }
//
// Liquid checks every table, column and condition, scopes per-person tables and handles dry runs
// before calling these functions, so a plugin only reads and writes its source.
import fs from 'node:fs';
import path from 'node:path';
import { applyQuery, inferColumns, matchWhere } from '../../src/server/data/helpers.js';

export default function jsonFile(options, { root }) {
  const file = path.resolve(root || process.cwd(), options.file || 'data.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = (db) => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(db, null, 2)); fs.renameSync(tmp, file); };
  return {
    async tables() {
      return Object.entries(read()).filter(([, rows]) => Array.isArray(rows)).map(([name, rows]) => ({ name, columns: inferColumns(rows), rowEstimate: rows.length }));
    },
    async select(query) {
      return { rows: applyQuery(read()[query.table] || [], query) };
    },
    async insert(table, rows, { dryRun }) {
      const db = read(); const list = db[table] || (db[table] = []);
      const added = rows.map((r) => ({ id: r.id ?? (list.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1 + rows.indexOf(r)), ...r }));
      if (!dryRun) { list.push(...added); write(db); }
      return { count: added.length, rows: added };
    },
    async update(table, where, patch, { dryRun, maxChanged }) {
      const db = read(); const hits = (db[table] || []).filter((r) => matchWhere(r, where));
      if (hits.length > maxChanged) throw new Error(`that would change ${hits.length} rows; the limit is ${maxChanged}`);
      if (!dryRun) { for (const r of hits) Object.assign(r, patch); write(db); }
      return { count: hits.length };
    },
    async delete(table, where, { dryRun, maxChanged }) {
      const db = read(); const before = db[table] || [];
      const keep = before.filter((r) => !matchWhere(r, where));
      const count = before.length - keep.length;
      if (count > maxChanged) throw new Error(`that would delete ${count} rows; the limit is ${maxChanged}`);
      if (!dryRun) { db[table] = keep; write(db); }
      return { count };
    },
  };
}
