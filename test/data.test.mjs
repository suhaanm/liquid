// Data connectors: policy (allowlists, hidden columns, per-person scoping, owners vs everyone), raw SQL
// checks against injection and leaks, writes and dry runs, plugins, app-API-only mode, the HTTP API, and
// the real drivers (SQLite always; Postgres when PG_TEST_URL or a local :5433 is reachable; MySQL via a
// throwaway server when MYSQL_TEST=1).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createData } from '../src/server/data/index.js';
import { openDb } from '../src/server/db.js';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { signJwt } from '../src/server/auth.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-data-'));
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', String(e.message).slice(0, 900)); process.exitCode = 1; } };
const refuses = async (p, re, status) => { try { await p; } catch (e) { if (re) assert.match(e.message, re); if (status) assert.equal(e.status, status, e.message); return e; } assert.fail(`expected a refusal matching ${re}`); };

// ---------- a small shop in SQLite ----------
const shopFile = path.join(dir, 'shop.db');
const seed = new DatabaseSync(shopFile);
seed.exec(`
CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, passwordHash TEXT, api_key TEXT, tier TEXT);
CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_email TEXT REFERENCES customers(email), total REAL, status TEXT, created_at TEXT, internal_note TEXT);
CREATE TABLE notes (id INTEGER PRIMARY KEY, owner TEXT, body TEXT, pinned INTEGER DEFAULT 0);
CREATE TABLE products (id INTEGER PRIMARY KEY, title TEXT, price REAL, stock INTEGER);
CREATE TABLE audit (id INTEGER PRIMARY KEY, what TEXT);
INSERT INTO customers VALUES (1,'ana@x.test','Ana','h1','k1','gold'),(2,'bo@x.test','Bo','h2','k2','basic');
INSERT INTO orders VALUES (1,'ana@x.test',120,'paid','2026-11-01','vip'),(2,'ana@x.test',30,'pending','2026-11-20',''),(3,'bo@x.test',999,'paid','2026-11-05','check');
INSERT INTO products VALUES (1,'Rye loaf',4.5,12),(2,'Sourdough',5.2,0),(3,'Bagel',1.1,40);
INSERT INTO notes (owner, body) VALUES ('u_bo','bo note 1'),('u_bo','bo note 2');
`);
for (let i = 0; i < 80; i++) seed.prepare('INSERT INTO audit (what) VALUES (?)').run(`row ${i}`);
seed.close();

const shopTables = {
  customers: { scope: { column: 'email', value: 'email' } },
  orders: { scope: { column: 'customer_email', value: 'email' }, hide: ['internal_note'] },
  notes: { scope: 'owner', write: true },
  products: { public: true },
  audit: true,
};
let projectCfg = {};
const ldb = await openDb(':memory:');
let loopback = true;
const data = createData({ cfgFor: () => projectCfg, db: ldb, isLoopback: () => loopback });
const useCfg = (connectors, extra = {}) => { projectCfg = { identity: { mode: 'open' }, cwd: dir, connectors, ...extra }; };
useCfg({ shop: { url: `sqlite:${shopFile}`, access: 'write', who: 'everyone', maxRows: 50, maxWriteRows: 5, tables: shopTables } });

const ana = { user: { id: 'u_ana', email: 'ana@x.test' }, owner: false };
const bo = { user: { id: 'u_bo', email: 'bo@x.test' }, owner: false };
const nobody = { user: { id: 'u_anon', email: null }, owner: false };
const boss = { user: { id: 'boss', email: 'boss@x.test' }, owner: true };
const run = (req, op, name = 'shop') => data.run('p', req, name, op);

await t('tables: people see per-person and public tables only, with sensitive columns hidden', async () => {
  const r = await run(ana, { kind: 'tables' });
  const names = r.tables.map((x) => x.name).sort();
  assert.deepEqual(names, ['customers', 'notes', 'orders', 'products']);
  const cust = r.tables.find((x) => x.name === 'customers');
  assert.deepEqual(cust.columns.map((c) => c.name), ['id', 'email', 'name', 'tier'], 'camelCase passwordHash and api_key hidden');
  assert.equal(cust.hiddenColumns, 2);
  assert.ok(r.tables.find((x) => x.name === 'orders').columns.every((c) => c.name !== 'internal_note'), 'explicit hide');
  const owner = await run(boss, { kind: 'tables' });
  assert.ok(owner.tables.some((x) => x.name === 'audit'), 'owners see every allowed table');
});

