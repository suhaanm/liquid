# Changelog

All notable changes to Liquid are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/) (while in 0.x, minor versions may include breaking changes).

## [Unreleased]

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

[Unreleased]: https://github.com/suhaanm/liquid/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/suhaanm/liquid/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/suhaanm/liquid/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/suhaanm/liquid/releases/tag/v0.1.0
