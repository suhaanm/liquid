# Governance

Controls for organisations that let many people reshape one app: who may ask and where, what it may cost, review
before a change reaches everyone, gradual rollout, a record of every step pushed to your own systems, and making
Liquid look like part of your product. Everything here is off until configured; with none of it Liquid behaves as it
always has. Every key also works per project (`projects.<id>.policy`, …), except `dashboard`, which is server-wide.

```json
{
  "policy": {
    "ask":      { "who": [{ "claim": "team", "equals": "support" }], "routes": ["/orders/**"] },
    "everyone": { "approvals": 1 },
    "budgets":  [{ "when": { "claim": "roles", "includes": "support" }, "perUserPerDayUsd": 25 }]
  },
  "hooks": [{ "url": "https://hooks.example.com/liquid", "secret": "env:HOOK_SECRET", "events": ["change.global", "change.approved"] }],
  "context": {
    "rules": [{ "when": { "claim": "tenant", "equals": "acme" }, "routes": ["/admin/**"], "instructions": "Use the Acme admin palette." }],
    "capability": "liquidContext"
  },
  "capabilities": [
    { "name": "liquidContext", "url": "https://api.example.com/liquid/context" },
    { "name": "order", "url": "https://api.example.com/liquid/order", "description": "One order by id", "agent": true, "args": { "id": "string: the order id" } }
  ],
  "brand": { "name": "Acme Assist", "icon": "https://cdn.example.com/assist.svg" },
  "dashboard": { "frameAncestors": ["https://admin.example.com"], "signInUrl": "https://sso.example.com/login?app=liquid" }
}
```

