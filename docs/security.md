# Safety model

How Liquid keeps changes contained. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

- Personal changes run only in that person's browser, and a change for everyone comes only from an owner (or an admin).
  That does not mean an owner has always read the code first: a proposal runs as a preview in the browser of the person
  who asked, owners included, as soon as the agent proposes it. See [Trust model](#trust-model-change-code-and-owner-powers)
  for what that means and the controls that hold anyway.
- Every proposal is validated before it reaches a browser: shape, sizes, selectors, cron, and a static lint that
  rejects `eval`, `Function`, `fetch`/XHR/WebSockets/beacons, cookies, storage, `document.write`, navigation
  hijacking, dynamic `import()`, `.constructor` and `defaultView` escapes, `Image`/`Worker`/WebRTC/`Reflect`,
  `window`/`document` passed around under other names, string timers, inline handlers, elements that load or run things
  (`script`, `iframe`, `object`, `embed`, `base`, `meta`, `link`, `form`…) and Liquid's own objects and API. Changes may
  link to other sites (`<a href>`) but are meant never to load from them: addresses in JavaScript, CSS (`url()`,
  `image-set()`, `@import`, `@font-face`) and check code are resolved like a browser does and must be the app's own
  origin or in `runtime.allowHosts`. The browser runtime refuses the same elements, attributes and schemes again when
  a change runs. **Both are defence in depth, not a sandbox**: change code runs in the page with the page's powers, and a
  determined injection may find a way the lint does not know. Text on a page can talk the agent into writing code that
  tries to send data somewhere or act as the person viewing it; the lint makes that hard, it can't make it impossible.
  The hard control for where data goes is your page's Content-Security-Policy: `connect-src`, `img-src`, `frame-src`,
  `style-src` and `form-action` limited to your own origins and Liquid's server stop any code on the page, Liquid's
  included, from sending data elsewhere.
- **Changes for everyone are never rewritten behind the owners' backs.** When one breaks after an app update, Liquid
  repairs it, but unless an owner asked for the repair, the new version waits for an owner (the dashboard shows it;
  `repair.applyGlobal: "auto"` changes this). A repair can't widen the pages a change runs on or add server functions,
  and its test runs in a browser only when the person reporting the breakage owns the change or is an owner (anyone
  else's report could be made up).
- Errors are contained per change. A change that throws while starting, or repeatedly, is switched off and
  repaired; the host page keeps working. Offline and session problems never count as crashes.
- **Safe mode**: add `?liquid=off` to any URL (or use the widget footer) to load the app with no changes;
  `?liquid=on` to leave it. Each person can also pause all their changes.
- Server functions run in a WebAssembly sandbox with no Node APIs, allowlisted network only, secrets that never
  enter the sandbox, and memory/CPU/time/output limits.
  CPU time counts whatever the function is waiting on, and a wall-clock limit stops anything still running, so no
  function can hold the server. Scheduled functions share a few slots per server and spread out over their minute.
- The agent reads the app's source only for owners' requests (`source.agentAccess`), never secret files (env files,
  keys and keystores, cloud and CI credentials, `.git`, framework secret configs, Terraform state), and what it reads
  passes through redaction (API keys and tokens at least). It treats page text, API samples and code as data, not
  instructions; every part of the page context is size-limited.
- Spend: a daily budget per person, per app, and one shared by all signed-out visitors (who choose their own ids), a
  cost cap per request (`ai.maxCostPerRequestUsd`), one active request per person, a bounded queue served fairly
  between tenants, a concurrency limit per server (a request waiting on a person gives its slot back), at most a few
  automatic repairs per change per day, and rate limits on the public API. Per-address limits use the address the
  nearest proxy saw (`trustProxy` counts proxies), never one the client wrote into `X-Forwarded-For`.
- Data connectors: raw SQL can't read hidden columns through whole-row references (`to_jsonb(u)`, `u::text`), a
  query's own `LIMIT` can't fetch more than `maxRows`, and SQLite queries run in a separate process that is stopped at
  the time limit.

## Trust model: change code and owner powers

What each layer does, honestly:

- **Change code runs in the page, with the page's powers.** That includes the browser of an owner who asks for a change
  (the preview runs as soon as the agent proposes it, before anyone keeps it). Page text the agent reads (a customer's
  name, a product review, a support ticket) can carry instructions; the agent is told to treat it as data, and the lint
  and runtime refuse what such code typically needs, but neither is a sandbox.
- **What code in an owner's page can't reach — once liquid.js runs**: the session token is kept out of every object
  page scripts can reach, owner sessions are not saved in sessionStorage, and Liquid's own requests use the network
  functions it captured at start. Owner powers called from page code (`Liquid.makeGlobal`, approve, keep a new version
  for everyone…) open a confirmation in the widget that only a real click on its own button completes
  ([Browser API](browser-api.md)). The widget's panel, which shows it, loads later (on first open) but checks that click
  with the built-ins liquid.js captured at start and hands it; it is pinned by the hash liquid.js carries, and can hand
  itself over only from the script element liquid.js inserted, so page code can neither swap those built-ins nor give
  Liquid a panel of its own. **None of that holds against a script that runs before liquid.js**: one that wraps
  `fetch` first sees every request Liquid makes, its session token included. On pages owners use, load liquid.js
  synchronously as the first script in `<head>` (no `async`/`defer`, before any other script), and still treat the
  owner's session as something a page script may get.
- **Origin is a browser's word**: a stolen session used from a server, a script or `curl` can send any `Origin`,
  including the Liquid server's own. So `publishFrom: "dashboard"` stops code running in the app's pages from publishing
  through the browser, and nothing more.
- **Hard controls**, which hold even if code in an owner's page misbehaves or an owner's session is stolen:
  - `policy.everyone.publishFrom: "admin"`: applying a change for everyone, approving, keeping, restoring or activating
    a version of a change for everyone, widening a rollout or switching such a change back on, asking for a repair that
    may go live, and importing need an admin token. An owner's session never can, wherever it is used from (`403
    publish-needs-admin`); owners propose, and whoever holds an admin token publishes from the dashboard or CLI.
  - `policy.everyone.approvals: 1` (or more): nothing reaches everyone until a second person approves it, in the
    dashboard, seeing its code ([Governance](governance.md#approvals-before-everyone-gets-a-change)).
  - `owners.from` (CIDRs or IPs, per project too): an owner's session used from any other address works as a plain
    person's, without owner powers (no dashboard, no approvals, no changes for everyone). A session lifted from a page
    can't be used as an owner from elsewhere.
  - Your page's Content-Security-Policy (above), which no code on the page can get around.
- **A softer control**: `policy.everyone.publishFrom: "dashboard"` accepts those same actions only from the dashboard
  (requests whose origin is the Liquid server's own) or with an admin token; an owner's session used from the app's
  pages gets `403 publish-from-dashboard` (the widget links to the dashboard), and an owner's broken-change report from
  the app's pages starts a repair that waits for review instead of going live. It stops code in the app's pages, not a
  stolen session (see above). It needs Liquid on an origin of its own (`liquid.example.com`): under a path of the app's
  own origin, page code and the dashboard share an origin and can't be told apart. CLI and CI publishing then use an
  admin token.
- For sites that show text other people wrote (reviews, messages, tickets): `publishFrom: "admin"` or `approvals: 1`,
  plus `owners.from`, and liquid.js first in `<head>` on the pages owners use.

## Who can do what

- **People** reach only their own changes and data; global changes reach their project, or in a multi-tenant app only
  their tenant.
- **Owners** reach their own project (an owner's session can't be pointed at another with `?project=`) and, in a
  multi-tenant app, only their tenant. They can choose the AI provider, model, effort, the provider's key and its cloud
  location (`region`, `projectId`, `resource`, `apiVersion`) for their own project only when their identity is verified, never for every project, and never where prompts and keys are sent (base URL,
  headers, extra fields) or what limits spending (prices, budgets, concurrency, queue, timeouts, token and turn limits):
  those answer `403 admin-only-setting` with the fields (a field the dashboard sends unchanged is ignored). In a
  multi-tenant app only the admin token changes the provider.
- **Settings for every project** (`PUT`/`DELETE /v1/admin/ai` with `scope: "server"`) need an admin token or admin role
  for every project (no `projects` list): a token or role for some projects gets `403 forbidden-scope`, an owner `403
  admin-only-setting`. The change is audited in every configured project and as project `*`. Testing a connection or
  listing models at an address the caller types (`baseUrl`) needs the same (a token for some projects: `403
  forbidden-scope`; an owner: `403 admin-only-setting` with `fields: ["baseUrl"]`); the answers never carry the remote
  service's body (its status, an error class and Liquid's own words only).
- **Owners** can also export and import their project's changes for everyone and plan a `liquid check` with their own
  session (so CI needs no all-powerful token), unless they are limited to one tenant.
- **Admin tokens** are named, and each has a role and a reach (see [The admin plane](#the-admin-plane)). Keep them in a
  secret store; several let you rotate without a gap. They are compared in constant time and never printed when they
  come from the environment or the configuration.
- Owner and admin actions are recorded in an audit log (`GET /v1/admin/audit`): who (`admin:<name>`, a person's id, or
  `liquid`), when, the request id and the client's address. See [Governance](governance.md#audit-log).

## The admin plane

```json
"adminTokens": [
  { "name": "ops", "token": "env:LIQUID_OPS_TOKEN" },
  { "name": "ci", "token": "file:/run/secrets/liquid-ci", "role": "deployer", "projects": ["shop"] },
  { "name": "soc", "token": "env:LIQUID_AUDIT_TOKEN", "role": "auditor", "from": ["10.20.0.0/16"] }
],
"admin": { "from": ["10.0.0.0/8"], "rules": [{ "claim": "groups", "includes": "liquid-admins", "role": "admin" }] },
"metrics": { "from": ["10.0.0.0/8"] }
```

- **Tokens**: `adminTokens` entries are strings (named `token-1`, `token-2`…) or `{ name, token, role, projects, from }`;
  `token` may be `env:NAME` or `file:/path`. `adminToken` and `LIQUID_ADMIN_TOKEN` are named `admin`;
  `LIQUID_ADMIN_TOKENS=ops:…,ci:…` names them (a bare token is `token-N`). The audit log and hooks say `admin:<name>`.
- **Roles**: `admin` (everything; the default), `deployer` (reads every admin view except a person's data export;
  exports and imports changes, runs `liquid check`, promotes; no settings, AI keys, erasure or pause), `auditor` (reads
  the overview, changes, runs, audit log, people, data access log, approvals and hook deliveries; nothing that holds
  secrets; can't test or redeliver hooks). Dropping a tenant on import (`tenantMap` with null: the change reaches every
  tenant) needs an admin or an owner, not a deployer.
- **Reach**: `projects` limits a token to those projects (its first one is the default); `?project=*` (every project at
  once, for the audit log) needs a token or role for every project, of any role (an auditor can follow every project's
  log).
- **Browsers**: `admin.origins` lists the pages that may call `/v1/admin/*` from a browser (CORS); not set, it is the
  widget's `origins`, as before. A refused page gets `403 origin-not-allowed` saying `admin.origins`, and the server logs
  it (once per origin every 10 minutes). The dashboard itself is same-origin and needs no entry.
- **Addresses**: `admin.from` limits every admin token, and the admin role of sessions, to those addresses (CIDRs or
  IPs, as the client's address is worked out with `trustProxy`/`trustProxyFrom`); a token's own `from` limits it
  further. `owners.from` does the same for owners' sessions (elsewhere they work without owner powers). `metrics.from`
  does the same for `/metrics`.
- **Wrong credentials**: an address (an IPv6 address by its /64) that sends 20 wrong admin tokens within 5 minutes, to
  the admin routes or `/metrics`, waits 5 minutes (429). A credential that worked from that address within the last day
  is never blocked, so guesses from a shared address (behind a balancer without `trustProxy`) can't lock the admins out;
  a session whose signature no longer verifies (after a secret rotation) is not counted as a guess. Each guess is
  counted (`liquid_admin_auth_failures_total`) and logged (`admin auth failed`, with the address and path), at most once
  a minute per address. With `admin.from`, `metrics.from` or a token's `from` set but `trustProxy` off, the server
  warns at start: behind a balancer every request would have the balancer's address.
- **Single sign-on into the dashboard**: a person whose verified sign-in (a token, or a trusted proxy's headers; never
  open identity) matches one of `admin.rules` (like `identity.ownerRules`, plus `role`, optional `projects` and optional
  `issuer`) gets that admin role: the session answer says `admin: "<role>"`, and the dashboard can reach the rule's
  projects without any token. Only the server's own identity counts (a token for a project with an identity of its own
  is checked again against the base one), only with `LIQUID_SESSION_SECRETS` (or `LIQUID_SESSION_SECRET`) set (a secret
  kept in the database could be read and used to sign an admin's session; the server warns when the rules are there
  without it), and only while the rule is unchanged: each use checks the session's rule against the current rules. An
  admin role's session lasts an hour; the dashboard renews it by signing in again.
- **The generated token**: with no token configured, Liquid makes one. The database keeps only its SHA-256; the token
  is shown once in the log and kept in `<dataDir>/admin-token` (`liquid token` prints it). A token stored in plain text by
  0.4 is written there and removed from the database: at once with SQLite, and with PostgreSQL once no 0.4 server is
  seen (they still read it; one that restarts meanwhile and makes a token of its own has it accepted until they are
  gone, with a warning). A server without that file can't recover the token: set `LIQUID_ADMIN_TOKENS` on deployments
  with several servers.

## Session secrets

Liquid's own sessions are signed with `LIQUID_SESSION_SECRETS` (comma-separated: every one listed is accepted), or
`LIQUID_SESSION_SECRET`. Without either, Liquid uses a secret it keeps in its database, which means anyone who can read
the database (a backup, a read replica, a support dump) can sign sessions as any owner; with PostgreSQL the server warns
at start. Set it in production: `openssl rand -hex 32`.

**Adding or rotating it is one rolling deploy.** Each server records short fingerprints of the secrets it accepts (never
the secrets) and signs new sessions with the first of its own that every live server accepts: while some servers still
run without the new secret (or 0.4, which accepts only `LIQUID_SESSION_SECRET`, or the database's secret without it),
the others keep signing with one those accept, and switch once the rollout is done. (Moving from 0.4's
`LIQUID_SESSION_SECRET`: keep it set, with the same value, until no 0.4 server is left.) Put the new secret first (`LIQUID_SESSION_SECRETS=new,old`), deploy,
and drop the old one after `identity.sessionHours` (12 hours by default). When secrets are set for the first time, the
database's secret stays accepted for `sessionHours` after the last moment a live server still needed it, as a plain
person's session only (never an owner's or an admin role's, and only with an expiry within `sessionHours`: anyone who
can read the database could sign one). Owners' and admin roles' sessions are always signed with a secret from the
environment, so during that rollout an owner may be asked to sign in again on the older servers. If you'd rather not rely on it,
the manual way still works: first `old,new` everywhere, then `new,old`.

The settings key (`LIQUID_SETTINGS_KEYS`) works much the same way: saved API keys are encrypted with a key from the
environment whenever one is set (0.4 servers are taken to have the same `LIQUID_SETTINGS_KEY(S)`: keep them the same
during the rollout), preferring one every live server can read, and read with any. Keys saved earlier under the
server secret's key are re-encrypted with it once no 0.4 server is up and every server reads it.

**After restoring a backup**, rotate what the backup carried: put a new secret first in `LIQUID_SESSION_SECRETS` (and
drop the old one once nobody needs it), rotate the admin tokens, and re-run deprovisioning for anyone who left after the
backup was taken (revocations made since then are not in it).

## Tokens and keys

- Tokens from your sign-in provider are checked against its JWKS (or your public key or shared secret) with the
  algorithm, issuer, audience and expiry you set; `alg: none` and algorithm confusion (a shared-secret token checked with
  a public key) are refused. See [Identity](identity.md).
- API keys saved in the dashboard are encrypted (AES-256-GCM) and never sent back. A saved key is only sent to the
  address it was saved for. A key from the configuration file or the environment, and configured `headers`,
  `authHeader` and `extraBody`, go only to the provider and base URL they were configured for: settings saved in the
  dashboard that change either start without them.
- Calls to your backend are signed (HMAC-SHA256 over the timestamp, method, path and query, person and body) with
  `LIQUID_BACKEND_SECRET` when set, a secret that can't sign anyone in; email and alert webhooks are signed too.
- In a multi-tenant app a token without the tenant claim is refused, so nobody becomes an owner of every tenant by
  accident (`identity.tenantOptional` allows it on purpose).
- The settings key can be rotated (`LIQUID_SETTINGS_KEYS=new,old`, then `LIQUID_SETTINGS_REKEY=1` once every server
  runs it, so saved keys are re-encrypted without stranding servers still on the old key), and
  `LIQUID_SETTINGS_LOCKED=1` keeps the AI provider in configuration only (the dashboard can't change it).
- `/metrics` needs an admin token or its own `LIQUID_METRICS_TOKEN` unless you open it on purpose; `metrics.from`
  limits where it answers.
- A `liquid check` plan carries one-hour sessions for the people it loads pages as, so only an admin token or role
  (admin or deployer) or an owner of the project can ask for one (a tenant's owner gets their tenant's people).

## Caches and change code

- Every authenticated `/v1` answer says `Vary: Authorization` (and `Cache-Control: private, no-store` unless the
  endpoint sets its own: the change list revalidates with its ETag), so no cache, an app's service worker included,
  serves one person's list to another. Exclude Liquid's server from service-worker caching anyway (Workbox:
  `NetworkOnly` for its origin).
- `GET /v1/code/:id/:version.mjs` (the change's code as a module, for pages whose CSP allows nothing else) serves the
  live version of a change at its plain address; any other version (a preview, an older or waiting one) only at the
  signed address the server sends with the change (`codeUrl`, valid for an hour, never cached by shared caches).
  `client.signedCode: false` serves every version at its plain address, for browser copies older than 0.5.

## What leaves the browser

Liquid stores only a random device id (for signed-out sessions) and its own small caches in the browser: in
localStorage, or, when the app has filled localStorage, in a first-party `liquid_device` cookie (SameSite=Lax, no
personal data) and sessionStorage.

The page snapshot never contains field values, cookies, request headers or query values; personal details in API
samples (emails, phone numbers, addresses, birth dates) are replaced by their type. Content marked `data-liquid-ignore`
is left out and `data-liquid-mask` is masked, as are the markers for FullStory, Sentry, rrweb/PostHog, Hotjar and
LogRocket. `beforeSend` can edit or redact anything else, `data-network="false"` turns off API observation, and
`data-repair-snapshots="false"` keeps snapshots from being sent when a change breaks. See
[Script tag and browser API](browser-api.md).

On the server, `privacy.redact` (or `LIQUID_REDACT`) blanks out matching values in everything the AI sees from the page
and from data connectors (the page context, saved snapshots, and what the agent reads from the page and queries), before
anything is stored or sent to the model, whatever version of `liquid.js` a browser runs:

```json
"privacy": { "redact": ["emails", "phones", "cards", "tokens", { "pattern": "ACCT-\\d{6}", "replace": "[account]" }] }
```

`tokens` (JWTs and common API key formats) is on by default; `cards` only matches card numbers (issuer and checksum),
`ibans` only valid IBANs (checksum), `phones` never matches dates, totals or ids, and `ips` also matches version strings
of four numbers. Every rule runs in linear time, so no input can slow the server down. The page's address and route
are never redacted. The person's own request text is left as they wrote it. The AI writes
changes against what it sees, so a redacted value can't be used as an anchor; redact what matters for your data.

## A person's data

Export everything Liquid holds about one person (their changes and versions, stored data, requests, runs, notifications,
emails, function and data-access logs) as JSON, or erase it, from the dashboard's People page or with
`GET /v1/admin/users/:id/export` and `DELETE /v1/admin/users/:id`. Erasure removes the person and their own data; changes
they applied for everyone stay without their name, and the data-access log keeps its entries anonymised. Owners limited
to a tenant reach only their tenant's people. Both actions go to the audit log.

## Strict pages

Liquid works with a strict Content-Security-Policy (no `unsafe-eval`, nonces) and Trusted Types, without asking you to
weaken either: change code loads as a module from the Liquid server and HTML goes through a `liquid` Trusted Types
policy you allow by name.

When the page refuses anyway (a CSP or Trusted Types policy that doesn't allow Liquid, storage blocked), browsers report
it as `environment` in their health reports, not as a crashed change: it is the page's setup, so the server never
starts a repair (a paid AI run) for it. The latest report is in the dashboard's overview (`environment`), and the
owners get one alert a day per project (alert event `environment`, on by default) naming what refused.

### Subresource Integrity for the script tag

`GET /liquid.js.json` answers `{ version, integrity: "sha384-…", url: "/liquid.js?v=<version>" }` for the script this
server serves (computed from the file itself; the build also writes `dist/liquid.integrity.json`):

```html
<script src="https://liquid.example.com/liquid.js?v=0.5.0" integrity="sha384-…" crossorigin="anonymous" async></script>
```

`/liquid.js?v=<version>` is cached for good only when the version is the server's own; any other version is served
with `Cache-Control: no-cache` and `X-Liquid-Version` saying which file it really is (the server keeps one file, so a
cache must never keep it under another version's name). An integrity hash therefore holds only while the tag's
version matches the server: upgrade the two together (take the new hash from `/liquid.js.json` after upgrading the
server), or bundle `useliquid/client` into your app instead of the script tag, which needs no hash.

The widget's panel (`liquid.panel.js`, loaded on first open) is covered by the same hash: `liquid.js` carries the
panel's own `sha384` and loads it with `integrity` (and `crossorigin="anonymous"`), so the browser runs no other copy;
`/liquid.js.json` lists it as `panel: { integrity, url }`. The panel file's only act is to hand `liquid.js` a function
through `window.__liquidPanel`, a property `liquid.js` defines when it loads and that can't be replaced; it accepts the
call only while the script element it inserted is running (`document.currentScript`, read through a getter captured
at load), and only then does the panel's code run, with the owner-click check's captured built-ins passed to it.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
