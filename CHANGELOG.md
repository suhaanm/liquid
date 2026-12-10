# Changelog

All notable changes to Liquid are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/) (while in 0.x, minor versions may include breaking changes).

## [Unreleased]

## [0.5.0] - 2026-12-10

Liquid with the models, back ends, platforms and pages large organisations actually have: local and self-hosted
models, schema-per-tenant databases, SQL Server, gateways and edge runtimes, Cloud Run and Heroku, IPv6, failovers,
iframes, PWAs and hybrid apps, other languages and assistive technology, and apps that stay open for days; and what
platform, security and SRE teams need to run it for many apps: named admin roles, spend limits, an emergency pause, an
audit trail for SIEMs, offboarding, phones and flaky networks; and apps whose own code rewrites the page (LiveView, Turbo,
htmx, hydration), a team's tests, crawlers and error trackers, a documented API to build on, and less work per page load;
and what goes wrong at scale: hostile text on the page, database failovers and AI outages, rolling deploys and rollbacks,
service workers, and the legacy pages (Prototype, MooTools, WebForms) big companies still run.

### Security

- **A connector's `schema` now binds raw SQL too**: an unqualified table name in raw SQL resolved through the database's
  default search path, so a non-owner on a schema-per-tenant connector could read another schema's table (and columns
  hidden in the configured one). Every query now runs with that schema's search path; other schemas, and tables whose
  names differ only in letter case, are refused.
- **The agent's code tools ignored secret files under another spelling** on case-insensitive disks (macOS, Windows):
  `.LIQUID/admin-token`, `.GIT/config`. Checks are now case-insensitive, by real path (symlinks included), always keep
  Liquid's own data folder out, and understand Windows search output.
- **Scheduled functions don't keep a departed owner's power**: a scheduled run for someone not seen for
  `functions.staleAfterDays` (30) runs without their stored owner role and claims, and
  `POST /v1/admin/users/:id/deprovision` drops them, ends their sessions on every server and switches their schedules
  off at once.
- Capability answers are read with a size cap (a huge response from the app could take gigabytes of the server's
  memory), `ctx.app` calls are limited per run (`maxAppCalls`), redirects are not followed (a session app's login page
  came back as a "successful" answer), and binary columns come back as `{ bytes }` with per-cell and per-result caps.

- **Raw SQL runs only known functions**: functions that run SQL text (`ts_stat`, `ts_rewrite`, `query_to_xml`…), other
  schemas' functions and catalogue functions could read hidden columns and other tenants' data; MySQL/MariaDB
  executable comments (`/*! … */`) slipped past every check. Raw SQL now allows an allowlist of ordinary functions per
  dialect (`allowFunctions` adds trusted ones), listed table functions in FROM, and refuses executable comments.
- **Backend signatures can't be downgraded**: stripping the newer signature headers made helpers fall back to v1, which
  covers neither method nor path. With method and path given, v3 is required (`minVersion: 2` for Liquid servers older
  than 0.4).
- One person, or guests, could switch repairs off for everyone with a "broken" then "ok" report, or hide a breakage from
  the owners; an owner's repair from the dashboard trusted a page snapshot anyone could have supplied; a hostile model
  endpoint could freeze the server (an absurd stream index, pathological replies); bad tokens grew memory without bound
  and made an outbound call each; a server function could get an owner session from Liquid itself over loopback, and a
  secret followed redirects to other hosts; `origins: ["*"]` with credentials let any site read an owner session;
  `X-Forwarded-For` from direct internet clients defeated per-address limits (now believed only from
  `trustProxyFrom`); one person's huge snapshots slowed health reports for everyone.
- Erasing a person ends their sessions and removes their health reports and supplied page snapshots everywhere
  (deleted changes included); an explicit `privacy.redact` list no longer turns token redaction off.
- **Admin access with names, roles and limits**: `adminTokens` entries can be `{ name, token, role, projects, from }`
  (roles `admin`, `deployer` for CI, `auditor` read-only; `LIQUID_ADMIN_TOKENS=name:token,…`); the audit log and hooks
  say `admin:<name>`. Wrong admin tokens are throttled per address (20 in 5 minutes), logged and counted
  (`liquid_admin_auth_failures_total`) without locking out credentials that worked; `admin.from` and `metrics.from`
  restrict by client address; a trailing slash no longer slips past a role.
- **Sessions can't be forged from a database copy**: `LIQUID_SESSION_SECRETS=new,old` (rotation with overlap) keeps the
  session secret out of the database (0.5 warns at start on PostgreSQL without it); a generated admin token is stored
  only as a hash; admin roles from sign-in (`admin.rules`) need an environment session secret, come only from the
  server's own identity (a project's own identity can't mint one), are re-checked against the current rules and last an
  hour.
- **Separation of duties**: `policy.everyone.approvers: "owners"` (admin tokens never count; the requester never does),
  `approveRollouts: true` (widening an audience needs approval too), and approvals carry an `approvalId`, so a request
  replaced after review is never approved by mistake.
- Personal spend limits can no longer be dodged with invented project names (a person's spend and requests in progress
  count across every app sharing their sign-in), and queued requests are checked again when they start.
- The audit log never records AI gateway header or body values; ctx.fetch, signatures and raw SQL fixes from the round's
  reviews (see Fixed).
- Changes no longer leak into the app's own tooling: errors in change code (timers included) are the change's own and
  never reach the app's error tracker; session-replay and analytics tools are told to skip the widget by default
  (`recordable` opts out); API responses seen on excluded pages (`data-exclude`, e.g. checkout) are never recorded, and
  names and card details in API samples are reduced to their type.
- Crawlers and prerender services no longer bake changes into cached HTML (Liquid stays off for them unless
  `bots: "run"`), and copies baked in earlier are removed before anything applies.
- Admin API from browsers can be limited separately from the widget's origins (`admin.origins`); `/liquid.js.json` gives
  the integrity hash for Subresource Integrity.
