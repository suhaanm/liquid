# Configuration

Liquid reads its settings from three places, each overriding the one before:

1. **`liquid.config.json`** in the folder you run Liquid from (or `liquid.config.mjs` / `liquid.config.js` exporting the
   object, or a function returning it). `--config <file>` or `LIQUID_CONFIG` points at a file elsewhere;
   `LIQUID_CONFIG_JSON` holds the whole file as JSON (a Kubernetes ConfigMap, a platform setting).
2. **Environment variables** (table at the end): everything a container needs, with no file at all.
3. **The dashboard**, for AI settings only (provider, model, key, limits), unless `ai.locked` is set. Owners may change
   the provider, model, effort, the provider's key and its cloud location (`apiKey`, `region`, `projectId`,
   `resource`, `apiVersion`); addresses and headers, prices, budgets and limits need an admin (`403
   admin-only-setting` with `fields`, also for an owner testing an address they typed), and settings for every project
   an admin with access to all projects (an admin limited to some gets `403 forbidden-scope`). Saved settings that change the provider or its address drop the configured key and headers
   (an environment key never goes to an address someone typed in the dashboard): save a key with them.

`liquid init` writes a small file; every key left out has the default shown below. Options Liquid doesn't know are
reported at start and by `liquid doctor`, with a suggestion (`"orgins" is not a Liquid option (did you mean "origins"?).
It is ignored.`), and nested ones too (`ai.budgetPerUserPerDay`).

