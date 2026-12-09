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
- TLS: `sslmode=require` (encrypted; fine for managed databases with their own CA), `LIQUID_DATABASE_SSL=verify` to also
  check the certificate, `LIQUID_DATABASE_CA=/path/ca.pem` for a provider's CA (RDS, Azure, DigitalOcean publish theirs).
- `LIQUID_DATABASE_POOL` (10) connections per server.
- A database that is still starting gets a minute before Liquid gives up (common with docker compose and Kubernetes).
- Through PgBouncer or Supabase's transaction pooler (port 6543), use the default `public` schema or a database of its
  own (poolers drop per-connection settings). Servers notice that notifications don't arrive through the pooler and talk
  by polling instead (`LIQUID_DATABASE_LISTEN=0` skips the check); schema setup uses transaction-scoped locks, so it is
  safe there too.
- **Failovers and maintenance** (RDS Multi-AZ, Cloud SQL, Patroni): dropped connections are replaced and never crash a
  server, a database that stops answering fails requests after `LIQUID_DB_QUERY_TIMEOUT_MS` (60 s) instead of hanging,
  and after an outage servers wait for each other to check in again before cleaning up anything (heartbeats use the
  database's clock, so servers whose clocks drift apart agree too).
- **Upgrades**: a start only changes the schema when something is missing (new tables or columns, under a lock timeout
  and retried; new indexes built `CONCURRENTLY`), so servers never queue behind a long report or `pg_dump`, and old and
  new versions run side by side during a rolling deploy.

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
- `GET /v1/admin/status` (admin token) lists the servers that are up.

## Option A: one container with a volume

```bash
docker run -d --name liquid -p 4400:4400 -v liquid-data:/data \
  -e LIQUID_PROJECT=my-app \
  -e LIQUID_ORIGINS=https://app.example.com \
  -e LIQUID_IDENTITY=signed \
  -e LIQUID_SECRET=$(openssl rand -hex 32) \
  -e LIQUID_SETTINGS_KEY=$(openssl rand -hex 32) \
  -e LIQUID_ADMIN_TOKEN=$(openssl rand -hex 24) \
  ghcr.io/suhaanm/liquid
```

Keep the three secrets somewhere safe (your platform's secret store): `LIQUID_SECRET` checks people's tokens (your backend
needs it too, if it signs them), `LIQUID_SETTINGS_KEY` encrypts the API keys you save in the dashboard, and
`LIQUID_ADMIN_TOKEN` opens the dashboard. Each can be a file instead: `LIQUID_SECRET_FILE=/run/secrets/liquid_secret`.

For anything beyond variables (data connectors, capabilities, several projects), mount a config file:
`-v "$PWD/liquid.config.json:/app/liquid.config.json:ro"`. The image is built from the [Dockerfile](../Dockerfile); it
runs as a non-root user under `tini`, includes git (for `source.repository`) and the cloud clients for Bedrock, Vertex
AI, Foundry and Claude Platform on AWS (`ghcr.io/suhaanm/liquid:slim` leaves them out and is about 70 MB smaller; or build
it with `docker build --build-arg CLOUD_SDKS= .`), plus ripgrep for fast code search, and works with a read-only root
filesystem (writable `/data` and `/tmp`).

## Option B: PostgreSQL and several servers

[`examples/deploy/docker-compose.yml`](../examples/deploy/docker-compose.yml) runs PostgreSQL, two Liquid servers and nginx
serving Liquid under `/liquid`. [`examples/deploy/kubernetes.yaml`](../examples/deploy/kubernetes.yaml) is a Deployment
with probes, rolling updates that drop no one, and an Ingress with the right settings for live updates.

## Option C: Node directly

```bash
curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh     # or: npm install -g useliquid
LIQUID_HOST=0.0.0.0 LIQUID_PORT=4400 LIQUID_DATABASE_URL=postgres://… \
LIQUID_ORIGINS=https://app.example.com LIQUID_IDENTITY=signed \
LIQUID_SECRET=… LIQUID_SETTINGS_KEY=… LIQUID_ADMIN_TOKEN=… liquid start
```

Run it under your usual process manager (systemd, pm2, your platform's runner) from a folder holding `liquid.config.json`
if you have one (or point `LIQUID_CONFIG` at it). The install script puts the command at `~/.useliquid/bin/liquid`; use
that full path in a service file. `liquid start --port 8080 --host ::` overrides where it listens.

## Platforms

- **DigitalOcean**: App Platform wipes the disk on every deploy, so use a Managed PostgreSQL database
  (`LIQUID_DATABASE_URL=${db.DATABASE_URL}`; its CA is in the database's settings). On a Droplet, either works.
- **Azure**: Container Apps or App Service with Azure Database for PostgreSQL (`sslmode=require`). App Service passes
  `WEBSITES_PORT`/`PORT`, which Liquid picks up. Claude through Microsoft Foundry, or Azure OpenAI, are both providers.
  App Service's front end closes idle connections after 230 seconds; Liquid's live updates send a ping every 15.
- **AWS**: ECS/Fargate, App Runner or EKS with RDS. Give the task role Bedrock access to use Claude on Bedrock with no key.
  Keep the ALB idle timeout at 60 seconds or more (Liquid keeps connections open 65).
- **Google Cloud**: Cloud Run with Cloud SQL. Set **minimum instances to 1** and CPU always allocated, or scheduled
  functions won't run while no instance is up. Claude through Vertex AI uses the service account.
- **Fly.io, Render, Railway, Heroku**: their PostgreSQL add-on and `LIQUID_DATABASE_URL`; `PORT` is picked up.
- **Kubernetes**: see the example; probes at `/ready` and `/health`, `LIQUID_SHUTDOWN_DELAY_MS` for clean rollouts.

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

## Shutting down and health

- `GET /health`: the process is up (liveness). It says nothing about your configuration.
- `GET /ready`: the database answers and the server is not shutting down (readiness; the Docker image's health check).
- On SIGTERM, Liquid reports not-ready, waits `LIQUID_SHUTDOWN_DELAY_MS` (0; set it to a few seconds behind a load
  balancer so it stops sending traffic first), turns new AI requests away with a 503 (the browser retries, reaching
  another server), lets requests in flight finish (up to `LIQUID_SHUTDOWN_TIMEOUT_MS`, 10 s) and AI requests in progress
  finish (up to `LIQUID_RUN_DRAIN_MS`: 20 s with PostgreSQL, where browsers follow them from another server), ends what
  is still running with a clear "the server restarted" message, and closes. A second signal stops it at once. Give the
  platform enough grace for all of it (Kubernetes `terminationGracePeriodSeconds: 45` with the example's settings).
- A `source.repository` is cloned in the background, so a big repository never delays the server listening (and a
  liveness probe never restarts it mid-clone); use a `startupProbe` for the first start of a large deployment anyway.
- Load balancers that keep idle connections open longer than Node does cause occasional 502s: Liquid keeps them 65 s
  (AWS ALB idles at 60 s); for Google Cloud load balancers (600 s) set `LIQUID_KEEPALIVE_MS=620000`.
- **OpenShift** and other platforms that run containers as a random user in group 0: the image works as is (its data
  and home folders are group-writable); drop `runAsUser`/`fsGroup` from the Kubernetes example.
- **Backups**: with PostgreSQL, your database's backups cover Liquid. With SQLite, `liquid db backup` takes a consistent
  copy while the server runs (the WAL file included); restore by stopping Liquid and putting the copy in place.

## Logs, retention and limits

- `LIQUID_LOG_FORMAT=json` writes one JSON object per line (time, level, message, fields) for Datadog, CloudWatch,
  Stackdriver, Loki or ELK. `LIQUID_LOG_LEVEL=warn` quiets it. Owner and admin actions also go to an audit log
  (`GET /v1/admin/audit`).
- Old records are deleted on a schedule (`retention` in [Configuration](configuration.md)); kept changes never are.
- Rate limits protect the public API (`limits`), and daily budgets cap AI spend per person and per app.
- A token set in the environment is never printed to the logs.
- Every response carries an `X-Request-Id` (the one your proxy sent, or a new one); server errors include it in the reply
  and the log. `LIQUID_ACCESS_LOG=1` logs every request (method, route, status, time, request id).
- Owner requests that take minutes run as background jobs (Insights; `liquid check` on the server), and `liquid check` in CI
  runs its browser on the CI machine, so no request outlives a proxy's timeout.

## Metrics

`GET /metrics` serves Prometheus metrics: requests by route and status with their durations, agent runs by kind and
outcome, AI spend and tokens, server function runs, open event streams, queued and active runs, background jobs, how many
servers are up, whether the database answers and whether servers reach each other instantly, plus memory and event loop
delay. Counters are per server (Prometheus adds them up); route labels are patterns, never ids.

- Scrape it with the admin token, a token of its own (`LIQUID_METRICS_TOKEN`, or `metrics.token`), or openly with
  `LIQUID_METRICS_PUBLIC=1` when only your network can reach Liquid.
- Or on a port of its own that stays off the public ingress: `LIQUID_METRICS_PORT=9464` (no token there).

```yaml
# Prometheus
scrape_configs:
  - job_name: liquid
    authorization: { credentials: <LIQUID_METRICS_TOKEN> }
    static_configs: [{ targets: ['liquid:4400'] }]
```

## Keys, settings as code, and privacy

- **Rotating the settings key**: deploy `LIQUID_SETTINGS_KEYS=new,old` (the new key first; both decrypt, new keys are
  saved with the new one). Once every server runs it, start one with `LIQUID_SETTINGS_REKEY=1` to re-encrypt the saved
  keys, then drop the old key. (Re-encrypting on every start would leave servers still on the old configuration, or a
  rollback, unable to read them.) Setting a key for the first time works the same way.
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
- **IPv6-only clusters**: `LIQUID_HOST=::`.
- **Client addresses**: `LIQUID_TRUST_PROXY` is the number of proxies in front (1 by default; 2 for a CDN plus a load
  balancer; `false` when browsers connect directly). Liquid takes the client's address that many entries from the right
  of `X-Forwarded-For`, so a client can't dodge per-address limits by writing its own.

## Moving from SQLite to PostgreSQL

```bash
liquid db copy --to 'postgres://…'          # from this folder's .liquid/liquid.db; --from <file> for another
```

It copies everything (changes, versions, people, settings, history) into an empty Liquid database, then you start Liquid
with `LIQUID_DATABASE_URL`. Copying again skips what is already there.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