- **Prompt injection can no longer publish itself**: text on a page (a comment, a ticket) could talk the agent into a
  change that ran in the owner's browser as a preview, read the owner's session and made itself live for everyone. Now
  the server's check reads addresses and markup the way browsers do (international names, short and octal IPs, markup
  split across strings, `href` only on links, no `.click()`, no `script`/`iframe`/`link`/`base`/`form` elements or `on*`
  attributes, nothing that names Liquid itself), the browser refuses the same things at run time and cleans markup a
  change inserts, the session token is on no object page code can reach (owners' sessions aren't kept in
  `sessionStorage`), and owner powers asked for by page code (`Liquid.makeGlobal`, approve, restore for everyone) need a
  real click on a confirmation sheet in the widget (checked with built-ins captured at load, refused while anything
  covers or restyles it). `policy.everyone.publishFrom: "dashboard"` keeps code in the app's pages from publishing,
  `"admin"` lets only admin tokens publish (the control against a stolen owner session), and `owners.from` limits where
  owner sessions work. docs/security.md describes the trust model as it is, including what a script that runs before
  liquid.js can still do.
- A token for one project could change every project's AI settings (and so read their pages); server-wide settings now
  need an admin for all projects, and owners can no longer change prices, budgets or concurrency.
- A configured API key followed a base URL changed in the dashboard; keys now only go to the address they were
  configured for, and provider errors that echo a key are masked before they are stored, returned or logged.
- One request could freeze the server with a route pattern (`/**a**a**a**b`): routes are matched by a linear matcher.
- Guests can't hold every run slot, guest text can't post `@channel` or links into alert channels, `ctx.fetch` allow-list
  entries without a port mean 80/443 and resolved addresses are pinned, and change code for unpublished versions needs a
  signed address.
- Service workers (Workbox and next-pwa caching every GET) could serve one person's change list to another and undo an
  admin's pause: authenticated answers now say `Vary: Authorization` and default to `Cache-Control: private, no-store`.

### Added

- **Local and self-hosted models** (Ollama, LM Studio, vLLM, llama.cpp, any OpenAI-compatible server): tool calls a model
  writes as text (`<tool_call>`, `[TOOL_CALLS]`, fenced JSON) are read and run; inline reasoning (`<think>`) never reaches
  the person; cut-off and empty replies are retried, then explained; **`ai.contextTokens`** sizes everything Liquid sends
  (snapshot, design tokens, tool output, history) to the model's window, and an overflow shortens older output, then the
  snapshot; **streaming** (`ai.stream`) for slow hardware and gateways that cut idle connections; `systemRole`,
  `maxTokensParam`, `strictSchema` and the rest in the dashboard and as `LIQUID_AI_*` variables (any OpenAI-compatible
  endpoint can now be set up from the environment alone).
- **Gemini 3, DeepSeek and Kimi tool loops**: signed tool calls and reasoning are returned exactly as received. Claude's
  `effort` and eager tool streaming are dropped for models and gateways that reject them (`effort: "none"` sends none);
  Bedrock inference-profile and provisioned-throughput ARNs work as models.
- **The agent answers in the person's language** (it is told the page's and the browser's languages), and the widget's
  server messages come with translation keys.
- **Back ends**: a **v3 request signature** for people with non-ASCII names, emails or tenants (v1/v2 still verify);
  **`useliquid/edge`**, WebCrypto helpers for Next middleware, Vercel Edge and Cloudflare Workers; the Python helper takes
  Django/Flask/FastAPI byte bodies; recipes for Fastify, Koa and Nest; capability calls may take as long as their own
  `timeoutMs`, carry a signed `X-Liquid-Request-Id`, pass `Retry-After`, and `ctx.fetch` exposes safe response headers.
- **Identity without tokens**: plain identity headers from a trusted sign-in proxy (oauth2-proxy, Authelia, API
  gateways: `identity.trustedHeaders`, honoured only from `identity.trustedProxies` with a proxy configured in front),
  key URLs per key id (`identity.keyUrl` with `{kid}`, for AWS ALB), and opaque tokens through introspection or a
  userinfo endpoint (`introspectionUrl`, `userinfoUrl`), with caching.
- **Data**: SQL Server, Oracle, Snowflake and other dialects for connector plugins (raw SQL parsed in the plugin's
  dialect; `useliquid/connectors` exports the query compilers; typed `Connector` interface); Postgres materialized views,
  partitions under their parent, real type names and enums; `describe_data` searches and pages through thousands of
  tables; MariaDB statement limits.
- **Platforms**: Cloud Run, Heroku, Azure, Railway and Render ports (`PORT`), dual-stack IPv6 binding (`::`, falling back to
  IPv4), shutdown fitted to each platform's grace period (`LIQUID_SHUTDOWN_GRACE_MS`), SIGHUP and Windows' SIGBREAK,
  JSON startup errors and Cloud Logging severity/trace fields, `traceparent` in logs, `/ready` and
  `liquid_database_read_only` that notice a failover to a read-only database.
- **Host pages**: Capacitor, Ionic and Tauri origins; sandboxed iframes; portals embedding another project's app;
  prerendered pages start only when shown; `Liquid.destroy()` stops even a start in progress; an older copy of Liquid on
  the page no longer throws; a full localStorage keeps the visitor's identity (cookie fallback); browsers send their
  version (`X-Liquid-Client`) and `LIQUID_MIN_CLIENT_VERSION` retires old cached copies (they reload when it can't
  interrupt anyone; `Liquid.on('outdated')`).
- **Accessibility**: the widget and dashboard work by keyboard alone (focus follows the conversation, real buttons and
  menus, a keyboard element picker), announce status and results to screen readers, keep Chinese/Japanese/Korean input
  intact, support Windows high contrast and reduced motion, meet contrast with any accent colour (`rgb()`, `hsl()`,
  `var()`), and have larger touch targets; axe reports no violations.
- **Translation**: every widget string, with plural forms (`Intl.PluralRules`) and Intl-formatted times;
  `Liquid.configure({ labels, lang, dir })` switches language and direction at runtime; the dashboard formats numbers,
  money and dates through one Intl layer.
- `ctx.parseNumber` reads non-US formats (`1.234,50 €`, `Rp 1.500.000`, `1’234.50`, Arabic and other digits) and takes a
  `{ locale }`; `ctx.format.*` default to the page's language.

- **Governance for changes for everyone** ([Governance](docs/governance.md)): owners review the code before applying
  a change for everyone; `policy.everyone.approvals` requires other owners to approve it (every path goes through one
  publish step: apply, keep, restore, activate, import, automatic repairs), with an Approvals view in the dashboard;
  `policy.ask` decides who may ask for changes and where (a view-only experience for everyone else); per-role budgets
  (`policy.budgets`); gradual rollout (`audience`: a percentage of tenants or people, tenant lists, claim rules, dates),
  ramped from the dashboard.
