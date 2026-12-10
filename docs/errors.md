# Errors and what to do about them

Liquid's API answers errors as JSON: `{ "error": "a sentence for people", "code": "a-stable-code" }` (5xx answers also
carry a `requestId`, which the server log has too). The widget shows the sentence; programs should look at the code.
Every error has a code: a specific one below, or the generic one for its status (`bad-request` 400, `unauthorized` 401,
`forbidden` 403, `not-found` 404, `method-not-allowed` 405, `conflict` 409, `too-large` 413, `rate-limited` 429 (always
with `Retry-After`), `server-error` 500, `bad-gateway` 502, `unavailable` 503, `timeout` 504). Each route's codes are in
the [API reference](api.md).
The CLI exits non-zero with a one-line message (a JSON line with `LIQUID_LOG_FORMAT=json`).

## Codes

| Code | HTTP | What happened | What to do |
|---|---|---|---|
| `ai-not-set-up` | 503 | No AI model is configured, so no request can run. Owners (and anyone on the server's own machine) read "No AI model is set up yet…", everyone else "Liquid isn't ready yet: the app's owner still has to choose an AI model." | Open the dashboard → Settings → AI provider, choose one and paste its key (or run `claude` once on this machine and log in). `liquid doctor` says what is missing |
| `budget-person` | 429 | This person reached their daily spend (`ai.budgetPerUserPerDayUsd`, counted across all projects) | Wait until tomorrow (UTC), or raise the limit |
| `budget-app` | 429 | The project reached `ai.budgetPerProjectPerDayUsd` | Raise it, or wait |
| `budget-tenant` | 429 | The person's tenant reached `ai.budgetPerTenantPerDayUsd` | Raise it for that customer, or wait |
| `budget-owner` | 429 | This owner reached `ai.budgetPerOwnerPerDayUsd` | Raise it, or wait |
| `budget-guests` | 429 | Signed-out guests together reached `ai.budgetGuestsPerDayUsd` | Raise it, or ask guests to sign in |
| `budget-server` | 429 | The whole server reached `ai.budgetPerDayUsd` | Raise it, or wait. Owners get a `budget` alert; at 80 % a `budget-warning` |
| `run-active` | 409 | The person already has a request running (the answer carries its `runId`; the widget shows that one instead) | Wait for it, or cancel it |
| `interrupted` | (run event) | The server running a request stopped (a restart, a crash, a pause of its process longer than a heartbeat) before it finished; another server ended it. Sent as the run's `error` event | Ask again. Frequent ones on Cloud Run: give the service CPU that is always allocated ([Deploying](deploying.md#platforms)) |
| `bad-request-id` | 400 | A client sent a malformed `requestId` (16–64 letters, digits, `-`, `_`) | A bug in a custom client: send a fresh random id per request |
| `stale-write` | 409 | A change's stored value changed since this browser read it (another tab, a replayed offline write); the answer carries the `current` value | Nothing: the browser drops its old write and refreshes |
| `policy-ask` | 403 | `policy.ask` doesn't let this person ask here (by claims or by page) | An owner widens `policy.ask` in the config ([Governance](governance.md)) |
| `paused` | 503 | An admin paused Liquid for this app with `--scope all` (`liquid pause --scope all`, the dashboard, or `LIQUID_PAUSED`): new requests are refused. A pause of changes for everyone (the default scope) turns those changes off but lets people keep asking | `liquid resume` when the incident is over (`LIQUID_PAUSED` lasts until it is removed and the servers restart; [Deploying](deploying.md#incidents-turning-changes-off)) |
| `approval-decided` | 409 | Approving or rejecting a request another owner already decided the other way (approving twice yourself is fine: `{ ok: true, already: true }`) | Reload the approvals list |
| `approval-changed` | 409 | The request was replaced by a newer one (a new version, a new audience) since you looked at it | Look at the new request and approve that (pass its `approvalId`) |
| `approval-applying` | 409 | A new request for a change whose approved request is still being applied (the database blipped between approving and applying; a cleanup pass finishes it within a minute) | Try again in a minute |
| `apply-failed` | 409 | Approved, but applying it failed (the message says why); the request stays waiting | Approve again to retry, or reject it |
| `cursor-ahead` | 409 | An audit-log cursor (`?after=`) past the end of this log: another database, or one restored from an older backup | Start again with `after=start` |
| `origin-not-allowed` | 403 | A browser called the API from a page whose origin isn't allowed: `origins` for the browser API, `admin.origins` for `/v1/admin/…` | Add the page's origin (`LIQUID_ORIGINS`, `LIQUID_ADMIN_ORIGINS`). Server-side callers send no `Origin` and aren't affected |
| `client-outdated` | 426 | This browser runs a copy of `liquid.js` older than `client.minVersion` | Nothing: it reloads the current script when that interrupts nobody |
| `error-page` | (browser) | The server, or a proxy in front, answered with an HTML error page (HTTP 502/504…) instead of JSON | Usually a restart or a proxy timeout: try again; check the proxy's limits ([Deploying](deploying.md#behind-a-reverse-proxy)) |
| `bad-response` | (browser) | A success answer that wasn't JSON (a captive portal, a proxy rewriting responses) | Check what sits between the browser and Liquid |
| `database-unavailable` | 503 | Liquid's database doesn't answer (a failover or restart, too many connections, a network problem); `Retry-After: 5`. Pages keep their cached changes, and `/ready` stays 200 with `degraded: ["database unavailable"]` | Nothing for people (the widget retries). Operators: the database's health, `liquid_database_up`; Liquid reconnects by itself |
| `database-read-only` | 503 | The database answers but refuses writes (a replica after a failover, a provider's read-only mode); `Retry-After: 5`, `/ready` reports `degraded: ["database is read-only"]` and `liquid_database_read_only` is 1 | Point `LIQUID_DATABASE_URL` at the primary (writer); Liquid replaces its connections by itself after a failover |
| `database-full` | 503 | The disk under Liquid's database is full (SQLite) or the database is out of space; `Retry-After: 5`, `/ready` reports `degraded: ["disk full"]` | Free space or grow the volume; writes resume by themselves |
| `overloaded` | 503 | "Liquid is very busy right now…": the server is near its memory limit (above 85 %), or the requests waiting on it already hold `limits.queuedMb` of page context; `Retry-After: 10` | The widget retries. Operators: more memory or servers; lower `ai.maxQueued` |
| `context-too-large` | 413 | The page context sent with a request is larger than `limits.runContextKb` (512 KB) | A custom client: send less context. The widget stays far below it |
| `ai-unavailable` | 503 | The AI provider is failing (Liquid's breaker for it is open: repeated errors or timeouts, or it said to come back later) and no `ai.fallback` is set; `Retry-After` says when Liquid tries it again. Requests already waiting for that provider end with the same message | Wait; check the provider's status page. Set `ai.fallback` to a second provider so requests go there meanwhile |
| `too-many-guest-runs` | 429 | "Many guests are asking right now…": signed-out guests already have `limits.guestQueued` (10) requests waiting in this project on this server, or this address has `limits.guestPerAddress` (3) in progress; `Retry-After: 60` | Wait for them to finish, or sign in |
| `publish-from-dashboard` | 403 | `policy.everyone.publishFrom` is `dashboard`: applying a change for everyone, approving, keeping, restoring or activating a version of one, and importing work only from the dashboard (or with an admin token), not from the app's pages; also switching a change for everyone back on, widening its rollout, and asking for its repair. The answer's `url` is the dashboard page to do it on. It stops code in the app's pages; a stolen session used outside a browser can send any `Origin` (use `admin` for that) | Open the dashboard (the widget links to it) and do it there |
| `publish-needs-admin` | 403 | `policy.everyone.publishFrom` is `admin`: publishing for everyone (everything `publish-from-dashboard` covers) needs an admin token; an owner's session never can | Ask someone with an admin token (dashboard or CLI) |
| `proposal-mismatch` | 409 | Keep was sent with a `runId` whose proposal is another change or version (a page changed the proposal object) | Keep from the widget again, or keep without `runId` |
| `forbidden-scope` | 403 | A token or admin role for some projects asked for something that spans every project: AI settings for every project (`scope=server`), or a connection test or model list (`/v1/admin/ai/test`, `/v1/admin/ai/models`) at a `baseUrl` they typed. (An owner doing the latter gets `admin-only-setting` with `fields: ["baseUrl"]`.) | Use an admin token for every project (or one from the environment or config), save the setting for your project, or save the address first and then test it |
| `admin-only-setting` | 403 | An owner (not an admin) tried to change an AI setting that is an admin's: the address (`baseUrl`, also when only testing it), headers, prices, budgets, concurrency, queue, timeouts, token and turn limits, the context window or protocol details (the provider, model, effort, its key and cloud location are an owner's); `fields` lists them. A field sent with the value already in effect (the dashboard's form sends every field) is ignored | Ask an admin, or change only those |
| `needs-confirmation` | (browser) | Page code called an owner action (`Liquid.makeGlobal`, `approve`, `reject`, restoring, removing or keeping a change for everyone) where no widget can ask the owner to confirm (no widget on the page) | Do it in the widget or the dashboard. Only for apps with no user-written content and a strict CSP: `liquidSettings.ownerApi = 'trusted'` (`data-owner-api="trusted"`; [Browser API](browser-api.md)) |
| `declined` | (browser) | The owner cancelled the widget's confirmation of an owner action that page code asked for, didn't confirm it within two minutes, or the page (or a script) changed the confirmation sheet | Nothing: it was the owner's choice; ask again if the sheet was tampered with |

## Common messages

| HTTP | Typical message | What to do |
|---|---|---|
| 400 | "Describe the change you want", "That request is too long (4000 characters max)", "Unknown field …" | Fix the request (custom clients) |
| 401 | "Missing session", "Invalid session: …", "User token rejected: token issuer … is not accepted" | The page renews sessions by itself. A rejected token: compare the reason with `identity.issuer`/`audience`/`jwksUrl` and run `liquid doctor`; the server logs the reason once a minute |
| 401 | "This app requires a signed user token" | The page sent no `data-token` (or `data-identity`) while `identity.mode` is `signed` ([Identity](identity.md)) |
| 403 | "Origin https://… is not allowed. Add it to "origins" in liquid.config (or LIQUID_ORIGINS)." (`origin-not-allowed`), or "Origin https://… is not allowed for project …" when another project allows it | Add the page's origin to `origins` (or `LIQUID_ORIGINS`). In the browser this can also show up as "Liquid could not reach the server": see [Troubleshooting](troubleshooting.md#deployments) |
| 403 | "This needs an admin token or the admin role", "The deployer role can't …", "Admin access is not allowed from this address" | Use a token whose role and projects allow it, from an address in `admin.from` ([Configuration](configuration.md#admin-access)) |
| 403 | "You asked for this change; another owner has to approve it", "Approvals here need a signed-in owner" | Separation of duties (`policy.everyone.approvers`): another owner approves |
| 404 | "Unknown project "…"" | The page's `data-project` isn't configured and `allowAnyProject` is off: fix the attribute, or add the project to `projects` |
| 408 | "The request body took too long to arrive" | A very slow or stalled client; `LIQUID_BODY_TIMEOUT_MS` |
| 413 | "Request body too large", "Store values are limited to 100 KB" | Smaller page context or stored values; let the proxy allow a few MB |
| 429 | "Too many requests; try again in a minute", "Too many sign-ins from this address" | Rate limits (`limits`); an office behind one address may need a higher `sessionsPerMinutePerIp` |
| 429 | (admin requests) | 20 failed admin sign-ins from one address in 5 minutes lock it out for 5 minutes. Check the token; the log says "admin auth failed" with the address |
| 501 | "liquid check needs Playwright" | `liquid check --on-server` runs a browser on the server, which needs Playwright and Chromium there. The Docker image has neither: run `liquid check` in CI instead |
| 503 | "This Liquid server is restarting; try again in a moment." | A rolling deploy or shutdown: the browser retries on another server |

## When the server won't start

| Message | What to do |
|---|---|
| `Liquid needs Node.js 22.13 or newer (this is X)` | Install the current LTS (or use the Docker image) |
| `identity.mode is "signed" but nothing can verify tokens` | Set `LIQUID_SECRET`, `LIQUID_JWKS_URL`, `identity.publicKey`, or another method in [Identity](identity.md) |
| `ai.provider: unknown AI provider "…" (did you mean "…"?). Known: …` | Fix the provider id ([AI providers](ai-providers.md)) |
| `"orgins" is not a Liquid option (did you mean "origins"?). It is ignored.` | A warning, not an error: fix the spelling |
| `Port 4400 is in use` | Another Liquid (or something else) runs there: stop it or pick `--port` |
| `Could not connect to PostgreSQL at …: … does not exist` | Create the database (`createdb`), or fix the URL; TLS: `sslmode=require` |
| `The database schema is out of date: run liquid db migrate with a role that owns the tables.` | The server runs with `LIQUID_DB_MIGRATE=off` (a role that may only read and write rows): run `liquid db migrate --database-url <owner role URL>` |
| `Liquid could not update its database schema … The database user lacks …` | Same: run `liquid db migrate` once with a role that owns Liquid's tables, then `LIQUID_DB_MIGRATE=off` |
| `PostgreSQL … already has tables named like Liquid's that are not Liquid's` | Give Liquid a schema of its own (`LIQUID_DATABASE_SCHEMA=liquid`) ([Troubleshooting](troubleshooting.md#deployments)) |
| `The schema "liquid" was not applied` | A pooler drops the schema setting: connect directly or through a session pool |
| `Another Liquid server is using this SQLite database (…) right now (another process holds …/liquid.db.lock)` or `… (it is sending heartbeats): host …, pid …, … last heartbeat N s ago` (code `LIQUID_SQLITE_IN_USE`) | Two servers on one SQLite file (a rolling deploy with surge, `--scale`, two systemd units). Stop the other one, give this one its own `LIQUID_DATA_DIR`, or move to PostgreSQL (`liquid db copy`); `LIQUID_ALLOW_SHARED_SQLITE=1` starts anyway. A server that crashed is noticed (its process is gone, or it sends no heartbeat for ~13 s) and doesn't block the start |
| `Liquid could not open its SQLite database … (unable to open database file / attempt to write a readonly database)` | The message names the file, `LIQUID_DATA_DIR`, the user and group Liquid runs as and the folder's owner: give the folder to that user (`chown`, `fsGroup` in Kubernetes) or point `LIQUID_DATA_DIR` at a writable one ([Troubleshooting](troubleshooting.md#the-server)) |
| `Liquid could not open its SQLite database … The file is damaged` (`database disk image is malformed`) | Restore a backup with `liquid db restore <backup.db>`, or move the file aside to start empty |
| `Liquid could not open its SQLite database … The disk is full` | Free space, or point `LIQUID_DATA_DIR` at a bigger volume |

## CLI exit codes

`0` success · `1` the command ran and found a problem (a failed check, a conflict on import, a doctor problem, a
project still paused after `liquid resume`, a backup that fails its check) · `2` it could not run (bad arguments or an
unknown command, no server, no admin token, a destructive command without `--yes`, a database a server is using) ·
`3` the server refused (403: the token's role or projects don't allow it), for every admin command, `liquid check`
included. The admin commands don't need the server's own settings (its database URL, the secrets that verify
sign-ins), so they run in CI without them. The server itself (`liquid dev`, `liquid start`) exits `1` when it can't
start (the messages above) or stops on an error.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [Configuration](configuration.md) · [Deploying](deploying.md) · [Troubleshooting](troubleshooting.md) · [CLI](cli.md)
