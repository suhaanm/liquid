# Data connectors

Changes can read (and, where you allow it, write) real data: your Postgres, MySQL or SQLite database, or any
source a small plugin wraps. The page and your API cover a lot; connectors cover the rest: totals, history,
related records, things no screen shows.

```json
"connectors": {
  "store": {
    "url": "env:DATABASE_URL",
    "description": "Store database: products, customers, orders",
    "who": "everyone",
    "tables": {
      "*": true,
      "product": { "public": true },
      "order": { "scope": { "column": "email", "value": "email" } },
      "customer_address": { "scope": { "column": "customer_id", "value": "claims.customer_id" } },
      "wishlist": { "scope": "user_id", "write": true }
    },
    "access": "write"
  }
}
```

Safe by default, and every rule applies the same way to change code in the browser, sandboxed server
functions and the agent itself:

- **Owners only** unless `"who": "everyone"`. Everyone else sees only tables marked `public` or `scope`d.
- **Per-person rows**: a `scope` column is compared with the person's `id`, `email` or a claim from their signed
  token (`claims.customer_id`). Liquid adds the filter itself and re-checks every row that comes back; owners see
  all rows unless the scope says `"owners": "own"`.
- **Read-only** unless the connector has `"access": "write"` *and* the table has `"write": true`. Writes are
  scoped too (Liquid sets the scope column on inserts), need a `where`, and stop at `maxWriteRows` (default 50)
  inside a transaction. Previews never write: they run in a transaction that is rolled back and report what
  would have changed.
- **Hidden columns and tables**: columns that look like secrets (`password`, `password_hash`, `passwordHash`,
  `token`, `api_key`, `salt`, `otp`, card numbers…) and tables of sessions, password resets, access tokens and
  identities are invisible unless you list them by name. `tables` can be `"*"`, a list, or rules per table
  (`columns`, `hide`, `false` to deny); `exclude` drops more.
- **Raw SQL** (`ctx.db('store').sql('SELECT … WHERE x = $1', [v])`) must be one `SELECT`, is parsed and
  checked against the same allowlists (aliases, CTEs, subqueries, `UNION`s and quoted names included), may not
  read per-person tables (use `select()`), may not call file, sleep or admin functions, and runs in a
  `READ ONLY` transaction with a statement timeout and a row cap (a query's own `LIMIT` can't go past it). On a
  table with hidden columns, whole-row references (`to_jsonb(u)`, `row_to_json(users)`, `u::text`) are refused: name
  the columns. SQLite queries run in a separate process that is stopped at the time limit, so a slow query never
  holds the server. For defence in depth give the connector a database role that can only read what you allow
  (`"role": "liquid_reader"` switches to it per query).
- **Signed identity** is required for connectors when Liquid listens beyond this machine.
- **Every access is logged** (person, change, tables, rows, time, refusals) and shown on the dashboard's Data page.
- **`"dataAccess": "app-api-only"`** turns direct database access off for a project: changes use your API and
  the capabilities you expose.

In change code and server functions:

```js
const db = ctx.db('store');
await db.select({ table: 'order', columns: ['id', 'status'], where: { status: { in: ['pending', 'paid'] } }, orderBy: '-created_at', limit: 20 });
await db.select({ table: 'order', groupBy: ['status'], aggregates: { n: { fn: 'count' }, total: { fn: 'sum', column: 'amount' } } });
await db.sql('SELECT p.title, SUM(i.quantity) AS sold FROM order_item i JOIN product p ON p.id = i.product_id GROUP BY p.title ORDER BY sold DESC LIMIT $1', [5]);
await db.insert('wishlist', { product_id: 'prod_1' }); await db.update('wishlist', { id: 3 }, { note: 'gift' }); await db.delete('wishlist', { id: 3 });
```

**Plugins** wrap anything else (a REST API, a spreadsheet, a CMS) in a few functions; Liquid applies all of the
rules above around them. [`examples/connectors/json-file.mjs`](../examples/connectors/json-file.mjs) is a complete
one, and `useliquid/connectors` has `applyQuery`, `matchWhere` and `inferColumns` for sources that return
plain rows:

```js
export default function myConnector(options, { root }) {
  return {
    tables: async () => [{ name: 'tickets', columns: [{ name: 'id' }, { name: 'requester' }, { name: 'subject' }] }],
    select: async (query) => ({ rows: applyQuery(await fetchTickets(options), query) }),
    insert: async (table, rows, { dryRun }) => { if (!dryRun) await save(rows); return { count: rows.length }; },
  };
}
// "connectors": { "support": { "type": "./connectors/support.mjs", "options": { "token": "env:SUPPORT_TOKEN" } } }
```



## Connection options

```json
"connectors": {
  "app": {
    "url": "env:DATABASE_URL",
    "options": { "ssl": { "ca": "file:/etc/ssl/rds-global-bundle.pem" }, "poolSize": 8, "connectTimeoutMs": 10000 }
  }
}
```

- `ssl`: `"require"` (encrypted, any certificate: fine for most managed databases), `"verify"` (check it against the
  system CAs or `NODE_EXTRA_CA_CERTS`), `false`, or an object for the driver such as `{ "ca": "file:…" }` with the
  provider's CA (Amazon RDS, Azure Database, DigitalOcean and Google Cloud SQL publish theirs). `sslmode=require` in a
  Postgres URL works too.
- `poolSize` (4) connections per Liquid server, `connectTimeoutMs` (5000).
- Any option value can be `"env:NAME"` or `"file:/path"`, at any depth.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