- **Webhooks** (`hooks`): change kept, applied for everyone, updated, deleted, repaired, broken, held, approval
  requested/approved/rejected, rollout, person deprovisioned/erased; signed, delivered once across servers, retried for a
  day. The `repair-ready` alert is on by default, and unknown alert events are refused.
- **The agent per tenant and route**: `context.rules` and a `context.capability` the app answers per request; owner
  tools for the agent from `capabilities[].agent`.
- **White-labelling and embedding**: `brand` (name and icon in the widget, the agent's identity, alerts, the
  dashboard), `dashboard.frameAncestors`, the dashboard signing in through a sign-in proxy or `dashboard.signInUrl`.
- **A headless browser API**: `Liquid.ask()` returns a run you can keep, undo, reply to or cancel without the widget;
  `Liquid.setEnabled/remove/restore`; `container` puts the panel inside the app; `configure({ orb, position, shortcut,
  container })` at runtime.
- **`liquid init` everywhere**: stock Laravel (and Inertia), WordPress themes, Shopify themes, ASP.NET Razor and Blazor,
  Spring/Thymeleaf, Hugo, Hexo, Jekyll, Eleventy, Ember, TanStack Start, SolidStart, `frontend/` + `backend/` repos, deep
  pnpm workspaces, Vite multi-page apps, CSP nonces (SvelteKit, Rails, Next), Rails 8 `Current.user`; an existing
  `.mjs`/`.js` config and project name are respected; Next imports are edited safely.
- **`liquid db restore`** (safe after a crash: the documented copy-over could ruin the backup), `project import --force`
  with conflicts reported (re-importing the same export no longer reverts production's fixes), `db copy` in batches.
- TypeScript `typesVersions` for older `moduleResolution`; `useliquid/next` works outside Next's bundler; the audit log in
  pages with CSV/JSON export; `file:` secrets everywhere; `LIQUID_MIN_CLIENT_VERSION` also retires copies up to 0.4.1;
  `retention.guestsDays` and `retention.auditDays`.
- **Emergency pause**: `liquid pause [--scope everyone|all] [--project id|"*"]` / `liquid resume`, the dashboard's
  Settings → Emergency pause, or `LIQUID_PAUSED`; browsers drop the affected changes (and their cached copies) at once,
  `all` also refuses new requests, server functions and data routes. An incident runbook is in Deploying.
- **Spend limits for whole organisations**: `ai.budgetPerDayUsd` (the whole server), `ai.budgetPerTenantPerDayUsd`,
  `ai.budgetPerOwnerPerDayUsd`, an 80 % `budget-warning` alert, `liquid_ai_spend_usd`, and a code on every 429
  (`budget-person`, `budget-tenant`…); models without prices are named at start, in `liquid doctor` and on the dashboard.
- **Audit trail for security log systems**: entries have an id, request id, address and tenant; `audit` hooks
  (`audit`, `audit.*`, `audit.<action>`) stream them; `GET /v1/admin/audit?after=` follows them in write order,
  `project=*` across projects.
- **Offboarding**: `DELETE /v1/admin/tenants/:tenant` and `DELETE /v1/admin/projects/:id` as audited background jobs
  (`liquid tenant erase`, `liquid project delete`), and cursor paging for people lists.
- **`liquid db migrate`** and `LIQUID_DB_MIGRATE=off` for teams whose runtime database role doesn't own the tables (a
  permission problem names the missing privilege); `liquid db copy` now copies every table.
- **Phones and tablets**: health checks and repairs know the layout (phone, tablet, desktop): a change built on a desktop
  that doesn't fit a phone's different layout is a layout variant, not a reason for paid repairs back and forth, and the
  agent writes layout-specific CSS with media queries. The element picker works by touch (with a Cancel button), the orb
  takes taps from real fingers, the panel respects notches and home bars, iOS shows the keyboard, and the dashboard
  works on a phone (approve, turn off, pause).
- **Docs**: a complete configuration reference with every environment variable, [Going to production](docs/production.md),
  [Upgrading](docs/upgrading.md), [Error codes](docs/errors.md), token examples for Node, Python, Ruby, PHP, Java, Go and
  C#, and per-platform origins for hybrid apps.
- `liquid sign --tenant --claim`, `liquid token --token-name`, a Node-version check before anything loads, and unknown
  options flagged with a suggestion (`"orgins" … did you mean "origins"?`) by the server and `liquid doctor`.
- **An off switch for tests and screenshots**: `data-disabled`, `liquidSettings.disabled` or `?liquid=disabled` keep
  Liquid out of a page entirely (no widget, session, stream, storage or observers; `Liquid.*` calls become harmless);
  `window.liquidQueue` lets app code call Liquid before it loads (or when it is blocked) without throwing; consent
  gating with `data-auto="false"` + `init`, and `destroy({ forget: true })`.
- **A documented HTTP API**: [docs/api.md](docs/api.md) and an OpenAPI 3.1 description of every route (generated from one
  table and checked against the server by a test); every admin list pages with `?limit&after` → `nextAfter` and takes
  filters; every error has a `code`, every 429 a `Retry-After`; a JSON Schema for `liquid.config.json` (editor
  autocompletion, `liquid init` adds `$schema`) and real TypeScript types for the server config.
- **Webhooks you can rely on**: strict order per receiver, an event `id` and per-project `seq`, stable `hooks[].id`,
  `POST /v1/admin/hooks/test` and `/redeliver`, delivery status in the dashboard, and `request.created` /
  `change.suggested` events.
- **Building your own UI**: typed `Liquid.rename`, `versions`, `useVersion`, `suggest`, `sendRequest`, `notifications`,
  `markRead` and `makeGlobal`; `useLiquidChanges` / `useLiquidRun` / `useLiquidSession` for React, Vue and Svelte; the
  widget themes from the host page (`--liquid-font`, `--liquid-accent`, `--liquid-surface`, `--liquid-radius`,
  `--liquid-size`… and `::part()`).
- **`liquid check` in any CI**: it no longer needs the CI origin allowed (requests go through the test browser), names
  origin problems, and ships GitHub Actions and GitLab samples; `liquid project import --tenant-map / --drop-tenant`
  and exports carry rollout audiences, so staging → production keeps them.
