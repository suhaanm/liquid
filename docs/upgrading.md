# Upgrading

Liquid upgrades in place: a new version adds what it needs to the database when it starts (new tables and columns, never
removing or renaming any), so you replace the binary or image and start it. Old and new versions run side by side during
a rolling deploy (the older ones ignore what they don't know: [Rolling deploys](#rolling-deploys-and-mixed-versions)),
and going back to the previous version works ([Before rolling back](#before-rolling-back)).

## Every upgrade

1. **Read the [changelog](../CHANGELOG.md)** for the versions you skip, and the notes for your version below.
2. **Back up.** SQLite: `liquid db backup` (a consistent copy while the server runs). PostgreSQL: your provider's
   snapshot or `pg_dump`.
3. **Pin the new version** (`ghcr.io/suhaanm/liquid:0.5.0`, or `npm install -g useliquid@0.5.0`), never `:latest`, so
   every server runs the same Liquid and nothing upgrades behind your back.
4. **Migrate before the rollout** where you can: `liquid db migrate` with the new version (a Kubernetes init container
   or Job, a Helm pre-upgrade hook, a CI step; [the Kubernetes example](../examples/deploy/kubernetes.yaml) does it). It
   creates or updates tables, columns and indexes, waits until every index is built, and stops; servers can then run
   with `LIQUID_DB_MIGRATE=off`. Where the servers' role may only read and write rows this is required: run it with
   `--database-url <a URL whose role owns Liquid's tables>` (behind a transaction pooler, the direct URL). Otherwise
   the first new server does it itself (new indexes are built in the background, by one server, without locking the
   tables).
5. **Roll out.** With several servers on PostgreSQL, replace them one at a time: each new one reports ready
   (`/ready`) once it can serve, browsers whose stream was on an old server reconnect to any other, and a request in
   progress on a stopping server is finished or handed over ([Deploying](deploying.md#shutting-down-and-health)).
6. **Finish the rollout** before you change settings the new version introduces: until the last old server is gone,
   it ignores them ([below](#rolling-deploys-and-mixed-versions)).
7. **Smoke test** ([Production](production.md#a-smoke-test-after-each-deploy)) and watch the logs for warnings at start
   (unknown options, missing prices, missing session secrets, SQLite on a disk that is wiped on deploy).

To go back, start the previous version: it ignores the columns and tables it doesn't know. Go through
[Before rolling back](#before-rolling-back) first.

## Rolling deploys and mixed versions

During a rolling deploy (and after a partial rollback) old and new servers share the database and answer the same
browsers. Everything people do keeps working across them: sessions, requests, keep and undo, stored values. What an
older server can't do is enforce controls it doesn't know. A 0.4.x server, while it is up:

- **publishes without approvals**: `policy.everyone.approvals`, separation of duties (`approvers`, `approveRollouts`) and
  `policy.everyone.publishFrom: "dashboard"` are 0.5 settings, so an owner whose request lands on a 0.4 server makes
  a change global at once;
- **shows rollouts to everyone**: a change for everyone limited to some tenants or a percentage reaches every person
  whose page loaded through a 0.4 server;
- **ignores pauses** set with `liquid pause` or the dashboard (`LIQUID_PAUSED` too): requests it receives still run, and
  pages it serves still get the changes;
- **accepts deprovisioned people's sessions** until they expire, and doesn't check `owners.from`;
- serves the older `liquid.js` (without the newer change-runtime guards) to pages that load through it, and reports
  `/ready` as before (not ready while its database has trouble).

So: **finish the rollout before relying on any of these**, and in an incident during a rollout, finish (or undo) the
rollout first. The new servers make it visible: the dashboard shows a banner ("2 servers on 0.4.1 ignore approvals,
pauses and rollouts"), `GET /v1/admin/status` lists them in `olderServers` (`{ id, host, version }`), and answers to
setting an audience, pausing, deprovisioning and publishing under a policy carry
`warnings: ["2 servers on 0.4.x ignore …"]`. Those actions are never refused while older servers are up (an emergency
pause must always work); they take full effect as the last older server stops.

Other things that are safe across versions: stored values written by an older server still move the value's version (a
database trigger does it), so a newer browser's write based on an older value is refused as `stale-write` instead of
overwriting it; older records (audit entries and revocations kept in `kv` by 0.4) are copied into the new tables while
a 0.4 server is up, and removed from `kv` by the first pass that finds none, so a 0.4 server's audit view stays complete
during the rollout; secrets added or rotated during the rollout are handled ([Keys](deploying.md#keys-settings-as-code-and-privacy)).

## Before rolling back

Going back to the previous version is starting it on the same database. First:

1. **Let index builds finish.** A new version builds new indexes in the background after it starts; an older server
   starting meanwhile drops the half-built index (and stalls ~30 s at start while it waits for the build's lock). Run
   `liquid db migrate` with the new version (it returns when every index is built), or check that
   `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` returns nothing.
2. **Lift pauses you no longer want** (`liquid resume`): the older version doesn't see a pause set by the newer one,
   so the pause stays in the database and comes back, still in force, when you upgrade again.
3. **Know what the older version ignores** (the list above): approvals, rollouts, pauses and deprovisioning stop
   applying until you upgrade again. If one of them is what keeps a change contained (a change on 10 %, a paused
   project), switch the change off or delete it before rolling back: the older version understands that.
4. **The audit log**: entries written by the newer version live in its audit table, which the older version doesn't
   show. Nothing is lost: they are there again after the next upgrade, and `GET /v1/admin/audit` on a newer server lists
   them. Export them first (`GET /v1/admin/audit`) if you need them meanwhile.
5. **Secrets**: keep `LIQUID_SESSION_SECRETS` and `LIQUID_SETTINGS_KEY(S)` as they are, so the older servers can read
   the sessions and saved API keys the newer ones wrote. (If people are signed out after a rollback, or the dashboard
   asks for the API key again, the older version couldn't read them: people sign in again by themselves; save the key
   again.)
6. **Back up first** (as for an upgrade): a rollback should never need it, but it costs a minute.
7. **Remove the migrate step** when going back to 0.4.x: 0.4 has no `liquid db migrate`, so a Kubernetes init
   container or a compose `migrate` service running it with the old image fails, and the servers never start. Delete
   the init container ([the Kubernetes example](../examples/deploy/kubernetes.yaml)), or the compose service and the
   `migrate` entry in the servers' `depends_on`, as you change the image tags. `LIQUID_DB_MIGRATE=off` can stay (0.4
   ignores it).

## Browsers running an older liquid.js

Pages load `liquid.js` from your Liquid server, so they get the new version on their next load (the bare URL revalidates
with an ETag; `liquid.js?v=<version>` is cached forever). Copies that stay older: pages open for days, a cached service
worker, or a copy bundled into your app (`useliquid/client`). Each copy sends its version (`X-Liquid-Client`); to retire
old ones, set `client.minVersion` (or `LIQUID_MIN_CLIENT_VERSION`): their requests get `426 client-outdated` and they
reload when that interrupts nobody. Copies from 0.4.1 and older send no version, so once a minimum is set they count as
older too.

## 0.4 → 0.5

**Do before or with the upgrade**

- **Set `LIQUID_SESSION_SECRETS`** (`openssl rand -hex 32`). Without it a secret kept in the database signs sessions, so
  a database backup or replica is enough to sign one; 0.5 warns at start with PostgreSQL. Setting it during the
  rolling upgrade is fine: while 0.4 servers are still up, 0.5 servers sign with the database's secret, which those
  accept, and keep accepting sessions signed with it for `identity.sessionHours` after the last 0.4 server was seen
  (admin sessions excepted: they sign in again). Owners' and admin sessions are always signed with the secret from the
  environment (a database-signed session counts as a plain person's), so during a rollout that adds the secret owners
  may have to sign in again on 0.4 servers. Keep `LIQUID_SETTINGS_KEY(S)` the same on old and new servers: saved API
  keys are encrypted with it (0.4 servers are taken to have it), and keys saved under the database-derived key are
  re-encrypted once no 0.4 server is left. Later rotations are one rolling deploy too:
  `LIQUID_SESSION_SECRETS=new,old`, then drop the old one after `identity.sessionHours`
  ([Keys](deploying.md#keys-settings-as-code-and-privacy), with a two-step fallback). Rotate it after restoring an old
  backup too.
- **Name your admin tokens**: `LIQUID_ADMIN_TOKENS=ops:…` (the audit log and hooks then say `admin:ops` instead of
  "admin token"). Bare tokens keep working (named `token-1`…). Tokens from the environment always have the `admin` role:
  a `deployer` token for CI or an `auditor` token for your SIEM goes in `adminTokens` in the config file, its value from
  the environment (`{ "name": "ci", "token": "env:LIQUID_CI_TOKEN", "role": "deployer" }`;
  [Configuration](configuration.md#admin-access)).
- **Using the token Liquid generated, with PostgreSQL?** Set `LIQUID_ADMIN_TOKENS` (or `LIQUID_ADMIN_TOKEN`) to it
  before upgrading. 0.5 keeps only a hash of a generated token in the database and the token itself in the data folder;
  on a platform whose disk is wiped on deploy that file is gone after a restart, and a rollback to 0.4 finds no token it
  can use (0.4 reads the token itself from the database).
- **Prices for non-Claude models.** Budgets and the per-request cost cap count dollars; a model without a price counted
  as free and was never stopped. 0.5 warns (start, `liquid doctor`, dashboard): enter prices in Settings → AI provider →
  Advanced and limits (`ai.prices`).
- **Servers whose role doesn't own the tables**: run `liquid db migrate` with an owner role, then start the servers
  with `LIQUID_DB_MIGRATE=off` (a schema that is out of date then stops them with that instruction, instead of failing
  half-way with "must be owner of table").
- **A big audit log on PostgreSQL**: the first 0.5 server numbers the existing audit entries (a new `seq` column, so a
  security log system can follow them in order). That rewrites `liquid_audit` while holding its lock: seconds for a
  hundred thousand entries, longer for millions, during which audit writes from other servers wait. Run
  `liquid db migrate` in a quiet moment first (or shorten the log with `retention.auditDays`) if yours is large.

**What behaves differently**

- **`/ready` stays ready when the database has trouble.** It answers `503` only while the server starts (until its first
  database query) and while it shuts down; a database outage, a read-only failover or a full disk later answer
  `200 { ready: true, degraded: [...] }`, so a failover no longer takes every server out of the load balancer (and
  Liquid off every page). Requests that need the database answer `503` with `database-unavailable` /
  `database-read-only` / `database-full` and `Retry-After` instead of `500`. Alert on `liquid_database_up` and
  `liquid_database_read_only` rather than on readiness. `LIQUID_READY_STRICT=1` (`ready.strict`) restores the old
  behaviour.
- **A second server on the same SQLite data folder refuses to start**, naming the first (two used to run side by side and
  interrupt each other's requests). Run one server per SQLite file, or move to PostgreSQL; `LIQUID_ALLOW_SHARED_SQLITE=1`
  overrides it. Each server holds a lock on `<data dir>/liquid.db.lock` while it runs (released by the system when the
  process ends, crash included), so a second server is refused on the same machine even across containers (pid
  namespaces); servers on other machines, and 0.4 servers, are recognised by their heartbeats.
- **SQLite on a disk that is wiped on deploy is a warning at start**: loud on Heroku and Cloud Run (and a `liquid
  doctor` problem, exit 1), a warning on Render, Railway and Fly.io without a volume (a `liquid doctor` warning).
  `LIQUID_EPHEMERAL_OK=1` silences it.
- **Change code is checked more strictly** (on the server before any browser gets it, and again in the browser): changes
  may not create `script`, `iframe`, `frame`, `object`, `embed`, `base`, `meta`, `link`, `form`, `portal` elements
  (styles go through `ctx.css`), set `on…` handler attributes, `srcdoc`, `formaction`, `action`, `ping` or
  `javascript:`/`data:` links, call `.click()` or dispatch synthetic clicks (the new `ctx.click(el)` presses the app's
  own buttons, never a link or a form to another site; a scripted click on a change's own link to another site is
  cancelled), navigate away by assigning `location` (`ctx.navigate` does it), load anything from a host that isn't the
  page's or in `runtime.allowHosts` (`href` on a link is still fine; hosts are matched with their port: the page's own
  port, and `runtime.allowHosts` entries without a port mean ports 80 and 443 — write `host:8443`, or `host:*` for any,
  as for `functions.allowHosts`), or touch Liquid itself (`Liquid`, `liquidSettings`, the session token, Liquid's API
  (`/v1/admin/…`, `/v1/changes/…`; an app's own `/api/v1/…` is fine) and its server's address, `import()`). Names
  chosen at run time (`setAttribute(name, …)`, `attrs: { [name]: … }`, `document.createElement(tag)`, `obj[name]()`,
  computed keys on `window`/`document`) are refused. Changes saved earlier are not checked again where they are: they
  keep running, and only the browser's guards apply (a change that asks `ctx.create`/`ctx.like`/`ctx.patch` for a refused element or
  attribute is switched off with `Refused: …`, which starts a repair like any crash; the repaired version follows the
  new rules). Markup with refused parts loses just those parts (a `<form>` keeps its contents). In markup a change
  inserts, the browser also drops every `<style>` element and strips `url()`, `image-set()` and `@import` in `style`
  attributes and `srcset` candidates that point to another origin (it doesn't know `runtime.allowHosts`: put such
  styles in the change's CSS); a change's timers take functions only (`setTimeout("code")` switches it off).
  **`liquid project
  import` does check every change it brings in** with the new rules: an export whose changes call `.click()` or load
  CSS from another host or port (`url(https://cdn.example.net:8443/…)` without `runtime.allowHosts`) is refused there
  and the command exits 1, so a staging → production pipeline stops. Fix those changes on staging (ask for them again,
  or list the host with its port in `runtime.allowHosts`) before the production import. The agent's new changes
  follow the rules ([Security](security.md)).
- **AI settings in the dashboard**: owners (without an admin role) may change the provider, model, effort, the
  provider's key and its cloud location (region, project, resource, API version); addresses and headers, prices,
  budgets, concurrency, queue, timeouts and token/turn limits need an admin (`403 admin-only-setting` with `fields`;
  the dashboard's unchanged fields pass; an owner testing a typed address gets it too, `fields: ["baseUrl"]`).
  Settings for every project (`scope=server`), or a test at an address you type, need an admin with access to all
  projects: an admin limited to some projects gets `403 forbidden-scope`. Saved settings that change the provider or its address no longer reuse the configured API
  key, `headers`, `authHeader` or `extraBody` (the key from the environment went to whatever address was typed in):
  save the key with them. Test requests from the dashboard never show the provider's
  reply body, and provider errors have keys and tokens masked.
- **`ai.maxConcurrent` of a project** limits only that project, within the server's own value (a project's larger value
  used to decide how many requests the whole server ran).
- **`functions.allowHosts` entries without a port allow ports 80 and 443 only** (any port before). Write
  `api.example.com:8443` for another port, or `api.example.com:*` for any. Names that resolve to Liquid's own listen
  address on its port (`localhost.`, say) are refused unless that IP is listed; each `ctx.fetch` connects only to the
  addresses it checked (no DNS rebinding between the check and the connection; through `HTTPS_PROXY` the proxy resolves
  names). A redirect chain shares one timeout (`functions.limits.fetchTimeoutMs`) instead of one per hop.
- **Limits**: a request's page context is capped at 512 KB (`limits.runContextKb`; `413 context-too-large`); a server
  near its memory limit, or holding `limits.queuedMb` (256) of queued requests, answers `503 overloaded`; signed-out
  guests get their own queue share and caps (`limits.guestQueued`, 10 per project; `limits.guestPerAddress`, 3 per address;
  `429 too-many-guest-runs`). A change may have at most 20 routes of at most 256 characters each (an existing route
  longer than that never matches any more, and the server names such changes at start: shorten them in the dashboard);
  a page address (or hash, or query) longer than 2048 characters matches only routes for every page. Matching takes
  time in proportion to the path (a pattern with many `**` could freeze the server before).
- **A failing AI provider** is no longer retried by every request: after 3 transient failures in a minute (or a 429/503/529
  with `Retry-After`) Liquid stops calling it for a while and uses `ai.fallback` at once, or answers `503
  ai-unavailable` with `Retry-After` (`ai.breaker: false` turns it off). With `ai.fallback` set, the first provider gets
  one retry at most (none for a reply that timed out) before the fallback. While the breaker is open (no fallback),
  automatic repairs wait for it (up to 10 minutes) instead of failing; a repair it can't do uses no attempt and sends
  no `repair-failed` alert.
- **HTTP**: `/v1` JSON answers default to `Cache-Control: private, no-store`, `Vary` headers are merged (compressed
  answers keep `Origin`), and answers that depend on who asks carry `Vary: Authorization` (see
  [CDNs and caching](deploying.md#cdns-and-caching), and exclude Liquid from your app's service worker). A change's code
  (`/v1/code/…`) is served openly only for versions that are live; other versions need the signed link the server
  gives (`codeUrl`), valid for an hour. Browser copies older than 0.5 on strict-CSP pages load previews from the plain
  address: `client.signedCode: false` keeps that working until they are gone.
- **Alerts** escape text that comes from people and the agent for each channel, so a request can't ping `@channel` or
  plant links: Slack (and Slack-compatible endpoints: Mattermost, Discord's `/slack`): `&`, `<`, `>` escaped and
  `<!channel>`, `<@…>`, `<#…>` removed; Teams and Discord: Markdown link syntax escaped, `@everyone`/`@here` defused,
  Discord gets `allowed_mentions: none`; Google Chat and your own endpoint: angle brackets replaced by look-alikes.
  Fields named `channel`, `username`, `icon_*`, `blocks`, `attachments`, `embeds`, `content` are no longer passed
  through from callers.
- **`Liquid.core` is undefined unless debugging is on** (`liquidSettings.debug = true`, `data-debug`, or `?liquid=debug`
  for people who aren't owners): use `Liquid.session`, `Liquid.adminPause`, `Liquid.approvals()` / `approve()` /
  `reject()` instead ([Browser API](browser-api.md)). The session answer (`Liquid.on('session')`, `Liquid.session`) no
  longer carries the session token, and owners' sessions are no longer kept in `sessionStorage` (each page load signs
  them in). Owner powers called from page code (`Liquid.makeGlobal`, `approve`, `reject`, restoring, removing or keeping
  a change for everyone) ask the owner to confirm in the widget; without a widget they fail with `needs-confirmation`
  unless `ownerApi: 'trusted'` (only for apps with no user-written content and a strict CSP).
- **The widget's default `z-index` is 2147483647** (the highest; it was 2147483600), so a cookie banner or chat widget at
  the maximum no longer covers the Keep button (Liquid is added to the page last, so it wins the tie). `data-z-index`
  still sets your own.
- **Pages with `<base href>`** (Angular apps, apps under a sub-path): the agent now sees the app's relative API paths and
  links as the browser resolves them (against the base URL, not the page's address), and `ctx.navigate` / `ctx.api`
  resolve relative URLs the same way.
- **Buttons a change adds no longer submit the page's form**: they are `type="button"` unless the change says
  otherwise, and copying the look of a submit button (`ctx.like`) makes a plain button. Pages built as one big form
  (ASP.NET WebForms, SharePoint, JSF) used to post back when someone clicked one.
- **The start banner always shows `Storage`**, for SQLite too, and `liquid doctor` checks the server `LIQUID_URL` (or
  `--server`) names, base path included, instead of always `localhost`.
- **`allowAnyProject` is off when `projects` is configured and identity is signed.** A page whose `data-project` isn't
  configured gets 404 "Unknown project". Before, any name started a new project with budgets of its own (a mistyped
  attribute silently split your data; an invented name dodged budgets). Add every project to `projects`, or set
  `allowAnyProject: true` to keep the old behaviour. Open identity, or no `projects`, behaves as before.
- **Per-person budgets count across all projects** for the same person id (one person no longer gets a fresh budget per
  project). New optional limits: `ai.budgetPerDayUsd` (the whole server), `ai.budgetPerTenantPerDayUsd`,
  `ai.budgetPerOwnerPerDayUsd` (owners were unlimited, and stay so unless you set it). Refusals carry a code
  (`budget-person`, `budget-server`…) and an alert `budget-warning` goes out at 80 %.
- **A generated admin token is kept only as a hash** in the database (it used to be stored as is). The token itself is
  in `<dataDir>/admin-token` on the server that created it, and printed once; `liquid token` reads it. A token you set in
  the environment or config is unaffected.
- **No AI model set up** now answers `503 ai-not-set-up` at once with a clear message, instead of a request that failed
  with "ran into a problem".
- **Unknown options are reported** at start and by `liquid doctor`, with a suggestion; an unknown `ai.provider` stops the
  server (it used to fail later, on the dashboard's settings pages).
- **Config values are checked at start**, as the JSON Schema describes them. Accepted now: numbers written as text for
  every numeric option, and comma-separated text for `origins`, `trustProxyFrom`, `functions.allowHosts` (and a
  connector's), `privacy.redact`. Refused now: numbers outside their range (`0` still means "the default" where it
  did), `database.ssl` values other than the mode words or `true`/`false` (an object used to fail only when connecting),
  a mistyped `ai.effort`, a `basePath` that isn't text, `identity.claims` values that aren't claim names, two hooks with
  the same `id`. A config that relied on a refused value now stops with a message saying what to change; `liquid
  doctor` shows the same message before you deploy.
- **Open identity on a server listening on every interface** is a warning at start and a `liquid doctor` problem.
- **`liquid db copy` copies every table** (the audit log, revoked sessions and queued hook deliveries used to stay
  behind) and skips only the tables that describe running servers.
- **Backend signatures**: helpers given the method and path accept v3 and the v2 that 0.4 sends, never pre-0.4 v1
  (upgrade those servers, or call without method/path). Once every server runs 0.5, `minVersion: 3` refuses v2.
- **The browser** retries a lost request with the same id (the server answers it once), treats a second request while
  one runs as "attach to it" (`409 run-active`), and turns changes off when an admin pauses Liquid ([Deploying](deploying.md#incidents-turning-changes-off)).
- **Admin API responses are normalised** (once, in 0.5). People, runs, requests, the email outbox, function runs,
  health reports, promotions and servers used to come back as raw database rows; now they look like changes always
  did: camelCase names (`last_seen` → `lastSeen`, `first_seen` → `firstSeen`, `cost_usd` → `costUsd`, `user_name` →
  `userName`, `started_at` → `startedAt`, `finished_at` → `finishedAt`, `created_at` → `createdAt`, `to_addr` → `to`,
  `pr_url` → `prUrl`), booleans for flags (`owner`, `anonymous` were `0`/`1`), parsed JSON (`claims` and a function
  run's `result` were strings) and epoch milliseconds everywhere: a person's or project's export now has `exportedAt`
  in milliseconds and the ISO string in `exportedAtIso`. Scripts reading these lists need the new names
  ([API](api.md)).
- **Admin lists page.** Every list takes `?limit=` (1–1000) and `?after=`, and answers `nextAfter` (`null` on the last
  page); the default page sizes are as before, so a script that read one page and stopped should follow `nextAfter`.
  The audit log's follow cursor (`?after=`) is now a sequence (`s:…`) that survives pruning; an entry id still works.
- **Every error has a code** (`{ error, code }`), and every `429` a `Retry-After`. Branch on `code`.
- **PATCH bodies are checked.** `PATCH /v1/admin/changes/{id}` and `PATCH /v1/changes/{id}` refuse unknown keys and
  wrong types with `400 bad-request` (`{"enabled": "false"}` used to switch a change on); a request that changes nothing
  answers `{ ok: true, unchanged: true }` with no audit entry or hook.
- **Approving twice is fine**: the same approver again gets `{ ok: true, already: true }`; a request already decided the
  other way is `409 approval-decided`.
- **An approval is never lost**: an approved request is marked `applying` until it is applied; if the database or the
  server fails in between, approving again applies it, and a cleanup pass applies it within a minute (applying twice
  makes no second copy). A new request for that change meanwhile gets `409 approval-applying`. The approvals list shows
  such a request with `state: "applying"`.
- **Hooks** deliver strictly in order per receiver (a failing delivery holds the receiver's later ones until it
  succeeds or is given up on), and bodies gain `id` (the event: the same on every retry; de-duplicate by it rather than
  by `X-Liquid-Delivery`) and `seq`. New events `request.created` and `change.suggested` reach hooks without an `events`
  list. Give each hook an `id` so queued deliveries survive a URL change.
- **`policy.ask.who: []` is refused at start** (it let everyone ask); `"owners"` means only owners. **`/orders/**` now
  matches `/orders`** too, in `policy.ask.routes`, `context.rules` and change routes.
- **Exports carry each change's rollout audience**, and imports apply it (a change on 10 % in staging used to reach
  everyone in production); `liquid project import --tenant-map` / `--drop-tenant` translate tenant ids.
- **`liquid.js?v=<another version>`** is no longer cached forever: a tag pinned to an old version gets the current file
  with `no-cache` ([SRI](deploying.md#subresource-integrity-sri)).
- **The page**: crawlers and prerenderers get no Liquid; `?liquid=disabled` and `data-disabled` turn it off for tests;
  the widget is masked for session replay tools (`data-recordable` to record it); its fonts load when the panel first
  opens; errors in a change's timers count as the change's (and stop reaching your error tracker); a Trusted Types or
  CSP refusal is an `environment` problem, not a crash, and starts no repair ([Browser API](browser-api.md)).
- **`liquid check`** works from any CI origin (the page's requests to Liquid go through the CLI), and `admin.origins`
  can keep the admin API away from the widget's `origins` (default: as before).
- **The CLI** checks the Node.js version before anything else (`Liquid needs Node.js 22.13 or newer (this is X)`), and
  has new commands: `liquid db migrate`, `liquid pause` / `resume`, `liquid tenant erase`, `liquid project delete`.

**New, all off until you turn them on**

Admin roles, per-project tokens and address limits (`adminTokens`, `admin.from`, `admin.rules` for dashboard sign-in by
group); separation of duties (`policy.everyone.approvers: "owners"`, `approveRollouts`); the audit stream to a SIEM
(`hooks` with `audit` events, `GET /v1/admin/audit?after=`); `metrics.from`; the emergency pause; tenant offboarding.

---
[Docs home](README.md) · [Deploying](deploying.md) · [Production](production.md) · [Configuration](configuration.md) · [Errors](errors.md) · [CLI](cli.md)
