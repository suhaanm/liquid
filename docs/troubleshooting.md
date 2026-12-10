# Troubleshooting

Start with `liquid doctor` in your app's folder (on a server: where Liquid runs, with `LIQUID_URL` set to its address).
It checks Node, the AI provider in effect, the config, the storage (a disk wiped on deploy, several servers on one
SQLite file, a data folder Liquid can't write), source access, data connectors and whether the server is running and
ready, and says what to do about anything that's wrong. `liquid doctor --ai` also sends one small request to the AI
provider.

## Installing

**`liquid: command not found` right after installing.** The installer added Liquid's folder to your shell profile; open a new
terminal, or run the `export PATH=…` line it printed.

**"Liquid needs Node.js 22.13 or newer".** Liquid stores its data with Node's built-in SQLite, which arrived in 22.13. Install a
current Node from [nodejs.org](https://nodejs.org/en/download) (or `brew install node`, or `nvm install 22`).

**`npm install -g` fails with `EACCES`.** npm's global folder needs root on your system. Use the install script, which installs
into `~/.useliquid` instead. Don't use `sudo npm install -g`.

**The install is large or slow.** `npm install -g useliquid` includes the Claude Code binary that can ship with the Claude Agent
SDK (a 190 MB download) as an optional dependency, and npm doesn't let global installs skip it. The install script leaves it out;
Liquid then uses the `claude` on your PATH, or an API key.

**Windows.** The `liquid` command installs with `npm install -g useliquid`, but Liquid is developed and tested on macOS and Linux.
WSL is the most reliable way to run it on Windows today.

**Uninstall.** If you used the install script: `curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh -s -- --uninstall`
(it removes `~/.useliquid` and the PATH line). With npm: `npm uninstall -g useliquid`. Each project's data stays in its
`.liquid/` folder.

## The orb doesn't appear

- Check the page has the script tag (view source) and that `http://localhost:4400/liquid.js` loads in a new tab while
  `liquid dev` is running.
- Look in the browser console. A CORS error means the page's origin isn't in `origins` (the default allows any
  `localhost` port); add it in `liquid.config.json`.
- If the app sends a Content-Security-Policy that lists hosts, add the Liquid server to `script-src` and `connect-src`
  (Liquid works with nonce and `strict-dynamic` policies too).
- A live site can't load scripts from your machine's `localhost`: deploy Liquid next to it over HTTPS
  ([Deploying](deploying.md)).
- Something already in the bottom-right corner? The orb moves clear of it; drag it to another corner, or set
  `data-position`.
- Add `?liquid=on` to the URL if safe mode was switched on (`?liquid=off` loads the app with no changes).
- **Only some people see it?** With `policy.ask`, people who may not ask (by claims or on that page) don't get the orb;
  owners always do. Check `policy.ask.who` and `routes` ([Governance](governance.md)).
- **Paused?** After `liquid pause --scope all`, owners see "Liquid is paused by an admin" and nobody can ask:
  `liquid resume`.

**"Liquid could not reach the server … Failed to fetch".** Either Liquid isn't running at that address, or it is and the
browser refused the answer: the page's origin is missing from `origins` (or `LIQUID_ORIGINS`), or the page's
Content-Security-Policy doesn't allow the Liquid server in `connect-src`. Browsers report both as a failed fetch, not as a
refusal; the server logs a refused origin ("refused a request from … it is not in "origins"", once every 10 minutes per origin), and the browser
console shows the CORS or CSP error. Add the origin (exactly as the address bar shows it, port included), or the server to
`connect-src` (and `script-src`, `font-src`).

**A page shows no changes, or different ones, from the rest of the app.** Its `data-project` differs (a typo, or a page
without the attribute, which uses the page's host as its project). Each project has its own changes. Fix the attribute;
with `projects` configured and signed identity, an unknown project is refused (404 "Unknown project") instead of
silently starting a new one ([Configuration](configuration.md#projects-origins-and-who-may-embed-liquid)).

## Requests don't run

**"No AI model is set up yet" (owners) / "Liquid isn't ready yet: the app's owner still has to choose an AI model"
(everyone else).** Open the dashboard (the link `liquid dev` prints, or `liquid token`), go to **Settings → AI provider**,
choose a provider, paste a key, press **Test connection**, then **Save**: the next request uses it. On your own machine,
running `claude` once and logging in works too. `liquid doctor` says what is missing.

**The server won't start: "unknown AI provider "…" (did you mean "…"?)".** `ai.provider` (or `LIQUID_PROVIDER`) names a
provider Liquid doesn't have; the message lists the ones it does. Fix the spelling, or remove it to let Liquid choose
(`auto`).

**Budgets don't stop anything ("AI budgets are not enforced: Liquid has no prices for model …").** Liquid counts dollars,
and knows prices for Claude only. Enter the model's prices (dollars per million input and output tokens) in Settings → AI
provider → Advanced and limits, or `ai.prices`.

**"Liquid could not sign in to Claude Code".** Run `claude` in a terminal and log in, then try again. Or choose an API provider in
Settings. `liquid doctor` shows which Claude Code binary Liquid uses.

**Test connection fails with a model.** Liquid needs a model that supports tool calling. Small local models often don't call
tools reliably; try a larger one, or another provider.

**"You have reached today's limit for changes".** Each person has a daily budget (`ai.budgetPerUserPerDayUsd`, default $10), adjustable in
Settings → AI provider → Advanced and limits. **"Guests have reached today's limit"**: signed-out visitors share one
budget (`ai.budgetGuestsPerDayUsd`, default $5). **"This request reached its cost limit"**: one request stopped at
`ai.maxCostPerRequestUsd` ($10).

**"Rejected before testing: … is another site; a change may link to it but not load anything from it".** Changes may
not load images, styles or frames from other origins (it would send people's data there). Use a file from your app, or
list a CDN you trust in `runtime.allowHosts`.

**The agent can't read our code for regular users.** By design: `source.agentAccess` is `owners` by default. Set it to
`everyone` if your source holds nothing your users shouldn't see.

**A change for everyone shows "Needs attention" after an app release.** Liquid repaired it, and the repaired version waits
for an owner: open it in the dashboard, look at the newest version and use it (or set `repair.applyGlobal: "auto"`).

**"Liquid's AI service is unavailable right now. Try again in a few minutes." (`ai-unavailable`, 503).** The provider failed several times in a row (or
said to come back later), so Liquid stops calling it for a while instead of making every request wait through retries;
`Retry-After` says when it tries again, and one request then tests it. Check the provider's status page. With a second
provider in `ai.fallback`, requests go there meanwhile. `ai.breaker` tunes it (or `false` turns it off); the metric
`liquid_ai_breaker_open{provider}` shows when it is open.

**"Publish from the dashboard" instead of Apply for everyone (`publish-from-dashboard`).** The project sets
`policy.everyone.publishFrom: "dashboard"`: changes for everyone are made, approved and kept from the dashboard, not
from the app's pages. Open the dashboard (the widget links to it). Getting `403 publish-from-dashboard` in the dashboard
itself means Liquid shares the app's origin (served under a path prefix of the app's domain), or `publicUrl` names
another host than the one in the browser: serve Liquid on its own origin (`https://liquid.example.com`) and set
`publicUrl` to it.

**The widget says "Liquid can't do that while something covers it".** An owner power (Apply for everyone, Keep of a
change for everyone, restoring or deleting one, Confirm on a request from the page's code) was clicked while the widget
wasn't fully shown: something of the page's lies over it, or the page (or an ancestor) makes it partly transparent
(`opacity` or `filter: opacity()` under 0.9). Move it out of the way, or leave the widget's layer alone (`--liquid-z`,
`data-z-index`). The check is there so a page can't trick an owner into confirming something invisible.

**"Many guests are asking right now. Sign in, or try again in a minute." (`too-many-guest-runs`, 429).** Signed-out guests share a small queue per
project (`limits.guestQueued`, 10; `limits.guestPerAddress`, 3 per address), so a crowd of guests can't hold every slot. Sign in, or wait.

## The server

**The server stops when the terminal closes.** It stops gracefully on SIGHUP, as on SIGTERM. To keep it running, start it
under a process manager (systemd, pm2, your platform), or with `nohup`.

**`Port 4400 is in use`.** Another Liquid (or something else) is running. Stop it, or use `liquid dev --port 4500` and point the
script tag at that port (`liquid init --server http://localhost:4500` does both).

**The dashboard asks for an admin token, or says "That token was not accepted".** Open it with the link `liquid dev` prints (it
carries the admin token after `#token=`), or run `liquid token`. On a server the token is `LIQUID_ADMIN_TOKEN`.

**"database disk image is malformed" after restoring a backup.** The backup was copied over `liquid.db` while a
`liquid.db-wal` from before was still there (after a crash or an unclean stop), and SQLite replayed it into the backup.
Take a fresh copy of the backup and restore it with `liquid db restore <backup.db>` (it moves the old files aside first),
or delete `liquid.db-wal` and `liquid.db-shm` before copying.

**Changes from before are gone.** Liquid keeps everything in the project's `.liquid/` folder (or `LIQUID_DATA_DIR`). On a server,
make sure that folder is on a persistent disk. The start banner's `Storage` line says where the data is; Liquid warns at
start (and `liquid doctor` reports it) when SQLite is on a platform that wipes the disk on deploy (Heroku, Cloud Run;
Render, Railway or Fly.io without a volume). Use PostgreSQL there, or attach a volume ([Deploying](deploying.md#sqlite-disks-that-dont-survive-a-deploy)).

**The server won't start: "Another Liquid server is using this SQLite database".** A second server was started on the
same data folder (`docker compose --scale`, a Kubernetes rolling update with `maxSurge`, a systemd unit started twice,
`liquid dev` in a second terminal). SQLite takes one server: two would mark each other's requests as interrupted and
never see each other's settings. Stop the other one (the message says which), use `replicas: 1` with the `Recreate`
strategy on Kubernetes, or move to PostgreSQL for several servers (`liquid db copy`). A server that crashed doesn't
count (its process is gone, or, on another machine, its heartbeat stops moving), so a restart after a crash works.
`LIQUID_ALLOW_SHARED_SQLITE=1` starts anyway. `liquid doctor` reports several live servers on one file.

**The server won't start: "Liquid could not open its SQLite database … unable to open database file" (or "attempt to
write a readonly database").** The user Liquid runs as can't write the data folder: a volume created by root, an
OpenShift random user id, a read-only mount. The message names the file, `LIQUID_DATA_DIR`, the user and group Liquid
runs as and the folder's owner. Give the folder to that user (`chown -R 1000:0 /data` for the image's `node` user,
`fsGroup: 1000` in Kubernetes; on OpenShift the image's folders are group-writable for group 0 already), or point
`LIQUID_DATA_DIR` at a writable folder. `liquid doctor` checks it too.

**A request still showed "running" after a database restart or failover, and new ones got "already running".** Fixed in
0.5: a request that ends while the database is away keeps trying to save its result until the database is back, a
cancel while it waits is saved too, and each cleanup pass marks this server's requests that are no longer running as
interrupted. If you still see one, it was started on a server that stopped: another server marks it interrupted within
a minute.

**The log says "this server was paused for N s (its timers did not run)".** The process got no CPU for that long
(SIGSTOP, a laptop asleep, a host that throttles CPU between requests, a container frozen by its platform). Heartbeats,
cleanup, scheduled functions, hooks, alerts and AI requests all stop meanwhile, and other servers may end its requests
as interrupted (they stay ended when it resumes). On Cloud Run give the service CPU that is always allocated
(`gcloud run services update <service> --no-cpu-throttling`, and keep one instance; [Deploying](deploying.md#platforms)).
Said at most once an hour; `liquid_timer_stalls_total` counts them.

**The log says "could not save run … trying again until it lands".** The database was away when a request ended;
Liquid retries (1 s doubling to 30 s, at once when the database answers again) and the person can start a new request
meanwhile (Cancel saves it at once). "run … was ended elsewhere": another server ended it as interrupted while this one
was paused or cut off; that stands.

**Sign-ins fail with "User token rejected".** The server logs the reason once a minute (`sign-in rejected: token issuer …
is not accepted`, `audience`, `no key with id …`): compare it with `identity.issuer`/`audience`/`jwksUrl`, and run
`liquid doctor`, which also flags misspelled options (`audiance`). In a multi-tenant app a token without the tenant claim
is refused (`identity.tenantOptional` allows it).

**Liquid and the app's dialogs.** While a modal `<dialog>` or fullscreen element is open, Liquid moves inside it (into the
top layer, where the browser supports popovers), and it follows focus traps (Radix/shadcn, MUI, Headless UI, Bootstrap,
focus-trap, react-focus-lock) into their container, so it can be typed into and clicking it never closes the dialog. If an
unusual dialog still takes focus back, note it in an issue, and ask for the change with the dialog closed in the meantime.

## Deployments

**The widget works but answers arrive slowly, or "live updates are blocked on this network; polling instead" in the
console.** Something between the browser and Liquid holds server-sent events back (a corporate proxy, a CDN, a rewrite
that buffers). Liquid falls back to polling by itself, so everything works; for instant updates, turn buffering off for
`/v1/stream` and `/v1/runs/*/events` (see [Deploying](deploying.md#behind-a-reverse-proxy)).

**Behind a proxy that rewrites paths, the dashboard is blank or the widget calls the wrong URL.** Tell Liquid its public
address: `LIQUID_PUBLIC_URL=https://app.example.com/liquid` (or `LIQUID_BASE_PATH=/liquid`), and load the script from that
address. The widget takes its server from the script's own folder.

**"Origin … is not allowed".** Add the app's origin to `origins` (or `LIQUID_ORIGINS`, comma-separated; `https://*.example.com`
patterns work). Serving Liquid under the app's own domain avoids cross-origin requests altogether.

**People are signed out at random, or "bad token signature" with several servers.** Each server must use the same
storage: with several servers, give them one PostgreSQL database (`LIQUID_DATABASE_URL`). If they deliberately use
separate databases, set the same `LIQUID_SESSION_SECRET` on all of them. During a rolling deploy that adds or rotates
`LIQUID_SESSION_SECRETS`, 0.5 servers sign only with a secret every live server accepts; servers older than 0.5 accept
only the database's secret, so add the secret in its own deploy after the upgrade, or rotate in two steps (`old,new`
everywhere, then `new,old`; [Keys](deploying.md#keys-settings-as-code-and-privacy)).

**Schedules run twice, or a setting saved in the dashboard doesn't apply on every server.** The servers don't share a
database. Point them all at the same `LIQUID_DATABASE_URL`.

**Scheduled functions don't run on Cloud Run (or any platform that scales to zero), requests end with "interrupted" and
then finish anyway, hooks and alerts arrive late.** The platform gives the container CPU only while it answers a
request. Keep at least one instance running with CPU always allocated; the full list of what stops without it is in
[Deploying](deploying.md#platforms).

**"Could not connect to PostgreSQL".** Liquid waits up to a minute for a database that is still starting, then stops with
the reason:
- `connect ECONNREFUSED` / `timeout`: nothing answers at that host and port (wrong host, the database isn't running, a
  firewall or security group, or in Docker `localhost` meaning the container itself: use the service name).
- `database "…" does not exist`: create it (`createdb liquid`, or your provider's console); Liquid creates its tables,
  not the database.
- `password authentication failed`, `no pg_hba.conf entry`: the user, password, or the server's allowed addresses.
- TLS errors: managed databases usually need `sslmode=require` (or `LIQUID_DATABASE_SSL=require`); add the provider's CA
  with `LIQUID_DATABASE_CA` to verify it.

**"The database schema is out of date: run `liquid db migrate`…" or "must be owner of table …".** The server's database
role may not change the schema. Run `liquid db migrate --database-url <owner role URL>` once with each new version, and
start the servers with `LIQUID_DB_MIGRATE=off` ([Deploying](deploying.md#storage)).

**`liquid doctor`: "identity is open and Liquid listens on every interface".** Anyone who can reach the server can claim
to be anyone, an owner included. Use signed identity (`LIQUID_IDENTITY=signed` with `LIQUID_SECRET` or `LIQUID_JWKS_URL`;
[Production](production.md)), or `LIQUID_HOST=127.0.0.1`.

**`liquid doctor`: "LIQUID_SESSION_SECRETS is not set".** Without it, Liquid keeps a session secret in its database, and
anyone who can read the database (a backup, a replica) can sign sessions. Set it (`openssl rand -hex 32`); people sign in
again once.

**`liquid check --on-server` answers 501 "liquid check needs Playwright".** The browser runs where the server runs, and
the Docker image has no browser. Run `liquid check` from CI (with `npm i -D playwright`), where the browser runs locally.

**`liquid check` says "the page's Liquid was refused by a Liquid server for its origin".** The checked page loads Liquid
from a server other than the one given to `--server` (its script tag's `data-server`, say), and that server doesn't
allow the CI page's origin. Requests to the server named with `--server` go through the CLI and need no origin; pass the
server the page really uses as `--server`. "Liquid did not start on this page" means the tag never loaded (a build
without it, `?liquid=disabled` in `--url`) or the page blocks it.

**End-to-end tests hang on `waitUntil: 'networkidle'`, or `getByRole` finds the widget too.** Liquid keeps a live
connection open and adds its own button and live region. Turn it off for those tests (`?liquid=disabled`, `data-disabled`,
or block `liquid.js`): see [Tests](testing.md#your-apps-own-tests-lighthouse-and-screenshots).

**The `integrity` check fails for `liquid.js` after an upgrade.** The tag pins the old version's hash; the server serves
its own version. Update the tag's `?v=` and `integrity` from `GET /liquid.js.json` with each server upgrade
([SRI](deploying.md#subresource-integrity-sri)).

**"PostgreSQL … already has tables named like Liquid's that are not Liquid's".** Liquid shares a database (and schema)
with your app, and the app has a table with one of Liquid's names (`users`, `jobs`, `settings`, `requests`,
`notifications`…). Liquid stopped rather than add columns to it. Give Liquid a schema of its own,
`LIQUID_DATABASE_SCHEMA=liquid` (or `?schema=liquid` in the URL), or a database of its own. If Liquid already has data in
this schema (it ran here before, and an upgrade added a table the app also has), move Liquid's tables first, leaving out
the app's tables the message names, then set the schema:

```sql
CREATE SCHEMA liquid;
-- each of Liquid's tables (their indexes and sequences move with them):
ALTER TABLE changes SET SCHEMA liquid;  ALTER TABLE versions SET SCHEMA liquid;  ALTER TABLE runs SET SCHEMA liquid;
-- … users, hidden, store, health, snapshots, requests, notifications, outbox, fn_runs, promotions, kv, data_log,
--   settings, instances, presence, claims, bus, jobs
```

**"The schema "liquid" was not applied".** A connection pooler between Liquid and PostgreSQL drops the setting that
carries the schema (PgBouncer with `ignore_startup_parameters = options`, transaction poolers), so Liquid would have put
its tables in the app's schema; it stopped instead. Connect Liquid to the database directly or through a session-mode
pool, use a database of Liquid's own (no schema needed), or, if the database user is used by Liquid alone, set the
schema on the user: `ALTER ROLE liquid_user SET search_path = liquid`.

**`/ready` says `"degraded": ["database is read-only"]` after a database failover, or requests get `503
database-read-only` ("cannot execute … in a read-only transaction").** The database Liquid reaches is read-only: a
replica (Aurora and RDS failovers leave old connections on the former primary for a moment) or a provider's read-only
mode (out of disk or quota). Liquid replaces its connections when it notices, so after a failover it recovers by itself
within seconds; if it stays read-only, check that `LIQUID_DATABASE_URL` points at the primary (writer) endpoint, not a
reader. `/ready` stays 200 meanwhile, so pages keep their changes (`LIQUID_READY_STRICT=1` makes it 503).

**Requests fail with `503 database-unavailable` while `/ready` is 200.** The database stopped answering (a restart, a
failover, too many connections). By design the server stays in the load balancer, so pages keep loading Liquid and
their cached changes; requests that need the database are retried by the widget. Look at the database, and alert on
`liquid_database_up`.

**The container doesn't answer on Cloud Run, Heroku, Render or Railway ("failed to listen on PORT").** Liquid listens on
the `PORT` the platform sets, on every interface. Images up to 0.4.1 set `LIQUID_PORT=4400`, which hid it: update the
image, or set the platform's port to 4400. Don't set `LIQUID_PORT` yourself on those platforms.

**Indexes are missing, or a "could not build the database index" warning.** Indexes that an upgrade adds are built in the
background by one server at a time, after it starts, and tried again later if a long transaction kept them waiting (a
report, `pg_dump`). Nothing needs doing; a server restart also tries again. Behind a transaction pooler (PgBouncer,
Supabase :6543, Neon's `-pooler` host) a build may be cancelled by a timeout set on another pooled connection
("canceling statement due to statement timeout"): set `LIQUID_DATABASE_DIRECT_URL` to the direct address, or run
`liquid db migrate --database-url <direct URL>` once.

**`liquid doctor` says "no Liquid server answers at http://localhost:4400" although it runs.** Doctor checks this
machine's port unless told otherwise: on a server behind a proxy or under a path, set `LIQUID_URL` (or `--server`) to the
address with its base path (`LIQUID_URL=https://app.example.com/liquid liquid doctor`).

**Requests to the AI time out behind a corporate firewall.** Set `HTTPS_PROXY` (and `NO_PROXY` for internal hosts), and
`NODE_EXTRA_CA_CERTS` if the proxy inspects TLS. `liquid doctor --ai` sends one test request.

**"This page enforces Trusted Types and does not allow Liquid's policy".** Add `liquid` to the page's `trusted-types`
directive (or set `data-trusted-types` to a policy name it allows). For a strict Content-Security-Policy, allow the Liquid
server in `script-src` and `connect-src`; nothing else needs loosening.

**"Liquid couldn't open. Check your connection, or reload the page."** The widget's panel (`liquid.panel.js`) loads the
first time someone opens it, and it couldn't. The console says why (`[liquid] the panel could not load: …`). Usually:
the person is offline (the toast says so, and the next click tries again); `script-src` doesn't allow where `liquid.js`
comes from, or the page's nonce isn't on Liquid's tag; Trusted Types without Liquid's policy (above); a self-hosted copy
of `liquid.js` without `liquid.panel.js` next to it and no reachable Liquid server (`data-server`), or on another origin
without CORS headers ([Self-hosting](deploying.md#self-hosting-liquidjs)); or a `liquid.js` from another version than
the panel (a page left open across a server upgrade, a CDN that kept an old copy): the browser refuses a panel whose hash
doesn't match, and reloading the page fixes it. `window.__liquidPanel was already taken` means a script on the page
defined that name before Liquid loaded; the panel then never loads, by design.

**Clicking a button a change added reloads the page, or posts the form (ASP.NET WebForms, SharePoint, JSF, APEX).**
Those pages put everything inside one `<form>`, and a `<button>` without a type submits it. Since 0.5 buttons made with
`ctx.create` are `type="button"` (unless the change sets a type), and `ctx.like` copying a submit button makes a plain
button, also for changes made before. A change that writes its button as HTML of its own may still submit: ask for the
change again (the agent is told to keep buttons from submitting forms).

**An image or background from a CDN shows in a change's CSS but not in its markup.** Since 0.5 the browser strips
`url()`, `image-set()` and `@import` in `style` attributes, and `srcset` candidates, that point to another origin from
markup a change inserts, and drops `<style>` elements there; `runtime.allowHosts` applies to the change's CSS (and
`ctx.css`). Ask for the change to put that style in its CSS, or serve the file from your app.

**A change's writes to our API fail with 403 or 422 (CSRF).** Liquid sends the token from `<meta name="csrf-token">`,
the `csrftoken` or `XSRF-TOKEN` cookie, or the `__RequestVerificationToken` field. If your app keeps it elsewhere, pass
it with `apiHeaders`.

**The page looks unchanged for a moment on every load.** The tag is `async` on a slow network: put it in `<head>` without
`async` (see [Getting started](getting-started.md)).

**The app's own requests stall when many tabs are open (plain HTTP).** Browsers allow six connections per site over
HTTP/1.1; Liquid's tabs share one live-update connection, so make sure nothing set `sharedStream: false`, or serve the
site over HTTP/2.

**Bedrock, Vertex AI or Foundry: "needs the … package".** Their clients are separate packages: the Docker image includes
them; elsewhere `npm install` the one named in the message next to Liquid (or reinstall with `USELIQUID_CLOUD=bedrock`).

## Still stuck

Open an [issue](https://github.com/suhaanm/liquid/issues/new/choose) with the output of `liquid doctor`, your stack, and what you
expected to happen. Please remove tokens and keys first.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