- Strict pages: `data-csp="strict"` and `data-trusted-types` skip the probes that caused console errors and CSP reports;
  a Trusted Types or CSP refusal is reported as a page-setup note (the `environment` alert), never as a broken change.
- **Runs survive database trouble**: a run that ends during a failover is saved when the database is back (it no longer
  blocks the person for hours), messages between servers wait and are resent, a server following a run elsewhere asks
  again, and a run another server gave up on stays given up.
- **AI outages fail fast**: a breaker per provider, model and key (shared between servers) sends new requests straight
  to the fallback model, or answers `ai-unavailable` at once, instead of every request waiting through its own retries;
  a run already under way keeps waiting and retrying, and repairs wait for the breaker instead of failing.
- Rolling deploys and rollbacks: servers pick session and settings keys every running server accepts (rotations are one
  deploy again), the dashboard warns while older servers still run (they ignore approvals, pauses and audiences), and old
  audit entries are copied until no older server is left.
- `LIQUID_DATABASE_DIRECT_URL` for connection poolers (PgBouncer, Supabase, Neon), a refusal to start a second server on
  one SQLite file (a `liquid.db.lock` next to it), warnings for SQLite on disks that are wiped (Heroku, Cloud Run, Render, Fly), clearer SQLite start-up
  errors, a timer-stall warning for platforms that only give CPU during requests, and a pre-deploy migration step in the
  Kubernetes example.
- `Liquid.session`, `Liquid.approvals()`, `Liquid.approve()`, `Liquid.reject()`; `Liquid.core` is for debugging
  (`liquidSettings.debug`); `ctx.click()` presses the app's own buttons.

### Changed

- **The widget's panel loads on first open**: what every visitor downloads from the script tag went from about 90 KB to
  about 73 KB (brotli). The panel (bar, sheets, review and owner confirmation, history, the element picker) is a second
  file, `dist/liquid.panel.js` (~21 KB), that `liquid.js` loads the first time someone opens Liquid, or starts loading
  when a pointer or the keyboard reaches the orb; the orb, toasts, theme and placement stay in `liquid.js`. A request
  that resumed after a reload, an owner power asked for by page code, and the app's own container (`data-container`)
  load it at once. It comes from next to `liquid.js`'s own `src` (a self-hosted `dist/`), else from the Liquid server,
  at an address that changes with its content (`liquid.panel.js?v=<hash>`, cached for good); `liquid.js` carries its
  Subresource Integrity hash, so pinning `liquid.js` pins it too (`/liquid.js.json` and `dist/liquid.integrity.json`
  list it as `panel`). On strict pages it carries the page's nonce and, under Trusted Types, its address goes through
  Liquid's policy, which makes script URLs for nothing else. Offline, or with the file blocked, opening says so and the
  next click tries again; an owner power asked for meanwhile is declined. The built-ins the owner's confirmation relies
  on are still taken when `liquid.js` loads and handed to the panel; the panel can hand itself over only from the script
  element `liquid.js` inserted (through `window.__liquidPanel`, which can't be replaced), and nothing of its code runs
  before. On a touch screen a tap still raises the keyboard while it loads. `Liquid.on('open')` fires once the panel has
  opened, so a `Liquid.close()` before then means it never opens. Bundlers (`useliquid/client`, `dist/liquid.mjs`)
  keep the panel in the same file, as before. Script time until the page is idle went from ~55 to ~48 ms at 4x CPU
  throttling (evaluation itself is unchanged: the panel's code was never run at load), and the first open takes the
  panel's download and ~20 ms more. Self-hosting needs both files side by side ([Deploying](docs/deploying.md#self-hosting-liquidjs)).
- **Changes are checked for what they actually use**: besides their anchors, the selectors in a change's CSS and code,
  and its cheap checks, are re-checked on later page views and client-side navigations once they have held on that
  page twice; a change that silently stopped working (a re-hashed class, a purged utility) is now reported and repaired.
- **Repairs that would flip-flop are avoided**: a change working in another language, on another page, or (for
  everyone) for other people, after having been reported broken, is a variant of the page, not an app update, so it is
  left alone; an automatic repair keeps the repair count; a breakage seen only through implicit selectors needs a second
  report; crashes in outdated browser copies never trigger repairs.
- **Selectors that survive deploys**: generated names (styled-components, JSS/makeStyles, CSS-module hashes, Mantine,
  vanilla-extract, Astro, React 19 ids, Angular Material ids) are recognised, avoided when Liquid builds selectors, warned
  about when a change uses them, and the agent is told to avoid them, along with visible text and positions where
  something steadier exists.
- **Big pages**: the snapshot is built to the model's budget (sent with the session), keeping `<main>`, what is in view
  and the picked element whole and shortening navigation, sidebars and far-off regions first.
- **Retries never multiply**: a reply that timed out, or a gateway 504, is retried once at most (it was up to 15 identical
  generations), and a provider that is unreachable (connection refused, unknown host) hands over to the fallback.
- Liquid's default model applies to Claude providers only; OpenRouter or a custom endpoint set up without a model asks
  for one instead of being sent `claude-opus-5-5`.
- The Docker image honours the platform's `PORT` and binds `::` (it sets `LIQUID_HOST=::`) (`LIQUID_PORT` still wins when set).
- Receiving a request has a deadline (`limits.requestTimeoutMs`, and 60 s for a body); `limits.maxConnections` caps
  connections.
- Every automatic repair counts toward `repair.maxAttempts` (successful ones too), and a day without breakage resets the
  count; only one repair per change runs at a time, across servers.
- A `PORT` set by a platform (Cloud Run, Heroku, Fly, Render, Railway, Azure, ECS, Kubernetes) or with signed identity
  binds `::`; a `PORT` left in a developer's shell keeps Liquid on `127.0.0.1`.
- **Compatibility**: a capability's answer is read up to `functions.limits.maxFetchBytes` (1 MB; raise it for bigger
  answers); Postgres `DATE` and `TIMESTAMP` (without time zone) values come back as the database's text
  (`2024-03-10`, `2024-03-10 14:00:00`) instead of a JavaScript date shifted by the server's time zone; Postgres starts
  can refuse to run when a same-named table isn't Liquid's or a pooler drops the `schema` setting (the message says how
  to fix it); `LIQUID_SHUTDOWN_TIMEOUT_MS=0` now means no wait (it meant 10 s).

- **Scale**: SQLite no longer freezes the server during long jobs (cleanup, erase, export and import yield, with a time
  budget), collects statistics so per-person queries use the right index, and admin lists are fast with thousands of
  projects and people (projects 2.3 s → 16 ms, people 160 ms → 2 ms); the changes for everyone are cached per project
  and pushes let browsers skip or spread their refetch; schedules use one timer (82 KB → 1.4 KB per scheduled function);
  the audit log and session revocations moved to their own tables; new indexes for erasure and export.
- The dev proxy streams pages (time to first byte 4 s → 2 ms on a streamed page) and keeps `Secure` cookies.
- **Unreliable networks**: a page only falls back to polling when streams really are held back (not after a single
  drop), and tries streaming again every few minutes; reconnects and catch-up requests are spread with random delays
  (servers that shut down tell browsers when to come back), so a restart no longer brings every browser back at once.
- Requests can be retried safely: `POST /v1/runs` takes a `requestId` (a lost answer never starts a second, paid run; a
  second tab follows the run already going), Apply for everyone is idempotent, test reports and Undo are retried, store
  writes are versioned (`stale-write`), and only the tab that started a request holds its live connection.
- A first request with no AI model set up answers `ai-not-set-up` with what to do, instead of a generic error; an
  unknown `ai.provider` stops the server with a suggestion.
- `allowAnyProject` defaults to false when `projects` are configured and identity is signed (projects that already have
  data stay reachable, with a warning naming them); owners may export, import and plan checks for their own project.
- Static files are compressed once more in the background (liquid.js ~7 % smaller for every browser).
- Claude replies that stall after their first bytes time out (`ai.streamIdleMs`, keep-alive pings count as activity)
  instead of hanging for minutes.
- **Front ends that rewrite the page**: morphing frameworks (Phoenix LiveView, Turbo 8, htmx morph swaps) can no longer
  turn Liquid's elements into the app's and have Liquid delete the app's content; added columns come back after a morph;
  htmx/Livewire/pjax history snapshots no longer save Liquid's output; production Vue, Svelte and other frameworks keep
  their nodes when a change edits text; changes wait for server-rendered islands and React to hydrate (no hydration
  errors); apps that update many times a second keep their changes (re-runs are throttled, not stopped), and a script
  that keeps overwriting a change is reported as overriding it instead of the change being blamed.
- **Less work per page load**: health reports are answered from memory or in two queries (a batch of 50 went from 150
  queries to none), change lists revalidate without building their body and a refetch after an edit sends only what
  changed (430 KB → 10 KB for 200 changes), a change's stored data loads only when the change uses it (in one request for
  several), liquid.js evaluates in about a third of the time, re-renders cost 56 % less, and the Geist fonts load only
  when the panel opens.