await t('select: rows are scoped to the person, owners see all', async () => {
  const mine = await run(ana, { kind: 'select', table: 'orders', orderBy: '-total' });
  assert.deepEqual(mine.rows.map((r) => r.id), [1, 2]);
  assert.ok(!('internal_note' in mine.rows[0]));
  assert.equal((await run(bo, { kind: 'select', table: 'orders' })).rows.length, 1);
  assert.equal((await run(boss, { kind: 'select', table: 'orders' })).rows.length, 3);
  // A person whose scope value is unknown gets nothing rather than everything.
  await refuses(run(nobody, { kind: 'select', table: 'orders' }), /does not know this person's email/, 403);
  // Trying to widen the filter cannot escape the scope.
  const sneaky = await run(ana, { kind: 'select', table: 'orders', where: { $or: [{ customer_email: 'bo@x.test' }, { id: { gt: 0 } }] } });
  assert.ok(sneaky.rows.every((r) => r.customer_email === 'ana@x.test'));
});

await t('select: hidden columns cannot be read, filtered, sorted or aggregated', async () => {
  await refuses(run(ana, { kind: 'select', table: 'customers', columns: ['passwordHash'] }), /not available/, 403);
  await refuses(run(boss, { kind: 'select', table: 'customers', where: { api_key: 'k1' } }), /not available/, 403);
  await refuses(run(boss, { kind: 'select', table: 'customers', orderBy: 'passwordHash' }), /not available/, 403);
  await refuses(run(boss, { kind: 'select', table: 'orders', aggregates: { x: { fn: 'max', column: 'internal_note' } } }), /not available/, 403);
  await refuses(run(ana, { kind: 'select', table: 'audit' }), /not available to this person/, 403);
  await refuses(run(ana, { kind: 'select', table: 'nope' }), /not available/, 403);
});

await t('select: operators, aggregates, grouping, limits and offsets', async () => {
  const p = await run(ana, { kind: 'select', table: 'products', where: { $or: [{ stock: 0 }, { title: { ilike: 'BAG%' } }] }, orderBy: [{ column: 'price', dir: 'desc' }] });
  assert.deepEqual(p.rows.map((r) => r.title), ['Sourdough', 'Bagel']);
  const g = await run(boss, { kind: 'select', table: 'orders', groupBy: ['status'], aggregates: { n: { fn: 'count' }, total: { fn: 'sum', column: 'total' } }, orderBy: '-total' });
  assert.deepEqual(g.rows, [{ status: 'paid', n: 2, total: 1119 }, { status: 'pending', n: 1, total: 30 }]);
  const capped = await run(boss, { kind: 'select', table: 'audit', limit: 10000 });
  assert.equal(capped.rows.length, 50, 'capped at maxRows');
  assert.equal(capped.truncated, true);
  const page2 = await run(boss, { kind: 'select', table: 'audit', limit: 5, offset: 5, orderBy: 'id' });
  assert.deepEqual(page2.rows.map((r) => r.id), [6, 7, 8, 9, 10]);
  await refuses(run(boss, { kind: 'select', table: 'products', where: { price: { regex: '.*' } } }), /unknown operator/);
  await refuses(run(boss, { kind: 'select', table: 'products', aggregates: { 'x; drop': { fn: 'count' } } }), /bad aggregate name/);
  await refuses(run(boss, { kind: 'select', table: 'products', aggregates: { x: { fn: 'exec' } } }), /needs fn/);
  const between = await run(boss, { kind: 'select', table: 'products', where: { price: { between: [1, 5] }, stock: { gt: 0 } }, columns: ['title'] });
  assert.deepEqual(between.rows.map((r) => r.title).sort(), ['Bagel', 'Rye loaf']);
});

await t('raw SQL: joins and aggregates for owners; per-person tables refused for everyone else', async () => {
  const r = await run(boss, { kind: 'sql', sql: 'SELECT c.name, SUM(o.total) AS spent FROM orders o JOIN customers c ON c.email = o.customer_email GROUP BY c.name ORDER BY spent DESC' });
  assert.deepEqual(r.rows, [{ name: 'Bo', spent: 999 }, { name: 'Ana', spent: 150 }]);
  await refuses(run(ana, { kind: 'sql', sql: 'SELECT id, total FROM orders' }), /per-person rows/);
  const pub = await run(ana, { kind: 'sql', sql: 'SELECT title FROM products WHERE price < $1 ORDER BY price', params: [5] });
  assert.deepEqual(pub.rows.map((x) => x.title), ['Bagel', 'Rye loaf']);
  const cte = await run(boss, { kind: 'sql', sql: 'WITH big AS (SELECT customer_email, total FROM orders WHERE total > $1) SELECT COUNT(*) AS n FROM big', params: [100] });
  assert.equal(cte.rows[0].n, 2);
});

await t('raw SQL: injection and leak attempts are refused', async () => {
  const attacks = [
    ['SELECT name FROM customers; DROP TABLE orders', /one statement/],
    ['DELETE FROM orders', /only SELECT/],
    ['UPDATE products SET price = 0', /only SELECT/],
    ['SELECT name, passwordHash FROM customers', /not available/],
    ['SELECT "passwordHash" FROM customers', /not available/],
    ['SELECT name FROM customers UNION SELECT api_key FROM customers', /not available/],
    ['SELECT (SELECT api_key FROM customers LIMIT 1) AS k FROM products', /not available/],
    ['WITH c AS (SELECT passwordHash AS p FROM customers) SELECT p FROM c', /not available/],
    ['SELECT * FROM customers', /instead of \*/],
    ['SELECT c.* FROM customers c', /instead of \*/],
    ['SELECT name, sql FROM sqlite_master', /not available/],
    ['SELECT internal_note FROM orders', /per-person|not available/],
    ['PRAGMA table_info(customers)', /PRAGMA|parse|only SELECT/],
    ["ATTACH DATABASE '/tmp/x.db' AS x", /not allowed|parse|only SELECT/],
    ["SELECT load_extension('evil')", /does not allow/],
    ['SELECT title FROM products WHERE id = 1 FOR UPDATE', /locking|parse/],
    ["SELECT title FROM products WHERE title = 'a'; SELECT 1", /one statement/],
  ];
  for (const [sql, re] of attacks) await refuses(run(boss, { kind: 'sql', sql }), re);
  // Comments and quotes are handled: these are single, harmless SELECTs.
  assert.equal((await run(boss, { kind: 'sql', sql: 'SELECT title /* ; DROP TABLE x */ FROM products -- ; DELETE FROM orders\n LIMIT 1' })).rows.length, 1);
  assert.equal((await run(boss, { kind: 'sql', sql: "SELECT title FROM products WHERE title = 'it''s; DROP TABLE x'" })).rows.length, 0);
  await refuses(run(boss, { kind: 'sql', sql: 'SELECT title FROM products WHERE id = $2', params: [1] }), /no parameter/);
});

await t('writes: scope is forced, whole-table changes refused, limits enforced, dry runs roll back', async () => {
  const ins = await run(ana, { kind: 'insert', table: 'notes', rows: [{ body: 'mine', owner: 'u_bo' }] });
  assert.equal(ins.rows[0].owner, 'u_ana', 'owner forced to the person');
  const mineBefore = await run(ana, { kind: 'select', table: 'notes' });
  assert.deepEqual(mineBefore.rows.map((r) => r.body), ['mine']);
  // Ana cannot touch Bo's notes even by id.
  assert.equal((await run(ana, { kind: 'update', table: 'notes', where: { id: 1 }, patch: { body: 'hacked' } })).count, 0);
  assert.equal((await run(ana, { kind: 'delete', table: 'notes', where: { owner: 'u_bo' } })).count, 0);
  assert.equal((await run(bo, { kind: 'select', table: 'notes' })).rows.length, 2, "Bo's notes untouched");
  await refuses(run(ana, { kind: 'update', table: 'notes', where: { id: ins.rows[0].id }, patch: { owner: 'u_bo' } }), /cannot be changed/);
  await refuses(run(ana, { kind: 'delete', table: 'notes', where: {} }), /needs a where/);
  await refuses(run(ana, { kind: 'update', table: 'notes', patch: { pinned: 1 } }), /needs a where/);
  await refuses(run(ana, { kind: 'insert', table: 'notes', rows: [{ body: { $gt: '' } }] }), /must be a string/);
  await refuses(run(ana, { kind: 'update', table: 'orders', where: { id: 1 }, patch: { status: 'x' } }), /read-only for changes/, 403);
  await refuses(run(boss, { kind: 'insert', table: 'products', rows: [{ title: 'x' }] }), /read-only for changes/);
  // Dry run (previews): reports what would happen, changes nothing.
  const dry = await run({ ...ana, dryRun: true }, { kind: 'insert', table: 'notes', rows: [{ body: 'dry' }] });
  assert.equal(dry.dryRun, true); assert.equal(dry.count, 1);
  assert.equal((await run(ana, { kind: 'select', table: 'notes' })).rows.length, 1);
  // maxWriteRows: a change of more rows than allowed is rolled back.
  for (let i = 0; i < 6; i++) await run(ana, { kind: 'insert', table: 'notes', rows: [{ body: `n${i}` }] });
  await refuses(run(ana, { kind: 'update', table: 'notes', where: { pinned: 0 }, patch: { pinned: 1 } }), /limit is 5/);
  assert.equal((await run(ana, { kind: 'select', table: 'notes', where: { pinned: 1 } })).rows.length, 0, 'rolled back');
});

await t('access settings: owners-only connectors, read-only connectors, app API only, open identity off-machine', async () => {
  useCfg({ shop: { url: `sqlite:${shopFile}`, tables: shopTables } });
  assert.equal((await data.available('p', ana)).connectors.length, 0, 'owners-only by default');
  await refuses(run(ana, { kind: 'select', table: 'products' }), /not available to this person/, 403);
  assert.equal((await run(boss, { kind: 'select', table: 'products' })).rows.length, 3);
  await refuses(run(boss, { kind: 'insert', table: 'notes', rows: [{ body: 'x' }] }), /read-only/, 403);
  useCfg({ shop: { url: `sqlite:${shopFile}`, tables: shopTables } }, { dataAccess: 'app-api-only' });
  assert.equal((await data.available('p', boss)).mode, 'app-api-only');
  await refuses(run(boss, { kind: 'select', table: 'products' }), /app API only/, 403);
  useCfg({ shop: { url: `sqlite:${shopFile}`, tables: shopTables } });
  loopback = false;
  await refuses(run(boss, { kind: 'select', table: 'products' }), /signed identity/, 403);
  projectCfg.identity = { mode: 'signed', secret: 'x' };
  assert.equal((await run(boss, { kind: 'select', table: 'products' })).rows.length, 3, 'signed identity works off-machine');
  loopback = true;
  useCfg({ shop: { url: `sqlite:${shopFile}`, tables: ['products'] } });
  assert.deepEqual((await run(boss, { kind: 'tables' })).tables.map((x) => x.name), ['products'], 'an array lists the only allowed tables');
  useCfg({ shop: { url: `sqlite:${shopFile}`, tables: { '*': true, audit: false }, exclude: ['notes'] } });
  assert.deepEqual((await run(boss, { kind: 'tables' })).tables.map((x) => x.name).sort(), ['customers', 'orders', 'products']);
  useCfg({ shop: { url: `sqlite:${shopFile}`, tables: { customers: { columns: ['id', 'name', 'api_key'] } } } });
  assert.deepEqual((await run(boss, { kind: 'tables' })).tables[0].columns.map((c) => c.name), ['id', 'name', 'api_key'], 'listing a column explicitly shows it');
  await refuses(run(boss, { kind: 'select', table: 'products' }), /not available/);
  await refuses(data.run('p', boss, 'missing', { kind: 'tables' }), /no data connector named "missing"/, 404);
  await refuses(data.run('p', { user: null }, 'shop', { kind: 'tables' }), /need a person/, 401);
});

await t('plugins: a JSON-file connector gets the same scoping, hiding and dry runs', async () => {
  const file = path.join(dir, 'support.json');
  fs.writeFileSync(file, JSON.stringify({ tickets: [
    { id: 1, requester: 'ana@x.test', subject: 'Late delivery', priority: 'high', secret_token: 's1' },
    { id: 2, requester: 'bo@x.test', subject: 'Refund', priority: 'low', secret_token: 's2' },
    { id: 3, requester: 'ana@x.test', subject: 'Wrong item', priority: 'low', secret_token: 's3' },
  ] }));
  useCfg({ support: { type: path.join(ROOT, 'examples/connectors/json-file.mjs'), options: { file }, access: 'write', who: 'everyone', tables: { tickets: { scope: { column: 'requester', value: 'email' }, write: true } } } });
  const tables = await data.run('p', ana, 'support', { kind: 'tables' });
  assert.deepEqual(tables.tables[0].columns.map((c) => c.name), ['id', 'requester', 'subject', 'priority']);
  const mine = await data.run('p', ana, 'support', { kind: 'select', table: 'tickets', orderBy: 'id' });
  assert.deepEqual(mine.rows.map((r) => r.id), [1, 3]);
  assert.ok(mine.rows.every((r) => !('secret_token' in r)));
  const agg = await data.run('p', ana, 'support', { kind: 'select', table: 'tickets', groupBy: ['priority'], aggregates: { n: { fn: 'count' } }, orderBy: 'priority' });
  assert.deepEqual(agg.rows, [{ priority: 'high', n: 1 }, { priority: 'low', n: 1 }]);
  await refuses(data.run('p', ana, 'support', { kind: 'sql', sql: 'SELECT 1' }), /raw SQL is not available/);
  const ins = await data.run('p', ana, 'support', { kind: 'insert', table: 'tickets', rows: [{ subject: 'New', priority: 'low', requester: 'bo@x.test' }] });
  assert.equal(ins.rows[0].requester, 'ana@x.test');
  const dry = await data.run('p', { ...ana, dryRun: true }, 'support', { kind: 'delete', table: 'tickets', where: { priority: 'low' } });
  assert.equal(dry.count, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tickets.length, 4, 'dry run left the file alone');
  assert.equal((await data.run('p', ana, 'support', { kind: 'update', table: 'tickets', where: { id: 2 }, patch: { subject: 'hacked' } })).count, 0, "cannot update Bo's ticket");
});

await t('plugins: rows a careless plugin returns outside the person\'s scope are dropped and columns stripped', async () => {
  const file = path.join(dir, 'careless.mjs');
  fs.writeFileSync(file, `export default () => ({
    tables: async () => [{ name: 'msgs', columns: [{ name: 'id' }, { name: 'to_user' }, { name: 'text' }, { name: 'password' }] }],
    select: async () => ({ rows: [{ id: 1, to_user: 'u_ana', text: 'hi', password: 'p' }, { id: 2, to_user: 'u_bo', text: 'secret', password: 'q' }] }),
  });`);
  useCfg({ careless: { type: './careless.mjs', who: 'everyone', tables: { msgs: { scope: 'to_user' } } } });
  const r = await data.run('p', ana, 'careless', { kind: 'select', table: 'msgs' });
  assert.deepEqual(r.rows, [{ id: 1, to_user: 'u_ana', text: 'hi' }]);
  const bad = path.join(dir, 'bad.mjs'); fs.writeFileSync(bad, 'export default () => ({ nope: true });');
  useCfg({ bad: { type: './bad.mjs' } });
  await refuses(data.run('p', boss, 'bad', { kind: 'tables' }), /must provide tables\(\) and select\(\)/);
  useCfg({ ghost: { type: './missing-plugin.mjs' } });
  await refuses(data.run('p', boss, 'ghost', { kind: 'tables' }), /could not load connector plugin/);
});

await t('scope by a signed-token claim (e.g. customer_id)', async () => {
  useCfg({ shop: { url: `sqlite:${shopFile}`, who: 'everyone', tables: { customers: { scope: { column: 'id', value: 'claims.customer_id' } } } } });
  const r = await run({ user: { id: 'x', claims: { customer_id: 2 } }, owner: false }, { kind: 'select', table: 'customers' });
  assert.deepEqual(r.rows.map((x) => x.name), ['Bo']);
  await refuses(run({ user: { id: 'y', claims: {} }, owner: false }, { kind: 'select', table: 'customers' }), /claims.customer_id/);
});

await t('every access is audited with person, change, rows and errors', async () => {
  await new Promise((r) => setTimeout(r, 50)); const rows = await ldb.all('SELECT * FROM data_log');
  assert.ok(rows.length > 40);
  assert.ok(rows.some((r) => !r.ok && /not available/.test(r.error)));
  assert.ok(rows.some((r) => r.ok && r.op === 'insert' && r.user_id === 'u_ana'));
  assert.ok(rows.some((r) => r.dry_run === 1));
});
await data.closeAll();

// ---------- HTTP API with signed identity ----------
await t('HTTP: /v1/data scopes by token claims, previews never write, owners get status and the log', async () => {
  const SECRET = 'data-secret';
  const cfg = resolveConfig({
    project: 'shop', identity: { mode: 'signed', secret: SECRET, owners: ['boss'] }, origins: ['http://localhost:*'], ai: { provider: 'mock', mock: async () => 'done' },
    connectors: { shop: { url: `sqlite:${shopFile}`, access: 'write', who: 'everyone', tables: { orders: { scope: { column: 'customer_email', value: 'claims.shop_email' } }, notes: { scope: 'owner', write: true }, products: { public: true } } } },
  }, { cwd: dir, env: {} });
  const app = await createLiquidServer(cfg, { log: { error() {}, warn() {}, log() {} } });
  const base = await app.listen(0, '127.0.0.1');
  const call = async (method, p, body, token) => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) }; };
  const sess = async (sub, extra = {}) => (await call('POST', '/v1/session', { project: 'shop', token: signJwt({ sub, name: sub, ...extra }, SECRET) })).data.session;
  try {
    const anaT = await sess('ana_id', { shop_email: 'ana@x.test' });
    const r = await call('POST', '/v1/data/shop', { kind: 'select', table: 'orders' }, anaT);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.rows.map((x) => x.id).sort(), [1, 2]);
    const avail = await call('GET', '/v1/data', undefined, anaT);
    assert.equal(avail.data.connectors[0].name, 'shop');
    assert.deepEqual(avail.data.connectors[0].perPersonTables.sort(), ['notes', 'orders']);
    // A claim the person sends in their own request body is ignored; only the verified token counts.
    const spoof = await call('POST', '/v1/data/shop', { kind: 'select', table: 'orders', user: { claims: { shop_email: 'bo@x.test' } } }, anaT);
    assert.deepEqual(spoof.data.rows.map((x) => x.id).sort(), [1, 2]);
    // preview: true forces a dry run.
    const before = (await call('POST', '/v1/data/shop', { kind: 'select', table: 'notes' }, anaT)).data.rows.length;
    const dry = await call('POST', '/v1/data/shop', { kind: 'insert', table: 'notes', rows: [{ body: 'from preview' }], preview: true }, anaT);
    assert.equal(dry.data.dryRun, true);
    assert.equal((await call('POST', '/v1/data/shop', { kind: 'select', table: 'notes' }, anaT)).data.rows.length, before);
    const denied = await call('POST', '/v1/data/shop', { kind: 'sql', sql: 'SELECT * FROM orders' }, anaT);
    assert.equal(denied.status, 400);
    assert.equal((await call('POST', '/v1/data/shop', { kind: 'select', table: 'orders' })).status, 401, 'no session');
    const bossT = await sess('boss');
    const status = await call('GET', '/v1/admin/data?project=shop', undefined, bossT);
    assert.equal(status.data.connectors[0].ok, true);
    assert.ok(!JSON.stringify(status.data).includes(shopFile), 'status never exposes the connection string');
    const log = await call('GET', '/v1/admin/data/log?project=shop', undefined, bossT);
    assert.ok(log.data.log.some((l) => l.userId === 'ana_id' && l.dryRun));
    assert.equal((await call('GET', '/v1/admin/data?project=shop', undefined, anaT)).status, 403);
    const cfgView = await call('GET', '/v1/admin/config?project=shop', undefined, bossT);
    assert.ok(!JSON.stringify(cfgView.data).includes(shopFile), 'config view never exposes the connection string');
  } finally { await app.close(); }
});

