# Configuration

```json
{
  "project": "my-app",
  "port": 4400,
  "origins": ["http://localhost:*"],
  "identity": { "mode": "open", "owners": ["your-user-id"] },
  "ai": { "provider": "auto", "model": "claude-opus-5-5", "effort": "medium", "maxConcurrent": 3, "budgetPerUserPerDayUsd": 10 },
  "source": { "root": "." },
  "functions": { "allowHosts": [], "secrets": {}, "defaultTimezone": "UTC" },
  "capabilities": [],
  "email": { "provider": "outbox", "from": "Liquid <liquid@localhost>" },
  "repair": { "auto": true, "maxAttempts": 2 },
  "promote": { "enabled": true, "branchPrefix": "liquid/" },
  "projects": { "other-app": { "source": { "root": "../other-app" } } }
}
```

`liquid init` writes a small version of this file; everything not in it has the defaults above. The file can also be
`liquid.config.mjs` or `liquid.config.js` exporting the object (or a function returning it). `--config <file>` or
`LIQUID_CONFIG` points at a file elsewhere.

One server can serve several projects (`projects` holds per-project overrides; the page's `data-project` picks one).

Values that are secrets can stay out of the file: `"env:NAME"` reads an environment variable and `"file:/path"` reads a
file (Docker and Kubernetes secrets). This works for the identity secret and keys, the database URL, server-function
secrets, email settings, the alert webhook, connector options and the AI key.

| Key | Meaning |
|---|---|
| `project` | the default project id (defaults to the folder name) |
| `port`, `host` | where the server listens (`4400`, `127.0.0.1`; `0.0.0.0` or `::` on a server) |
| `origins` | sites allowed to embed Liquid: exact origins, `*`, or patterns like `http://localhost:*` and `https://*.example.com`. Hybrid and desktop apps use their own: `capacitor://localhost`, `ionic://localhost`, `tauri://localhost`, `app://-`, or `null` for pages opened from `file://` (Electron) — list `null` only if you need it, since sandboxed frames send it too. A project can have its own list |
| `database` | Liquid's own storage. Leave it out for one SQLite file in `dataDir`; a PostgreSQL URL (`"postgres://…"`, or `{ "url", "schema", "poolSize", "ssl", "ca" }`) lets several servers share one database. See [Deploying](deploying.md#storage) |
| `publicUrl` | how browsers reach Liquid when that differs from its own address, e.g. `https://app.example.com/liquid` behind the app's own proxy. Its path becomes `basePath` |
| `basePath` | serve everything under a prefix such as `/liquid` (requests without the prefix still work) |
| `identity` | `mode`, `secret`/`secrets`, `jwksUrl` (one URL or a list), `publicKey`, `issuer` (may contain `{tenantid}`), `audience`, `requiredClaims`, `claims` (the `tenant` claim is then required unless `tenantOptional`), `owners`, `ownerRules`, `ownerEmails`, `ownerDomains`, `emailVerified`, `header` (a sign-in proxy's token header), `anonymous`, `sessionHours`; see [Identity](identity.md) |
| `backendSecret` | signs Liquid's calls to your backend (`capabilities`); defaults to `identity.secret`. A separate secret can't be used to mint sign-in tokens |
| `ai` | provider, model, effort, limits, prices, `fallback`, `maxConcurrent` (per server), `maxConcurrentTotal` (across all servers and projects), `locked` (only configuration sets the provider; the dashboard can't change it), `budgetPerUserPerDayUsd` (10), `budgetPerProjectPerDayUsd`, `budgetGuestsPerDayUsd` (5: one budget all signed-out visitors share), `maxCostPerRequestUsd` (10), `maxQueued` (200 waiting requests per project), `maxTokens`; see [AI providers](ai-providers.md) |
| `source` | `root`: the code the AI may read (never secret files) and Promote works in; or `repository` + `token` (+ `branch`, `path`) for Liquid to keep its own clone; `agentAccess`: whose requests may read it, `owners` (default), `everyone` or `none`. See [What the AI can see](agent-context.md) |
| `runtime` | `allowHosts`: sites besides the app's own that changes may load images, fonts and styles from (a CDN, `*.example-cdn.com`). Changes may link anywhere |
| `context` | `instructions` (text or `"file:…"`) and `files` the AI should always read: your conventions, components, what to leave alone |
| `functions` | server functions; see [Server functions](server-functions.md) |
| `capabilities` | your backend endpoints that server functions can call; see [What the AI can see and use](agent-context.md) |
| `connectors`, `dataAccess` | data connectors; see [Data connectors](data-connectors.md) |
| `email` | `outbox` (default), `resend`, `smtp` or `webhook`; see [Server functions](server-functions.md#email) |
| `alerts` | `{ "webhook": "env:SLACK_WEBHOOK_URL", "events": [...] }`: owner alerts to Slack, Teams or any endpoint. See [Owner tools](owner-tools.md#alerts) |
| `repair` | `auto` repairs when an app update breaks a change, `maxAttempts` per breakage, `maxPerChangePerDay`, `applyGlobal`: `review` (default; a repaired change for everyone waits for an owner unless an owner asked for the repair) or `auto` |
| `promote` | `enabled`, `branchPrefix`, `push` and `pullRequest` (with `source.repository`) |
| `retention` | days to keep `runsDays` (180), `healthDays` (14), `logsDays` (30), `outboxDays` (30), `notificationsDays` (90), `requestsDays` (365), `promotionsDays` (180), `jobsDays` (7), `snapshotsDays` (30: page snapshots kept to repair broken changes); 0 keeps forever. Kept changes are never deleted |
| `privacy` | `redact`: what to blank out of everything the AI sees from the page and from data, before it is stored or sent: `emails`, `phones`, `cards`, `ssns`, `ibans`, `ips`, `tokens` (the default), `all`, or `{ "pattern": "ACCT-\\d+", "replace": "[account]" }`. See [Security](security.md) |
| `metrics` | `token` (a scrape token), `public` (no token), `port` (a port of its own); see [Deploying](deploying.md#metrics) |
| `limits` | requests per minute: `sessionsPerMinutePerIp` (1200: generous, since an office behind one NAT address shares it), `sessionsPerMinutePerUser` (60), `writesPerMinutePerUser` (240), `functionCallsPerMinutePerUser` (120), `healthReportsPerMinutePerUser` (120); `maxConcurrentFunctions` (16) and `maxConcurrentScheduled` (8) per server |
| `trustProxy` | how many proxies are in front: `true` or `1` (default), `2` for a CDN plus a load balancer, `false` when browsers connect directly. The client's address is the entry that many hops from the right of `X-Forwarded-For` (entries further left are written by the client) |
| `cors.credentials` | let Liquid's requests carry cookies, for apps behind a sign-in proxy (pair with `data-credentials="include"`) |
| `proxy` | `{ "target": "http://localhost:3000", "port": 4401 }` to always run the proxy with `liquid dev` |
| `envFiles` | extra `.env` files to read (default `.env`, `.env.local`) |
| `dataDir` | where Liquid keeps its SQLite database and the admin token file (`.liquid`) |

## Environment variables

Everything a container needs can come from variables, with no config file. They override the file; AI settings saved in
the dashboard override both.

| Variable | Meaning |
|---|---|
| `LIQUID_PORT` (or `PORT`, `WEBSITES_PORT`), `LIQUID_HOST` | where to listen |
| `LIQUID_PROJECT`, `LIQUID_ORIGINS` | the project id; comma-separated origins |
| `LIQUID_DATABASE_URL`, `LIQUID_DATABASE_SCHEMA`, `LIQUID_DATABASE_POOL`, `LIQUID_DATABASE_SSL` (`require`, `verify`, `off`), `LIQUID_DATABASE_CA` | PostgreSQL storage |
| `LIQUID_PUBLIC_URL`, `LIQUID_BASE_PATH` | the address browsers use; a path prefix |
| `LIQUID_DATA_DIR` | SQLite and the admin token file |
| `LIQUID_IDENTITY`, `LIQUID_SECRET`, `LIQUID_SECRETS` (comma-separated, for rotation), `LIQUID_JWKS_URL`, `LIQUID_PUBLIC_KEY`, `LIQUID_ISSUER`, `LIQUID_AUDIENCE`, `LIQUID_TENANT_CLAIM`, `LIQUID_OWNERS`, `LIQUID_OWNER_EMAILS`, `LIQUID_OWNER_DOMAINS` | identity |
| `LIQUID_SESSION_SECRET` | signs Liquid's own session tokens (otherwise a secret Liquid creates and keeps in its database) |
| `LIQUID_ADMIN_TOKEN`, `LIQUID_ADMIN_TOKENS` (comma-separated, for rotation) | the dashboard's admin token(s) |
| `LIQUID_SETTINGS_KEY`, `LIQUID_SETTINGS_KEYS` (new first, then old ones: rotation) | encrypts API keys saved in the dashboard |
| `LIQUID_PROVIDER`, `LIQUID_MODEL`, `LIQUID_EFFORT`, `LIQUID_MAX_CONCURRENT`, `LIQUID_MAX_CONCURRENT_TOTAL`, `LIQUID_BUDGET_PER_USER`, `LIQUID_BUDGET_PER_PROJECT` | AI defaults and limits |
| `LIQUID_SETTINGS_LOCKED` | `1`: AI settings come from configuration only |
| `LIQUID_ALERT_WEBHOOK` | owner alerts |
| `LIQUID_TRUST_PROXY` (`1`, `2`, `false`), `LIQUID_CORS_CREDENTIALS` | see the table above |
| `LIQUID_BACKEND_SECRET` | `backendSecret` (a comma-separated list on your backend's side while rotating) |
| `LIQUID_ID_CLAIM`, `LIQUID_OWNER_RULES` (JSON), `LIQUID_REQUIRED_CLAIMS` (JSON), `LIQUID_ANONYMOUS`, `LIQUID_IDENTITY_HEADER`, `LIQUID_TENANT_OPTIONAL` | identity options for deployments configured by environment alone; `LIQUID_JWKS_URL` takes a comma-separated list |
| `LIQUID_CONFIG_JSON` | the whole configuration as JSON, when there is no file (a ConfigMap or a platform setting) |
| `LIQUID_DB_QUERY_TIMEOUT_MS` (60000), `LIQUID_DB_STATEMENT_TIMEOUT_MS` | PostgreSQL: requests fail instead of hanging when the database stops answering; an optional server-side statement timeout (some poolers refuse it) |
| `LIQUID_RUN_DRAIN_MS` | how long AI requests in progress may finish when a server shuts down (20000 with PostgreSQL, 0 with SQLite) |
| `LIQUID_SETTINGS_REKEY` | `1`: re-encrypt saved API keys with the first of `LIQUID_SETTINGS_KEYS` (once every server runs the new keys) |
| `LIQUID_SQLITE_NETWORK_OK` | `1` silences the warning about a SQLite file on network storage |
| `LIQUID_LOG_FORMAT` (`json`), `LIQUID_LOG_LEVEL` (`error`, `warn`, `info`, `debug`), `LIQUID_ACCESS_LOG` (`1`: one line per request) | logging |
| `LIQUID_METRICS_TOKEN`, `LIQUID_METRICS_PUBLIC`, `LIQUID_METRICS_PORT` | Prometheus metrics at `/metrics` |
| `LIQUID_REDACT` | comma-separated `privacy.redact` rules |
| `LIQUID_SHUTDOWN_DELAY_MS`, `LIQUID_SHUTDOWN_TIMEOUT_MS`, `LIQUID_KEEPALIVE_MS` | graceful shutdown and connection timing; see [Deploying](deploying.md#shutting-down-and-health) |
| `LIQUID_SOURCE_DIR`, `LIQUID_SOURCE_REFRESH_MS` | where Liquid keeps a cloned repository, how often it refreshes it |
| `LIQUID_CONFIG` | the config file to use |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` | outbound requests through a corporate proxy; extra CA certificates |
| `LIQUID_CLAUDE_PATH` | a specific Claude Code binary |
| `RESEND_API_KEY` and each provider's key variable | see [AI providers](ai-providers.md) |

Any `LIQUID_…` variable, and any `…_API_KEY`, `…_TOKEN`, `…_SECRET`, `…_PASSWORD` or `…_DATABASE_URL`, can also be given
as a file: `LIQUID_SECRET_FILE=/run/secrets/liquid_secret` sets `LIQUID_SECRET` from that file.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