- Queued AI requests report their place once and then only when it changes (97 % fewer database writes for a long
  queue); the system prompt is split so runs on different pages share the cached part; Claude cache reads and writes are
  priced per model.
- **Response shapes**: admin users, runs, requests, the outbox and change details use camelCase, booleans, parsed JSON
  and epoch milliseconds like changes already did; PATCH refuses unknown or mistyped fields; approving twice is safe;
  `policy.ask.who: "owners"` works and an empty list is refused; `/orders/**` also matches `/orders`. See
  [Upgrading](docs/upgrading.md) for the full list.
- **`/ready` stays ready during a database outage** (pages keep getting liquid.js and their cached changes; the body
  says `degraded`); `LIQUID_READY_STRICT=1` brings back the old behaviour. Database connection errors answer 503 with
  Retry-After instead of 500.
- Approvals are never lost when the database blips between approving and applying (`applying` state, applied again);
  overload (huge contexts, a full heap, too many queued bytes) answers 503 `overloaded` instead of crashing; fewer
  database round trips per request (run start 13 statements, keep 5, store write 1).
- The widget's default z-index is 2147483647 and it rises above app popovers and modal dialogs; no polling timers while
  idle. The script bundle budget is 95 KB brotli (90 KB). See [Upgrading](docs/upgrading.md) for every behaviour change.

### Fixed

- **A memory leak in long-lived apps**: anything a change did inside a watch callback was kept forever (on a re-rendering
  table, DOM nodes grew from 5k to 143k within 60 navigations); it is now undone when its element leaves.
- **Turning a change off restores the page exactly**: values go back to the previous writer, hides are counted, text the
  app changed since is left alone; `track: 'text'` no longer trips the loop guard; replacing `<html>` keeps changes
  running; a reassigned `adoptedStyleSheets` gets change CSS back at once.
- **40 changes on a big page** cost 3.1 s of main thread instead of 5.8 s (longest task 0.2 s instead of 1 s); the widget
  builds its panel only when first opened (start-up 12 ms instead of 129 ms).
- **Tabs**: a hidden or back/forward-cached tab no longer keeps the shared live connection from the visible ones; a repair
  is tested only in a visible tab on a page the change runs on; a second Liquid script tag no longer signs the person
  out.
- **Text and storage**: an emoji cut in half anywhere made AI providers reject the request (every request from that page
  failed); a NUL character made PostgreSQL refuse to store a request.
- **Postgres**: Liquid refuses to start instead of altering an app's own tables of the same name in a shared database (and
  when a pooler drops the `schema` setting); several servers starting together no longer deadlock building indexes
  (one server builds them, in the background); pooled connections are recycled so a failover's new address is used;
  `DATE`/`TIMESTAMP` values no longer shift with the server's time zone; big integers in SQLite and JSON stay exact.
- Server functions give their memory back (24 concurrent runs left 660 MB behind) and wait for memory instead of
  exhausting a container.
- `liquid init` on Windows writes forward-slash paths and keeps CRLF files CRLF.
- A captive portal or proxy page answering 200 with HTML no longer wipes a person's changes; error pages show a short
  message instead of their HTML.
- Every CLI command honours `LIQUID_CONFIG` (the Kubernetes example silently lost its identity settings); `liquid doctor`
  no longer flags documented options as typos or alters the database; `liquid check` follows `LIQUID_URL` and the base
  path.