**Values are checked at start**, the same way the schema below describes them. Numbers may be written as text
(`"port": "4500"`, handy with `env:` values), and lists of origins or hosts as comma-separated text (`origins`,
`trustProxyFrom`, `functions.allowHosts` and a connector's `allowHosts`, `privacy.redact`). A value Liquid can't use stops
the server with a message saying what to write instead: a number outside its range (a negative count; `0` still means
"the default" where it did), a `database.ssl` other than `true`, `false` or a mode word (`require`, `verify-full`…), a
mistyped `ai.effort` (with a suggestion), a `basePath` that isn't text, an `identity.claims` value that isn't a claim
name, two hooks with the same `id`. Projects nested inside a project mean nothing and are reported as an unknown option.

**Autocompletion in your editor.** The package ships a JSON Schema of the file,
[`docs/liquid.config.schema.json`](liquid.config.schema.json): every option, its type and its default. Point the file
at it and VS Code, JetBrains IDEs and other JSON-aware editors complete keys, show what each does and flag typos and
wrong types as you write (`liquid init` adds the line when `useliquid` is installed in the app):

```json
{
  "$schema": "./node_modules/useliquid/docs/liquid.config.schema.json",
  "project": "shop"
}
```

(The path is relative to the config file; in a workspace whose `node_modules` is higher up, `../../node_modules/…`.
Liquid itself ignores the key.) `liquid.config.mjs` gets the same help from the types:
`/** @type {import('useliquid').LiquidConfig} */ export default { … }`.

**Secrets stay out of the file.** These values may be `"env:NAME"` (read from an environment variable) or
`"file:/path"` (read from a file: Docker and Kubernetes secrets): the identity secret and keys, admin tokens, the
database URL, server-function secrets, email settings, alert and hook secrets, connector options and the AI key. Other
options take their values as written. Every `LIQUID_…` variable (and any `…_API_KEY`, `…_TOKEN`, `…_SECRET`, `…_PASSWORD`, `…_DATABASE_URL`) can also be
given as a file: `LIQUID_SECRET_FILE=/run/secrets/liquid_secret` sets `LIQUID_SECRET`.

## Two starting points

On your machine (what `liquid init` writes):

```json
{
  "project": "my-app",
  "identity": { "mode": "open", "owners": ["your-user-id"] },
  "source": { "root": "." }
}
```

On a server (see [Production checklist](production.md) for the whole list):

```json
{
  "project": "shop",
  "publicUrl": "https://shop.example.com/liquid",
  "origins": ["https://shop.example.com"],
  "database": "env:LIQUID_DATABASE_URL",
  "identity": { "mode": "signed", "jwksUrl": "https://login.example.com/.well-known/jwks.json", "issuer": "https://login.example.com/", "audience": "shop", "ownerRules": [{ "claim": "roles", "includes": "admin" }] },
  "adminTokens": [{ "name": "ops", "token": "env:LIQUID_OPS_TOKEN" }, { "name": "ci", "token": "env:LIQUID_CI_TOKEN", "role": "deployer" }],
  "ai": { "budgetPerDayUsd": 50 },
  "functions": { "allowHosts": ["api.shop.example.com"] }
}
```

## Server and storage

| Key | Default | Meaning |
|---|---|---|
| `project` | the folder's name | the default project id (pages pick theirs with `data-project`) |
| `port` | `4400` | where the server listens. `LIQUID_PORT`, else a platform's `PORT`/`WEBSITES_PORT` |
| `host` | `127.0.0.1` | the interface: `127.0.0.1` (this machine only), `::` (every interface, IPv4 and IPv6), `0.0.0.0`. A platform's `PORT` opens `::` by itself only on a platform Liquid recognises or with signed identity ([CLI](cli.md)) |
| `dataDir` | `.liquid` | where the SQLite database and the generated admin token file live |
| `dataFile` | `<dataDir>/liquid.db` | the SQLite file itself |
| `database` | none (SQLite) | Liquid's own storage: a PostgreSQL URL, or `{ url, directUrl, schema, poolSize (10), ssl, ca, migrate (true), connectTimeoutMs (10000), startupWaitMs (60000), queryTimeoutMs (60000), statementTimeoutMs, maxLifetimeSeconds (300) }`. `migrate: false` (`LIQUID_DB_MIGRATE=off`): this server never changes the schema; run `liquid db migrate` with an owner role. `directUrl` (`LIQUID_DATABASE_DIRECT_URL`): the database's direct address when `url` goes through a transaction pooler (PgBouncer, Supabase :6543, Neon's `-pooler` host), used for migrations, index builds and LISTEN/NOTIFY. See [Deploying](deploying.md#storage) |
| `ready.strict` | `false` | `/ready` answers 503 on database trouble too (`LIQUID_READY_STRICT=1`). By default it is not-ready only while the server starts and shuts down, and reports database trouble as `degraded` ([Deploying](deploying.md#shutting-down-and-health)) |
| `publicUrl` | none | how browsers reach Liquid when that differs from its own address (`https://app.example.com/liquid` behind the app's proxy); its path becomes `basePath` |
| `basePath` | `""` | serve everything under a prefix such as `/liquid` (requests without it still work) |
| `trustProxy` | `true` | how many proxies are in front: `true`/`1`, `2` for a CDN plus a load balancer, `false` when browsers connect directly. The client's address is that many entries from the right of `X-Forwarded-For` |
| `trustProxyFrom` | private ranges, link-local (`169.254.0.0/16`, `fe80::/10`) and carrier-grade NAT (`100.64.0.0/10`) | where such a proxy may connect from (CIDRs, `loopback`, `any`): `X-Forwarded-*` from anywhere else is ignored. Add your CDN's ranges |
| `cors.credentials` | `false` | let Liquid's requests carry cookies, for apps behind a sign-in proxy (with `data-credentials="include"`) |
| `proxy` | none | `{ "target": "http://localhost:3000", "port": 4401 }`: always run the zero-setup proxy with `liquid dev` |
| `envFiles` | `[".env", ".env.local"]` | extra `.env` files to read, relative to the config's folder |
| `limits` | see right | per-server safety limits: `sessionsPerMinutePerIp` (1200; an office behind one address shares it), `sessionsPerMinutePerUser` (60), `writesPerMinutePerUser` (240), `functionCallsPerMinutePerUser` (120), `healthReportsPerMinutePerUser` (120), `maxConcurrentFunctions` (16), `maxConcurrentScheduled` (8), `requestTimeoutMs` (300000: receiving one request; event streams aren't affected), `maxConnections` (0: no cap), `runContextKb` (512: the page context one request may carry; more is `413 context-too-large`), `queuedMb` (256: page context held by the requests waiting on this server; beyond it new requests get `503 overloaded`), `guestQueued` (10: signed-out guests' waiting requests per project on this server, `0` for no cap; beyond it `429 too-many-guest-runs`), `guestPerAddress` (3: signed-out guests' requests in progress per project from one client address, as `trustProxy` reads it; `0` for no cap, or raise it for an office behind one NAT address; beyond it `429 too-many-guest-runs`). When the server's memory is above 85 % of its limit, new requests and health reports with snapshots get `503 overloaded` with `Retry-After: 10` |
| `retention` | see right | days to keep records (0 keeps forever; kept changes are never deleted): `runsDays` (180), `healthDays` (14), `logsDays` (30), `outboxDays` (30), `notificationsDays` (90), `requestsDays` (365), `promotionsDays` (180), `jobsDays` (7), `snapshotsDays` (30), `guestsDays` (180: signed-out visitors and their data), `auditDays` (0: the audit log is kept forever). Each hourly pass works for at most `LIQUID_RETENTION_BUDGET_MS` (60 s) |
| `metrics` | protected | Prometheus metrics at `/metrics`: `token` (a scrape token), `public` (no token), `port` (a port of its own, off the public ingress), `from` (client addresses allowed: CIDRs). See [Deploying](deploying.md#metrics) |
| `privacy` | `{ redact: ["tokens"] }` | `redact`: what to blank out of everything the AI sees, before it is stored or sent: `emails`, `phones`, `cards`, `ssns`, `ibans`, `ips`, `tokens` (always on unless you list `"!tokens"`), `all`; `custom`: `[{ "pattern": "ACCT-\\d+", "replace": "[account]" }]`. See [Security](security.md) |

## Projects, origins and who may embed Liquid

| Key | Default | Meaning |
|---|---|---|
| `origins` | `["http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*"]` | sites allowed to embed Liquid: exact origins, `*`, or patterns (`http://localhost:*` also matches `http://localhost` with no port; `https://*.example.com`; `*` stands for one or more host labels or a port, never a path). Hybrid and desktop apps use their own origins: `capacitor://localhost`, `ionic://localhost`, `https://localhost` (Capacitor on Android), `tauri://localhost` / `http://tauri.localhost`, `app://-` and `file://` (Electron; a `file://` page sends `null`, which you list as `"null"`) |
| `projects` | `{}` | per-project overrides, keyed by project id: `{ "admin": { "source": { "root": "../admin" }, "origins": ["https://admin.example.com"] } }`. A project takes every server-wide setting it doesn't override |
| `allowAnyProject` | decided at start | whether a page may use a project id that isn't configured. With `projects` set **and** signed identity, the default is `false`: an invented `data-project` would otherwise get budgets of its own, and a typo silently starts an empty project (the first request for an unconfigured project is logged once). Otherwise `true`, as before. Set it explicitly to choose (`LIQUID_ALLOW_ANY_PROJECT`) |

Server-wide only (not per project): `port`, `host`, `database`, `dataDir`, `publicUrl`, `basePath`, `trustProxy(From)`,
`limits`, `retention`, `metrics`, `admin`, `adminToken(s)`, `dashboard`, `client`.

**Preview deployments.** A pattern admits every origin it matches. `https://*.vercel.app` (or `*.netlify.app`,
`*.pages.dev`, `*.onrender.com`) admits **anyone's** deployments on that platform, not only yours: any site there could
embed your Liquid and sign people in to it. Use your team's own pattern: `https://shop-git-*-acme.vercel.app`
(Vercel's branch URLs carry your team's slug), `https://*--shop.netlify.app` (Netlify deploy previews), or a preview
domain of your own (`https://*.preview.example.com`). With open identity such a page can sign in as anyone; with signed
identity it can't make your tokens, but it can still spend guests' budget if `identity.anonymous` is on.

**Route patterns** (in `policy.ask.routes`, `context.rules`, a change's `routes` and anywhere else Liquid matches pages):
`/orders` one page; `*` one path segment (`/orders/*` matches `/orders/42`); `:name` one segment, named
(`/orders/:id/edit`); `**` anything; `**` or `*` alone every page. A trailing `/**` also matches the page before it:
`/orders/**` matches `/orders`, `/orders/` and `/orders/42/edit`, not `/orders-archive`. One trailing slash is ignored;
matching is case-sensitive. A pattern starting with `#` is matched against the hash (hash routers: `#/orders/*`); one
with `?` also requires those query parameters (`/wp-admin/admin.php?page=orders`, `/view?tab=*`).

## Identity

`identity.mode` is `open` (each page says who the person is: fine on your machine) or `signed` (a token proves it). See
[Identity](identity.md) for every sign-in method with examples.

| Key | Default | Meaning |
|---|---|---|
| `mode` | `open` | `open` or `signed` |
| `secret`, `secrets` | none | the shared HMAC secret your backend signs tokens with; `secrets` for rotation (sign with the new, accept all) |
| `publicKey`, `jwksUrl` | none | verify tokens from your sign-in provider: a PEM key, or JWKS URL(s) |
| `jwksMinRefetchMs` | `10000` | how soon an unknown key id may make Liquid fetch the JWKS again |
| `keyUrl`, `signer` | none | keys looked up per token (`{kid}` in the URL), for AWS ALB's `x-amzn-oidc-data`; `signer`: the load balancer ARN(s) allowed |
| `introspectionUrl`, `userinfoUrl`, `clientId`, `clientSecret`, `tokenCacheSec` (60) | none | opaque (non-JWT) tokens: ask the provider (RFC 7662 introspection, or OpenID Connect userinfo), answers cached briefly |
| `trustedHeaders`, `trustedProxies` | none | a sign-in proxy (oauth2-proxy, Cloudflare Access, IAP) that sets headers: `{ "id": "X-Forwarded-User", "email": …, "groups": … }`, honoured only from `trustedProxies` (CIDRs or `loopback`) |
| `header` | none | a sign-in proxy's token header to read the token from |
| `algorithms` | by key type | accepted signature algorithms |
| `issuer`, `audience` | none | required `iss` (may contain `{tenantid}` for Entra multi-tenant apps) and `aud`; lists accepted |
| `checkIssuerForSecretTokens` | `false` | also check `issuer`/`audience` on tokens signed with the shared secret |
| `clockSkewSec` | `60` | allowed clock difference for `exp`/`nbf` |
| `requireExp` | `true` for provider tokens | refuse tokens without an expiry |
| `claims` | `{ id: "sub", name: "name", email: "email" }` | which claim holds what; `tenant` (e.g. `"org_id"`) makes the tenant required unless `tenantOptional`; `tenantClaim` is the older spelling |
| `tenantOptional` | `false` | allow people without a tenant when a tenant claim is set |
| `requiredClaims` | none | claims a token must have, e.g. `{ "email_verified": true }` |
| `emailVerified` | none | by default an email counts for owner rules unless the token says `email_verified: false`; `"required"`: only when it says `email_verified: true` |
| `owners`, `ownerEmails`, `ownerDomains`, `ownerRules` | `[]` | who is an owner: ids, emails, email domains, or claim rules (`{ "claim": "roles", "includes": "admin" }`) |
| `anonymous` | `false` | let signed-out visitors use Liquid as guests (their budget: `ai.budgetGuestsPerDayUsd`) |
| `sessionHours` | `12` | how long a Liquid session lasts before the page renews it |
| `backendSecret` (top level) | `identity.secret` | signs Liquid's calls to your backend (`capabilities`, `ctx.app`) |

## Admin access

The dashboard and the admin API (`/v1/admin/…`, used by `liquid check`, `project`, `pause`, `tenant`) accept admin
tokens, and people whose sign-in matches `admin.rules`.

| Key | Default | Meaning |
|---|---|---|
| `adminTokens` | none | a list of tokens. Strings (named `token-1`, `token-2`…), or objects `{ "name": "ci", "token": "env:LIQUID_CI_TOKEN", "role": "deployer", "projects": ["shop"], "from": ["10.0.0.0/8"] }`. **Roles**: `admin` (default, everything), `deployer` (read, project export/import/check, promote, audit read; no settings, AI keys, erasing people or pausing), `auditor` (read only: overview, changes, runs, audit, people, data log, approvals; never secrets). `projects`: only those projects (default all). `from`: only from those client addresses. The name appears in the audit log and hooks as `admin:<name>` |
| `adminToken` | none | one token (named `admin`), the older form |
| `admin.from` | no limit | client addresses (CIDRs) every admin-token request, and every admin session, must come from (`LIQUID_ADMIN_FROM`) |
| `admin.origins` | the same as `origins` | web pages allowed to call the admin API (`/v1/admin/…`) from a browser: a custom approval screen, an internal tool. `[]` (or `LIQUID_ADMIN_ORIGINS=none`): no page but the dashboard, which Liquid serves on its own origin. Patterns as in `origins`, each `*` or `scheme://host[:port]` with no path. Top level only: a project setting it is refused at start (`LIQUID_ADMIN_ORIGINS`, a comma-separated list) |
| `owners.from` (top level) | no limit | client addresses (CIDRs or IPs, like an admin token's `from`) that owner sessions may use owner powers from (apply for everyone, approve, the dashboard). From anywhere else an owner's session works as a plain person's: the session answer says `owner: false`, `ownerAway: true` (no owner tools on that page), and the admin API answers `403` naming `owners.from`. Per project too. (Not to be confused with `identity.owners`, the list of owner ids) |
| `admin.rules` | none | sign-in as admin (dashboard SSO): `[{ "claim": "groups", "includes": "liquid-admins", "role": "admin", "projects": ["shop"] }]`. A person whose verified sign-in matches gets that role for those projects |

With no token configured, Liquid generates one on first start, prints it once, keeps only its hash in the database and
writes the token to `<dataDir>/admin-token` (`liquid token` prints the link). `LIQUID_ADMIN_TOKEN` and
`LIQUID_ADMIN_TOKENS=name:token,name2:token2` set them by environment: tokens from the environment always have the
`admin` role for every project. A token with a role, projects or addresses goes in `adminTokens` in the config file,
its value from the environment: `{ "name": "ci", "token": "env:LIQUID_CI_TOKEN", "role": "deployer" }`. Twenty failed admin sign-ins from one address in
five minutes lock that address out for five minutes (logged, and counted in `liquid_admin_auth_failures_total`).

## AI

| Key | Default | Meaning |
|---|---|---|
| `provider` | `auto` | `auto` (Claude Code on this machine, else the first API key found), or a provider id from [AI providers](ai-providers.md). An unknown id stops the server with a suggestion |
| `model` | the provider's default | the model id |
| `effort` | `medium` | `low`, `medium`, `high`: how hard the agent tries (and how much it spends) |
| `baseUrl`, `apiKey`, `authHeader`, `apiVersion`, `headers`, `extraBody` | none | for OpenAI-compatible and gateway endpoints; `apiKey` may be `env:`/`file:` |
| `region`, `projectId`, `resource` | none | Claude on Bedrock, Vertex AI or Foundry |
| `models` | none | per-task models, e.g. `{ "insights": "a-cheaper-model" }` |
| `fallback` | none | a second provider for when the first fails: `{ "provider": "openai", "model": "…" }`. While the first one's breaker is open, requests go straight to it |
| `breaker` | on | stop calling a failing provider for a while (per provider, address, model and key, a short hash of the key and auth headers; shared between servers): after `failures` (3) transient failures (5xx, 429, 529, timeouts, connection errors) within `windowMs` (60000), or at once on a 429/503/529 with `Retry-After` (until then, at most `maxOpenMs`, 300000). While open, requests go to `fallback` (the first provider gets at most one retry), or fail at once with `503 ai-unavailable` and `Retry-After`. A request already working when it opens (a 429 in the middle of a change) still waits as asked and retries; only new requests skip the provider. After the wait one request tries again and its first answer decides. `false` turns it off. Metric `liquid_ai_breaker_open{provider}` |
| `prices` | built-in for Claude | `{ "input": 3, "output": 15 }` dollars per million tokens. **Budgets need prices**: a model without one counts as free, and Liquid warns at start, in `liquid doctor` and in the dashboard |
| `budgetPerUserPerDayUsd` | `10` | each person's daily spend, across every project (`0` or `null`: no limit, as in 0.4) |
| `budgetPerProjectPerDayUsd` | none | per project (`0` or `null`: no limit, as in 0.4) |
| `budgetPerTenantPerDayUsd` | none | per tenant (all its people together) |
| `budgetPerOwnerPerDayUsd` | none | per owner (owners skip the per-person limit; this caps them) |
| `budgetGuestsPerDayUsd` | `5` | all signed-out guests together |
| `budgetPerDayUsd` | none | the whole server, every project |

For every budget `null` means no limit. `0` means no limit only for the per-person and per-project budgets (as in 0.4);
for the others (`budgetPerDayUsd`, guests, tenant, owner) `0` means nothing is allowed.

| Key | Default | Meaning |
|---|---|---|
| `maxCostPerRequestUsd` | `10` | one request stops when it would cost more |
| `maxConcurrent` | `3` | requests running at once on this server, all projects together. A project's own value limits only that project, and never lets it take more than the server's value |
| `maxConcurrentTotal` | none | across every server and project (to stay inside the provider's rate limits) |
| `maxQueued` | `200` | requests waiting per project |
| `maxTurns` | `40` | agent steps per request |
| `contextTokens`, `maxTokens`, `maxTokensParam`, `stream`, `systemRole`, `strictSchema`, `toolMessageName`, `eagerInputStreaming` | by provider | wire details for unusual endpoints; see [AI providers](ai-providers.md) |
| `requestTimeoutMs` | by provider | one call to the model, body included |
| `streamIdleMs` | `120000` | a streamed reply that sends nothing for this long counts as timed out (retried once); `0` turns the watchdog off |
| `verifyTimeoutMs`, `replyTimeoutMs` | `60000`, `900000` | how long a change's test in the browser, and a person's answer to a question, may take |
| `locked` | `false` | only configuration sets the provider; the dashboard shows it and can test it, nothing more |

Every limit answers with a code the widget explains (`budget-person`, `budget-app`, `budget-tenant`, `budget-owner`,
`budget-guests`, `budget-server`; see [Errors](errors.md)); at 80 % of a limit an alert `budget-warning` goes out once.

## What the AI reads

| Key | Default | Meaning |
|---|---|---|
| `source.root` | none | the app's code the AI may read (never secret files) and Promote works in |
| `source.repository`, `token`, `branch`, `path`, `depth` (50), `username`, `forge`, `draft` | none | a repository Liquid clones and keeps fresh itself, instead of `root`; `forge` (`github`, `gitlab`) when the host doesn't say; `draft`: pull requests as drafts |
| `source.agentAccess` | `owners` | whose requests may read the code: `owners`, `everyone`, `none` |
| `context.instructions`, `context.files` | none | text (or `"file:…"`) and files the AI always reads: conventions, components, what to leave alone |
| `context.rules` | none | instructions for some people or pages: `[{ "when": claim rule, "routes": [...], "instructions": "…" }]` |
| `context.capability` | none | a capability (below) called as the person before each request, whose answer the AI reads |
| `capabilities` | `[]` | your backend endpoints server functions may call (signed); `"agent": true` (GET only) gives the AI a read-only tool too. See [What the AI can see and use](agent-context.md) |
| `connectors`, `dataAccess` | none | data connectors; see [Data connectors](data-connectors.md) |

## Changes in the browser

| Key | Default | Meaning |
|---|---|---|
| `runtime.allowHosts` | `[]` | hosts besides the app's own that changes may load images, fonts and styles from: `cdn.example.net` (ports 80 and 443), `cdn.example.net:8443`, `localhost:*`, `*.example.net` |
| `repair.auto`, `maxAttempts`, `maxPerChangePerDay`, `applyGlobal` | `true`, `2`, `6`, `review` | repair a change an app update broke; a repaired change for everyone waits for an owner (`review`) unless `applyGlobal` is `"auto"` |
| `promote.enabled`, `branchPrefix`, `maxTurns`, `push`, `pullRequest` | `true`, `liquid/`, `60` | turn a change into a branch (and a pull request) in your code |
| `client.minVersion` | none | retire older copies of the browser script (a cached or bundled `liquid.js`): their requests get 426 and they reload when it interrupts nobody (`LIQUID_MIN_CLIENT_VERSION`) |
| `client.signedCode` | `true` | a change's code at `/v1/code/…` is served openly only for live versions; others (drafts, proposals, old versions) only at the signed `codeUrl` the server gives with each change, valid for an hour. `false` serves every version at its plain address, for browser copies older than 0.5 on strict-CSP pages |

In the page, on the script tag or `window.liquidSettings` (every option in [Browser API](browser-api.md)), two that
matter for production: `debug` (`data-debug`; `?liquid=debug` for people who aren't owners) exposes `Liquid.core` for
tests and debugging, and is off by default; `ownerApi: "trusted"` (`data-owner-api="trusted"`) lets page code use owner
powers without the widget's confirmation, only for apps with no user-written content and a strict CSP.

## Server functions and email

| Key | Default | Meaning |
|---|---|---|
| `functions.enabled` | `true` | `false` turns server functions off |
| `functions.allowHosts` | `[]` | hosts `ctx.fetch` may reach. An entry without a port allows ports 80 and 443 only; `api.example.com:8443` allows that port, `api.example.com:*` any. Addresses are checked as resolved (and pinned for the request), and Liquid's own addresses are refused unless listed as an IP |
| `functions.secrets` | `{}` | named secrets functions may use (`env:`/`file:`) |
| `functions.defaultTimezone` | `UTC` | for schedules |
| `functions.maxEmailsPerDay` | `20` | per person |
| `functions.scheduleJitterMs` | `15000` | spreads scheduled runs |
| `functions.staleAfterDays` | `30` | a scheduled run for someone not seen in that long runs without their owner role and claims (0: off) |
| `functions.limits` | see right | `memoryMB` (32), `timeoutMs` (5000), `cpuMs` (2000), `maxFetches` (8), `maxFetchBytes` (1 MB), `fetchTimeoutMs` (8000), `maxResultBytes` (200 KB), `maxLogLines` (100), `maxQueries` (25), `maxAppCalls` (25), `maxQueueMs` (30000) |
| `email.provider`, `from`, `resendApiKey`, `smtp`, `webhook`, `webhookSecret` | `outbox`, `Liquid <liquid@localhost>` | how functions send email: `outbox` (kept in the dashboard), `resend`, `smtp`, `webhook`. See [Server functions](server-functions.md#email) |

## Governance, alerts and hooks

| Key | Default | Meaning |
|---|---|---|
| `policy.ask.who`, `policy.ask.routes` | everyone, everywhere | who may ask and on which pages. `who`: claim rules (`[{ "claim": "plan", "equals": "pro" }]`; owners always may), or `"owners"` (only owners). An empty list is refused at start (it would read as "everyone"). `routes`: [route patterns](#projects-origins-and-who-may-embed-liquid). People who may not ask don't see the orb |
| `policy.everyone.approvals` | `0` | how many other owners must approve a change (or a new version of one) before it reaches everyone |
| `policy.everyone.approvers` | `any` | `owners`: only signed-in owners count as approvers (never admin tokens), and never the person who asked |
| `policy.everyone.approveRollouts` | `false` | widening who sees a change for everyone (percent, tenants, people) also needs approval |
| `policy.everyone.publishFrom` | `anywhere` | who may publish changes for everyone. `anywhere`: as before. `dashboard`: applying for everyone, approving, keeping/restoring/activating a version of a change for everyone, widening its rollout or switching it back on, asking for a repair of it, and importing only from the dashboard (Liquid's own origin) or with an admin token (`403 publish-from-dashboard`); owners' broken-change reports from the app's pages then start repairs that wait for review. It stops code in the app's pages, not a stolen session (`Origin` can be forged outside a browser), and needs Liquid on an origin of its own. `admin`: those need an admin token; an owner's session never publishes (`403 publish-needs-admin`): the hard control against a stolen owner session. Not with `approvers: "owners"` (refused at start). `LIQUID_PUBLISH_FROM`; per project too. For sites with user-written content see [Production](production.md#the-checklist) |
| `policy.budgets` | none | per-group budgets by claim rule |
| `hooks` | `[]` | lifecycle webhooks: `[{ "id": "siem", "url": "https://…", "secret": "env:HOOK_SECRET", "events": ["change.global", …] }]` (no `events`: all lifecycle events; `audit` / `audit.*` for the audit stream, opt-in). `id` (optional, 1–64 of letters, digits, `_ . : -`, unique) is the receiver's stable name: deliveries still queued keep going to it when its URL or secret changes (without it the receiver is known by its URL). Payloads in the [API reference](api.md#hooks); see [Governance](governance.md#hooks) |
| `alerts` | none | owner alerts to Slack, Teams or any endpoint: `{ "webhook": "env:SLACK_WEBHOOK_URL", "secret": …, "events": [...] }`. Events: `needs-attention`, `request`, `suggestion`, `budget`, `budget-warning`, `repair-failed`, `repair-ready`, `environment` (all by default). `environment`: at most once a day per project, a page refused to run changes for a reason of its own (a Trusted Types or Content-Security-Policy rule, blocked storage): not counted against the changes and never repaired. See [Owner tools](owner-tools.md#alerts) |
| `brand` | none | `{ "name": "Acme Assist", "icon": "https://…/icon.svg" }`: what people see instead of Liquid's name and icon |
| `dashboard.frameAncestors`, `dashboard.signInUrl` | none | origins that may frame the dashboard; where a signed-out owner is sent to sign in |

## Environment variables

They override the file. Comma-separated lists accept spaces after commas.

**Server, storage, network**

| Variable | Meaning |
|---|---|
| `LIQUID_PORT` (or a platform's `PORT`, `WEBSITES_PORT`), `LIQUID_HOST` | where to listen |
| `LIQUID_PROJECT`, `LIQUID_ORIGINS`, `LIQUID_ALLOW_ANY_PROJECT` | the default project; allowed origins; `allowAnyProject` |
| `LIQUID_PUBLIC_URL`, `LIQUID_BASE_PATH` | the address browsers use; a path prefix |
| `LIQUID_DATA_DIR` | SQLite and the generated admin token file |
| `LIQUID_DATABASE_URL`, `LIQUID_DATABASE_SCHEMA`, `LIQUID_DATABASE_POOL`, `LIQUID_DATABASE_SSL` (`require`, `verify`, `off`), `LIQUID_DATABASE_CA` | PostgreSQL storage |
| `LIQUID_DATABASE_DIRECT_URL` | `database.directUrl`: the direct address behind a transaction pooler, for migrations, index builds and LISTEN/NOTIFY |
| `LIQUID_READY_STRICT` (`1`) | `ready.strict`: `/ready` answers 503 on database trouble too |
| `LIQUID_DB_MIGRATE` (`off`) | never change the schema (a role that only reads and writes rows); run `liquid db migrate` instead |
| `LIQUID_DB_QUERY_TIMEOUT_MS` (60000), `LIQUID_DB_STATEMENT_TIMEOUT_MS`, `LIQUID_DB_MAX_LIFETIME_S` (300) | PostgreSQL timeouts and connection lifetime |
| `LIQUID_DATABASE_LISTEN` (`0`) | don't use LISTEN/NOTIFY between servers (poll instead) |
| `LIQUID_BUS_POLL_MS` (1000) | how often servers poll each other when LISTEN/NOTIFY is unavailable |
| `LIQUID_MIGRATE_DELAY_MS` (2000) | after start, when older records are moved to newer tables |
| `LIQUID_SQLITE_NETWORK_OK` (`1`) | silence the warning about SQLite on network storage |
| `LIQUID_EPHEMERAL_OK` (`1`) | silence the warning about SQLite on a disk that is wiped on deploy (Heroku, Cloud Run; Render, Railway, Fly.io without a volume) |
| `LIQUID_ALLOW_SHARED_SQLITE` (`1`) | start even though another live server uses the same SQLite file (normally refused: SQLite takes one server) |
| `LIQUID_TRUST_PROXY` (`1`, `2`, `false`), `LIQUID_TRUST_PROXY_FROM` | proxies in front, and where they connect from |
| `LIQUID_CORS_CREDENTIALS` | `cors.credentials` |
| `LIQUID_REQUEST_TIMEOUT_MS` (300000), `LIQUID_BODY_TIMEOUT_MS` (60000), `LIQUID_MAX_CONNECTIONS`, `LIQUID_KEEPALIVE_MS` (65000) | receiving requests; a cap on connections; idle keep-alive |
| `LIQUID_SHUTDOWN_GRACE_MS`, `LIQUID_SHUTDOWN_DELAY_MS`, `LIQUID_SHUTDOWN_TIMEOUT_MS`, `LIQUID_RUN_DRAIN_MS` | graceful shutdown; see [Deploying](deploying.md#shutting-down-and-health) |
| `LIQUID_PAUSED` (`proj1,proj2` or `*`) | these projects are paused (every change off) for as long as the variable is set: `liquid resume` can't lift it; remove it and restart the servers. See [Deploying](deploying.md#incidents-turning-changes-off) |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` | outbound requests through a corporate proxy; extra CA certificates |
| `LIQUID_PROXY` (`off`), `NODE_USE_ENV_PROXY` (`1`) | don't route Liquid's own requests through `HTTPS_PROXY`; let Node do it itself |

**Identity and admin**

| Variable | Meaning |
|---|---|
| `LIQUID_IDENTITY` | `open` or `signed` |
| `LIQUID_SECRET`, `LIQUID_SECRETS` (rotation) | the shared secret(s) for tokens your backend signs |
| `LIQUID_JWKS_URL` (comma-separated list), `LIQUID_PUBLIC_KEY`, `LIQUID_ISSUER` (list), `LIQUID_AUDIENCE` (list) | provider tokens |
| `LIQUID_ID_CLAIM`, `LIQUID_TENANT_CLAIM`, `LIQUID_TENANT_OPTIONAL`, `LIQUID_REQUIRED_CLAIMS` (JSON), `LIQUID_IDENTITY_HEADER`, `LIQUID_ANONYMOUS` | claim mapping and sign-in details |
| `LIQUID_OWNERS`, `LIQUID_OWNER_EMAILS`, `LIQUID_OWNER_DOMAINS`, `LIQUID_OWNER_RULES` (JSON) | who is an owner |
| `LIQUID_SESSION_SECRETS` (`new,old`), `LIQUID_SESSION_SECRET` | sign Liquid's own sessions. Without one, a secret Liquid keeps in its database signs them, and anyone who can read the database can sign sessions: set it in production (Liquid warns with PostgreSQL) |
| `LIQUID_ADMIN_TOKEN`, `LIQUID_ADMIN_TOKENS` (`name:token,…`) | admin tokens; an entry without a name is `token-N` |
| `LIQUID_ADMIN_FROM`, `LIQUID_METRICS_FROM` | client addresses (CIDRs) allowed for admin requests and `/metrics` |
| `LIQUID_ADMIN_ORIGINS` | web pages allowed to call the admin API from a browser (`admin.origins`; `none`: the dashboard only) |
| `LIQUID_OWNERS_FROM` | `owners.from`: client addresses (CIDRs) owner sessions may use owner powers from |
| `LIQUID_PUBLISH_FROM` (`dashboard`, `admin`) | `policy.everyone.publishFrom`: changes for everyone only from the dashboard (or an admin token), or only with an admin token |
| `LIQUID_SETTINGS_KEY`, `LIQUID_SETTINGS_KEYS` (new first), `LIQUID_SETTINGS_REKEY` (`1`) | encrypt API keys saved in the dashboard; rotation |
| `LIQUID_BACKEND_SECRET` | `backendSecret` |
| `LIQUID_MIN_CLIENT_VERSION` | `client.minVersion` |

**AI**

| Variable | Meaning |
|---|---|
| `LIQUID_PROVIDER`, `LIQUID_MODEL`, `LIQUID_EFFORT` | provider, model, effort |
| `LIQUID_AI_BASE_URL`, `LIQUID_AI_API_KEY`, `LIQUID_AI_HEADERS` (JSON), `LIQUID_AI_EXTRA_BODY` (JSON), `LIQUID_AI_FALLBACK` (JSON) | endpoint details |
| `LIQUID_AI_CONTEXT_TOKENS`, `LIQUID_AI_MAX_TOKENS`, `LIQUID_AI_MAX_TURNS`, `LIQUID_AI_TIMEOUT_MS`, `LIQUID_AI_STREAM`, `LIQUID_AI_STREAM_IDLE_MS`, `LIQUID_AI_SYSTEM_ROLE` | limits and wire details |
| `LIQUID_BUDGET_PER_USER`, `LIQUID_BUDGET_PER_PROJECT`, `LIQUID_BUDGET_PER_TENANT`, `LIQUID_BUDGET_PER_OWNER`, `LIQUID_BUDGET_GUESTS`, `LIQUID_BUDGET_PER_DAY` | the daily budgets above |
| `LIQUID_MAX_CONCURRENT`, `LIQUID_MAX_CONCURRENT_TOTAL` | concurrency |
| `LIQUID_AI_BREAKER` (`off`) | `ai.breaker: false`: keep calling a failing provider (no circuit breaker) |
| `LIQUID_SETTINGS_LOCKED` (`1`) | `ai.locked` |
| `LIQUID_CLAUDE_PATH` | a specific Claude Code binary |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`… | each provider's own key variable; see [AI providers](ai-providers.md) |
| `LIQUID_MOCK` | a scripted agent module (tests and demos) |

**Everything else**

| Variable | Meaning |
|---|---|
| `LIQUID_CONFIG`, `LIQUID_CONFIG_JSON` | the config file to use; the whole configuration as JSON |
| `LIQUID_LOG_FORMAT` (`json`), `LIQUID_LOG_LEVEL`, `LIQUID_ACCESS_LOG` (`1`) | logging |
| `LIQUID_METRICS_TOKEN`, `LIQUID_METRICS_PUBLIC`, `LIQUID_METRICS_PORT` | metrics |
| `LIQUID_REDACT` | comma-separated `privacy.redact` rules |
| `LIQUID_ALERT_WEBHOOK`, `LIQUID_HOOKS` (JSON), `LIQUID_APPROVALS` | alerts, hooks, `policy.everyone.approvals` |
| `LIQUID_HOOK_TIMEOUT_MS` | how long one hook delivery may take (10000); a receiver that times out 5 times in a row rests for 5 minutes, its events kept |
| `LIQUID_BRAND_NAME`, `LIQUID_BRAND_ICON`, `LIQUID_FRAME_ANCESTORS`, `LIQUID_SIGNIN_URL` | branding and dashboard embedding |
| `LIQUID_RETENTION_BUDGET_MS` (60000) | how long one retention pass may work |
| `LIQUID_TIMER_STALL_MS` (30000) | how long the process may go without running its timers before Liquid logs "this server was paused" (Cloud Run without CPU always allocated) |
| `LIQUID_SANDBOX_MEMORY_MB` | memory server functions may use at once (default: half the container's) |
| `LIQUID_SOURCE_DIR`, `LIQUID_SOURCE_REFRESH_MS` | where a cloned repository lives; how often it is refreshed |
| `RESEND_API_KEY` | email through Resend |
| `LIQUID_URL` | the Liquid server the CLI talks to (`liquid doctor`, `check`, `project`, `pause`, `tenant`; with the base path, e.g. `https://app.example.com/liquid`; default this machine's port and `basePath`) |
| `NEXT_PUBLIC_LIQUID_SERVER` | the server `useliquid/next`'s `<LiquidScript>` loads from (default `http://localhost:4400`) |
| `LIQUID_DEBUG` (`1`) | stack traces from the CLI |
| `NO_COLOR` | plain CLI output |

**The install script** (`install.sh`): `USELIQUID_VERSION` (a version to install), `USELIQUID_HOME` (instead of
`~/.useliquid`), `USELIQUID_NO_MODIFY_PATH` (`1`: leave shell profiles alone), `USELIQUID_CLOUD` (`bedrock`, `vertex`,
`foundry`, `aws`: also install that cloud's Claude client), `USELIQUID_FULL` (`1`: include the Claude Code binary),
`USELIQUID_PACKAGE` (a package tarball or spec to install instead).

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
