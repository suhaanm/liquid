# Troubleshooting

Start with `liquid doctor` in your app's folder. It checks Node, the AI provider in effect, the config, source access,
data connectors and whether the server is running, and says what to do about anything that's wrong. `liquid doctor --ai`
also sends one small request to the AI provider.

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

## Requests don't run

**"No AI provider is set up" / "Requests can't run yet".** Open the dashboard (the link `liquid dev` prints, or `liquid token`),
go to **Settings → AI provider**, choose a provider, paste a key, press **Test connection**, then **Save**.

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

## The server

**`Port 4400 is in use`.** Another Liquid (or something else) is running. Stop it, or use `liquid dev --port 4500` and point the
script tag at that port (`liquid init --server http://localhost:4500` does both).

**The dashboard asks for an admin token, or says "That token was not accepted".** Open it with the link `liquid dev` prints (it
carries the admin token after `#token=`), or run `liquid token`. On a server the token is `LIQUID_ADMIN_TOKEN`.

**Changes from before are gone.** Liquid keeps everything in the project's `.liquid/` folder (or `LIQUID_DATA_DIR`). On a server,
make sure that folder is on a persistent disk.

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
separate databases, set the same `LIQUID_SESSION_SECRET` on all of them.

**Schedules run twice, or a setting saved in the dashboard doesn't apply on every server.** The servers don't share a
database. Point them all at the same `LIQUID_DATABASE_URL`.

**Scheduled functions don't run on Cloud Run (or any platform that scales to zero).** Keep at least one instance running
with CPU always allocated.

**"Could not connect to PostgreSQL".** Check the URL, that the database exists, and TLS: managed databases usually need
`sslmode=require` (or `LIQUID_DATABASE_SSL=require`); add the provider's CA with `LIQUID_DATABASE_CA` to verify it. Liquid
waits up to a minute for a database that is still starting.

**Requests to the AI time out behind a corporate firewall.** Set `HTTPS_PROXY` (and `NO_PROXY` for internal hosts), and
`NODE_EXTRA_CA_CERTS` if the proxy inspects TLS. `liquid doctor --ai` sends one test request.

**"This page enforces Trusted Types and does not allow Liquid's policy".** Add `liquid` to the page's `trusted-types`
directive (or set `data-trusted-types` to a policy name it allows). For a strict Content-Security-Policy, allow the Liquid
server in `script-src` and `connect-src`; nothing else needs loosening.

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