- Guests in webviews without local storage keep their identity (a cookie is used); offline store writes are sent when
  the next page starts; one webhook receiver that hangs no longer delays the others (and a backlog can't freeze the
  server); the dashboard's same-origin sign-in works with `LIQUID_MIN_CLIENT_VERSION`.
- The documented `Liquid.expose` snippet no longer throws when liquid.js loads asynchronously or is blocked; Playwright's
  `networkidle` and role-based selectors are unaffected when Liquid is switched off for tests, and the widget adds nothing
  to the accessibility tree but its button until it is opened.
- Webhooks no longer arrive out of order after a failed delivery, and queued deliveries survive a change of the hook's
  URL text; the auditor role can follow the audit log across projects; PATCH `{"enabled": "false"}` no longer switches a
  change on.
- Changes that use `ctx.store` or `ctx.api` work on pages whose framework replaces the global `Promise` (Angular's zone.js,
  polyfills); count badges on the widget's buttons are drawn so their visible text never contradicts the button's name
  (WCAG 2.5.3, label in name).
- **Prototype.js and MooTools pages** (Magento 1, older Rails and Joomla sites): their replacement `Array.from` broke
  discarding and re-applying changes and the widget; Liquid no longer uses it.
- A column added to a big table (1,000+ rows) is added to every row again after the table re-renders, and the first apply
  on a 10,000-row page takes under a second instead of 12.
- Buttons a change adds no longer submit the page's form (ASP.NET WebForms, JSF, SharePoint); pages with `<base href>`
  (Angular) give the agent the right API paths and links; script loaders that drop `data-*` (Rocket Loader) no longer
  start Liquid for the wrong project; a host global named `Liquid` no longer stops it; the dashboard works under a path
  prefix.
- An embedding process no longer crashes on an unhandled rejection when the database stops answering.

## [0.4.1] - 2026-12-09

The first published release of the 0.4 changes below: 0.4.0 was tagged but stopped by its own release checks, so it
never reached npm or the container registry.

### Fixed

- A server function stopped for using up its CPU time is reported as such even when it overran the wall-clock limit
  too (QuickJS checks for a stop only every so many operations, so a heavy loop can pass both before it is stopped); it
  was reported as a timeout.

## [0.4.0] - 2026-12-09

Liquid on the front-ends, identity setups and infrastructure large organisations really run, with the safety to match.

### Security

- **Changes for everyone are never rewritten behind owners' backs**: a repair started by someone who isn't an owner
  waits for an owner (`repair.applyGlobal`), can't widen the pages a change runs on or add server functions, and is only
  tested in the reporter's browser when that report can be trusted.
- **The change lint stops what injected instructions would produce**: no loading from other sites (images, styles,
  frames, forms, pings) in JavaScript, CSS or check code (links stay allowed; `runtime.allowHosts` for a CDN), no
  aliasing of `window`/`document`, `defaultView`, `Image`, `Worker`, WebRTC, `Reflect`, string timers, inline handlers or
  `<script>`/`<iframe>` in markup; `js` checks are linted and must be one expression; check results are redacted.
- **The app's source is read for owners only** (`source.agentAccess`), the list of secret files covers far more stacks
  (`.git`, `.ssh`, `database.yml`, `appsettings.*.json`, `wp-config.php`, Terraform state, keystores…), and what the
  code tools return is redacted.
- A server function could hold the server's event loop by looping while a host call was pending; CPU time now counts
  across every slice, with a wall-clock limit on top.
- Raw SQL could read hidden columns through whole-row references (`to_jsonb(u)`, `u::text`); SQLite connector queries
  ignored their time limit and blocked the server (now in a separate process, stopped on time); MySQL could fetch past
  `maxRows`; the agent's code search could hang on a backtracking pattern (now PCRE2 or a worker with a time limit).
- **Tenants fail closed**: a token without the configured tenant claim is refused instead of making an unscoped owner
  (`identity.tenantOptional` to allow it).
- **`LIQUID_BACKEND_SECRET`** signs calls to your backend with a secret that can't mint sign-in tokens; the Node and
  Python helpers accept several secrets while rotating.
- Per-address limits used the left-most `X-Forwarded-For` entry, which clients write themselves; `trustProxy` is now a
  hop count and the address is taken from the right.
- Spend: guests share one daily budget (`ai.budgetGuestsPerDayUsd`), a cost cap per request (`ai.maxCostPerRequestUsd`),
  the app budget re-checked when a queued request starts, a bounded queue (`ai.maxQueued`) served fairly between
  tenants, and every part of the page context size-limited.

### Added

- **Front-ends**: changes survive DOM morphing (Turbo 8, Phoenix LiveView, Livewire, htmx + idiomorph); Turbo's page
  cache keeps no stale copies; a body swap that signs someone else in switches Liquid to them; Angular apps stay stable
  (Liquid runs outside the zone); Prototype.js pages work; monitoring tools' tracing headers pass CORS; `ctx.api` writes
  carry the framework's CSRF token (Rails, Django, Laravel, Phoenix, Spring, ASP.NET); `ctx.on` with `>>>` selectors.
- **One live-update connection per browser**, shared by its tabs (six tabs on HTTP/1.1 no longer stall the app).
- **Firefox and Safari's engine (WebKit)**: the browser suites run there (`BROWSER=firefox|webkit|chrome|msedge`), and so
  does CI; Trusted Types now work in both.
- **Identity**: several JWKS URLs, `{tenantid}` issuers (Entra multi-tenant), `requiredClaims` (Cognito access tokens,
  chosen tenants), claim paths through keys with dots (Auth0 namespaces, Keycloak clients), `emailVerified`, a sign-in
  proxy's header (`identity.header`: Cloudflare Access, Google IAP), environment variables for the id claim, owner rules,
  required claims and guests, and rejected sign-ins logged with the reason.
- **Integrations**: TypeScript types for every entry point; the React, Vue and Svelte adapters bundle from the npm package;
  the backend signature documented with a test vector and code in Ruby, Go, Java, PHP, C# and Elixir;
  `verifyLiquidRequest` takes Fetch `Headers` and `liquidCapability` works after a body parser; Python `request_path`
  and `sign_token(tenant=, claims=)`.
