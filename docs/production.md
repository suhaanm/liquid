# From your machine to production

`liquid init` sets Liquid up for one developer: open identity (each page says who the person is), no owners yet, a
server at `http://localhost:4400` written into your app, SQLite in `.liquid/`. That is right for trying it, and wrong for
real users. This page is the list of what changes, a minimal production configuration, and a smoke test.

## The checklist

1. **Serve Liquid over HTTPS**, on its own host (`https://liquid.example.com`) or, simpler, under your app's domain
   (`https://app.example.com/liquid`, see [Deploying](deploying.md#under-your-apps-own-domain)): no CORS, no extra
   certificate, and a relative script URL works everywhere.
2. **Signed identity.** With `open` identity anyone can claim to be anyone, an owner included. Set
   `LIQUID_IDENTITY=signed` and give Liquid a way to verify tokens: tokens from your sign-in provider
   (`LIQUID_JWKS_URL`, `LIQUID_ISSUER`, `LIQUID_AUDIENCE`), or tokens your backend signs with `LIQUID_SECRET` (examples in
   Node, Python, Ruby, PHP, Java, Go and C# in [Identity](identity.md#minting-tokens-in-your-backend)). Pages pass the token as
   `data-token` (or a same-origin `data-identity="/api/me"` endpoint).
3. **Owners** by rule, not by hand: `identity.ownerRules` (`[{ "claim": "roles", "includes": "admin" }]`),
   `ownerEmails` or `ownerDomains`. Owners can apply changes for everyone, approve, and use the dashboard.
4. **Origins**: exactly your app's origins (`LIQUID_ORIGINS=https://app.example.com`), no `localhost`.
5. **Storage that survives deploys**: a persistent volume for SQLite with one server, or PostgreSQL
   (`LIQUID_DATABASE_URL`) for several servers or platforms that wipe the disk.
6. **Secrets** in your platform's secret store: `LIQUID_SECRET` (if your backend signs tokens),
   `LIQUID_SESSION_SECRETS` (signs Liquid's own sessions: without it, anyone who can read the database could), and
   `LIQUID_SETTINGS_KEY` (encrypts API keys saved in the dashboard). Generate each with `openssl rand -hex 32`.
7. **Admin tokens with names**: `LIQUID_ADMIN_TOKENS=ops:…` (the audit log then says who acted). Tokens from the
   environment always have the `admin` role; a `deployer` token for CI or an `auditor` token for your SIEM goes in
   `adminTokens` in the config file, its value from the environment (`{ "name": "ci", "token": "env:LIQUID_CI_TOKEN",
   "role": "deployer" }`; [Configuration](configuration.md#admin-access)); `admin.from` limits where admin requests may
   come from.
8. **The AI**: an API key (or the cloud's own identity for Bedrock, Vertex AI, Foundry) saved in the dashboard, and
   **prices** for any non-Claude model, or budgets are not enforced. Then the budgets: `ai.budgetPerUserPerDayUsd` (10 by
   default), and a ceiling for the whole server (`ai.budgetPerDayUsd`).
9. **Projects**: list them in `projects` with signed identity, so a mistyped or invented `data-project` can't start a
   new project with budgets of its own (`allowAnyProject` is then off).
10. **The script tag's server URL from the environment**, not hard-coded `localhost` (below). Pinning it with an
    `integrity` hash means upgrading the tag with the server ([SRI](deploying.md#subresource-integrity-sri)).
11. **A Content-Security-Policy**: change code runs in the page with the page's powers; Liquid's checks (on the server
    before any browser gets the code, and in the browser) are layers of defence, not a sandbox. The page's CSP is the
    hard limit on where anything in it can send data: list only your own hosts and the Liquid server in `connect-src`,
    `img-src`, `script-src`, `form-action` ([Security](security.md)). With a strict policy or Trusted Types, add
    `data-csp="strict"` and `data-trusted-types="liquid"` to the tag and allow that policy name (`trusted-types liquid`),
    step by step in [Browser API](browser-api.md#strict-csp-and-trusted-types-step-by-step). A page whose policy still
    refuses Liquid reports an `environment` problem (one owner alert a day), never a broken change, and starts no repair.
12. **Consent, error trackers, session replay**: where storage needs consent, `data-auto="false"` and
    `window.liquidQueue.push(['init'])` once given ([Consent](browser-api.md#consent)); ignore `liquid.js` in your error tracker; the widget is masked for
    replay and analytics tools by default ([Error trackers and session replay](browser-api.md#error-trackers-and-session-replay)).
    A PWA's service worker must leave Liquid's server out of its runtime caching (Workbox `NetworkOnly`;
    [CDNs and caching](deploying.md#cdns-and-caching)), or one person's changes can reach another in a shared browser.
13. **Tests and CI**: `?liquid=disabled` keeps Liquid out of end-to-end tests, Lighthouse and screenshots, and
    `liquid check` in CI catches a release that breaks people's changes before it ships
    ([Tests](testing.md#your-apps-own-tests-lighthouse-and-screenshots)).
14. **Sites with user-written content** (comments, reviews, profiles, support tickets: anything one person types that
    another person's page shows). A script that gets into the app's pages (an XSS, or text the agent was tricked by)
    runs with the page's powers. One that runs before `liquid.js` can wrap `fetch` and capture an owner's session as
    Liquid sends it, and a request made outside a browser can claim any `Origin`. So:
    - **Load `liquid.js` synchronously, first in `<head>`** on the pages owners use (no `async` or `defer`, before
      every other script), so Liquid captures the network functions before anything else can wrap them.
    - **The hard controls**: `policy.everyone.publishFrom: "admin"` (only admin tokens publish for everyone: an owner's
      session never does, so a captured one can't; owners keep changes for themselves and ask, an admin or a CI job
      with a token applies) or `policy.everyone.approvals: 1` (a second person approves each change, seeing its code,
      in the dashboard; [Governance](governance.md)), and `owners.from` (item 15: a captured session is no owner
      anywhere else).
    - `policy.everyone.publishFrom: "dashboard"` keeps an owner's session in the app's own pages from publishing for
      everyone (only the dashboard, on Liquid's own origin, or an admin token can). It stops code running in those
      pages, not a captured session used from another machine, and it needs Liquid on an origin of its own
      (`https://liquid.example.com`, with `publicUrl` set to it): under the app's domain the dashboard and the app's
      pages share one origin.
    - Leave `liquidSettings.ownerApi` unset: owner actions called from page code then need a click on the widget's own
      Confirm button.
15. **Owners from your network**: `owners.from` (CIDRs, like an admin token's `from`) limits where owner sessions may
    use owner powers (apply for everyone, approve, the dashboard), so an owner's session taken elsewhere works only as a
    plain person's there.
16. **When the AI provider fails**: a second provider in `ai.fallback`. Liquid stops calling a failing provider for a
    while (after 3 failures in a minute, or at once on a 429/503/529 that says when to come back; `ai.breaker`) and
    goes straight to the fallback; without one, new requests fail at once with `ai-unavailable` (503, `Retry-After`)
    instead of each waiting through retries. Watch `liquid_ai_breaker_open`.
17. **Behind a connection pooler** (PgBouncer, Supabase or Neon's pooler): also set `LIQUID_DATABASE_DIRECT_URL` to the
    direct address, for migrations, index builds and notifications between servers
    ([Deploying](deploying.md#storage)).
18. **Health checks**: readiness on `/ready` (not ready while starting and shutting down; database trouble shows as
    `degraded` and keeps the server in the load balancer, so pages keep their changes), liveness on `/health`, and an
    alert on `liquid_database_up` / `liquid_database_read_only` for the database itself. `LIQUID_READY_STRICT=1` if
    you want a server with database trouble taken out instead ([Deploying](deploying.md#shutting-down-and-health)).
19. **Run `liquid doctor`** where the server runs (`LIQUID_URL` or `--server` names the server to check, with its base
    path): it exits 1 on configuration errors, unknown options, open identity on a network, SQLite on Heroku or Cloud
    Run and several servers on one SQLite file; warns about SQLite on Render, Railway or Fly.io without a volume,
    missing session secrets, unpriced models and a server that is not ready or degraded; and can't check the rest of
    this list.

## A minimal production configuration

All by environment (a container, a PaaS). Written as an env file (`docker run --env-file`, compose `env_file`, a
Kubernetes Secret or ConfigMap, a platform's settings page): one `NAME=value` per line, no quotes and no comments after
the values. Generate `LIQUID_SESSION_SECRETS` and `LIQUID_SETTINGS_KEY` with `openssl rand -hex 32`, the token after
`ops:` with `openssl rand -hex 24`:

```
LIQUID_PUBLIC_URL=https://app.example.com/liquid
LIQUID_ORIGINS=https://app.example.com
LIQUID_PROJECT=shop
LIQUID_IDENTITY=signed
LIQUID_JWKS_URL=https://login.example.com/.well-known/jwks.json
LIQUID_ISSUER=https://login.example.com/
LIQUID_AUDIENCE=shop
LIQUID_OWNER_RULES=[{"claim":"roles","includes":"admin"}]
LIQUID_DATABASE_URL=postgres://liquid:PASSWORD@db.internal:5432/liquid?sslmode=require
LIQUID_SESSION_SECRETS=SESSION_SECRET
LIQUID_SETTINGS_KEY=SETTINGS_KEY
LIQUID_ADMIN_TOKENS=ops:ADMIN_TOKEN
LIQUID_BUDGET_PER_DAY=50
LIQUID_LOG_FORMAT=json
```

(In a shell, quote the JSON value: `LIQUID_OWNER_RULES='[{"claim":"roles","includes":"admin"}]'`.)

Or the same as a file (secrets as `env:` references):

```json
{
  "project": "shop",
  "publicUrl": "https://app.example.com/liquid",
  "origins": ["https://app.example.com"],
  "identity": {
    "mode": "signed",
    "jwksUrl": "https://login.example.com/.well-known/jwks.json",
    "issuer": "https://login.example.com/",
    "audience": "shop",
    "ownerRules": [{ "claim": "roles", "includes": "admin" }]
  },
  "database": "env:LIQUID_DATABASE_URL",
  "adminTokens": [{ "name": "ops", "token": "env:LIQUID_OPS_TOKEN" }, { "name": "ci", "token": "env:LIQUID_CI_TOKEN", "role": "deployer" }],
  "ai": { "budgetPerDayUsd": 50 },
  "projects": { "shop": {} }
}
```

## The server URL from your app's environment

Keep `http://localhost:4400` for development and the production address elsewhere, from the same code:

- **Served under your domain** (`/liquid` routed to Liquid by your proxy): `<script src="/liquid/liquid.js" …>` works
  in every environment; in development, add the same route to your dev server (Vite `server.proxy`, Next `rewrites`).
- **Next.js**: `useliquid/next`'s `<LiquidScript project="shop" token={…} />` reads `NEXT_PUBLIC_LIQUID_SERVER`.
- **Vite**: `<script src="%VITE_LIQUID_SERVER%/liquid.js" data-project="shop" async></script>` in `index.html`, with
  `VITE_LIQUID_SERVER` in `.env.development` and `.env.production`.
- **Rails**: `<script src="<%= ENV.fetch("LIQUID_SERVER", "http://localhost:4400") %>/liquid.js" …>`.
- **Django**: `{{ LIQUID_SERVER }}` from a context processor that returns `{"LIQUID_SERVER": settings.LIQUID_SERVER}`.
- **Laravel**: `<script src="{{ env('LIQUID_SERVER', 'http://localhost:4400') }}/liquid.js" …>` (or `config(...)`).

## Becoming an owner on your machine

With open identity the page says who you are (`data-user-id`, or your app's signed-in user, passed by the tag `liquid
init` wrote). Put that id in `identity.owners` (the dashboard's People page lists every id it has seen), or
`LIQUID_OWNERS=you`. With signed identity, owners come from `ownerRules`/`ownerEmails`; to try it locally, mint yourself a
token: `liquid sign you --owner --email you@example.com` (add `--tenant acme` or `--claim roles='["admin"]'` as your
real tokens carry them) and pass it as `data-token`.

## A smoke test after each deploy

```bash
liquid doctor --ai                                    # on the server: config, identity, storage, AI (one small request)
curl -fsS https://app.example.com/liquid/health       # the process answers
curl -fsS https://app.example.com/liquid/ready        # ready; "degraded" in the answer means the database has trouble
TOKEN=$(liquid sign smoke-test --secret "$LIQUID_SECRET")      # with a shared secret; otherwise a real user's token
curl -fsS -X POST https://app.example.com/liquid/v1/session -H 'Content-Type: application/json' \
  -H 'Origin: https://app.example.com' -H "X-Liquid-Client: $(liquid --version)" \
  -d "{\"project\":\"shop\",\"token\":\"$TOKEN\"}"                       # a session comes back
liquid check --url https://app.example.com --server https://app.example.com/liquid --token "$CI_TOKEN"   # every change still fits
```

(`X-Liquid-Client` says which Liquid is asking: with `client.minVersion` set, a request without it counts as an old
browser copy and gets 426.) Then open the app as an owner, press Alt+L, ask for something small, keep it, reload: it comes back.

## After that

Backups and restores, upgrades, rotating secrets, and the emergency switch are in [Deploying](deploying.md); what changes
between versions in [Upgrading](upgrading.md); every error code in [Errors](errors.md).

---
[Docs home](README.md) · [Getting started](getting-started.md) · [Identity](identity.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [Errors](errors.md)