Mistakes inside these settings (an unknown key under `policy`, `context.rules`, `brand` or `dashboard`, an unknown hook
event or rule operator, a POST capability marked `agent`, an icon that isn't an image URL) stop the server at start
with a message naming the key. Other unknown options (a misspelled top-level key, or one such as `context.rule`) are
not errors: the server warns about each at start and ignores it.

## Claim rules

`who`, `when` and audience `rules` use the same rules as `identity.ownerRules`: `{ "claim": "roles", "includes":
"admin" }` with `equals`, `includes`, `in`, `endsWith`, `matches` (a regular expression), `truthy` or `exists`. A list
of rules matches when any of them does. They are checked against what the person's verified token carried beyond the
standard claims (stored at sign-in), plus `id`/`sub`, `email`, `name` and `tenant`. With open identity there are no
verified claims, so only those four exist, and the browser supplies them: use signed identity when rules matter.

## Who may ask, and where

`policy.ask.who` lists who may ask for changes (claim rules), or is `"owners"` (only owners); `policy.ask.routes` the
pages where they may (route patterns such as `/orders/**`, matched against the page's address). Owners may always ask,
anywhere. An empty `who` list is refused at start (it used to let everyone ask): write `"owners"`, or leave `who` out to
let everyone ask. Everyone else outside them gets
`403 { "code": "policy-ask" }` from `POST /v1/runs`, and the session answer says so (`features.ask: false`), so the
widget hides the ask field and orb but still lists their changes and lets them switch them on and off. With
`routes`, the session answer also carries them (`features.askRoutes`), so the widget can tell on each page of a
single-page app; a browser that sends the page's `url` with the session request gets `features.ask` for that page.

Routes shape the experience; they are not a security boundary: the browser reports which page it is on. Use `who`
(signed identity) and your data connectors' and capabilities' own rules for what must not happen.

Route patterns (here, in `context.rules`, in a change's routes): `*` is one path segment, `**` anything, `:name` one
segment; `**` or `*` alone is every page. A trailing `/**` also matches the path before it: `/orders/**` matches
`/orders`, `/orders/` and `/orders/42/edit`, not `/orders-archive`. One trailing slash is ignored; matching is
case-sensitive. A pattern starting with `#` is matched against the hash (hash routers), and one with `?` also requires
those query parameters (`/wp-admin/admin.php?page=orders`, `/view?tab=*`).

## Budgets per group

`policy.budgets` is a list of `{ "when", "perUserPerDayUsd" }`; the first rule whose `when` matches sets the person's
daily AI budget, instead of `ai.budgetPerUserPerDayUsd`. `0` means no requests at all (in `ai.budgetPerUserPerDayUsd`,
0 still means no limit). A rule without `when` matches everyone, so it works as the default at the end of the list.
Owners have no per-person limit; the project limit (`ai.budgetPerProjectPerDayUsd`) still applies to everyone. A refused
request answers 429 with a `code`: `budget-person`, `budget-guests`, `budget-tenant`, `budget-owner`, `budget-app` or
`budget-server` (see [AI providers](ai-providers.md) for the limits beyond these).

## Approvals before everyone gets a change

With `policy.everyone.approvals: n` (default 0), every path that changes what everyone gets is recorded as a request
instead of applied, until `n` owners other than the one who asked approve it:

- **Apply for everyone** (widget, dashboard, `POST /v1/admin/changes/:id/global`);
- **keeping or restoring** a version of a change for everyone (an owner refining it in the widget), and the
  dashboard's **Use this version** (`POST /v1/admin/changes/:id/activate`);
- **imports** (`POST /v1/admin/project/import`: a new change waits with status `pending`, reaching nobody; a new
  version of an imported change waits like any other; the import's answer counts them as `pending`);
- **automatic repairs** of changes for everyone that would go live by themselves (`repair.applyGlobal: "auto"`, or a
  repair an owner asked for): the repaired version waits like a held repair (the change shows *needs attention*, no
  further paid repairs) and goes live when approved.

Meanwhile nothing changes for anyone: a person's change stays personal, and a change for everyone keeps running its
current version. A new request for the same change replaces the one waiting (and its approvals); the same request
again (a retried click) leaves it as it is. Applying a change that already has a copy for everyone (same tenant) answers
with that copy (`{ change, existing: true }`) instead of making a second one. Approving (or any
new version going live) never switches a change for everyone back on: one an owner switched off, or imported with
`"enabled": false`, stays off.

| Endpoint | |
|---|---|
| `GET /v1/admin/approvals` | `{ approvals: [{ changeId, title, scope, kind: "global" \| "version" \| "audience", version, requestedBy, requestedAt, approvals: [ids], approvalsNeeded, audience, tenant, code: { css, js, routes, server }, current }] }`: `current` is the code everyone runs now (to compare), null when nobody has it yet |
| `POST /v1/admin/changes/:id/approve` `{ approvalId }` | `{ ok, applied, approvals, approvalsNeeded }`. 403 for the owner who asked; 409 `approval-changed` when `approvalId` is not the request waiting now (it was replaced since it was shown: reload) |
| `POST /v1/admin/changes/:id/reject` `{ approvalId, reason? }` | drops the request (the owner who asked may withdraw it this way) |
| the same decision sent again (a retry) | `200 { ok: true, already: true }`; the other decision on a request already decided: `409 approval-decided`; a request that was never made: 404 |
| approved, but applying it failed | `409 apply-failed`: the request waits again (approved); approving again retries, rejecting drops it (audit `change.apply_failed`) |
| approved, still being applied | the list shows it with `state: "applying"`; approving again applies it again (harmless: see below); rejecting it is refused (`409 approval-decided`) unless applying failed; a new request for the change meanwhile gets `409 approval-applying` |

Each request has an `approvalId` (in the approvals list, the change views and the answer to the request): approving
names exactly what was shown, so a request replaced meanwhile (another audience, tenant or version) can't be approved by
mistake. An older dashboard that sends only `version` is still accepted for a request that never replaced another.
Requests answer `{ ok: true, pending: true, approvalsNeeded: n, approvalId }` instead of `{ ok: true }`. `approvalsNeeded` is the
total required; `approvals` lists who approved so far. The admin token counts as an approver, never for its own
request (an admin-token request still needs one owner). A request Liquid made itself (an automatic repair) can be
approved by any owner. In a multi-tenant app, an owner limited to one tenant sees and decides only requests for that
tenant. Every request, approval and rejection is in the audit log and sent to hooks.

**An approval is never lost.** The approving request marks the request `applying` (with who approved it) in the same
transaction that counts the approval; the request leaves only once it has been applied. If the database goes away, or
the server stops, in between, the request stays `applying`: approving it again applies it, and one server applies any
request left `applying` for over a minute by itself. Applying twice changes nothing: the copy for everyone is recorded
under the approval's id, so it is found instead of made again, and activating a version or setting an audience twice
is the same as once. While the database is away the approval answers `503 database-unavailable` (with `Retry-After`).

**Separation of duties.** `policy.everyone.approvers: "owners"` lets only signed-in owners of the project approve: an
admin token or an admin role can't stand in for the second person (with the default `"any"` they can).
`policy.everyone.approveRollouts: true` puts rollouts that reach more people through the same approvals: raising the
percentage, adding tenants, changing or dropping claim rules, widening the time window, or going back to everyone
(`PATCH /v1/admin/changes/:id { audience }` answers `{ ok, pending: true, approvalsNeeded }`; the request's kind is
`"audience"`, with `audience` the requested one and `currentAudience` the one in force). Narrowing never waits.

### Who may publish: `publishFrom`

`"policy": { "everyone": { "publishFrom": "anywhere" | "dashboard" | "admin" } }` (default `"anywhere"`; per project too)
decides where what changes what everyone gets may come from: applying a change for everyone, approving, keeping,
restoring or activating a version of a change for everyone, widening its rollout or switching it back on (or to active),
asking for a repair of it that may go live, and importing.

- `"admin"`: only with an admin token. An owner's session never can, wherever it is used from (`403
  publish-needs-admin`): owners try changes and ask for them for everyone; someone holding an admin token publishes
  (dashboard or CLI). This is the hard control against a stolen owner session: a script that runs in an owner's page
  before liquid.js can capture the session, and a request from outside a browser can send any `Origin`.
- `"dashboard"`: from the dashboard (a request whose `Origin` is the Liquid server's own) or with an admin token. An
  owner's session used from the app's own pages answers `403 publish-from-dashboard` with `url`, the dashboard's page
  for that change (the widget links there), and an owner's report that a change for everyone broke, sent from the app's
  pages, starts a repair that waits for review instead of going live. It keeps code running in the app's pages from
  publishing through the browser; it does not stop a stolen session used elsewhere. It needs Liquid on an origin of its
  own (on the app's origin, under a path, the two can't be told apart); CLI and CI publishing then use an admin token.
- Switching a change off, narrowing its rollout, renaming and deleting it never need more (emergency controls).

For apps that show text other people wrote (reviews, messages, tickets), change code runs in the owner's page while they
try it ([Safety model](security.md#trust-model-change-code-and-owner-powers)). The strongest setup: `"admin"` (or a
second person's approval), `owners.from`, and liquid.js loaded synchronously as the first script in `<head>` on the
pages owners use:

```json
{ "policy": { "everyone": { "approvals": 1, "publishFrom": "admin" } }, "owners": { "from": ["10.0.0.0/8"] } }
```

`publishFrom: "admin"` with `approvers: "owners"` is refused at start (nobody could approve).

`owners.from` (CIDRs or IPs, per project too) limits owner powers to those addresses: from anywhere else an owner's
session works as a plain person's (their own changes, nothing for everyone, no dashboard).

### Older servers during a rolling upgrade

Servers of an older version (before 0.5) ignore approvals, rollouts (audiences), pauses and deprovisioning. While one is
up, the answers to those controls carry `warnings: ["2 servers on 0.4.x ignore …: finish the rollout to this version."]`
(they are never refused: an emergency control must work), and `GET /v1/admin/status` and `/v1/admin/overview` list them
as `olderServers: [{ id, host, version }]` (the dashboard shows a banner). Finish the rollout before relying on them.

## Gradual rollout

A change for everyone can reach only part of its audience. Set it when applying (`POST /v1/admin/changes/:id/global
{ "audience": … }`) or change it any time (`PATCH /v1/admin/changes/:id { "audience": … }`; `null` or `{}` is
everyone again):

```json
{ "percent": 10, "by": "tenant", "tenants": ["acme", "globex"], "rules": [{ "claim": "plan", "equals": "pro" }], "from": "2026-12-14T09:00:00Z", "until": "2026-12-31T00:00:00Z" }
```

- `percent` (0-100): people (or, with `"by": "tenant"`, whole tenants) are placed in buckets by a stable hash of the
  change id and their id (SHA-256, first 4 bytes, modulo 100), so whoever has it at 10% still has it at 50%.
- `tenants`: only these tenants. `rules`: only people matching any rule. `from` / `until`: a window (milliseconds or an
  ISO date); browsers are told within a minute when it opens or closes.
- Unknown keys are refused (400), as are unknown fields of the apply request (`tenant` and `audience` only).
- Owners, and the person the change came from, always get it (they can check what the rollout does; the author's own
  copy was switched off when it went to everyone). A person's list never shows the audience itself.
- Ramping is audited (`change.rollout`, with before and after) and sent to hooks.

Checking an audience costs nothing per change on the page-load path: the changes for everyone are read once per
project and kept briefly; a person's stored claims are read once per request, only when an audience has rules.

Browsers hear of a change through a push `{ id, scope, version, stamp, force?, deleted?, spreadMs? }` and skip the
refetch when their list already has that change with that `stamp` (its `updatedAt`), unless `force` is set (the list
changed without the change: a rollout window opened or closed, they hid it). The refetch is
`GET /v1/changes?after=<stamp>&change=<id>`: a server whose kept copy is older than the push (it hasn't heard of the
write yet) reads it again.

## Context rules and the context capability

`context.rules` add instructions for the AI for some people (`when`) and/or some pages (`routes`), after
`context.instructions` and `context.files`: a tenant's design system, conventions of an admin area, what to leave
alone for a team.

`context.capability` names one of your `capabilities`; for each request Liquid calls it once, signed as the person
(like `ctx.app`, see [What the AI can see and use](agent-context.md)), with `url` (the page) and `kind` (`generate` or
`repair`) as query parameters, and waits at most 2 seconds. Answer `{ "instructions": "…" }` (up to 30 KB is used);
anything else, an error or a timeout just leaves it out. This is the place for instructions only your backend knows:
the person's organisation, plan, feature flags, locale rules.

## Agent tools

A capability with `"agent": true` becomes a read-only tool for the AI, `app_<name>`, with the arguments described in
`args` (`"type: description"`, type `string`, `number`, `integer` or `boolean`, `?` after the type for optional ones).
The AI calls it while it works out a change ("what does an order look like for this person?"); the call goes to your
backend signed as the person, so it answers what they may see. Only GET capabilities can be tools (a config error
otherwise). Answers pass through `privacy.redact` (tokens at least) and are cut at 8,000 characters.

## Hooks

```json
"hooks": [{ "id": "siem", "url": "https://hooks.example.com/liquid", "secret": "env:HOOK_SECRET", "events": ["change.global"] }]
```

`id` (optional, unique; letters, digits, `.`, `_`, `-`, `:`) names the receiver: deliveries queued for it survive a
change of its URL. Without one, a hook is known by its resolved URL (so `env:HOOK_URL` and the same URL written out are
one receiver); changing the URL then drops what was still queued for the old one.

Events: `change.kept`, `change.global`, `change.updated`, `change.deleted`, `change.repaired`, `change.broken`,
`repair.held`, `change.approval_requested`, `change.approved`, `change.rejected`, `change.rollout`,
`change.suggested` (someone suggested their change for everyone), `request.created` (a request to the developers),
`person.deprovisioned`, `person.erased`, `project.paused`, `project.resumed`. No `events`: all of them. And `audit`
(opt-in: only for hooks that list `audit`, `audit.*` or `audit.<action>`): every audit log entry, as `data`
(`{ id, at, action, target, by, tenant, requestId, ip, detail, project }`), for a SIEM. Each delivery is a POST of

```json
{ "id": "evt_…", "seq": 42, "event": "change.global", "at": 1797000000000, "project": "app", "tenant": null, "actor": "olga",
  "change": { "id": "chg_…", "title": "Highlight big orders", "scope": "global", "version": 1 }, "data": { … },
  "text": "Acme Assist · app: olga applied “Highlight big orders” for everyone" }
```

with `X-Liquid-Event`, `X-Liquid-Delivery` (the delivery's id), and, when `secret` is set, `X-Liquid-Timestamp` and
`X-Liquid-Signature` = HMAC-SHA256 of `"<timestamp>.<body>"` (hex), as for alerts. `actor` is the owner's or person's
id, `admin:<name>` for an admin token, `liquid` (an automatic step), or null. `id` names the event: it is the same on
every retry and redelivery, so a receiver de-duplicates by it. `seq` counts the project's events (1, 2, 3…, across
servers): a receiver that subscribes to some events only sees gaps, and `at` never goes back within a project.

What each event's `data` holds:

| Event | `data` |
| --- | --- |
| `change.kept` | `{ pending? }` (true: it waits for approval) |
| `change.global` | `{ sourceChange, tenant, audience, approvedBy? }` |
| `change.updated` | what changed: `{ title?, enabled?, status?, version?, approvedBy? }` (`enabled` is a boolean) |
| `change.deleted` | `{}` |
| `change.repaired` | `{ version }` |
| `change.broken` | `{ status, details }` |
| `repair.held` | `{ version, reason }` |
| `change.approval_requested` | `{ version, kind: "global" \| "version" \| "audience", approvalsNeeded, tenant, audience }` |
| `change.approved` | `{ version, kind, approvals, approvalsNeeded, applied, requestedBy }` |
| `change.rejected` | `{ version, kind, requestedBy, reason }` |
| `change.rollout` | `{ from, to, approvedBy? }` (audiences) |
| `change.suggested` | `{ changeId, userId, requestId, text }` (`text`: the person's note, or null) |
| `request.created` | `{ requestId, userId, runId, url, text }` |
| `person.deprovisioned` | `{ person, tenant }` |
| `person.erased` | `{ person, pseudonym, changes }` (`person` becomes `"erased"` in the outbox once delivered) |
| `project.paused` / `project.resumed` | `{ project, scope, reason }` / `{ project }` |
| `audit` | the audit entry |
| `ping` | `{}` (from `POST /v1/admin/hooks/test`; `seq` is null) |

Events are written to the `hook_outbox` table first, so a request never waits on a receiver. A receiver that fails (or
doesn't answer 2xx within 10 s, `LIQUID_HOOK_TIMEOUT_MS`) is tried again after 10 s, 1 min, 5 min, 30 min, 2 h, 6 h, then
every 12 h: the backoff counts the receiver's failures in a row, not one delivery's, and the deliveries behind wait for
its next try. A delivery older than the retry window (about 20.6 h, the sum of those) whose attempt fails is given up
on (status `failed`), together with every other delivery of that receiver older than the window, so a receiver that
stays down for days loses what is too old in one go instead of draining one event a day. A receiver keeps at most
10,000 waiting deliveries (`LIQUID_HOOK_BACKLOG`) and none older than 30 days (`LIQUID_HOOK_MAX_AGE_DAYS`): beyond
that the oldest are dropped (status `dropped`, with the reason in `error`). **Order:** strictly first in, first out per receiver: a delivery that fails holds that
receiver's later ones back until it gets through or is given up on (then the next one goes), so a receiver never sees
an event before the ones queued ahead of it. Receivers never wait for each other, and one that times out 5 times in a
row is left alone for 5 minutes (its events wait, then go). With several servers exactly one sends each delivery, in
the same order. There is no de-duplication: every event is delivered.

| Route | |
| --- | --- |
| `GET /v1/admin/hooks` | deliveries, newest first: `{ deliveries: [{ id, hook, event, status, attempts, error, createdAt, sentAt, nextAt, eventId, seq }], nextAfter, hooks, receivers: [{ hook, pending, oldestAt, nextAt, failing, fails, lastError, resting }] }`; `?limit=`, `?after=`, `?status=`, `?event=`, `?hook=`. `hook` is the hook's id, else its url reference (`env:…`) or the URL's origin. `receivers` is each hook's backlog and state (`fails`: failures in a row; `resting`: after 5 timeouts). Admins, owners and auditors |
| `POST /v1/admin/hooks/test` `{ hook? }` | sends a `ping` now to the project's hooks (or the one named by id or url reference), outside the queue (a receiver held back by a failing delivery can still be tested): `{ ok, results: [{ hook, ok, status, error, ms }] }` |
| `POST /v1/admin/hooks/redeliver` `{ ids }` or `{ status: "failed" \| "dropped", since? }` | puts deliveries back in the queue (sent, failed or dropped ones; up to 1000), with their event id and their place: `{ ok, redelivered }` |

Testing and redelivering are audited (`hooks.test`, `hooks.redeliver`).

## The dashboard in your admin portal

By default the dashboard refuses to be framed (`frame-ancestors 'none'`, `X-Frame-Options: DENY`).
`dashboard.frameAncestors` lists the origins that may frame it (an admin portal); the CSP follows and
`X-Frame-Options` is dropped. Signed out, the dashboard first asks its own server for a session (`POST /v1/session`
on the same origin), which works behind a sign-in proxy (`identity.header`, `identity.trustedHeaders`): an owner
coming through the proxy is signed in with their own session. Otherwise it shows a link to `dashboard.signInUrl`
(when set) and the admin-token field. The page carries `<meta name="liquid-signin-url">`, and with `brand`,
`liquid-brand-name` / `liquid-brand-icon` and the title.

## Your brand

`brand.name` replaces "Liquid" where people see it: the widget, the dashboard's title, the AI's name for itself ("You
are Acme Assist"), the prefix of alert and hook texts, and the source of notifications. `brand.icon` (an https URL or a
`data:image/…` URL under 100 KB) is the widget's orb and header icon and the dashboard's; it is only ever used as an
image source, never as markup. The session answer carries both (`brand`).

## Emergency pause

`POST /v1/admin/pause?project=<id> { "scope": "everyone" | "all", "reason": "…" }` (an admin token or the admin role;
`project=*` for every project) stops Liquid for a project at once: `everyone` the changes for everyone, `all` every
change, personal ones too, new requests, server functions and data connectors (503 `paused`). Every open browser of the project is told and drops them; a
browser starting meanwhile gets an empty (or personal-only) list and `paused` in its session answer, and doesn't
apply the copy it kept. `DELETE /v1/admin/pause` lifts it; `GET /v1/admin/pause` says what is in force.
`LIQUID_PAUSED=proj1,proj2` (or `*`) pauses projects from the environment (`all`), whatever the database says: for when
the dashboard can't be reached. Pausing and resuming are audited and sent to hooks (`project.paused`,
`project.resumed`).

## Offboarding

- `DELETE /v1/admin/tenants/<tenant>?project=<id>` erases every person of the tenant (as one person's erasure does) and
  the tenant's changes for everyone, as a background job.
- `DELETE /v1/admin/projects/<id>?confirm=<id>` deletes a project's changes, people, runs, reports, logs, settings and
  bookkeeping, as a background job; its audit log stays unless `&audit=delete`.
- Both need an admin token or the admin role, answer 202 `{ job }`, and are audited; `GET /v1/admin/jobs/<job>` answers
  `{ status, done, total, error }`.
- `GET /v1/admin/users?limit=&after=<id>` pages through every person (`{ users, nextAfter }`), for scripts that
  reconcile with your directory.

## Erasure

`DELETE /v1/admin/users/:id` also takes the person's id out of the audit log and the hook outbox (as actor, target, in
details and texts: it becomes `erased`). The erasure itself is recorded under a pseudonym (the first 16 hex digits of
the id's SHA-256), and the `person.erased` hook carries the id once, for receivers to erase it too; its stored copy
loses the id once delivered.

## Rolling upgrades from 0.4

Servers of 0.4 write audit entries and revocations as kv keys and who supplied a page snapshot only inside its JSON.
The move to the new tables runs again every 10 minutes while it still finds such records (or an older server is up),
and the old places are read too until a move finds nothing. While an older server is up the entries are copied, not
moved (it still reads its own audit view from kv); the first pass that finds no older server deletes the old copies. A snapshot's supplier is read from its JSON; the owner's
trust (which lets a repair read the source and go live) needs the columns to agree.

## Audit log

Owner and admin actions are kept in the `liquid_audit` table (older servers kept them in `kv`; they are moved over
after an upgrade). Each entry: `{ id, at, action, target, by, tenant, requestId, ip, detail }`; `by` is `admin:<name>`,
a person's id, or `liquid`, `requestId` is the request's `X-Request-Id`, `ip` the client's address.

- `GET /v1/admin/audit?limit=&before=` pages back from the newest; `nextBefore` is an opaque cursor.
- `GET /v1/admin/audit?after=start` answers the entries from the first one, in the order they were written (oldest
  first, `{ entries, nextAfter }`), up to the first one younger than 2 seconds (so a write still being committed can't
  be skipped): poll it with the last `nextAfter` to follow the log, or send entries to a SIEM with an `audit` hook.
  `nextAfter` is a position in the log (`s:<n>`), not an entry, so it keeps working after retention prunes the entry it
  came from, even when the newest entries go (positions are never given twice, also with SQLite); an entry's `id` is
  accepted as a starting point too (`after=0` is the same as `start`). A position past every entry ever written (a
  cursor from another database, or after restoring an older backup) is `409 cursor-ahead`: start again with
  `after=start`.
- `?project=*` covers every project (a token or role for every project, auditors included; entries then carry
  `project`).
- Each entry is also a log line (`owner action`, with the same fields).

Governance adds `change.approval_requested`, `change.approve`, `change.reject`, `change.rollout`, `project.paused`,
`project.resumed`, `tenant.erase` and `project.delete`, and records owners' edits to changes for everyone made from the
widget.

## Admin API conventions

- **Lists.** Every admin list (`changes`, `runs`, `users`, `requests`, `outbox`, `data/log`, `functions` (recent runs),
  `promotions`, `approvals`, `projects`, `hooks`) takes `?limit=` (1–1000; each has a default, as before) and
  `?after=<nextAfter>`, and answers its array plus `nextAfter`: an opaque cursor whenever more exist, null on the last
  page. A cursor carries its place (the sort key and id), so an item that changes or leaves between two pages doesn't
  break the walk. Users (most recently seen first) and changes (newest edit first) are sorted by values that move while
  you page: for a complete walk (an export, a sync) use `?order=id` on them (id order, which never moves). Cheap
  filters: changes `?scope=user|global`, `?userId=`, `?status=`, `?updatedSince=<ms>`; runs `?userId=`,
  `?kind=`, `?status=`, `?changeId=`; requests `?status=`, `?userId=`; outbox and data log `?userId=`; users `?tenant=`;
  promotions `?changeId=`; hooks `?status=`, `?event=`, `?hook=`. The audit log keeps `?before=`/`nextBefore` (newest
  first) besides `?after=`.
- **Shapes.** Entries are camelCase, with booleans for flags, JSON columns parsed (`claims`, a function's `result`) and
  times in epoch milliseconds (exports too: `exportedAt`, with `exportedAtIso`).
- **Caching.** Every authenticated `/v1` answer carries `Vary: Authorization` and, unless the endpoint sets its own,
  `Cache-Control: private, no-store`.
- **Errors.** Every error body is `{ error, code }`: the specific code where there is one (`paused`, `approval-changed`,
  `approval-decided`, `stale-write`, `run-active`, `budget-*`, `origin-not-allowed`…), else the status's
  (`bad-request`, `unauthorized`, `forbidden`, `not-found`, `method-not-allowed`, `conflict`, `rate-limited`…). Every 429
  carries `Retry-After` (seconds), and so does a 503 when the database is away, read-only or full
  (`database-unavailable`, `database-read-only`, `database-full`: try again) or the server is short of memory
  (`overloaded`). Governance adds `publish-from-dashboard`, `publish-needs-admin`, `forbidden-scope`,
  `admin-only-setting` (with `fields`), `approval-applying` and `proposal-mismatch` (Keep with a `runId` names another
  change or version than that request proposed).
- **Edits.** `PATCH /v1/admin/changes/:id` takes `enabled` (boolean), `title`, `status` (`active`, `broken`,
  `needs-attention`) and `audience`; anything else, or a wrong type, is `400 bad-request` (`"enabled": "false"` used
  to switch a change on). A request that changes nothing answers `{ ok: true, unchanged: true }` with no audit entry and
  no hook. The same for `PATCH /v1/changes/:id` (`hidden`, `enabled`, `title`).
- **Export / import.** The export carries each change's `audience`; import applies it (a new change starts with it; an
  existing one gets it like a rollout, through approvals under `approveRollouts`). `tenantMap` maps the export's tenants
  to this install's: `{ "stage-acme": "acme", "stage-test": null }` (null drops the tenant: the change is then for every
  tenant, which only an admin or an owner may do, not a deployer; in an app with tenants a deployer's import of a change
  without a tenant is rejected the same way). Exports from older servers have no audience and leave
  it alone.

---
[Docs home](README.md) · [Owner tools](owner-tools.md) · [Identity](identity.md) · [Configuration](configuration.md) · [Safety model](security.md)