- **CLI**: `liquid project export|import` (staging → production), `liquid db backup`, `liquid doctor --json` (exits 1 on a
  problem; checks identity settings, fetches the JWKS, flags unknown options), `liquid init` on Nx and Angular CLI
  workspaces (and skips shared libraries).
- **Operations**: PostgreSQL failovers and dropped connections never crash a server; query timeouts; schema changes only
  when something is missing (lock timeout, indexes built concurrently); LISTEN checked before it is trusted (poolers);
  heartbeats on the database's clock and no cleanup right after an outage; AI requests finish during a deploy
  (`LIQUID_RUN_DRAIN_MS`) and new ones are sent elsewhere; repositories cloned in the background; scheduled functions
  share a few slots and spread over their minute; indexes for background work on large tables; a schedule flag instead
  of scanning every version; `LIQUID_CONFIG_JSON`; the image runs as OpenShift's random user; the Kubernetes example has a
  ConfigMap, a PodDisruptionBudget, a startup probe and a pinned tag.
- **Customisation**: `Liquid.configure({ theme, accent })`, theme `auto` follows the app's own dark mode, analytics events
  (`open`, `close`, `request`, `kept`, `undone`), `data-lang`, `data-csrf`, `sharedStream`; calls made before Liquid starts
  are queued.
- Mobile: the widget stays above the on-screen keyboard and home indicator, and its field never makes iOS zoom.

### Changed

- **Page load**: cached changes apply before the identity lookup finishes, the widget is built when the browser is idle
  (about 80 ms less blocking script on a slow phone), health reports go out in one request per page (and "ok" at most
  every 10 minutes per change), and the changes list revalidates with an ETag.
- Watchers look only at what changed since the last frame, and deep (`>>>`) queries use a list of known shadow roots:
  far less CPU on very large, busy pages.
- The agent's page snapshot no longer collapses the columns of a table row or the items of a navigation.
- Saved API keys are re-encrypted with a new settings key only with `LIQUID_SETTINGS_REKEY=1` (rollbacks keep working).
- A broken change for everyone writes at most one health row every 15 seconds and pushes to browsers only when its
  status changes; browsers refetch spread over a few seconds.
- Provider retries honour `retry-after-ms` and date `Retry-After` (up to a minute), retry mid-run instead of failing, and a
  run that outgrows the model's context drops older tool output and carries on; the Anthropic engine uses `maxTokens` and
  `extraBody` and caches the conversation as it grows.

### Fixed

- `read_change` never returned anything (a missing `await`).
- Visitors whose browser blocks storage all shared one guest id.
- Option/Alt + L swallowed `@` (German Macs) and `ł` (Polish) in the app's own fields.
- `ctx.on` with a `>>>` selector never fired.
- `/v1/stream` could leave a stream behind when the browser left while the database was slow.
- `liquid doctor` read the provider from `/health`, which no longer reports it.

## [0.3.0] - 2026-12-09

Liquid inside complex apps and large, multi-server deployments.

### Added

- **The widget over the app's own overlays**: while a modal `<dialog>` or fullscreen element is open Liquid moves inside it
  (into the top layer where popovers are supported), it follows focus traps (Radix/shadcn, MUI, Headless UI, Bootstrap,
  focus-trap, react-focus-lock) into their container, and its clicks, keys, focus and scrolling never reach the app, so
  typing in Liquid no longer triggers the app's shortcuts or closes the dialog being changed. Tested on real shadcn-admin
  and Material Kit dialogs.
- **`liquid check` in CI runs its browser on the CI machine**: the server plans and records (`/v1/admin/check/plan`,
  `/v1/admin/check/results`), so it needs no browser and no request runs long. `--on-server` runs it on the server instead.
- **Background jobs** for owner requests that take minutes (Insights, a server-side check): `{ "async": true }` or
  `Prefer: respond-async` returns a job id; `GET /v1/admin/jobs/:id` answers from any server.
- **Prometheus metrics** at `/metrics` (admin token, `LIQUID_METRICS_TOKEN`, `LIQUID_METRICS_PUBLIC` or a port of its own),
  **request ids** (`X-Request-Id`, in error replies and logs) and an optional access log (`LIQUID_ACCESS_LOG`).
- **A cap on AI requests across servers**: `ai.maxConcurrentTotal` / `LIQUID_MAX_CONCURRENT_TOTAL`.
- **Server-side redaction** (`privacy.redact` / `LIQUID_REDACT`) of emails, phones, card numbers, SSNs, IBANs, IPs, tokens
  or your own patterns in everything the AI sees from the page and from data; tokens are redacted by default.
- **A person's data**: export (`GET /v1/admin/users/:id/export`) or erase (`DELETE /v1/admin/users/:id`), also on the
  dashboard's People page, with audit entries.
- **Settings key rotation** (`LIQUID_SETTINGS_KEYS=new,old`, re-encrypted on start) and **AI settings locked to
  configuration** (`ai.locked` / `LIQUID_SETTINGS_LOCKED`).
- The agent's code tools on large monorepos: complete file lists from git (honouring `.gitignore`, up to 200,000 files),
  ripgrep when installed (now in the Docker image), and reads that never block the server.
- `ghcr.io/suhaanm/liquid:slim`, an image without the cloud SDKs.
- Translated labels reach every word the widget shows, with `{placeholders}` for messages with values; `data-dir="rtl"`.
- Offices behind one NAT address: the pages of a tab reuse one session instead of signing in on every page load, the
  per-address sign-in ceiling is far higher (1200 a minute), and a per-person limit (`limits.sessionsPerMinutePerUser`)
  protects each account.

### Fixed

- The agent's file listing and search stopped after the first 4,000 files, missing most of a large repository.
- Placeholders, tooltips and several messages ignored `labels`.
- `ctx.table().addColumn(…, { before: 0 })` put the column at the end of rows instead of the start.
- Page snapshots saved for repairs had no retention; they are kept 30 days now (`retention.snapshotsDays`).

## [0.2.0] - 2026-12-08

Liquid for large, real-world deployments and stacks.

### Added

- **PostgreSQL storage** (`LIQUID_DATABASE_URL`, with `schema`, TLS, CA and pool options) next to the default SQLite file,
  and `liquid db copy` to move an existing install over.
- **Several Liquid servers** on one database, behind any load balancer and with no sticky sessions: shared secrets and
  settings, runs that stream to and take answers from browsers on any server, schedules kept in step and fired once,
  presence, cleanup when a server dies, through LISTEN/NOTIFY or polling (works through PgBouncer).