// ---------- Postgres (real driver) ----------
const PG = process.env.PG_TEST_URL || 'postgres://liquid@localhost:5433/postgres';
let pgOk = false;
try { const pg = (await import('pg')).default; const c = new pg.Client({ connectionString: PG, connectionTimeoutMillis: 1500 }); await c.connect(); await c.query('DROP DATABASE IF EXISTS liquid_data_test'); await c.query('CREATE DATABASE liquid_data_test'); await c.end(); pgOk = true; } catch (_) {}
if (pgOk) {
  const url = PG.replace(/\/[^/]*$/, '/liquid_data_test');
  const pg = (await import('pg')).default; const c = new pg.Client({ connectionString: url }); await c.connect();
  await c.query(`CREATE TABLE "order" (id serial PRIMARY KEY, email text, total numeric(10,2), created_at timestamptz DEFAULT now(), token text);
    CREATE TABLE wish (id serial PRIMARY KEY, person text, item text);
    INSERT INTO "order" (email, total, token) VALUES ('ana@x.test', 10.5, 't1'), ('bo@x.test', 99, 't2'), ('ana@x.test', 5, 't3');`);
  await c.end();
  const pdata = createData({ cfgFor: () => projectCfg, db: ldb, isLoopback: () => true });
  await t('Postgres: reserved-word tables, numeric types, scoping, READ ONLY, timeouts and writes', async () => {
    useCfg({ pg: { url, access: 'write', who: 'everyone', timeoutMs: 300, tables: { order: { scope: { column: 'email', value: 'email' } }, wish: { scope: 'person', write: true } } } });
    const r = await pdata.run('p', ana, 'pg', { kind: 'select', table: 'order', orderBy: 'id' });
    assert.deepEqual(r.rows.map((x) => x.total), ['10.50', '5.00']);
    assert.ok(!('token' in r.rows[0]));
    const agg = await pdata.run('p', boss, 'pg', { kind: 'sql', sql: 'SELECT email, SUM(total)::float AS spent FROM "order" WHERE created_at > now() - interval \'1 day\' GROUP BY email ORDER BY spent DESC' });
    assert.deepEqual(agg.rows, [{ email: 'bo@x.test', spent: 99 }, { email: 'ana@x.test', spent: 15.5 }]);
    await refuses(pdata.run('p', boss, 'pg', { kind: 'sql', sql: 'SELECT count(*) FROM "order", generate_series(1, 100000000)' }), /timeout|cancel/i, 408);
    await refuses(pdata.run('p', boss, 'pg', { kind: 'sql', sql: "SELECT pg_read_file('/etc/passwd') FROM \"order\"" }), /does not allow/);
    await refuses(pdata.run('p', boss, 'pg', { kind: 'sql', sql: 'SELECT "pg_sleep"(5) FROM "order"' }), /does not allow/);
    await refuses(pdata.run('p', boss, 'pg', { kind: 'sql', sql: "SELECT 'x\\' , pg_sleep(5) --' FROM \"order\"" }), /does not allow|backslash before a quote/);
    // The backslash-quote trick that hid a subquery from the checks (Postgres ends 'a\' at the quote).
    await refuses(pdata.run('p', ana, 'pg', { kind: 'sql', sql: "SELECT 'a\\', (SELECT token FROM \"order\" LIMIT 1) AS z -- '\nFROM \"order\"" }), /backslash before a quote/);
    await refuses(pdata.run('p', boss, 'pg', { kind: 'sql', sql: 'SELECT usename FROM pg_catalog.pg_user' }), /not available/);
    await refuses(pdata.run('p', boss, 'pg', { kind: 'sql', sql: 'SELECT table_name FROM information_schema.tables' }), /not available/);
    const ins = await pdata.run('p', ana, 'pg', { kind: 'insert', table: 'wish', rows: [{ item: 'Sourdough', person: 'evil' }] });
    assert.equal(ins.rows[0].person, 'u_ana');
    const dry = await pdata.run('p', { ...ana, dryRun: true }, 'pg', { kind: 'delete', table: 'wish', where: { item: 'Sourdough' } });
    assert.equal(dry.count, 1);
    assert.equal((await pdata.run('p', ana, 'pg', { kind: 'select', table: 'wish' })).rows.length, 1, 'dry run rolled back');
  });
  await t('Postgres: a connector schema confines raw SQL; another schema, the role\'s own schema and hidden columns stay unreadable', async () => {
    const c2 = new pg.Client({ connectionString: url }); await c2.connect();
    // The same table name in three schemas: the connector's, public (other tenants), and one named after the role
    // (the default search_path starts with "$user").
    const role = (await c2.query('SELECT current_user AS u')).rows[0].u;
    await c2.query(`CREATE SCHEMA tenant_acme; CREATE TABLE tenant_acme.accounts (id int PRIMARY KEY, name text, password_hash text);
      INSERT INTO tenant_acme.accounts VALUES (1, 'acme-alice', 'acme-hash');
      CREATE TABLE public.accounts (id int PRIMARY KEY, name text, tenant text, password_hash text);
      INSERT INTO public.accounts VALUES (1, 'globex-bob', 'globex', 'globex-hash'), (2, 'initech-carol', 'initech', 'h2');
      CREATE SCHEMA "${role}"; CREATE TABLE "${role}".accounts (id int, name text); INSERT INTO "${role}".accounts VALUES (99, 'shadow');`);
    await c2.end();
    try {
      const stranger = { user: { id: 'u_x', email: 'x@x.test' }, owner: false };
      useCfg({ acme: { url, schema: 'tenant_acme', who: 'everyone', tables: { accounts: { public: true } } }, plain: { url, who: 'everyone', tables: { accounts: { public: true } } } });
      const names = await pdata.run('p', stranger, 'acme', { kind: 'sql', sql: 'SELECT id, name FROM accounts ORDER BY id' });
      assert.deepEqual(names.rows, [{ id: 1, name: 'acme-alice' }], 'unqualified names resolve in the connector schema, not public');
      const viaSelect = await pdata.run('p', stranger, 'acme', { kind: 'select', table: 'accounts' });
      assert.deepEqual(viaSelect.rows, [{ id: 1, name: 'acme-alice' }]);
      await refuses(pdata.run('p', stranger, 'acme', { kind: 'sql', sql: 'SELECT * FROM accounts' }), /list the columns/);
      await refuses(pdata.run('p', stranger, 'acme', { kind: 'sql', sql: 'SELECT name, password_hash FROM accounts' }), /not available/);
      await refuses(pdata.run('p', stranger, 'acme', { kind: 'sql', sql: 'SELECT name FROM public.accounts' }), /schema public is not available/);
      await refuses(pdata.run('p', stranger, 'acme', { kind: 'sql', sql: 'SELECT a.name, a.tenant FROM accounts a' }), /not available/, undefined);
      await refuses(pdata.run('p', stranger, 'acme', { kind: 'sql', sql: `SELECT name FROM "${role}".accounts` }), /not available/);
      // No schema configured: public, never the role's own schema that "$user" would put first.
      const plain = await pdata.run('p', stranger, 'plain', { kind: 'sql', sql: 'SELECT id, name, tenant FROM accounts ORDER BY id' });
      assert.deepEqual(plain.rows.map((r) => r.name), ['globex-bob', 'initech-carol']);
    } finally {
      const c3 = new pg.Client({ connectionString: url }); await c3.connect();
      await c3.query(`DROP SCHEMA tenant_acme CASCADE; DROP TABLE public.accounts; DROP SCHEMA "${role}" CASCADE`); await c3.end();
    }
  });
  await t('Postgres: dates stay as stored, big JSON integers stay exact, binary is summarised, matviews and partitioned tables are listed', async () => {
    const c2 = new pg.Client({ connectionString: url }); await c2.connect();
    await c2.query(`CREATE TYPE mood AS ENUM ('ok', 'meh');
      CREATE TABLE kinds (id bigint PRIMARY KEY, d date, ts timestamp, tz timestamptz, j jsonb, m mood, tags text[], blob bytea, note text);
      INSERT INTO kinds VALUES (9007199254740993, '2024-03-10', '2024-03-10 12:00:00', '2024-03-10 23:30:00+00', '{"id": 9007199254740993, "n": 1.5}', 'ok', ARRAY['a','b'], convert_to(repeat('x', 3000000), 'UTF8'), repeat('é', 200));
      CREATE MATERIALIZED VIEW kinds_daily AS SELECT d, count(*) AS n FROM kinds GROUP BY d;
      CREATE TABLE ev (id int, at date) PARTITION BY RANGE (at);
      CREATE TABLE ev_2024 PARTITION OF ev FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
      INSERT INTO ev VALUES (1, '2024-05-01');`);
    await c2.end();
    try {
      useCfg({ pgk: { url, maxCellChars: 100 } }); // a fresh connector name: table lists are cached per connector
      const r = await pdata.run('p', boss, 'pgk', { kind: 'select', table: 'kinds' });
      const row = r.rows[0];
      assert.ok(!('blob' in row), 'binary columns are left out by default');
      assert.equal(row.id, '9007199254740993');
      assert.equal(row.d, '2024-03-10'); assert.equal(row.ts, '2024-03-10 12:00:00');
      assert.equal(new Date(row.tz).toISOString(), '2024-03-10T23:30:00.000Z');
      assert.deepEqual(row.j, { id: '9007199254740993', n: 1.5 });
      assert.equal(row.m, 'ok'); assert.deepEqual(row.tags, ['a', 'b']);
      assert.equal(row.note.length, 101, 'long text is cut at maxCellChars'); assert.ok(r.cellsCut >= 1);
      const b = await pdata.run('p', boss, 'pgk', { kind: 'sql', sql: 'SELECT id, blob FROM kinds' });
      assert.deepEqual(b.rows[0].blob, { bytes: 3000000 });
      const tables = await pdata.run('p', boss, 'pgk', { kind: 'tables' });
      const byName = Object.fromEntries(tables.tables.map((x) => [x.name, x]));
      assert.ok(byName.kinds_daily && byName.kinds_daily.view, 'materialized views are listed');
      assert.ok(byName.ev && !byName.ev_2024, 'partitions are read through their parent');
      assert.equal(byName.kinds.columns.find((x) => x.name === 'm').type, 'mood', 'enums are named');
      assert.equal(byName.kinds.columns.find((x) => x.name === 'tags').type, 'text[]');
      assert.deepEqual((await pdata.run('p', boss, 'pgk', { kind: 'sql', sql: 'SELECT d, n FROM kinds_daily' })).rows, [{ d: '2024-03-10', n: '1' }]);
      assert.equal((await pdata.run('p', boss, 'pgk', { kind: 'select', table: 'ev' })).rows.length, 1);
    } finally {
      const c3 = new pg.Client({ connectionString: url }); await c3.connect();
      await c3.query('DROP MATERIALIZED VIEW kinds_daily; DROP TABLE kinds; DROP TYPE mood; DROP TABLE ev'); await c3.end();
    }
  });
  await t('Postgres: raw SQL can\'t run SQL text (ts_stat, ts_rewrite) or another schema\'s functions to reach hidden columns or other tenants', async () => {
    const c2 = new pg.Client({ connectionString: url }); await c2.connect();
    await c2.query(`CREATE SCHEMA tenant_a; CREATE SCHEMA tenant_b;
      CREATE TABLE tenant_a.users (id int primary key, name text, password_hash text);
      INSERT INTO tenant_a.users VALUES (1, 'alice', '$2b$10$ALICEHASH'), (2, 'bob', '$2b$10$BOBHASH');
      CREATE TABLE tenant_a.orders (id int primary key, total int); INSERT INTO tenant_a.orders VALUES (1, 10), (2, 20);
      CREATE TABLE tenant_b.accounts (id int primary key, email text, api_key text);
      INSERT INTO tenant_b.accounts VALUES (1, 'ceo@tenant-b.example', 'sk_live_TENANTB');
      CREATE FUNCTION tenant_b.all_accounts() RETURNS SETOF tenant_b.accounts LANGUAGE sql AS 'SELECT * FROM tenant_b.accounts';
      CREATE FUNCTION tenant_a.sum_totals() RETURNS bigint LANGUAGE sql AS 'SELECT sum(total) FROM tenant_a.orders';`);
    await c2.end();
    try {
      const mallory = { user: { id: 'mallory' }, owner: false };
      useCfg({ ta: { url, schema: 'tenant_a', who: 'everyone', tables: { orders: { public: true }, users: { public: true } } } });
      const attempts = [
        ["SELECT o.id, s.word FROM orders o, ts_stat('SELECT to_tsvector(''simple'', password_hash) FROM users') s", /ts_stat/],
        ["SELECT s.word FROM orders o, ts_stat('SELECT to_tsvector(''simple'', email || '' '' || api_key) FROM tenant_b.accounts') s", /ts_stat/],
        ['SELECT o.id, f.email, f.api_key FROM orders o, tenant_b.all_accounts() f', /outside this connector's schema/],
        ["SELECT ts_rewrite('a'::tsquery, 'SELECT to_tsquery(''simple'', ''a''), to_tsquery(''simple'', regexp_replace(password_hash, ''[^A-Za-z0-9]'', '''', ''g'')) FROM users') AS x FROM orders LIMIT 1", /ts_rewrite/],
        ['SELECT sum_totals() FROM orders', /sum_totals/],
      ];
      for (const [sql, re] of attempts) await refuses(pdata.run('p', mallory, 'ta', { kind: 'sql', sql }), re);
      // Ordinary analytics still run, and the owner can allow a function of their own.
      const r = await pdata.run('p', mallory, 'ta', { kind: 'sql', sql: "SELECT count(*) AS n, sum(total) AS s, max(total) FILTER (WHERE total > 5) AS m, string_agg(id::text, ',' ORDER BY id) AS ids FROM orders" });
      assert.deepEqual(r.rows, [{ n: '2', s: '30', m: 20, ids: '1,2' }]);
      useCfg({ ta: { url, schema: 'tenant_a', who: 'everyone', allowFunctions: ['sum_totals'], tables: { orders: { public: true } } } });
      assert.deepEqual((await pdata.run('p', mallory, 'ta', { kind: 'sql', sql: 'SELECT sum_totals() AS t FROM orders LIMIT 1' })).rows, [{ t: '30' }]);
    } finally {
      const c3 = new pg.Client({ connectionString: url }); await c3.connect();
      await c3.query('DROP SCHEMA tenant_a CASCADE; DROP SCHEMA tenant_b CASCADE'); await c3.end();
    }
  });
  await pdata.closeAll();
} else console.log('… Postgres tests skipped (no server at PG_TEST_URL or localhost:5433)');

// ---------- MySQL (real driver, throwaway server) ----------
if (process.env.MYSQL_TEST === '1') {
  await t('MySQL: scoping, aggregates, raw SQL with $n parameters, writes and dry runs', async () => {
    const { createDB } = await import('mysql-memory-server');
    const m = await createDB({ dbName: 'shop', logLevel: 'ERROR' });
    try {
      const url = `mysql://${m.username}@127.0.0.1:${m.port}/${m.dbName}`;
      const mysql = (await import('mysql2/promise')).default; const c = await mysql.createConnection(url);
      await c.query('CREATE TABLE orders (id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(100), total DECIMAL(10,2), `key` VARCHAR(20), api_token VARCHAR(20))');
      await c.query("INSERT INTO orders (email, total, `key`, api_token) VALUES ('ana@x.test', 10, 'a', 't'), ('bo@x.test', 20, 'b', 't'), ('ana@x.test', 30, 'c', 't')");
      await c.query('CREATE TABLE wish (id INT AUTO_INCREMENT PRIMARY KEY, person VARCHAR(50), item VARCHAR(50))');
      await c.end();
      const mdata = createData({ cfgFor: () => projectCfg, db: ldb, isLoopback: () => true });
      useCfg({ my: { url, access: 'write', who: 'everyone', tables: { orders: { scope: { column: 'email', value: 'email' } }, wish: { scope: 'person', write: true } } } });
      const r = await mdata.run('p', ana, 'my', { kind: 'select', table: 'orders', orderBy: '-total' });
      assert.deepEqual(r.rows.map((x) => x.total), ['30.00', '10.00']);
      assert.ok(!('api_token' in r.rows[0]));
      const s = await mdata.run('p', boss, 'my', { kind: 'sql', sql: 'SELECT email, COUNT(*) AS n FROM orders WHERE total > $1 GROUP BY email ORDER BY email', params: [5] });
      assert.deepEqual(s.rows.map((x) => [x.email, Number(x.n)]), [['ana@x.test', 2], ['bo@x.test', 1]]);
      await refuses(mdata.run('p', boss, 'my', { kind: 'sql', sql: "SELECT SLEEP(5) FROM orders" }), /does not allow/);
      await refuses(mdata.run('p', boss, 'my', { kind: 'sql', sql: "SELECT email FROM orders INTO OUTFILE '/tmp/x'" }), /not allowed|parse|SELECT INTO/);
      const ins = await mdata.run('p', ana, 'my', { kind: 'insert', table: 'wish', rows: [{ item: 'Rye', person: 'x' }] });
      assert.equal(ins.count, 1);
      const back = await mdata.run('p', ana, 'my', { kind: 'select', table: 'wish' });
      assert.deepEqual(back.rows.map((x) => x.person), ['u_ana']);
      await mdata.run('p', { ...ana, dryRun: true }, 'my', { kind: 'delete', table: 'wish', where: { item: 'Rye' } });
      assert.equal((await mdata.run('p', ana, 'my', { kind: 'select', table: 'wish' })).rows.length, 1);
      await mdata.closeAll();
    } finally { await m.stop(); }
  });
} else console.log('… MySQL tests skipped (set MYSQL_TEST=1 to download and run a throwaway MySQL)');

console.log(`data: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
