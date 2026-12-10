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
  read per-person tables (use `select()`), and runs in a `READ ONLY` transaction with a statement timeout and a row
  cap (a query's own `LIMIT` can't go past it). On a table with hidden columns, whole-row references (`to_jsonb(u)`,
  `row_to_json(users)`, `u::text`) are refused: name the columns. SQLite queries run in a separate process that is
  stopped at the time limit, so a slow query never holds the server.
- **Functions in raw SQL** come from an allowlist: the ordinary aggregate, window, date, string, math, JSON, array
  and text-search functions (`count`, `sum`, `date_trunc`, `coalesce`, `jsonb_agg`, `row_number`, `regexp_replace`,
  `to_char`…). Anything else is refused: functions that run SQL text (Postgres `ts_stat`, `ts_rewrite`,
  `query_to_xml`), read files or logs, reach other servers (`dblink`, T-SQL `OPENQUERY` / `fn_dblog`, Snowflake
  `RESULT_SCAN` / `IDENTIFIER`, BigQuery `EXTERNAL_QUERY`), your own functions, and functions in other schemas
  (only the connector's schema and `pg_catalog` may be named). In `FROM`, only table functions such as `unnest`,
  `generate_series`, `jsonb_each`, `json_array_elements`, `STRING_SPLIT`, `FLATTEN`. Casts to catalog types
  (`::regclass`) are refused, and on MySQL/MariaDB so are executable comments (`/*! … */`, `/*M! … */`),
  optimizer hints (`/*+ … */`), `--` with no space after it (code there, a comment elsewhere: write `- -1`) and
  `@@` server variables. SQL that databases could read differently is refused too: a backslash before a quote inside
  a string (`'a\'`: MySQL reads on, Postgres and SQLite end the string; pass the value as a `$1` parameter) and a
  comment inside a comment (Postgres nests them, MySQL doesn't). `"allowFunctions": ["similarity", "public.similarity",
  "reporting.monthly_totals"]` on the connector adds functions you trust (a function is only as safe as what it
  reads: check it doesn't read tables or columns this connector hides).
- **A database role for raw SQL.** The checks above are a second line. The first is a role that can read only what
  the connector shares: `"role": "liquid_reader"` switches to it in every query (`SET LOCAL ROLE`), or connect as a
  read-only user. `GRANT SELECT` on the shared tables (or columns) only, no `EXECUTE` on your own functions, and no
  access to other schemas; then a missed edge case in parsing still can't read past it.
- **Schemas** (Postgres): `"schema": "tenant_acme"` reads that schema's tables, and every query, raw SQL included,
  resolves unqualified names there only (`search_path` is set per query; without `schema` it is `public`, never the
  role's own `"$user"` schema). Other schemas can't be named; a function an extension installed elsewhere needs its
  schema (`public.similarity(…)`).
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

**What comes back.** Values arrive as the database stores them: `DATE` and `TIMESTAMP` (without time zone) as strings
(`"2024-03-10"`, `"2024-03-10 12:00:00"`; as dates they would shift by the Liquid server's time zone),
`timestamptz` as ISO instants, `BIGINT`, `NUMERIC` and integers in JSON beyond 2^53 as exact strings (SQLite
`INTEGER`s too, when they don't fit a number). Binary columns (`bytea`, `BLOB`, `VARBINARY`…) are left out when no
columns are named and read as `{ "bytes": n }` when they are. Text longer than `maxCellChars` (50,000) is cut with
`…`, and rows stop once a result passes `maxResultBytes` (4 MB) and it says `truncated` (both per connector).

**Big schemas.** `tables` lists tables, views, materialized views and partitioned tables (their partitions are read
through the parent, not listed); `{ kind: 'tables', search: 'invoice', offset: 0, limit: 100 }` pages through
thousands, and the agent searches them the same way. Tables are read with the same visibility as
`information_schema` (the connector's role needs some privilege on them).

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

`type` is a package name or a path (`./x.mjs`, `../x.mjs`, `/abs/x.mjs`, and on Windows `.\x.mjs` or `C:\…\x.mjs`).
`useliquid/connectors` exports the `Connector` and `SelectQuery` types.

**Another SQL database** (SQL Server, Oracle, Snowflake…): a plugin wraps the driver, and `compileSelect`,
`compileInsert`, `compileUpdate`, `compileDelete` and `compileWhere` turn Liquid's checked query into parameterised SQL
for `postgres`, `mysql`, `sqlite`, `mssql` (`[names]`, `@p1`, `OFFSET … FETCH NEXT`) or `oracle` (`:1`, `FETCH NEXT`),
or your own dialect object (`{ quote, placeholder, limit }`). Setting `dialect` turns on raw SQL, which Liquid parses
and checks first, so only dialects it can parse qualify: `postgres`, `mysql`, `mariadb`, `sqlite`, `mssql`,
`snowflake`, `bigquery`, `redshift`, `trino`, `db2` (any other is refused rather than parsed as Postgres; Oracle has
no parser, so an Oracle plugin offers `select()` only). For SQL Server, unqualified names and `dbo.` resolve, and
`xp_`/`sp_` procedures, `OPENROWSET`/`OPENQUERY` and `WAITFOR` are refused.

```js
// connectors/erp.mjs: SQL Server through the mssql package
import sql from 'mssql';
import { compileSelect } from 'useliquid/connectors';
export default async function erp(options) {
  const pool = await sql.connect(options.url);
  const run = async (text, params, timeoutMs) => {
    const req = pool.request(); req.timeout = timeoutMs;
    params.forEach((v, i) => req.input(`p${i + 1}`, v));
    return (await req.query(text)).recordset;
  };
  return {
    dialect: 'mssql',
    tables: async () => { /* read INFORMATION_SCHEMA.COLUMNS into [{ name, columns: [{ name, type }] }] */ },
    select: async (q, { timeoutMs }) => { const { text, params } = compileSelect('mssql', q); return { rows: await run(text, params, timeoutMs) }; },
    // $1, $2 … in the checked SQL become @p1, @p2 …; the row cap is yours to apply (SQL Server refuses ORDER BY in a
    // derived table, so SET ROWCOUNT rather than a wrapping SELECT TOP).
    sql: async (text, params, { maxRows, timeoutMs }) => {
      const rows = await run(`SET ROWCOUNT ${maxRows + 1}; ${text.replace(/\$(\d+)/g, '@p$1')}; SET ROWCOUNT 0`, params, timeoutMs);
      return { rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
    },
    close: () => pool.close(),
  };
}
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
- MariaDB (a `mariadb://` URL, or found by its version string): queries are limited with `max_statement_time`
  (MySQL's `MAX_EXECUTION_TIME` doesn't exist there), and a query's `ORDER BY` survives the row cap (MariaDB drops
  `ORDER BY` inside a subquery without `LIMIT`). On MySQL and MariaDB a query that outlives its time limit is
  stopped on the server (`KILL QUERY`) and its connection discarded.
- Per-person rows are re-checked after the query: a UUID matches in any letter case (a `uuid` column returns lower
  case), anything else must match exactly.
- Any option value can be `"env:NAME"` or `"file:/path"`, at any depth.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
