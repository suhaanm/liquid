# HTTP API

A Liquid server has two HTTP APIs:

- **The browser API** (`/v1/…`): what `liquid.js` uses, and what a custom UI or a backend can use on a person's behalf.
- **The admin API** (`/v1/admin/…`): what the dashboard, the CLI, CI jobs and audit tools use.

This page covers the rules every route follows (sign-in, errors, paging, events), the hook payloads, and then every
route. [`openapi.json`](openapi.json) has the same routes as an OpenAPI 3.1 description, for code generators and API
tools. Both are generated from one table (`scripts/api-docs.mjs`), and a test checks that every route the server has is
in it.

## Stability

Within a major version, the routes, fields, error codes and hook events documented here keep their names and meaning.
New routes, new response fields, new error codes and new hook events may appear in any release, so ignore fields and
events you don't know. Before 1.0, a minor release (0.4 → 0.5) may change documented behaviour; every such change is
listed in [Upgrading](upgrading.md) with what to do. Undocumented routes and fields (the dashboard uses a few) may change
at any time.

## Basics

- **Base URL**: the server's address plus its `basePath`, e.g. `https://app.example.com/liquid` (then
  `https://app.example.com/liquid/v1/changes`). A trailing slash on a path is accepted, and `HEAD` works on every `GET`.
- **JSON** in and out (`Content-Type: application/json`). A request body is limited to 4 MB unless the route says
  otherwise; an empty body counts as `{}`.
- **Times** are epoch milliseconds everywhere (exports also carry an `…Iso` string).
- **Every response** has `X-Request-Id` (yours when you send a valid `X-Request-Id` or `X-Correlation-Id`, else a new
  one: quote it in bug reports; the server logs it) and `X-Liquid-Server` (the server's version).
- **Browsers** may call the API only from allowed origins: the browser API from `origins` (and a project's own
  `origins` for `POST /v1/session`), the admin API from `admin.origins` (default: the same as `origins`). A refused
  origin gets `403 origin-not-allowed`. Requests without an `Origin` header (servers, scripts) are not limited by origin.
- **`X-Liquid-Client: <version>`** tells the server which `liquid.js` is asking. With `client.minVersion` set, a browser
  API request from an older client, or one with an `Origin` or `Authorization` header but no `X-Liquid-Client`, gets
  `426 { error, code: "client-outdated", minClient }`. Backends calling the browser API on a person's behalf should send
  it (`X-Liquid-Client: 0.5.0`).

## Signing in

**The browser API** takes a person's session: `POST /v1/session` with your sign-in (a user token from your identity
provider, or `{ user: { id } }` with open identity; see [Identity](identity.md)) returns `{ session, expiresIn, … }`.
Send it as `Authorization: Bearer <session>`. Sessions last `identity.sessionHours` (12 h); sign in again when one
expires (`401 unauthorized`).

**The admin API** takes `Authorization: Bearer <credential>`, where the credential is:

