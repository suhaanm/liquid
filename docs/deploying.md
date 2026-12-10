# Deploying to a server

Changes live in Liquid's database and are applied by the script in each person's browser, so making, keeping, repairing or
undoing a change never redeploys your app. You deploy Liquid once, next to your app, and choose the AI model in its dashboard.

## What a deployment needs

- A host that runs Node 22.13+ or containers (a VM, Kubernetes, ECS, Azure Container Apps, App Service, Cloud Run,
  DigitalOcean, Fly.io, Render, Railway…), reachable over **HTTPS**. Browsers block public sites from loading scripts
  from `http://` or from someone's localhost. Serverless functions (Vercel/Netlify functions, Lambda) don't fit: Liquid
  is a long-running process with live connections and schedules. Run it beside them.
- **Storage**: a persistent disk for one SQLite file, or a PostgreSQL database (below).
- **Signed identity**, so people can't pretend to be each other. See [Identity](identity.md): tokens straight from your
  sign-in provider (Auth0, Okta, Entra ID, Cognito, Clerk…) or signed by your backend.
- **An AI provider**: an API key, or the cloud's own identity for Claude on Bedrock, Vertex AI or Foundry. The Claude
  Code sign-in is for your own machine. See [AI providers](ai-providers.md).

## Storage

| | SQLite (default) | PostgreSQL |
|---|---|---|
| Set up | nothing: one file in `LIQUID_DATA_DIR` | `LIQUID_DATABASE_URL=postgres://…` |
| Servers | one | as many as you like, behind any load balancer |
| Disk | must survive restarts and deploys, on a local disk (not NFS, EFS or Azure Files: SQLite's locking doesn't work there, and Liquid warns at start) | none needed |
| Fits | a VM, a container with a volume | Kubernetes, autoscaling, platforms that wipe the disk on deploy (DigitalOcean App Platform, Heroku, Cloud Run, App Service without storage) |

Any PostgreSQL 12+ works: Amazon RDS and Aurora, Azure Database for PostgreSQL, Google Cloud SQL, DigitalOcean Managed
Databases, Supabase, Neon, Crunchy, your own. Liquid creates its tables on first start (in a schema of its own if you
like) and adds columns itself on upgrades.

```bash
LIQUID_DATABASE_URL='postgres://liquid:PASSWORD@db.example.com:5432/app?sslmode=require&schema=liquid'
```