- **Identity from sign-in providers**: JWKS (`jwksUrl`) and public keys with RS/PS/ES/EdDSA, issuer and audience checks,
  claim mapping, owner rules (roles, groups, email domains), rotation of shared secrets, guest sessions for signed-out
  visitors (`identity.anonymous`), and session renewal in the browser (`getToken`).
- **Multi-tenant apps**: a tenant claim scopes "apply for everyone", owners' dashboards and settings to one tenant.
- **AI providers**: Claude on Amazon Bedrock, Google Vertex AI, Microsoft Foundry and Claude Platform on AWS; Azure OpenAI
  (deployments and `api-version`); any Anthropic-compatible gateway; base URL and headers for the Anthropic API; a fallback
  provider; request timeouts; a daily budget for the whole app; a model for Insights.
- **Deployment**: serving under a path (`LIQUID_PUBLIC_URL`, `LIQUID_BASE_PATH`) on the app's own domain; `/ready`;
  graceful shutdown with a drain delay; JSON logs (`LIQUID_LOG_FORMAT=json`); retention of old records; rate limits;
  `_FILE` secrets; `PORT`/`WEBSITES_PORT`; `LIQUID_CONFIG`; outbound `HTTPS_PROXY`/`NO_PROXY`; ETag, brotli and gzip for
  `liquid.js` (immutable with `?v=`); gzip for large JSON; Docker Compose, Kubernetes and nginx examples; `tini`, git and
  the cloud clients in the Docker image; `USELIQUID_CLOUD` for the install script.
- **Owner tools**: the dashboard opened from the widget with the owner's own session; an audit log; alerts to Slack, Teams
  or any webhook; Promote to code from a repository Liquid clones (`source.repository`), pushing a branch and opening a
  GitHub or GitLab pull request; owner instructions and files the AI always reads (`context`).
- **Email over SMTP**, signed email webhooks and retries; secrets from `env:` and `file:` everywhere; connector `ssl`
  (`require`, `verify`, a CA file), `poolSize` and `connectTimeoutMs`.
- **Browser**: Trusted Types support; a polling fallback when event streams are blocked; a watchdog for dead streams;
  streams that pause in hidden tabs and keep the back/forward cache; cookies for sign-in proxies (`data-credentials`);
  routes matched on the query string; privacy markers (`data-liquid-ignore`, `data-liquid-mask`, and FullStory, Sentry,
  rrweb/PostHog, Hotjar and LogRocket classes) and `beforeSend`; `data-exclude`, `data-orb="false"`, `data-accent`,
  `data-labels` (rename or translate the widget), `data-z-index`, `data-lock-position`, `data-network`,
  `data-repair-snapshots`, `data-trusted-types`; `Liquid.destroy()`.
- A stronger signature (`X-Liquid-Signature-V2`) on calls to your backend, covering the method, URL, email and tenant,
  in the Node and Python helpers.
- Test suites: identity, deployment features, several servers on Postgres, and browser hardening; CI runs them, plus two
  Docker containers sharing Postgres under a base path.

### Changed

- `/health` only says the process is up (`{ ok, version }`); the provider, model and storage moved to
  `GET /v1/admin/status`.
- The widget takes its server from the folder its script came from, so `/liquid/liquid.js` on your domain just works.
- Editing an element a framework renders (React, Vue, Angular, Svelte) keeps the framework's nodes, hidden, instead of
  replacing them.
- A healthy page view records a health row at most every 10 minutes per change.
- Schedules run at most once a minute.

### Fixed

- The React `<LiquidProvider>` without a `server` prop now uses the script tag's server.
- Vue and Next.js adapters are safe in server rendering; `useliquid/next` no longer pulls `node:crypto` into client bundles.
- A copy of Liquid bundled into an app's own script no longer starts itself with the wrong server; two copies on a page
  share one core.
- The network observer no longer reads streaming responses or very large bodies.
- Windows: the agent's secret-file rules and globs, and finding `claude.cmd`.

### Security

- An owner's session can no longer manage another project with `?project=`, and only the admin token can change AI
  settings for every project or where prompts and keys are sent; a saved or environment API key is never sent to a
  changed base URL.
- The admin token is compared in constant time, several can be active at once, and one from the environment is never
  printed or written to disk.

## [0.1.0] - 2026-12-08

First public release.

### Added

- The widget and change runtime (`liquid.js`): Alt+L command bar, live previews tested in the browser, Keep / Undo, refine,
  history, safe mode, offline cache, per-person storage, and automatic repair when an app update breaks a change.
- The Liquid server: agent runs with validation and a static lint, browser verification with up to five fixes, scheduled and
  on-demand server functions in a QuickJS WebAssembly sandbox, emails, notifications and signed calls to your backend.
- Model-agnostic AI providers: Claude (Claude Code sign-in or the Messages API), OpenAI, Gemini, OpenRouter, Mistral, Groq,
  DeepSeek, xAI, Together, Ollama, LM Studio and any OpenAI-style endpoint, switchable live from the dashboard with keys
  encrypted at rest.
- Data connectors for Postgres, MySQL and SQLite, plus a plugin API: read-only and owners-only by default, per-person rows,
  hidden secret columns, parsed and logged queries.
- The owner dashboard: overview, changes, requests, functions, runs, people, data access log, settings, Apply for everyone and
  Promote to code.
- The `liquid` CLI (`init`, `dev`/`start`, `proxy`, `check`, `sign`, `doctor`, `token`), published on npm as `useliquid`, an
  install script at https://suhaanm.github.io/liquid/install.sh, and a Docker image at `ghcr.io/suhaanm/liquid`.
- Adapters for React, Next.js, Vue, Svelte and Node, and a Python helper.
- Server configuration through environment variables alone (`LIQUID_ORIGINS`, `LIQUID_IDENTITY`, `LIQUID_OWNERS`,
  `LIQUID_PROJECT`), and `https://*.example.com` origin patterns.

[Unreleased]: https://github.com/suhaanm/liquid/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/suhaanm/liquid/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/suhaanm/liquid/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/suhaanm/liquid/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/suhaanm/liquid/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/suhaanm/liquid/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/suhaanm/liquid/releases/tag/v0.1.0