- an **admin token** (`LIQUID_ADMIN_TOKEN(S)`, `adminTokens`; see [Configuration](configuration.md#admin-access)), with a
  role: `admin` (everything), `deployer` (every read but a person's export, plus project export and import, `check`
  and promote), `auditor` (reads only: projects, overview, status, changes, runs, audit, people, data log, approvals,
  hook deliveries, jobs). A token may be limited to some projects and client addresses;
- or a **session** of an owner of the project (owner sessions see their own project; an owner limited to one tenant sees
  that tenant's people and changes), or of someone `admin.rules` gives a role.

`?project=<id>` picks the project (default: the token's first project, or the server's). A few routes accept
`?project=*` (every project; pause, resume and the audit log) from a credential that reaches every project. A role that
may not do something gets `403 forbidden` ("The deployer role can't do this"). From outside `admin.from`, admin tokens
are refused (`403`). Twenty failed admin sign-ins from one address in five minutes lock that address out for five
minutes (`429 rate-limited` with `Retry-After`).

## Errors

Every error is JSON with a message and a code:

```json
{ "error": "This change already applies to everyone", "code": "bad-request" }
```

Branch on `code`, never on the message (messages may be reworded). Generic codes by status: `bad-request` 400,
`unauthorized` 401, `forbidden` 403, `not-found` 404 (also an unknown path), `method-not-allowed` 405, `conflict` 409,
`too-large` 413, `client-outdated` 426, `rate-limited` 429, `server-error` 500, `bad-gateway` 502, `unavailable` 503,
`timeout` 504. Specific codes, listed with each route and explained in [Errors](errors.md): `origin-not-allowed`,
`paused`, `policy-ask`, `ai-not-set-up`, `run-active` (with `runId`), `bad-request-id`, `stale-write` (with `current`),
`approval-decided`, `approval-changed`, `approval-applying`, `apply-failed`, `proposal-mismatch`, `cursor-ahead`, the spend limits
`budget-person`, `budget-owner`, `budget-guests`, `budget-tenant`, `budget-app`, `budget-server` (with `messageKey` and
`messageVars.limitUsd`), `context-too-large`, `too-many-guest-runs`, `overloaded`, `ai-unavailable`,
`publish-from-dashboard` (with `url`), `publish-needs-admin`, `forbidden-scope` and `admin-only-setting` (with
`fields`). Every route that reads or writes Liquid's database may answer `503` with `database-unavailable`,
`database-read-only` or `database-full` (and `Retry-After: 5`) while the database has trouble; `/ready` stays 200 then
and lists it under `degraded`. Server errors (5xx) also carry `requestId`. Every `429` has `Retry-After` (seconds); so
do the `503`s that are worth retrying.

## Paging

Admin lists return at most `?limit=` items (1–1000; each list has its own default) and `nextAfter`: pass it back as
`?after=` for the next page, until it is `null`. Lists are newest first:

```bash
curl -H "Authorization: Bearer $LIQUID_ADMIN_TOKEN" "$LIQUID_URL/v1/admin/users?project=shop&limit=1000"
curl -H "Authorization: Bearer $LIQUID_ADMIN_TOKEN" "$LIQUID_URL/v1/admin/users?project=shop&limit=1000&after=$NEXT"
```

The audit log pages back with `?before=` / `nextBefore`, and **follows** the log forward (for a SIEM) with
`?after=start` and then each answer's `nextAfter`: entries come oldest first, none is skipped, and the cursor survives
the log being pruned.

## Event streams

`GET /v1/stream` (a person's live updates) and `GET /v1/runs/{id}/events` (a request's progress) are server-sent
events. Each starts with a 2 KB comment (so proxies pass it on at once) and sends `ping` every 15 seconds; reconnect
with `Last-Event-ID` (or `?after=`) to resume a run's events. On networks that hold streams back,
`GET /v1/runs/{id}/poll?after=` returns the same events.

- `/v1/stream`: `changes` (a change was added, updated or deleted, or the project was paused: re-read
  `GET /v1/changes?after=<stamp>&change=<id>`), `notification`, `store` (`{ changeId, key, value }`), `verify` (the
  server asks this browser to test a repair), `reconnect` (the server is stopping: reconnect after `spreadMs`).
- `/v1/runs/{id}/events`: `status`, `step`, `proposal`, `question`, `reply-ack`, `answer`, `cannot`, `done`
  (`{ change, summary, verified }`), `error` (`{ message, code? }`), `cancelled`, then `end`.

## Hooks

Hooks (`hooks` in the config; [Configuration](configuration.md#governance-alerts-and-hooks)) send each lifecycle event
as a `POST` with a JSON body to your receiver:

```json
{
  "id": "evt_5f1c…", "seq": 42, "event": "change.global", "at": 1765400000000,
  "project": "shop", "tenant": null, "actor": "admin:ops",
  "change": { "id": "chg_…", "title": "Bigger totals", "scope": "global", "version": 3 },
  "data": { "sourceChange": "chg_…", "tenant": null, "audience": null },
  "text": "Shop · shop: admin:ops applied “Bigger totals” for everyone"
}
```

- `id` names the event: it is the same on every retry and redelivery, so de-duplicate by it. `seq` counts the
  project's events (1, 2, 3…, across servers): a gap means an event this hook doesn't subscribe to, or one that was
  dropped.
- `actor` is `admin:<token name>`, a person's id, `liquid` (the server itself) or `null`. `change` is `null` for events
  about no change. `text` is a sentence for chat tools.
- Headers: `X-Liquid-Event`, `X-Liquid-Delivery` (the delivery's id: the same on every retry and redelivery of it), `User-Agent:
  Liquid-Hooks`, and with a `secret`: `X-Liquid-Timestamp` (ms) and `X-Liquid-Signature`, the hex HMAC-SHA256 of
  `<timestamp>.<raw body>` with the secret. Verify it on the raw body and refuse old timestamps (5 minutes).
- Any 2xx answer is a delivery; anything else (a redirect too) is retried after 10 s, 1 min, 5 min, 30 min, 2 h, 6 h and
  12 h, then marked `failed`. Each receiver gets each project's events strictly in order: a failing delivery holds that
  receiver's later ones for that project back until it succeeds or is given up on; other receivers don't wait. `POST /v1/admin/hooks/test` sends a
  `ping`; `POST /v1/admin/hooks/redeliver` sends failed or dropped deliveries again; `GET /v1/admin/hooks` lists them.

`data` for each event:

| Event | When | `data` |
|---|---|---|
| `change.kept` | someone kept a change | `{ pending }` for a change for everyone, `{}` for a personal one |
| `change.suggested` | someone suggested their change for everyone | `{ changeId, userId, requestId, text }` |
| `change.global` | a change was applied for everyone | `{ sourceChange, tenant, audience, approvedBy? }` (`change` is the new copy) |
| `change.updated` | switched on/off, renamed, status set, or a new version made live | the fields that changed among `{ enabled, title, status }`, or `{ version, approvedBy? }` |
| `change.deleted` | a change was deleted | `{}` |
| `change.broken` | a change stopped fitting the app | `{ status: "broken" \| "needs-attention", details }` |
| `change.repaired` | a repair went live | `{ version }` |
| `repair.held` | a repair of a change for everyone waits for an owner | `{ version, reason }` |
| `change.approval_requested` | a change for everyone waits for approval | `{ version, kind, approvalsNeeded, tenant, audience }` |
| `change.approved` | an owner approved | `{ version, kind, approvals, approvalsNeeded, applied, requestedBy }` |
| `change.rejected` | an owner rejected | `{ version, kind, requestedBy, reason }` |
| `change.rollout` | who a change for everyone reaches changed | `{ from, to, approvedBy? }` (audiences) |
| `request.created` | someone sent a request to the developers | `{ requestId, userId, runId, url, text }` |
| `person.deprovisioned` | a person was signed out everywhere | `{ person, tenant }` |
| `person.erased` | a person's data was erased | `{ person, pseudonym, changes }` (`person` is replaced by "erased" once delivered) |
| `project.paused` | Liquid was paused | `{ project, scope, reason }` |
| `project.resumed` | Liquid was resumed | `{ project }` |
| `audit` | every audit entry (opt-in: list `audit`, `audit.*` or `audit.<action>`) | the [audit entry](#admin-audit-and-hooks) `{ id, at, action, target, by, tenant, requestId, ip, detail, project }` |
| `ping` | `POST /v1/admin/hooks/test` | `{}` (and `seq` is `null`: a ping is outside the queue) |

A hook without `events` gets every event but `audit`.

## Routes

Who may call each route, what it takes and what it returns. Fields in `{ … }` are the top-level keys; the
[OpenAPI file](openapi.json) has every field's type.

<!-- routes: generated by scripts/api-docs.mjs from its table; edit the table, then run it with --write -->

### Health and assets

- **GET /health**: The process answers. Who: no sign-in. Returns 200 `{ ok, version }`. Public: any origin.

- **GET /ready**: Ready for traffic: started (the database answered once) and not shutting down. Who: no sign-in. Returns 200 `{ ok, ready, degraded: ["database unavailable" | "database is read-only" | "disk full"] }`. Errors: 503 `{ ok: false, ready: false, reason }` (no `code`), reason `starting` or `shutting down`; with `LIQUID_READY_STRICT=1` also on database trouble (reason `database unavailable`, `database is read-only`, `disk full`). For load balancers and Kubernetes readiness probes. `Cache-Control: no-store`.

- **GET /metrics**: Prometheus metrics. Who: none with `metrics.public`; otherwise an admin token or `LIQUID_METRICS_TOKEN` as a Bearer token, from an address in `metrics.from` when set. Returns 200 Prometheus text format. Errors: 401 `unauthorized`; 403 `forbidden` (address); 429 `rate-limited` (failed sign-ins). Also on its own port with `metrics.port`.

- **GET /liquid.js**: The script tag's file (also liquid.min.js, liquid.mjs and their .map files). Who: no sign-in. Query: `v` (a version: when it is this server's, the file is cached for a year (immutable); any other value revalidates). Returns 200 JavaScript. Errors: 404 not built (plain text). Any origin (`Access-Control-Allow-Origin: *`); `X-Liquid-Version` says which version it is.

- **GET /liquid.js.json**: The Subresource Integrity hash of this server's liquid.js. Who: no sign-in. Returns 200 `{ version, integrity, url }`. Errors: 404 `not-found`: not built. For `<script src="…/liquid.js?v=<version>" integrity="sha384-…" crossorigin="anonymous">`: see [Deploying](deploying.md#subresource-integrity-sri).

- **GET /fonts/{name}**: The widget's fonts (geist.woff2, geist-mono.woff2). Who: no sign-in. Returns 200 font/woff2. Errors: 404 unknown font (plain text).

- **GET /dashboard**: The owner dashboard (a single-page app; `/` redirects here). Who: no sign-in. Returns 200 HTML. The page signs in itself (admin token or owner sign-in).

- **GET /v1/code/{id}/{version}.mjs**: A change version's code as an ES module (pages whose Content-Security-Policy allows the Liquid server as a script source). Who: no sign-in. Query: `k` (a signature (from the change's `codeUrl`, valid for an hour): needed for a version that is not live, unless `client.signedCode` is false). Returns 200 JavaScript module. Errors: 404 `not-found`: no such version, or a version that is not live without a valid `k`. Immutable; any origin. Use the `codeUrl` the server gives with each change.

### Session

- **POST /v1/session**: Sign a person in: exchange your sign-in (a user token, or a user in open mode) for a Liquid session. Who: no sign-in. Body: `project`: default: the server's project; `token`: your sign-in provider's user token (signed identity); `user`: open identity, or a guest ({ anonymous: true, id }) when identity.anonymous is on; `timezone`; `url`: the page (policy.ask.routes). Returns 200 `{ session, expiresIn, user: { id, name, email }, owner, admin, tenant, paused, features: { serverFunctions, promote, repair, dashboard, ask, askRoutes: [string], approvals }, brand, snapshotChars }`. Errors: 400 `bad-request`: `user.id is required` (open identity), no token verifier configured; 401 `unauthorized`: token rejected, signed identity without a token; 403 `origin-not-allowed`: the page's origin is in no `origins`; `forbidden`: another project allows it, this one doesn't; 404 `not-found`: unknown project (`allowAnyProject` off); 429 `rate-limited`: sign-ins per address or per person. Identity modes are described in [Identity](identity.md). Server-side callers send no `Origin`.

### Changes

- **GET /v1/changes**: The changes this person sees on this project: their own and those for everyone that reach them. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Query: `after` (a push's stamp: re-read a cached list older than it); `change` (the change a push was about); `since` (the `stamp` of a list you have: only what changed since (delta form)). Returns 200 `{ changes: [Change], paused, stamp, ids: [string], delta }`. ETag / If-None-Match (304). While paused `all` the list is empty. With `since`: `changes` holds the entries updated since (and those updated within 5 s before it, the pushed `change`, and anything updated at or after `after`), `ids` the whole list; keep your entries that are in `ids`, take the new ones, drop the rest; an id you have no entry for means fetching without `since`. A `since` from before the person hid or showed a change gets the whole list (no `delta`).

- **PATCH /v1/changes/{id}**: Hide, switch off or rename a change. Who: a session; `hidden` only needs to see the change, anything else needs to own it (an owner for a change for everyone). Body: `hidden`; `enabled`; `title`: 1-80 characters. Returns 200 `{ ok } or { ok, unchanged }`. Errors: 400 `bad-request`: not an object, an unknown field, a wrong type; 403 `forbidden`: a change for everyone, not an owner; `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token (switching a change for everyone back on); 404 `not-found`; 429 `rate-limited`. Nothing changed: `{ ok: true, unchanged: true }`, no audit entry or hook. A change for everyone: audit `change.update`, hook `change.updated`.

- **DELETE /v1/changes/{id}**: Delete a change. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ ok }`. Errors: 403 `forbidden`; 404 `not-found`. Hook `change.deleted`.

- **GET /v1/changes/{id}/versions**: A change's versions, newest first. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ versions: [{ version, reason, verified, summary, createdAt }] }`. Errors: 404 `not-found`.

- **POST /v1/changes/{id}/restore**: Go back to an earlier version. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `version` (required). Returns 200 `{ ok } or { ok, pending, approvalsNeeded, approvalId, warnings: [string] }`. Errors: 403 `forbidden`; `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token; 404 `not-found`: no such change or version; 409 `approval-applying`: an approved request for it is still being applied. A change for everyone goes through approvals when they are required.

- **POST /v1/changes/{id}/keep**: Keep a proposed version (the widget's Keep). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `version` (required); `runId`; `layout`: `phone`, `tablet`, `desktop`. Returns 200 `{ ok, change: Change, pending, approvalsNeeded, approvalId, warnings: [string] }`. Errors: 403 `forbidden`; `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token (a new version of a change for everyone); 404 `not-found` (also a `runId` of another person's run); 409 `approval-applying`; `proposal-mismatch`: the `runId`'s proposal is another change or version. Hook `change.kept`.

- **POST /v1/changes/{id}/discard**: Discard a proposed version (Undo). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `version`; `runId`. Returns 200 `{ ok }`. Errors: 403 `forbidden`. Idempotent; a change that is already gone is not an error.

- **POST /v1/changes/{id}/suggest**: Suggest a personal change for everyone. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `note`: up to 500 characters. Returns 200 `{ ok }`. Errors: 404 `not-found`; 429 `rate-limited`. Adds a request (status `suggested`), alert `suggestion`, hook `change.suggested`.

- **POST /v1/changes/{id}/health**: Report how a change fits the page (the browser does this by itself). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `status`: `ok`, `broken`, `crashed`; `version`; `url`; `route`; `missing`; `failedChecks`; `errors`; `environment`: problems of the page itself (Trusted Types, CSP, storage): informational; `snapshot`. Returns 200 `{ ok, stale, held, repairing, outdated, variant }`. Errors: 404 `not-found`; 413 `too-large`; 429 `rate-limited`; 503 `overloaded`: a report with a snapshot while the server is near its memory limit (Retry-After). May start a repair (a paid AI request) and hook `change.broken`.

- **POST /v1/health**: Several health reports at once. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `reports` (required): up to 50, each as /v1/changes/{id}/health with an id. Returns 200 `{ ok, results: [{…}] }`. Errors: 413 `too-large`; 429 `rate-limited`; 503 `overloaded` (reports with snapshots, near the memory limit; Retry-After).

### Runs

- **POST /v1/runs**: Ask for a change (starts an AI request). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `prompt` (required): 1-4000 characters; `requestId`: 16-64 of A-Z a-z 0-9 _ -: the same id returns the same run (retries); `changeId`: refine this change; `context`: what the page looks like (the browser fills it in). Returns 200 `{ runId, existing }`. Errors: 400 `bad-request`, `bad-request-id`; 403 `policy-ask`: this person may not ask (here); 409 `run-active` (with `runId`): one is already running; 413 `context-too-large`: the page context is over `limits.runContextKb` (512 KB); `too-large`: the body; 429 `budget-person`, `budget-owner`, `budget-guests`, `budget-tenant`, `budget-app`, `budget-server` (Retry-After), `too-many-guest-runs` (guests' queue per project or per address), `rate-limited`; 503 `ai-not-set-up`, `ai-unavailable` (the provider's breaker is open and no fallback; Retry-After), `overloaded` (memory or queued bytes; Retry-After), `paused`, `unavailable` (restarting or busy; Retry-After). Follow it with `GET /v1/runs/{id}/events` (or `/poll`).

- **GET /v1/runs**: This person's requests in progress or just finished. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ runs: [{ id, prompt, status, changeId }] }`.

- **GET /v1/runs/{id}/events**: A run's progress as server-sent events. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Query: `after` (the last event id seen (or Last-Event-ID)). Returns 200 text/event-stream: status, step, proposal, question, reply-ack, answer, cannot, done, error, cancelled, end, ping. Errors: 404 `not-found`.

- **GET /v1/runs/{id}/poll**: The same events by polling (networks that hold streams back). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Query: `after`. Returns 200 `{ events: [{ id, type, data, at }], status, done }`. Errors: 404 `not-found`.

- **POST /v1/runs/{id}/verify**: The browser's test of a proposal. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `proposalId`; `report`. Returns 200 `{ ok, duplicate }`. Errors: 404 `not-found`.

- **POST /v1/runs/{id}/reply**: Answer the agent's question. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `text` (required). Returns 200 `{ ok }`. Errors: 404 `not-found`; 409 `conflict`: not waiting for an answer.

- **POST /v1/runs/{id}/cancel**: Stop a run. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ ok }`. Errors: 404 `not-found`.

### Per-person store

- **GET /v1/store**: Several changes' stores at once. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Query: `changes` (comma-separated change ids (1-200)). Returns 200 `{ stores }`. Errors: 400 `bad-request`. Every id asked for is in `stores` (an empty store is `{ entries: {} }`); each is what `GET /v1/store/{changeId}` answers.

- **GET /v1/store/{changeId}**: What a change stored for this person. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ entries, versions }`.

- **PUT /v1/store/{changeId}/{key}**: Store a value (100 KB, 2000 keys per change). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `value`: any JSON; `baseVersion`: write only if the stored version is still this one. Returns 200 `{ ok, version }`. Errors: 409 `stale-write` (with `current`); 413 `too-large`; 429 `rate-limited`.

- **DELETE /v1/store/{changeId}/{key}**: Remove a value. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Query: `baseVersion`. Returns 200 `{ ok, version }`. Errors: 409 `stale-write`.

### Server functions and data

- **POST /v1/fn/{changeId}/{name}**: Call a change's server function. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `input`; `version`: a version other than the live one runs as a preview. Returns 200 `{ result }`. Errors: 403 `forbidden`: functions off; 404 `not-found`; 429 `rate-limited`; 500 `server-error`: the function failed; 503 `paused`, `unavailable` (busy).

- **GET /v1/data**: The data connectors this person may use. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ mode, connectors: [{ name, type, description, readOnly, sql, tables }] }`. Errors: 503 `paused`.

- **POST /v1/data/{name}**: Query a data connector (tables, describe, select, sql, insert, update, delete). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `kind`: `tables`, `describe`, `select`, `sql`, `insert`, `update`, `delete`; `table`; `columns`; `where`; `orderBy`; `limit`; `offset`; `sql`; `params`; `rows`; `patch`; `changeId`; `preview`: a dry run. Returns 200 `{ table, tables, rows: [{…}], count, truncated, dryRun }`. Errors: 400 `bad-request`; 403 `forbidden`: table not available, read only; 404 `not-found`: no such connector; 429 `rate-limited`; 503 `paused`. Every call but `tables` is in the data log.

### Notifications and requests

- **GET /v1/notifications**: This person's notifications (newest 100). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ notifications: [{ id, title, body, source, changeId, read, createdAt }] }`.

- **POST /v1/notifications/{id}/read**: Mark a notification read. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 `{ ok }`.

- **POST /v1/requests**: Send a request to the app's developers. Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Body: `text` (required): up to 4000 characters; `url`; `runId`. Returns 200 `{ ok, id }`. Errors: 400 `bad-request`: empty; 429 `rate-limited`. Alert `request`, hook `request.created`.

- **GET /v1/stream**: Live updates for this person (server-sent events). Who: a person's session (`Authorization: Bearer <session>` from `POST /v1/session`). Returns 200 text/event-stream: changes, notification, store, verify, reconnect, ping. On `changes`, re-read `GET /v1/changes?after=<stamp>&change=<id>`.

### Admin: projects and status

- **GET /v1/admin/projects**: The projects this credential reaches. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `limit` (page size, 1-1000 (default 1000)); `after` (the nextAfter of the previous page). Returns 200 `{ default, role, scoped, limited, projects: [{ id, changes, active, users }], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

- **GET /v1/admin/overview**: The dashboard's home: counts, spend, recent requests. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ project, tenant, provider, model, aiProblem, paused, budgets, users, activeUsers, changes, byStatus, global, runsToday, runsWeek, keptWeek, costWeek, repairsWeek, repairedWeek, openRequests, daily: [{ d, runs, kept }], recent: [{ id, kind, status, prompt, startedAt, costUsd, userId, userName, changeTitle }], schedules, brand, olderServers: [{ id, host, version }], environment }`.

- **GET /v1/admin/status**: Servers, storage, version. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ version, project, storage, servers: [{ id, host, pid, version, startedAt, seenAt }], thisServer, instantMessages, schedules, scheduledTotal, provider, model, paused, basePath, publicUrl, olderServers: [{ id, host, version }] }`.

- **GET /v1/admin/config**: The effective configuration, without secrets. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ project, tenant, port, publicUrl, basePath, storage, provider, aiProblem, ai, identity, functions, policy, hooks: [{…}], origins: [string], retention, data }`.

### Admin: changes

- **GET /v1/admin/changes**: Every change of the project, newest update first. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `scope`; `userId` (only this person's); `status`; `updatedSince` (epoch milliseconds); `order` (id: by id, for a complete walk (updatedAt moves while you page)); `limit` (page size, 1-1000 (default 1000)); `after` (the nextAfter of the previous page). Returns 200 `{ changes: [AdminChange], nextAfter }`. Errors: 400 `bad-request`: scope, updatedSince, or an unknown `after` cursor.

- **GET /v1/admin/changes/{id}**: One change with its versions, health, runs, function runs, schedules and promotions. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ change: AdminChange, versions: [ChangeVersion], health: [{ id, changeId, version, userId, status, details, url, at }], runs: [RunSummary], fnRuns: [{…}], schedules: [{…}], storeKeys, promotions: [{ id, branch, status, summary, diffstat, error, prUrl, createdAt }], globalCopies: [{ id, title }] }`. Errors: 404 `not-found`.

- **PATCH /v1/admin/changes/{id}**: Switch a change on or off, rename it, set its status or its rollout audience. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `enabled`; `title`: 1-80 characters; `status`: `active`, `broken`, `needs-attention`; `audience`. Returns 200 `{ ok, unchanged, audience: Audience, pending, approvalsNeeded, approvalId, warnings: [string] }`. Errors: 400 `bad-request`: unknown field, wrong type, audience on a personal change; 404 `not-found`; 409 `approval-applying`. Nothing changed: `{ ok: true, unchanged: true }`, no audit entry or hook. Otherwise audit `change.update`, hook `change.updated`; an audience change: `change.rollout`, through approvals with `approveRollouts`.

- **DELETE /v1/admin/changes/{id}**: Delete a change. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ ok }`. Errors: 404 `not-found`. Audit `change.delete`, hook `change.deleted`.

- **POST /v1/admin/changes/{id}/global**: Apply a person's change for everyone (a copy). Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `tenant`: only this tenant; `audience`. Returns 200 `{ ok, change: Change, existing, pending, approvalsNeeded, approvalId, warnings: [string] }`. Errors: 400 `bad-request`; 403 `forbidden`: another tenant; `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token; 404 `not-found`; 409 `approval-applying`. Hook `change.global` (or `change.approval_requested`).

- **POST /v1/admin/changes/{id}/activate**: Make a version the live one. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `version` (required). Returns 200 `{ ok, pending, approvalsNeeded, approvalId, warnings: [string] }`. Errors: 403 `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token; 404 `not-found`: change or version; 409 `approval-applying`. Hook `change.updated`.

- **POST /v1/admin/changes/{id}/repair**: Start a repair now. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ ok, runId, trusted }`. Errors: 400 `bad-request`: no page snapshot yet; 403 `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token (a change for everyone); 404 `not-found`.

- **POST /v1/admin/changes/{id}/promote**: Turn a change into code on a git branch. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ id, branch }`. Errors: 400 `bad-request`: not kept, no source.root; 403 `forbidden`: promote is off; 404 `not-found`.

### Admin: approvals

- **GET /v1/admin/approvals**: Changes waiting for approval. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `limit` (page size, 1-1000 (default 1000)); `after` (the nextAfter of the previous page). Returns 200 `{ approvals: [Pending + { changeId, title, scope, code, current, currentAudience: Audience }], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

- **POST /v1/admin/changes/{id}/approve**: Approve a request (applied once enough owners approved). Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data); with `policy.everyone.approvers: "owners"` only signed-in owners; never the person who asked. Query: `project` (the project (default: the token's or session's)). Body: `approvalId`; `version`. Returns 200 `{ ok, already, applied, approvals: [string], approvalsNeeded, warnings: [string] }`. Errors: 400 `bad-request`: say which request; 403 `forbidden`: your own request, beyond your tenant, owners-only; `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token; 404 `not-found`: nothing waiting; 409 `approval-decided`: already decided; `approval-changed`: the request was replaced; `apply-failed`: approved but not applied (the request waits again: approve again to retry). Idempotent. Hook `change.approved`; applying emits `change.global`, `change.updated` or `change.rollout`.

- **POST /v1/admin/changes/{id}/reject**: Reject a request. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `approvalId`; `version`; `reason`: up to 1000 characters. Returns 200 `{ ok, already }`. Errors: 400 `bad-request`; 403 `forbidden`; 404 `not-found`; 409 `approval-decided`, `approval-changed`. Idempotent. Hook `change.rejected`.

### Admin: pause

- **GET /v1/admin/pause**: Whether the project is paused. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data); `project=*` for every project (a token or role that reaches every project). Query: `project` (a project, or * for the pause on every project). Returns 200 `{ project, paused, state, fromEnvironment }`.

- **POST /v1/admin/pause**: Pause: turn changes off in every browser at once. Who: an admin token or admin sign-in with the role `admin`; not owners; `project=*` for every project (a token or role that reaches every project). Query: `project` (a project, or * for every project). Body: `scope`: everyone (default): changes for everyone; all: every change, and new requests are refused (503 paused); `reason`: up to 500 characters. Returns 200 `{ ok, project, paused, state, warnings: [string] }`. Errors: 400 `bad-request`: scope. Audit and hook `project.paused`. Never refused while older servers are up (they ignore it: `warnings`).

- **DELETE /v1/admin/pause**: Resume. Who: an admin token or admin sign-in with the role `admin`; not owners; `project=*` for every project (a token or role that reaches every project). Query: `project` (a project, or *). Returns 200 `{ ok, project, paused, note }`. Check `paused` and `note`: a pause on `*` is lifted only with `project=*`, and `LIQUID_PAUSED` only by removing it. Hook `project.resumed`.

### Admin: moving changes between installs

- **GET /v1/admin/project/export**: Export the project's changes for everyone. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner who is not limited to one tenant. Query: `project` (the project (default: the token's or session's)). Returns 200 `ExportFile`. Errors: 403 `forbidden`: a tenant-limited owner. Audit `project.export`.

- **POST /v1/admin/project/import**: Import an export (idempotent). Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner who is not limited to one tenant. Query: `project` (the project (default: the token's or session's)). Body: an ExportFile; `force`: replace changes edited here since the last import; `tenantMap`: { "<tenant in the file>": "<tenant here>" | null }; null drops the tenant (a change for every tenant: admins only). Returns 200 `{ created, updated, unchanged, pending, audience, conflicts: [{ id, title, changeId, reason }], rejected: [{ id, title, errors: [string] }] }`. Errors: 400 `bad-request`; 403 `forbidden`; `publish-from-dashboard` (with `url`): `policy.everyone.publishFrom` is `dashboard` and this came from the app's page with an owner's session; `publish-needs-admin`: `publishFrom` is `admin` and this is not an admin token; 413 `too-large` (20 MB). Updates go through approvals when required. Audit `project.import`.

### Admin: promotions

- **GET /v1/admin/promotions**: Promotions to code, newest first. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `changeId` (only this change's); `limit` (page size, 1-1000 (default 100)); `after` (the nextAfter of the previous page). Returns 200 `{ promotions: [Promotion], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

- **GET /v1/admin/promotions/{id}**: One promotion, with its patch and events. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `Promotion + { project, patch, events: [{ type, data, at }] }`. Errors: 404 `not-found`.

- **GET /v1/admin/promotions/{id}/events**: A promotion's progress (server-sent events: step, done, error, end). Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 text/event-stream. Errors: 404 `not-found`.

### Admin: requests and runs

- **GET /v1/admin/requests**: Requests to the developers and suggestions. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `status`; `userId` (only this person's); `limit` (page size, 1-1000 (default 300)); `after` (the nextAfter of the previous page). Returns 200 `{ requests: [Request], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

- **PATCH /v1/admin/requests/{id}**: Set a request's status. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `status` (required): `open`, `planned`, `done`, `declined`, `suggested`. Returns 200 `{ ok }`. Errors: 400 `bad-request`: status.

- **GET /v1/admin/runs**: AI requests: generations, repairs, insights. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `userId` (only this person's); `kind`; `status`; `changeId`; `limit` (page size, 1-1000 (default 200)); `after` (the nextAfter of the previous page). Returns 200 `{ runs: [RunSummary], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

- **GET /v1/admin/runs/{id}**: One run with its events, tokens and cost. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `RunSummary + { project, provider, inputTokens, outputTokens, requestId, instanceId, events: [{…}] }`. Errors: 404 `not-found`.

### Admin: functions and email

- **GET /v1/admin/functions**: Server functions, schedules and recent function runs. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `limit` (page size, 1-1000 (default 100)); `after` (the nextAfter of the previous page). Returns 200 `{ functions: [{…}], schedules: [{…}], recent: [{…}], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

- **POST /v1/admin/functions/run**: Run a server function now. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `changeId` (required); `name` (required); `input`. Returns 200 `{ ok, result, error, logs: [string], ms }`. Errors: 403 `forbidden`: functions off; 404 `not-found`. Audit `function.run`.

- **GET /v1/admin/outbox**: Emails sent by server functions. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `userId` (only this person's); `limit` (page size, 1-1000 (default 100)); `after` (the nextAfter of the previous page). Returns 200 `{ emails: [{ id, project, userId, to, subject, text, html, changeId, status, error, attempts, createdAt }], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

### Admin: people

- **GET /v1/admin/users**: People of the project, last seen first. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `tenant` (only this tenant (admins)); `order` (id: by id, for a complete walk (lastSeen moves while you page)); `limit` (page size, 1-1000 (default 500)); `after` (the nextAfter of the previous page (a person's id pages by id, as before)). Returns 200 `{ users: [User], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

- **GET /v1/admin/users/{id}/export**: Everything Liquid keeps about a person (data access requests). Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ exportedAt, exportedAtIso, project, person, changes: [{…}], pageSnapshots: [{…}], healthReports: [{…}], hiddenChanges: [string], storedData: [{…}], requests: [{…}], runs: [{…}], notifications: [{…}], emails: [{…}], functionRuns: [{…}], dataAccess: [{…}] }`. Errors: 404 `not-found`. A download (Content-Disposition). Audit `export person`.

- **POST /v1/admin/users/{id}/deprovision**: Sign a person out everywhere and stop their schedules (keeps their data). Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ ok, schedulesStopped, changes: [string], warnings: [string] }`. Errors: 404 `not-found`. Hook `person.deprovisioned`.

- **DELETE /v1/admin/users/{id}**: Erase a person and their data. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ ok, erased, changes }`. Errors: 404 `not-found`. Their id is removed from the audit log and queued hooks. Hook `person.erased`.

- **DELETE /v1/admin/tenants/{tenant}**: Erase every person of a tenant and the tenant's changes (a background job). Who: an admin token or admin sign-in with the role `admin`; not owners. Query: `project` (the project (default: the token's or session's)). Returns 202 `JobStarted`. Errors: 403 `forbidden`. Follow with `GET /v1/admin/jobs/{id}?project=<project>`; the result is `{ done, total, people, changes }`.

### Admin: projects and status

- **DELETE /v1/admin/projects/{id}**: Delete a project and everything in it (a background job). Who: an admin token or admin sign-in with the role `admin`; not owners. Query: `confirm` (the project id again); `audit` (also delete its audit log). Returns 202 `JobStarted`. Errors: 400 `bad-request`: confirm missing; 403 `forbidden`. The job is kept under the deleted project: `GET /v1/admin/jobs/{id}?project=<id>`.

### Admin: audit and hooks

- **GET /v1/admin/audit**: The audit log: pages back in time, or follow it forward (SIEM). Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data); `project=*` for every project (a token or role that reaches every project). Query: `project` (a project, or * for every project); `limit` (page size, 1-1000 (default 300)); `before` (the nextBefore of the previous page (newest first)); `after` (follow mode, oldest first: start, or the nextAfter of the previous call (an entry id works too)). Returns 200 `{ entries: [AuditEntry], nextBefore } or { entries: [AuditEntry], nextAfter }`. Errors: 400 `bad-request`: unknown cursor; 403 `forbidden`; 409 `cursor-ahead`: past every entry ever written (another database, an older backup): start again with after=start. Follow mode holds back entries younger than 2 s, so none is skipped.

- **GET /v1/admin/hooks**: Hook deliveries, newest first. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner who is not limited to one tenant. Query: `project` (the project (default: the token's or session's)); `status`; `event`; `hook` (a hook's id or label); `limit` (page size, 1-1000 (default 50)); `after` (the nextAfter of the previous page). Returns 200 `{ deliveries: [HookDelivery], nextAfter, hooks: [string], receivers: [{ hook, pending, oldestAt, nextAt, failing, fails, lastError, resting }] }`. Errors: 400 `bad-request`: an unknown `after` cursor; 403 `forbidden`: a tenant-limited credential.

- **POST /v1/admin/hooks/test**: Send a `ping` event to the project's hooks now (outside the queue). Who: an admin token or admin sign-in with the role `admin`; an owner who is not limited to one tenant. Query: `project` (the project (default: the token's or session's)). Body: `hook`: one hook: its id or label (default: all). Returns 200 `{ ok, results: [{ hook, ok, status, error, ms }] }`. Errors: 400 `bad-request`; 404 `not-found`: no such hook, or no hooks; 429 `rate-limited`. Audit `hooks.test`.

- **POST /v1/admin/hooks/redeliver**: Put deliveries back in the queue (same event id). Who: an admin token or admin sign-in with the role `admin`; an owner who is not limited to one tenant. Query: `project` (the project (default: the token's or session's)). Body: `ids`: 1-1000 delivery ids; `status`: `failed`, `dropped`; `since`: with status: only deliveries since then. Returns 200 `{ ok, redelivered }`. Errors: 400 `bad-request`. Audit `hooks.redeliver`.

### Admin: AI settings

- **GET /v1/admin/ai**: The AI provider, model and limits in effect, and where each comes from. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ project, providers: [{…}], effective: { provider, model, keySet, keySource, source, problem }, saved: { project, server }, configFile, settingsKeyFromEnv, locked }`.

- **PUT /v1/admin/ai**: Save AI settings (this project, or scope "server" for every project). Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data); owners: not for every project, not endpoints or headers, and only with signed identity or on a loopback-only server. Query: `project` (the project (default: the token's or session's)). Body: `scope`: `server`; `provider`; `model`; `apiKey`; `effort`; `baseUrl`; `maxConcurrent`; `budgetPerUserPerDayUsd`; `budgetPerProjectPerDayUsd`; `prices`. Returns 200 `{…}`. Errors: 400 `bad-request`; 403 `forbidden`: locked (ai.locked), or not for owners; `forbidden-scope`: scope `server` needs an admin with every project (or a token from the environment or config); `admin-only-setting` (with `fields`): owners may set the provider, model, effort, key and cloud location (apiKey, region, projectId, resource, apiVersion), not addresses, headers, prices, budgets or limits. Audit `ai.update` (the key only as set/removed); scope `server` is audited in every project. Saved settings that change the provider or its address drop the configured key and headers.

- **DELETE /v1/admin/ai**: Remove saved AI settings. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `scope`. Returns 200 `{…}`. Errors: 403 `forbidden`; `forbidden-scope`: scope `server` needs an admin with every project. Audit `ai.clear`.

- **POST /v1/admin/ai/test**: Try settings with one small request. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: settings as PUT. Returns 200 `{ ok, toolCalled, ms, model, provider, error, status, errorClass, reply, usage, costUsd }`. Errors: 400 `bad-request`; 403 `forbidden`; `admin-only-setting` (`fields: ["baseUrl"]`): an owner testing an address they typed; `forbidden-scope`: an admin limited to some projects doing the same.

- **POST /v1/admin/ai/models**: The models a provider offers. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: settings as PUT. Returns 200 `{ models: [string] }`. Errors: 403 `admin-only-setting` (`fields: ["baseUrl"]`): an owner listing models at an address they typed; `forbidden-scope`: an admin limited to some projects doing the same; 502 `bad-gateway`: the provider's error (`providerStatus`, `errorClass`, a masked message; never its body).

### Admin: data

- **GET /v1/admin/data**: Data connectors and whether each works. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Returns 200 `{ mode, connectors: [{ name, type, ok, error, ms }] }`.

- **GET /v1/admin/data/log**: Every data access by changes and the agent. Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)); `userId` (only this person's); `limit` (page size, 1-1000 (default 200)); `after` (the nextAfter of the previous page). Returns 200 `{ log: [{ id, connector, op, tables: [string], rows, ms, userId, userName, changeId, changeTitle, source, dryRun, ok, error, at }], nextAfter }`. Errors: 400 `bad-request`: an unknown `after` cursor.

### Admin: jobs, insights and checks

- **GET /v1/admin/jobs/{id}**: A background job (insights, check, tenant erase, project delete). Who: an admin token or admin sign-in with the role `admin`, `deployer`, `auditor`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project the job works on (a deleted project's id)). Returns 200 `Job`. Errors: 404 `not-found`.

- **POST /v1/admin/insights**: What people asked for, summarised by the AI. Who: an admin token or admin sign-in with the role `admin`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `async`: answer at once with a job (or Prefer: respond-async). Returns 200 `{ text }`, or 202 `{ jobId, status }`. Errors: 429 `budget-owner`, `budget-tenant`, `budget-app`, `budget-server`; 502 `bad-gateway`. With async: `202 { jobId, status: "running" }`; follow with `GET /v1/admin/jobs/{id}`.

- **POST /v1/admin/check/plan**: `liquid check`: who to load which pages as, with a short session each. Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `users`. Returns 200 `{ project, targets: [{ userId, session, changes: [{…}] }] }`.

- **POST /v1/admin/check/results**: `liquid check`: record what the browser found (and start repairs). Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `results` (required); `repair`. Returns 200 `CheckReport`. Errors: 413 `too-large` (16 MB).

- **POST /v1/admin/check**: `liquid check` on the Liquid server (needs Playwright there). Who: an admin token or admin sign-in with the role `admin`, `deployer`; an owner of the project (owners limited to a tenant: their tenant's data). Query: `project` (the project (default: the token's or session's)). Body: `url` (required): the app to load; `users`; `repair`; `async`. Returns 200 `CheckReport`, or 202 `{ jobId, status }`. Errors: 400 `bad-request`: no url; 429 `rate-limited`: a check is running; 501 Playwright is not installed on the server. With async: `202 { jobId, status: "running" }`; follow with `GET /v1/admin/jobs/{id}`.

<!-- /routes -->

---
[Docs home](README.md) · [Errors](errors.md) · [Configuration](configuration.md) · [Identity](identity.md) · [CLI](cli.md)