- `schema=liquid` (or `LIQUID_DATABASE_SCHEMA`) keeps Liquid's tables apart when it shares a database with your app.
  Without one, Liquid's tables (`users`, `jobs`, `settings`, `requests`…) go in the default schema, so it checks first:
  if the app already has a table with one of those names, Liquid refuses to start (and changes nothing) and says which
  tables, rather than add its columns to them. See [Troubleshooting](troubleshooting.md#deployments).
- TLS: `sslmode=require` (encrypted; fine for managed databases with their own CA), `LIQUID_DATABASE_SSL=verify` to also
  check the certificate, `LIQUID_DATABASE_CA=/path/ca.pem` for a provider's CA (RDS, Azure, DigitalOcean publish theirs).
- `LIQUID_DATABASE_POOL` (10) connections per server.
- A database that is still starting gets a minute before Liquid gives up (common with docker compose and Kubernetes).
- **Connection poolers** (PgBouncer in transaction mode, Supabase's pooler on port 6543, Neon's `-pooler` host, RDS
  Proxy): requests work through them, but three things need one connection for a while, which a transaction pooler
  can't promise: LISTEN/NOTIFY between servers, schema changes, and building indexes (`CREATE INDEX CONCURRENTLY` with
  its session settings). Give Liquid the direct address as well, and it uses that for those three and the pooler for
  everything else:

  ```bash
  LIQUID_DATABASE_URL='postgres://liquid:…@aws-0-eu-west-1.pooler.supabase.com:6543/postgres?sslmode=require'
  LIQUID_DATABASE_DIRECT_URL='postgres://liquid:…@db.abcd.supabase.co:5432/postgres?sslmode=require'
  ```

  (`database.directUrl` in the file; Supabase and Neon show both addresses in their connection settings.) Without it,
  Liquid still works: servers notice that notifications don't arrive through the pooler and talk by polling instead
  (`LIQUID_DATABASE_LISTEN=0` skips the check), schema setup uses transaction-scoped locks, the index builder resets its
  session settings when it is done, and a URL that looks like a pooler (port 6543, `pooler` or `pgbouncer` in the host
  or parameters) logs a hint once. An index build the pooler cuts off (a role's `statement_timeout` on another pooled
  connection) is retried later; run `liquid db migrate` with the direct URL to build them at once. A schema travels as
  a connection setting, which many poolers drop (PgBouncer's `ignore_startup_parameters = options`): Liquid checks that
  it took effect and otherwise refuses to start. Through such a pooler, use a database of Liquid's own, connect Liquid
  directly (or through a session pool), or give Liquid a database user of its own with
  `ALTER ROLE liquid_user SET search_path = liquid` (a role setting reaches the database through any pooler).
- **Failovers and maintenance** (RDS Multi-AZ, Aurora, Cloud SQL, Patroni): dropped connections are replaced and never
  crash a server, a database that stops answering fails requests after `LIQUID_DB_QUERY_TIMEOUT_MS` (60 s) instead of
  hanging, and after an outage servers wait for each other to check in again before cleaning up anything (heartbeats use
  the database's clock, so servers whose clocks drift apart agree too). Connections left on the old primary, now a
  read-only replica, are noticed (`/ready` checks that the database takes writes and reports it as `degraded`, and a
  write refused as read-only replaces every pooled connection, so new ones find the new primary), and pooled connections are replaced every
  `LIQUID_DB_MAX_LIFETIME_S` (300 s) anyway.
- **While the database is away** (a failover, a restart, a full disk): pages keep loading `liquid.js` and applying the
  changes their browser has cached, because `/ready` stays ready (below). Requests that need the database answer
  `503` with `database-unavailable`, `database-read-only` or `database-full` and `Retry-After: 5`, which the widget
  retries. A request that finishes during the outage keeps trying to save its result (every 1 s, doubling to 30 s) until
  the database is back, so nobody is left with a request that looks "still running"; messages between servers are
  queued and sent when it returns, and browsers following a request on another server catch up by themselves.
- **Upgrades**: a start only changes the schema when something is missing (new tables or columns, under a lock timeout
  and retried), so servers never queue behind a long report or `pg_dump`, and old and new versions run side by side
  during a rolling deploy. New indexes on existing tables are built `CONCURRENTLY` in the background, after the server is
  up, by one server at a time (the others leave them to it; an interrupted build is redone, one in progress is never
  dropped). A new database gets every index with its tables, at once. See [Upgrading](upgrading.md).
- **Database privileges**: by default each server keeps the schema up to date itself, which needs a role that owns
  Liquid's tables (ALTER TABLE, CREATE INDEX). Where the servers' role may only read and write rows (`SELECT, INSERT,
  UPDATE, DELETE` on the tables, `USAGE` on the sequences), run `liquid db migrate --database-url <owner role URL>` before
  starting a new version and start the servers with `LIQUID_DB_MIGRATE=off`: they then check the schema and refuse to
  start ("The database schema is out of date: run `liquid db migrate`…") instead of failing half-way with "must be owner
  of table". A permission error during a migration names the privilege that is missing.

### SQLite: one server

SQLite takes one server. A second Liquid server started on the same data folder (`docker compose --scale`, a
Kubernetes rolling update with `maxSurge`, two systemd units) refuses to start ("Another Liquid server is using this
SQLite database …", with its host and process): two servers on one file would mark each other's requests as interrupted
and never see each other's settings or pushes. Stop the first, or use PostgreSQL for several servers.
`LIQUID_ALLOW_SHARED_SQLITE=1` overrides the check (for a deliberate hand-over); `liquid doctor` reports several live
servers on one file as a problem. On Kubernetes with SQLite, use `replicas: 1` and `strategy: { type: Recreate }`.

### SQLite: disks that don't survive a deploy

SQLite keeps everything in one file, so the file must outlive the process. Many platforms give a container a disk that
is wiped on every deploy or restart, and give each instance its own: data saved there is lost, and people signed in on
one instance are unknown to the next. The start banner always says where the data lives (`Storage  SQLite (/data/liquid.db)`),
and Liquid warns at start (and `liquid doctor` reports it) when SQLite is on such a disk:

| Platform | Its disk | With SQLite |
|---|---|---|
| Heroku | wiped on every deploy and the daily restart; one per dyno | a loud warning (and a `liquid doctor` problem): use Heroku Postgres |
| Google Cloud Run | in memory, per instance, gone when the instance stops | a loud warning (and a `liquid doctor` problem): use Cloud SQL |
| Render | wiped on deploy unless you attach a persistent disk (which limits the service to one instance) | a warning unless the data folder is on the attached disk |
| Railway | wiped on deploy unless you attach a volume | a warning unless the data folder is on the volume |
| Fly.io | wiped on deploy unless you mount a volume (`[mounts]` in `fly.toml`; one per machine) | a warning unless the data folder is on the volume |
| DigitalOcean App Platform, Azure Container Apps, App Service without storage, ECS on Fargate | wiped on deploy | use PostgreSQL (EFS and Azure Files are network storage, where SQLite's locking doesn't work) |
| Kubernetes | an `emptyDir` is wiped with the pod | a PersistentVolumeClaim, one replica (above) |

"On the volume" means the data folder (`LIQUID_DATA_DIR`, `/data` in the image) is on a different device from the root
filesystem, or the platform says where its volume is mounted. If the disk does survive (you know better than the
check), `LIQUID_EPHEMERAL_OK=1` silences the warning.

## Several servers

With PostgreSQL, run as many Liquid servers as you need. No sticky sessions: any server can answer any request.

- Secrets (the session secret, the admin token) are created once in the database and shared.
- A request runs on the server that received it; its progress streams to the browser through whichever server the
  browser reached, and answers, keep, undo and cancel find their way back to it.
- Dashboard settings reach every server at once; schedules are kept in step, and each scheduled job runs once (each
  firing is claimed in the database first); cleanup and retention run on one server at a time.
- If a server dies mid-request, another marks its runs as interrupted within a minute.
- Servers talk through the database, instantly with LISTEN/NOTIFY, or by polling every second if that is unavailable.
- `ai.maxConcurrent` and the API rate limits count per server; `ai.maxConcurrentTotal` (`LIQUID_MAX_CONCURRENT_TOTAL`)
  caps requests running across all servers and projects, to stay inside the AI provider's rate limits.
- Long owner requests (Insights, a check run on the server) are background jobs that any server can report on.
- `GET /v1/admin/status` (admin token) lists the servers that are up, with their versions (`olderServers` names any on an
  older Liquid during a rolling deploy; the dashboard shows a banner). See [Upgrading](upgrading.md#rolling-deploys-and-mixed-versions).
- `LIQUID_SESSION_SECRETS` and `LIQUID_SETTINGS_KEY(S)` can be added or rotated in one rolling deploy: each server
  records short fingerprints of the session secrets and settings keys it accepts (never the keys), and signs or
  encrypts only with one every live server can read
  ([Keys](#keys-settings-as-code-and-privacy)).

## Capacity and sizing

Measured on one server process (Node 22+, one CPU core busy) during the round 7 load tests, on a heavily loaded test
machine: treat them as orders of magnitude, and measure your own app with `/metrics`. Round 7 also cuts the queries per
page load (health reports answered from memory, stored values loaded only when a change reads them, the list of changes
cached), so the page-load numbers below are from before that work and should improve.

| What | Measured | What it means |
|---|---|---|
| An open page | one event stream: ~10 KB of heap, 31–39 KB of process memory (RSS), one file descriptor | ~25,000–30,000 open pages per GB of memory |
| Page loads, SQLite | ~1,000 per second at 79 % of one core, with 20 changes for everyone | one server is enough for most apps |
| Page loads, PostgreSQL | ~250 per second for one server process with every change's stored values fetched, ~400 without | add servers: PostgreSQL itself was far from busy |
| PostgreSQL connections | at most 11 per server (a pool of 10, `database.poolSize`, plus one for LISTEN/NOTIFY) | servers × 11 must fit the database's `max_connections` (or use a pooler) |
| A restart | 5,000 open pages reconnected within ~10 seconds (spread out on purpose) | rolling deploys don't stampede |
| Health reports and stored values | grow with the number of changes each person has, per page load | many changes per person cost more than many people |
| One AI request | a ~3,600-token system prompt, ~1,400 tokens of tool definitions, a first message of 3,000–4,000 tokens (the page); a typical 4-turn run on Claude Opus 5.5 costs ~$0.10 with prompt caching (~$0.17 of input without) | budgets: `ai.budgetPerUserPerDayUsd` 10 is ~100 requests a day |

**When to add servers.** On PostgreSQL, when a server's CPU stays above ~70 % (your platform's CPU graph), when page
loads slow down (`liquid_http_request_duration_seconds` for `/v1/changes` and `/v1/session`), or when open pages
(`liquid_streams_open`) times ~40 KB approaches the memory you give it (`process_resident_memory_bytes`): servers share nothing but
the database, so each one adds about the same again. Keep at least two for rolling deploys. AI requests don't need more
servers: they wait on the provider, and `ai.maxConcurrent` (per server) and `ai.maxConcurrentTotal` (all servers) decide
how many run at once.

**Open files.** Each open page holds a connection, so a server needs a file-descriptor limit above its open pages plus
a few hundred: `ulimit -n 65536` (systemd `LimitNOFILE=65536`, Docker `--ulimit nofile=65536:65536`; Kubernetes nodes
usually allow it already). A server at the limit refuses new connections ("EMFILE" in the log) while the others keep
working. The proxy in front needs the same headroom (nginx `worker_connections`; any idle timeout above 15 s suits the streams,
which carry a ping every 15 s).

## Option A: one container with a volume

```bash
docker run -d --name liquid -p 4400:4400 -v liquid-data:/data \
  -e LIQUID_PROJECT=my-app \
  -e LIQUID_ORIGINS=https://app.example.com \
  -e LIQUID_IDENTITY=signed \
  -e LIQUID_SECRET=$(openssl rand -hex 32) \
  -e LIQUID_SESSION_SECRETS=$(openssl rand -hex 32) \
  -e LIQUID_SETTINGS_KEY=$(openssl rand -hex 32) \
  -e LIQUID_ADMIN_TOKENS=ops:$(openssl rand -hex 24) \
  ghcr.io/suhaanm/liquid:0.5.0
```

Keep the four secrets somewhere safe (your platform's secret store):

- `LIQUID_SECRET` checks people's tokens (your backend needs it too, if it signs them).
- `LIQUID_SESSION_SECRETS` signs Liquid's own sessions (`new,old` while rotating; [Keys](#keys-settings-as-code-and-privacy)).
  Without it, Liquid keeps a session secret in its database, so anyone who can read the database (a backup, a replica)
  can sign sessions; Liquid warns at start when it is missing with PostgreSQL. Rotate it after restoring an old backup.
- `LIQUID_SETTINGS_KEY` encrypts the API keys you save in the dashboard.
- `LIQUID_ADMIN_TOKENS` opens the dashboard and the admin API: `name:token` pairs, so the audit log says which one acted
  (`ops`, `ci`…). Tokens from the environment have the `admin` role; a `deployer` or `auditor` token, or one limited to
  some projects, goes in `adminTokens` in the config file ([Configuration](configuration.md#admin-access)).

Each can be a file instead: `LIQUID_SECRET_FILE=/run/secrets/liquid_secret`. Pin the image version (`:0.5.0`, or a
digest) so every server runs the same Liquid; see [Upgrading](upgrading.md) before moving to a new one.

For anything beyond variables (data connectors, capabilities, several projects), mount a config file:
`-v "$PWD/liquid.config.json:/app/liquid.config.json:ro"`. The image is built from the [Dockerfile](../Dockerfile); it
runs as a non-root user under `tini`, includes git (for `source.repository`) and the cloud clients for Bedrock, Vertex
AI, Foundry and Claude Platform on AWS (`ghcr.io/suhaanm/liquid:slim` leaves them out and is about 70 MB smaller; or build
it with `docker build --build-arg CLOUD_SDKS= .`), plus ripgrep for fast code search, and works with a read-only root
filesystem (writable `/data` and `/tmp`).

## Option B: PostgreSQL and several servers

[`examples/deploy/docker-compose.yml`](../examples/deploy/docker-compose.yml) runs PostgreSQL, a one-off `liquid db migrate`,
two Liquid servers and nginx serving Liquid under `/liquid`. [`examples/deploy/kubernetes.yaml`](../examples/deploy/kubernetes.yaml)
is a Deployment with a migrate init container, probes, rolling updates that drop no one, and an Ingress with the right
settings for live updates. Both migrate before the servers start, so the servers run with `LIQUID_DB_MIGRATE=off` and an
upgrade never leaves index builds running in the background ([Upgrading](upgrading.md#before-rolling-back)).

## Option C: Node directly

```bash
curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh     # or: npm install -g useliquid
LIQUID_HOST=0.0.0.0 LIQUID_PORT=4400 LIQUID_DATABASE_URL=postgres://… \
LIQUID_ORIGINS=https://app.example.com LIQUID_IDENTITY=signed \
LIQUID_SECRET=… LIQUID_SESSION_SECRETS=… LIQUID_SETTINGS_KEY=… LIQUID_ADMIN_TOKENS=ops:… liquid start
```

Run it under your usual process manager (systemd, pm2, your platform's runner) from a folder holding `liquid.config.json`
if you have one (or point `LIQUID_CONFIG` at it). The install script puts the command at `~/.useliquid/bin/liquid`; use
that full path in a service file. `liquid start --port 8080 --host ::` overrides where it listens. It stops gracefully on
SIGTERM, SIGINT and SIGHUP (and Ctrl+Break on Windows).

## Platforms

- **DigitalOcean**: App Platform wipes the disk on every deploy, so use a Managed PostgreSQL database
  (`LIQUID_DATABASE_URL=${db.DATABASE_URL}`; its CA is in the database's settings). On a Droplet, either works.
- **Azure**: Container Apps or App Service with Azure Database for PostgreSQL (`sslmode=require`). App Service passes
  `WEBSITES_PORT`/`PORT`, which Liquid picks up. Claude through Microsoft Foundry, or Azure OpenAI, are both providers.
  App Service's front end closes idle connections after 230 seconds; Liquid's live updates send a ping every 15.
- **AWS**: ECS/Fargate, App Runner or EKS with RDS. Give the task role Bedrock access to use Claude on Bedrock with no key.
  Keep the ALB idle timeout at 60 seconds or more (Liquid keeps connections open 65).
- **Google Cloud**: Cloud Run with Cloud SQL (SQLite there is lost with each instance; see above). Claude through
  Vertex AI uses the service account. Set **minimum instances to 1** and **CPU always allocated** ("instance-based
  billing"; `--no-cpu-throttling`). With the default, Cloud Run gives the container CPU only while it answers a request,
  and everything Liquid does between requests stops:
  - the agent's work on a request (people wait while their page polls; it moves on only while some request is being answered),
  - the heartbeat that tells other servers this one is alive: after 45 s of silence another server marks its requests as
    interrupted, and the person sees an error although the work later finishes,
  - scheduled server functions, hook deliveries, owner alerts, email sending and retries,
  - cleanup (interrupted requests, stale approvals, expired claims), retention, background index builds,
  - talking to other servers by polling, when LISTEN/NOTIFY is unavailable, and the AI provider breaker shared between them.

  Liquid notices: when its timers were held back for more than 30 s it logs `[liquid] this server was paused for N s …`
  (once an hour; on Cloud Run it names the CPU setting) and counts `liquid_timer_stalls_total`.
- **Fly.io, Render, Railway, Heroku**: their PostgreSQL add-on and `LIQUID_DATABASE_URL`; `PORT` is picked up. SQLite
  only on a mounted volume, with one machine (Heroku has none: use Postgres).
- **Kubernetes**: see the example; probes at `/ready` and `/health`, `LIQUID_SHUTDOWN_DELAY_MS` for clean rollouts, and
  an init container that runs `liquid db migrate` before each server starts (so servers run with `LIQUID_DB_MIGRATE=off`
  and never build indexes in the background while older ones still run). A Service named `liquid` makes Kubernetes set
  `LIQUID_PORT=tcp://…` in every pod; Liquid ignores values like that (the example also turns service links off).

Where a platform assigns the port (`PORT`, or `WEBSITES_PORT` on App Service), Liquid listens on it on every interface,
IPv4 and IPv6 (`::`; `0.0.0.0` where the machine has no IPv6), unless `LIQUID_HOST` says otherwise. That happens on the
platforms Liquid recognises (Cloud Run, Fly.io, Heroku, Render, Railway, App Service, Azure Container Apps, ECS,
Kubernetes) or with signed identity. Anywhere else (a `PORT` left in a shell by direnv or foreman, say) the port is used
but Liquid stays on this machine and logs a hint, because open identity lets anyone claim an owner's id; set
`LIQUID_HOST=::` to listen everywhere. When `LIQUID_PORT` chooses the port, `PORT` changes nothing, and a `PORT` that only
comes from your app's `.env` file never opens Liquid to the network. The Docker image sets `LIQUID_HOST=::` itself, so
it listens on every interface (port 4400, or `PORT`).

## Under your app's own domain

Serving Liquid at `https://app.example.com/liquid` (instead of its own subdomain) means no extra DNS or certificate, no
cross-origin requests, and cookies from a sign-in proxy reach it too. Route `/liquid/` to Liquid in the proxy in front of
your app and tell Liquid its public address:

```bash
LIQUID_PUBLIC_URL=https://app.example.com/liquid     # or LIQUID_BASE_PATH=/liquid
```

```html
<script src="/liquid/liquid.js" data-project="my-app" async></script>
```

The widget finds the server from the script's own address. The proxy may keep or strip the prefix; both work. Examples:
nginx ([`examples/deploy/nginx-base-path.conf`](../examples/deploy/nginx-base-path.conf)); Next.js
`rewrites: [{ source: '/liquid/:path*', destination: 'https://liquid.internal/liquid/:path*' }]` (rewrites may buffer
event streams, in which case the widget switches to polling by itself); Caddy `handle /liquid/* { reverse_proxy liquid:4400 }`.

One trade-off: the dashboard then shares the app's origin, so `policy.everyone.publishFrom: "dashboard"` (publishing
only from the dashboard) can't tell the two apart. Sites that want it serve Liquid on a host of its own;
`publishFrom: "admin"`, approvals and `owners.from` work either way ([Production](production.md#the-checklist)).

With a prefix:

- `LIQUID_PUBLIC_URL` (the whole public address) and `LIQUID_BASE_PATH` (just the path) do the same for the prefix;
  set one. Liquid answers with and without the prefix, so probes and scrapers that talk to the container directly may
  use either (`/liquid/ready` or `/ready`), and the Docker image's health check works either way.
- The CLI talks to the public address when you tell it: `LIQUID_URL=https://app.example.com/liquid` (or `--server`)
  for `liquid doctor`, `check`, `project`, `pause`, `tenant`. Without it they use this machine's port and `basePath`.
- The dashboard is at `<prefix>/dashboard`.
- Redirects, event streams and the widget's requests keep the prefix; a proxy that strips it must forward the rest of
  the path unchanged (`proxy_pass http://liquid:4400/;` with the trailing slash, in nginx).

## Subresource Integrity (SRI)

A security review may ask for an `integrity` attribute on third-party scripts. The hash pins one exact `liquid.js`, so
the tag must name the version the server serves, and you upgrade the tag and the server together:

```html
<script src="https://liquid.example.com/liquid.js?v=0.5.0" integrity="sha384-…" crossorigin="anonymous"
        data-project="my-app" async></script>
```

- **The hash**: `GET https://liquid.example.com/liquid.js.json` answers `{ version, integrity, url, panel }` for the
  running server. The package carries it too: `dist/liquid.integrity.json` (`useliquid/integrity`), written by the
  build. A release pipeline can fetch it after deploying the server and write both into the page template.
- **The panel is pinned with it.** The widget's panel is a second file, `liquid.panel.js`, that `liquid.js` loads the
  first time someone opens Liquid. `liquid.js` carries that file's own `sha384` hash and loads it with it (and at an
  address that changes with its content, `liquid.panel.js?v=<hash>`), so pinning `liquid.js` pins the panel too: there
  is no second hash to put in your page. `panel: { integrity, url }` in `liquid.js.json` is there for reviews and
  allow-lists. A copy that doesn't match (an edited file, another version) is refused by the browser and never runs;
  the person is told Liquid couldn't open.
- **Upgrade both at once.** After a server upgrade, a tag still pinned to the old version gets the new file (served
  without long caching, `X-Liquid-Version` says which), its hash no longer matches, and the browser refuses to run it:
  Liquid is then simply off on that page until the tag is updated. Deploy the page template with the server, or keep
  the old server version until the template follows.
- **Or carry the hash yourself**: bundle `useliquid/client` into your app (it is in your own build, under your own SRI
  and CSP), or self-host `liquid.js` next to your assets and update it with the server ([below](#self-hosting-liquidjs)).

## Self-hosting liquid.js

You can serve the browser files from your own origin or CDN instead of the Liquid server (a review that wants every
script from your own domain, or one CDN for everything). Copy two files from the package's `dist/`, side by side, at
the version your Liquid server runs:

| File | What it is | Size (brotli) |
|---|---|---|
| `liquid.js` | what every page loads: the core, the change runtime and the widget's orb | ~73 KB |
| `liquid.panel.js` | the widget's panel, loaded the first time someone opens Liquid | ~21 KB |

(`liquid.js.map` and `liquid.panel.js.map` are their source maps, if you serve those.) Point the tag at your copy and
tell it where the Liquid server is:

```html
<script src="https://cdn.example.com/liquid/0.5.0/liquid.js" data-server="https://liquid.example.com"
        data-project="my-app" async></script>
```

- **Next to it.** `liquid.js` loads the panel from the same folder as its own `src`
  (`https://cdn.example.com/liquid/0.5.0/liquid.panel.js?v=<hash>`). If it isn't there (a 404, a blocked request), it
  loads it from the Liquid server instead (`data-server`), so a copy of `liquid.js` alone still works, at the cost of a
  failed request on first open.
- **CORS on another origin.** The panel is loaded with its integrity hash, which browsers check only on a CORS request,
  so a CDN on another origin than your pages must answer it with `Access-Control-Allow-Origin` (`*` is fine: it is a
  public file). Without it the browser refuses that copy, and the Liquid server's is used. On your pages' own origin
  nothing is needed.
- **Caching.** The panel's address carries its content hash (`?v=…`), so it can be cached for good (`immutable`) if the
  cache keys on the query string. A cache that ignores it serves the old panel after an upgrade until it is purged:
  the new `liquid.js` refuses that copy and falls back to the Liquid server's, so purge both files on an upgrade (or
  version their folder, as above). `liquid.js` keeps its own rules (below): version its path or revalidate it.
- **Upgrade both together**, with the server: an old `liquid.js` refuses a new panel (its hash differs) and the panel
  then can't open until the page has the matching `liquid.js`.
- **Content-Security-Policy**: `script-src` must allow where both files come from (with nonces, the page's nonce on
  Liquid's tag goes on the panel's script element too; `'strict-dynamic'` covers it as well).

## Then

1. **Point your app at it**: `<script src="https://liquid.example.com/liquid.js" data-project="my-app" data-token="…" async></script>`,
   where `data-token` is the person's token (or use `data-identity="/api/me"`, see [Identity](identity.md)). The bare
   URL revalidates cheaply (ETag); `liquid.js?v=<version>` may be cached forever.
2. **Choose the AI** at `https://liquid.example.com/dashboard#token=<LIQUID_ADMIN_TOKEN>`: Settings → AI provider → choose
   a provider → paste an API key (or fill in the cloud's region) → Test connection → Save. The next request uses it, on
   every server, with no restart. See [AI providers](ai-providers.md).
3. **Check it**: `liquid doctor --ai` on the server (or `docker exec liquid node src/cli/index.js doctor --ai`).

## Behind a reverse proxy

Forward the public host and protocol, let live updates (server-sent events) through unbuffered, and allow request bodies
of a few megabytes (the page context sent with a request). For nginx:

```nginx
client_max_body_size 8m;
location / {
  proxy_pass http://127.0.0.1:4400;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_http_version 1.1;
}
location ~ ^/v1/(stream|runs/.*/events|admin/promotions/.*/events) {
  proxy_pass http://127.0.0.1:4400;
  proxy_set_header Host $host;
  proxy_http_version 1.1;
  proxy_buffering off;
  proxy_read_timeout 1h;
}
```

If something between the browser and Liquid holds event streams back anyway (some corporate proxies and CDNs do), the
widget notices within seconds and polls instead; everything keeps working, only a little less instantly. Behind
Cloudflare, nothing extra is needed. The dashboard is served by Liquid itself and doesn't need to be listed in `origins`.

## CDNs and caching

Liquid sets the caching headers a CDN needs; leave them as they are (don't "cache everything" on Liquid's path):

| What | Headers | At the CDN |
|---|---|---|
| `liquid.js` (bare URL) | `Cache-Control: no-cache`, an `ETag`, `X-Liquid-Version` | revalidated on each load (a cheap 304), so an upgrade reaches pages at once |
| `liquid.js?v=<the server's version>`, the fonts | `public, max-age=31536000, immutable` | cached for good: the URL changes with the version |
| the dashboard (page, script, styles) | `no-cache` with an `ETag` | revalidated: a new server version shows at once |
| `liquid.js?v=<another version>` | `no-cache` | never pinned to a version the server no longer runs ([SRI](#subresource-integrity-sri)) |
| `liquid.panel.js?v=<its hash>` (the widget's panel, loaded on first open; `liquid.js` carries the hash) | `public, max-age=31536000, immutable`, `Access-Control-Allow-Origin: *` | cached for good: the URL changes with its content; keep the query string in the cache key |
| `liquid.panel.js` (bare, or another hash) | `no-cache`, an `ETag` | revalidated |
| `/v1/…` JSON (sessions, runs, stored values, admin) | `Cache-Control: private, no-store` unless the endpoint says otherwise, `Vary: Authorization` | never cached: answers are per person |
| the change list (`/v1/changes`) | `private, no-cache` with an `ETag`, `Vary: Origin, Accept-Encoding, Authorization` | per browser only (`private`); the browser revalidates (304) |
| a change's code (`/v1/code/…`) | `public, max-age=31536000, immutable`; versions that aren't live only at a signed link (`codeUrl`) valid for an hour (`client.signedCode`) | cacheable: one URL per version |
| event streams (`/v1/stream`, `/v1/runs/…/events`) | `text/event-stream`, `no-cache, no-transform`, `X-Accel-Buffering: no` | must not be buffered or compressed by the CDN (the widget polls if they are) |

- **Keep query strings on `/v1/code/<id>/<version>.mjs?k=…`**: versions that aren't live (previews, drafts) load from a
  signed URL whose `k` parameter is the signature (`codeUrl`). A CDN or proxy that drops query strings, or caches
  `/v1/code/…` ignoring them, breaks previews on strict-CSP pages: forward the query string, and include it in the cache
  key. A 404 there is `Cache-Control: no-store`.
- `Vary` is merged, never replaced: compressed and uncompressed answers both carry `Origin` and `Accept-Encoding`, so a
  shared cache can't hand one site's answer to another, and every answer that depends on who is asking (the change
  list, stored values, sessions, runs) carries `Vary: Authorization` too.
- **Your app's service worker** (a PWA: Workbox, `next-pwa`, `vite-plugin-pwa`, Angular's `ngsw`) must leave Liquid's
  server alone. A runtime-caching rule over every GET ("stale while revalidate", or "network first" with a timeout)
  would answer one person's change list from another person's cache in a shared browser, and bring back changes an
  admin just paused. Liquid's answers say `private` and `Vary: Authorization`, but many service-worker caches ignore
  both, so exclude Liquid explicitly (`LIQUID_ORIGIN` being where `liquid.js` comes from):

  ```js
  // Workbox (register it before your catch-all routes)
  import { registerRoute } from 'workbox-routing';
  import { NetworkOnly } from 'workbox-strategies';
  registerRoute(({ url }) => url.origin === LIQUID_ORIGIN, new NetworkOnly());
  // Liquid under your own domain (/liquid): match the path instead
  registerRoute(({ url }) => url.pathname.startsWith('/liquid/'), new NetworkOnly());
  ```

  With `next-pwa` (or `@ducanh2912/next-pwa`), put `{ urlPattern: ({ url }) => url.origin === LIQUID_ORIGIN, handler:
  'NetworkOnly' }` first in `runtimeCaching`; with Angular's service worker, leave Liquid's URLs out of every
  `dataGroups` entry. Liquid's own offline copy (the changes a browser last saw) already covers Liquid being
  unreachable.
- **Script optimisers** that re-insert `<script>` tags (Cloudflare Rocket Loader, some "defer all scripts" plugins) and
  run a bare copy of the tag are handled: Liquid reads its settings from the page's own tag (the one with
  `data-project` and the same `src`). `data-cfasync="false"` still keeps Liquid off Rocket Loader's queue, so it starts
  sooner.
- A CDN in front adds a proxy hop: `LIQUID_TRUST_PROXY=2` (CDN plus load balancer), and add the CDN's address ranges to
  `trustProxyFrom` ([Corporate networks](#corporate-networks)).

## Shutting down and health

- `GET /health`: the process is up (liveness). It says nothing about your configuration.
- `GET /ready` (readiness; the Docker image's health check): `503` while the server starts (until its first database
  query succeeds) and while it shuts down. A database problem after that does **not** make it not-ready: it answers
  `200 { "ready": true, "degraded": ["database unavailable"] }` (or `"database is read-only"`, `"disk full"`), because
  taking every server out of the load balancer during a database failover would take Liquid off every page, cached
  changes included. Alert on the database instead (`liquid_database_up`, `liquid_database_read_only`,
  `liquid_database_writable` for SQLite, which `/ready` checks with a tiny write at most every 30 s).
  `LIQUID_READY_STRICT=1` (`ready.strict`) makes `/ready` answer `503` on database trouble, as before 0.5: for a
  load balancer that should route around one server whose own connection is broken.
- On SIGTERM (or SIGINT, or SIGHUP), Liquid reports not-ready, waits `LIQUID_SHUTDOWN_DELAY_MS` (0; set it to a few
  seconds behind a load balancer so it stops sending traffic first), turns new AI requests away with a 503 (the browser
  retries, reaching another server), lets AI requests in progress finish (up to `LIQUID_RUN_DRAIN_MS`: 20 s with
  PostgreSQL, where browsers follow them from another server) and requests in flight (up to
  `LIQUID_SHUTDOWN_TIMEOUT_MS`, 10 s), ends what is still running with a clear "the server restarted" message, and closes.
  A second signal stops it at once.
- All of that fits in one budget: the platform's grace period between SIGTERM and SIGKILL. Liquid knows it on Cloud Run
  (10 s), Fly.io (5 s, `kill_timeout`'s default), Heroku, Render, Azure Container Apps and ECS (30 s); elsewhere, or
  when you changed it, set `LIQUID_SHUTDOWN_GRACE_MS` to match (Kubernetes `terminationGracePeriodSeconds`, docker
  compose `stop_grace_period`; both examples do). The steps you did not set shrink to fit, with a moment to spare for
  recording what was interrupted, and Liquid exits before the platform would kill it.
- A `source.repository` is cloned in the background, so a big repository never delays the server listening (and a
  liveness probe never restarts it mid-clone); use a `startupProbe` for the first start of a large deployment anyway.
- Load balancers that keep idle connections open longer than Node does cause occasional 502s: Liquid keeps them 65 s
  (AWS ALB idles at 60 s); for Google Cloud load balancers (600 s) set `LIQUID_KEEPALIVE_MS=620000`.
- **OpenShift** and other platforms that run containers as a random user in group 0: the image works as is (its data
  and home folders are group-writable); drop `runAsUser`/`fsGroup` from the Kubernetes example.
- **Backups**: with PostgreSQL, your database's backups cover Liquid. With SQLite, `liquid db backup` takes a consistent
  copy while the server runs (the WAL file included). To restore, stop Liquid and run `liquid db restore <backup.db>`: it
  checks the backup, keeps the current database (and its `-wal`/`-shm` files) under a dated name, and puts the backup in
  place. Never copy a backup over `liquid.db` by hand after an unclean stop (a crash, `kill -9`, a node lost): SQLite
  would replay the old `liquid.db-wal` into the backup and corrupt it. If you must, delete `liquid.db-wal` and
  `liquid.db-shm` first.
- **After restoring an old backup** (either storage), rotate `LIQUID_SESSION_SECRETS` (`new,old`, then drop the old one):
  sessions revoked since the backup was taken would otherwise be valid again until they expire.
- **SQLite file permissions**: the data folder must be writable by the user the server runs as (the image: `node`, uid
  1000, group 0). A folder owned by root (a fresh volume) or an OpenShift random uid stops the start with a message that
  names the file, `LIQUID_DATA_DIR`, the user and group Liquid runs as, the folder's owner, and the fix (`chown`, or
  `fsGroup` in Kubernetes). A damaged file says to restore a backup (`liquid db restore`).

## Incidents: turning changes off

When a change for everyone misbehaves (or anything about Liquid worries you), switch it off everywhere at once, without a
deploy and without waiting for caches:

```bash
liquid pause --reason "checkout button hidden"          # changes for everyone, in the default project
liquid pause --scope all --project shop                  # every change, personal ones too
liquid pause --scope all --project '*'                   # every project
liquid resume --project shop                             # back on
```

(The dashboard has the same switch; `LIQUID_PAUSED=shop,admin` or `*` keeps those projects paused for as long as the
variable is set, for when the server itself is the problem: `liquid resume` can't lift it; remove it and restart.) A
pause on `'*'` is lifted only by `liquid resume --project '*'` (resuming one project leaves it paused, and the command
says so and exits 1). What it does:

- Every open page of the project drops the paused changes at once (a push to each browser), and the next page loads
  start without them: browsers don't apply their cached copy until the server says Liquid isn't paused. If Liquid is
  unreachable, cached changes still apply (Liquid being down is not a pause).
- `everyone` stops changes for everyone; `all` stops personal changes too, and new requests (`503 paused`).
- Owners see a quiet note in the widget; the audit log and hooks record `project.paused` / `project.resumed` with who
  did it and why.

A runbook for a bad change:

1. `liquid pause --reason "…"` (the admin token's role must be `admin`).
2. Find the change: the dashboard's Changes page (or `GET /v1/admin/changes`), its versions and who approved it; the
   audit log (`GET /v1/admin/audit`) shows when it went out.
3. Undo it in the dashboard: switch it back to an earlier version (`POST /v1/admin/changes/:id/activate` with
   `{ "version": n }`), narrow its audience, or delete it.
4. `liquid resume`. Pages pick the remaining changes up at once.
5. If the change came from the agent, tighten what it may do (`policy.everyone.approvals`, `approveRollouts`) so the
   next one waits for a second owner.

When Liquid itself is the problem (the server misbehaves, the AI provider leaks or overspends): first
`liquid pause --scope all --project '*'`, which turns every change off and refuses new requests (`503 paused`), so no
new spend starts; then remove the AI key in Settings → AI provider, and investigate with the logs and `/metrics`. Rotate secrets you suspect (`LIQUID_ADMIN_TOKENS`, `LIQUID_SESSION_SECRETS`,
`LIQUID_SETTINGS_KEYS`) as described below.

## Logs, retention and limits

- `LIQUID_LOG_FORMAT=json` writes one JSON object per line (time, level, `severity` for Google Cloud Logging, message,
  fields) for Datadog, CloudWatch, Cloud Logging, Loki or ELK, startup errors included. `LIQUID_LOG_LEVEL=warn` quiets
  it. Owner and admin actions also go to an audit log (`GET /v1/admin/audit`).
- Requests that carry a trace (`traceparent`, or Google's `X-Cloud-Trace-Context`) log its `traceId` and `spanId`; with
  `GOOGLE_CLOUD_PROJECT` set, the fields Cloud Logging needs to link a line to its trace are added too.
- Old records are deleted on a schedule (`retention` in [Configuration](configuration.md)); kept changes never are.
- Rate limits protect the public API (`limits`), and daily budgets cap AI spend per person and per app.
- A client gets `LIQUID_BODY_TIMEOUT_MS` (60 s) to send a request's body and `LIQUID_REQUEST_TIMEOUT_MS` (300 s) for
  the whole request, so slow or stalled clients can't hold connections open; event streams aren't affected.
  `LIQUID_MAX_CONNECTIONS` caps open connections per server (none by default).
- A token set in the environment is never printed to the logs.
- Every response carries an `X-Request-Id` (the one your proxy sent, or a new one); server errors include it in the reply
  and the log. `LIQUID_ACCESS_LOG=1` logs every request (method, route, status, time, request id).
- Owner requests that take minutes run as background jobs (Insights; `liquid check` on the server), and `liquid check` in CI
  runs its browser on the CI machine, so no request outlives a proxy's timeout.

## Metrics

`GET /metrics` serves Prometheus metrics: requests by route and status with their durations, agent runs by kind and
outcome, AI spend and tokens, server function runs, open event streams, queued and active runs, background jobs, how many
servers are up, whether the database answers (`liquid_database_up`, `liquid_database_read_only`, and for SQLite
`liquid_database_writable`) and whether servers reach each other instantly, the AI provider breaker
(`liquid_ai_breaker_open{provider}`: 1 while Liquid stops calling a failing provider), timer stalls
(`liquid_timer_stalls_total`: the process was paused, as on Cloud Run without CPU always allocated), plus memory and
event loop delay. Counters are per server (Prometheus adds them up); route labels are patterns, never ids.

- Scrape it with the admin token, a token of its own (`LIQUID_METRICS_TOKEN`, or `metrics.token`), or openly with
  `LIQUID_METRICS_PUBLIC=1` when only your network can reach Liquid.
- Or on a port of its own that stays off the public ingress: `LIQUID_METRICS_PORT=9464` (no token there).
- `LIQUID_METRICS_FROM` (`metrics.from`) limits who may scrape to those client addresses (CIDRs), on top of the token.

## Admin access in production

- **Name every token** (`LIQUID_ADMIN_TOKENS=ops:…,ci:…`) so the audit log, hooks and logs say which one acted
  (`admin:ops`). Give CI a `deployer` token (export/import/check/promote, no settings or erasing) and a SIEM an
  `auditor` token (read only); tokens can be limited to projects and addresses. Tokens from the environment always have
  the `admin` role: one with a role, projects or addresses goes in `adminTokens` in the config file, its value from the
  environment (`{ "name": "ci", "token": "env:LIQUID_CI_TOKEN", "role": "deployer" }`; [Configuration](configuration.md#admin-access)).
- **`LIQUID_ADMIN_FROM`** (`admin.from`) accepts admin requests only from your network or VPN (behind a proxy, from the
  client address `trustProxyFrom` vouches for).
- **Dashboard sign-in by group** instead of a shared token: `admin.rules` (`{ "claim": "groups", "includes":
  "liquid-admins", "role": "admin" }`) with signed identity or a sign-in proxy in front of the dashboard.
- Failed admin sign-ins are logged (`admin auth failed`, with the address), counted
  (`liquid_admin_auth_failures_total`), and 20 in 5 minutes lock the address out for 5 minutes.
- **Offboarding a customer**: `liquid tenant erase <tenant> --yes` erases every person of the tenant and the tenant's
  changes (a background job; the audit log records it). **Retiring a project**: `liquid project delete <id> --yes`
  (the audit log is kept unless `--audit delete`).

```yaml
# Prometheus
scrape_configs:
  - job_name: liquid
    authorization: { credentials: <LIQUID_METRICS_TOKEN> }
    static_configs: [{ targets: ['liquid:4400'] }]
```

## Keys, settings as code, and privacy

- **Setting or rotating the session secret**: one rolling deploy. Deploy `LIQUID_SESSION_SECRETS=new,old` (or the first
  secret, where there was none). Each server records which secrets it accepts, and signs with the first one that every
  live server accepts: while older servers (without the new secret) are still up, new servers keep signing with a secret
  those servers know, and switch once they are gone. When the first secret is added while servers still sign with the
  database's secret, sessions signed with it stay valid for `identity.sessionHours` after the last such server was
  seen, so nobody is signed out mid-deploy (admin sessions excepted: those sign in again). A single server restarted
  with a new secret signs people in again once (pages do it by themselves). Drop the old secret in a later deploy,
  after `identity.sessionHours`. Servers before 0.5.0 record nothing and count as accepting only the database's
  secret. Without this help (servers that keep separate databases, or a fleet you can't roll gradually), rotate in two
  deploys: first `old,new` everywhere (accept both, sign with old), then `new,old` (sign with new), then drop `old`.
- **Rotating the settings key** works the same way: deploy `LIQUID_SETTINGS_KEYS=new,old`; servers encrypt newly saved
  keys with a key every live server can read, and read with any. Once every server runs it, start one with
  `LIQUID_SETTINGS_REKEY=1` to re-encrypt the saved keys, then drop the old key. (Re-encrypting on every start would
  leave servers still on the old configuration, or a rollback, unable to read them.) Setting a key for the first time
  works the same way.
- **Configuration without a file**: every common option has an environment variable, and `LIQUID_CONFIG_JSON` takes the
  whole configuration as JSON (or mount a file and point `LIQUID_CONFIG` at it; the Kubernetes example uses a ConfigMap).
- **Staging → production**: `liquid project export --to changes.json` on staging and `liquid project import
  changes.json` on production (admin token, `--server`) move the changes for everyone; importing again updates what
  changed and duplicates nothing. Imported code goes through the same checks as the agent's.
- **AI settings managed as code**: `LIQUID_SETTINGS_LOCKED=1` (or `ai.locked: true`) makes the configuration the only
  source. The dashboard shows the provider and can test it, and nobody can change it there.
- **Redaction**: `privacy.redact` (or `LIQUID_REDACT=emails,phones,cards`) replaces matching values in what the AI sees from
  the page (the page context, saved snapshots, and what the agent reads from the page and from data connectors) before
  it is stored or sent, whatever version of `liquid.js` the browser runs. Rules: `emails`, `phones`, `cards` (only numbers
  that pass the card checksum), `ssns`, `ibans`, `ips`, `tokens` (on by default) and your own patterns. See
  [Security](security.md).
- **Access and deletion requests**: export or erase one person's data from the People page, or with
  `GET /v1/admin/users/:id/export` and `DELETE /v1/admin/users/:id`.

## Corporate networks

- **Outbound proxy**: `HTTPS_PROXY`/`HTTP_PROXY` (and `NO_PROXY`) send Liquid's own requests (models, server functions,
  email, JWKS, your capabilities) through it. A proxy that inspects TLS needs `NODE_EXTRA_CA_CERTS=/path/ca.pem`.
- **A sign-in proxy in front of everything** (Cloudflare Access, Google IAP, oauth2-proxy, Azure App Proxy): serve Liquid
  under the app's domain and set `cors.credentials: true` with `data-credentials="include"`, so its requests carry the
  proxy's cookie.
- **IPv6-only clusters**: the image listens on `::` (IPv6 and IPv4) already; for `liquid start` on a host, `LIQUID_HOST=::`.
- **Client addresses**: `LIQUID_TRUST_PROXY` is the number of proxies in front (1 by default; 2 for a CDN plus a load
  balancer; `false` when browsers connect directly). Liquid takes the client's address that many entries from the right
  of `X-Forwarded-For`, so a client can't dodge per-address limits by writing its own.

## Moving from SQLite to PostgreSQL

```bash
liquid db copy --to 'postgres://…'          # from this folder's .liquid/liquid.db; --from <file> for another
```

It copies everything (changes, versions, people, settings, history) into an empty Liquid database, thousands of rows per
round trip (300,000 rows take about 7 s locally, and a network link adds a few hundred round trips, not one per row),
checks that every row arrived, then you start Liquid with `LIQUID_DATABASE_URL`. Copying again skips what is already there.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
