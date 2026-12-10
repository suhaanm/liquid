# Tests and demo apps

Keeping Liquid out of your app's own tests, and `liquid check` in CI, come first; then how Liquid itself is tested, and
how to run the suites and demo apps yourself. The browser suites run in Chromium by default;
`BROWSER=firefox`, `BROWSER=webkit` (Safari's engine; `npx playwright install firefox webkit`), `BROWSER=chrome` or
`BROWSER=msedge` (the installed browsers) runs any of them there, and CI runs them in Firefox and WebKit too. You need a clone of the repository with
`npm install`, `npm run build` and, for the browser suites, `npx playwright install chromium` (see
[CONTRIBUTING.md](../CONTRIBUTING.md)). CI runs `npm test`, the runtime suite and the package test on Linux and macOS.

## Your app's own tests, Lighthouse and screenshots

Liquid adds a widget, a session, an open event stream and the changes people kept: things your end-to-end tests,
Lighthouse runs and visual snapshots shouldn't see. The event stream stays open, so Playwright's
`waitUntil: 'networkidle'` never settles while Liquid runs; the widget's button and live region join `getByRole`
queries and ARIA snapshots; a change for everyone rewrites text your assertions read. Turn Liquid off for them, in
whichever way suits the tool:

- **`?liquid=disabled` in the address** (query or hash): Liquid doesn't start on that page load. No widget, session,
  stream, storage or observers. For Lighthouse (`lighthouse "https://app.example.com/?liquid=disabled"`), a screenshot
  service (Percy, Chromatic) or a quick look at the page without it.
- **`data-disabled` on the script tag**, or `window.liquidSettings = { disabled: true }` before it: for a test build
  (render the attribute when `process.env.E2E` is set, say).
- **Block the script** in the test runner: Playwright `await page.route('**/liquid.js*', (r) => r.abort())`, Cypress
  `cy.intercept('**/liquid.js*', { statusCode: 404 })`.

While Liquid is turned off, `Liquid.*` calls are harmless no-ops that resolve to empty values (`Liquid.disabled` is
`true`), so app code that exposes things to Liquid keeps working; what was pushed to `window.liquidQueue` is drained as
no-ops (functions pushed to it are not called). A blocked script leaves the queue as it is, without errors:

```js
(window.liquidQueue = window.liquidQueue || []).push(['expose', 'cart', () => cart.items]);
```

Known crawlers and prerenderers (Googlebot, Bingbot, social previews, Prerender, Rendertron) are left out by
themselves (`data-bots="run"` lets them in); plain headless Chrome is not, so your tests and `liquid check` see Liquid.
To test **with** Liquid on, wait for `load` rather than `networkidle`, and scope role queries to your app's root
element. Session replay and analytics tools don't record the widget: see
[Owner tools](owner-tools.md#what-the-widget-adds-to-your-page). The [Browser API](browser-api.md#tests-lighthouse-screenshots-and-crawlers)
has the details of each switch.

## `liquid check` in CI

`liquid check --url <your build> --server <Liquid server> --token <deployer token>` loads the build as each person who
has changes, in headless Chromium, and exits 1 when a change no longer fits (an anchor is gone, a check fails, it
throws); [CLI](cli.md) lists the options. Run it on every pull request, against the build served in the job or against
its preview deployment:

- The browser runs on the CI machine: the project needs `playwright` as a dev dependency and
  `npx playwright install --with-deps chromium` in the job (or `--on-server` runs it on the Liquid server instead).
- The page's requests to Liquid go out from the CLI's process, not from the browser, so the CI origin
  (`http://localhost:4173`, a preview URL) doesn't have to be in the server's `origins`. If the page talks to another
  Liquid server (its script tag's `data-server`) and that server refuses its origin, the results say so instead of
  reporting every change broken.
- The check starts Liquid on the page even where the app keeps it off (`data-auto="false"` until consent,
  `liquidSettings.disabled`); don't put `?liquid=disabled` in `--url`.
- Give CI a `deployer` token ([Configuration](configuration.md#admin-access)): it may check, export and import, and
  nothing else.

Ready-made jobs: [GitHub Actions](../examples/ci/github-actions.yml) and [GitLab CI](../examples/ci/gitlab-ci.yml).

## Tests

```bash
npm test                       # unit, sandbox, providers, models (local and self-hosted quirks, context windows, streaming),
                               # API edge cases, data connectors, back ends (signatures, edge helpers, gateways, dialects, types),
                               # storage and platforms, liquid init, AI settings, identity, deployment, code tools, operations,
                               # security, variants (works-for-some health, old copies, proxy sign-in), selectors, the CLI
                               # (restore after kill -9, import conflicts, admin tokens, pause, tenant erase, db migrate,
                               # the Node check), platforms (PORT, IPv6, signals, shutdown budgets), integrations (types for
                               # every moduleResolution, useliquid/next outside Next, the streaming proxy) (and PostgreSQL
                               # storage, db copy and several servers when one is at PG_TEST_URL or localhost:5433)
node test/e2e-durability.mjs   # changes over time: no leaks in long-lived apps, exact undo, live text, 40 changes on a big page,
                               # health on SPA navigations, redeploys with re-hashed classes
node test/e2e-a11y.mjs         # the widget and dashboard by keyboard and screen reader, IME, forced colours, contrast, translation
                               # (axe-core checks when AXE_CORE points at axe.min.js or node_modules/axe-core exists)
node test/e2e-hosts.mjs        # iframes and sandboxed frames, several script tags, tabs and the back/forward cache, destroy mid-start,
                               # full storage, old copies, Capacitor/Tauri origins, prerendering, big-page snapshots (~4 min)
node test/e2e-edge.mjs         # the edge helpers (useliquid/edge) in a real browser with WebCrypto only
node test/e2e-panel.mjs        # the widget's panel loaded on first open: nothing before, versioned and cached, integrity, offline,
                               # self-hosted dist/ and CORS, strict CSP with nonces and Trusted Types, no panel of the page's own
node test/e2e-frameworks.mjs   # morphing frameworks, Turbo's cache and sign-in swaps, Prototype.js, monitoring tools, CSRF,
                               # shadow DOM, Angular's zone, blocked storage, keyboards, tabs on HTTP/1.1, wide tables, themes
MYSQL_TEST=1 node test/data.test.mjs   # also runs the MySQL driver against a throwaway MySQL server
node test/runtime.test.mjs     # the change runtime's primitives in a real browser, plus snapshot privacy
node test/perf.mjs 5000        # 5,000 live-updating rows watched by a change: must hold 55+ fps, no long tasks
node test/e2e-dashboard-ai.mjs # the dashboard's AI provider card in a real browser (fields, load models, test, save, live switch)
node test/package.test.mjs     # npm pack, install.sh (PATH, upgrade, uninstall, old Node), npm install -g, liquid init on a
                               # fresh app, the installed server, and a full request in Chromium
node test/e2e-deploy.mjs       # Liquid run like a server (0.0.0.0, signed identity, no Claude Code, no keys), set up from the
                               # dashboard, then a person's full request loop through a non-Claude model, a live switch and a restart
```

The non-Claude tests talk to a small local server that speaks the OpenAI chat-completions wire format (tools,
tool calls, tool results, usage, errors); they don't call a real third-party API.

The end-to-end suites drive real browsers against the demo apps (`node demos/start-all.mjs`) and a Liquid
server running the scripted agent, started from `demos/`:

```bash
cd demos && LIQUID_MOCK=../test/mock-agent.mjs LIQUID_PORT=4410 LIQUID_DATA_DIR=/tmp/liquid-mock node ../src/cli/index.js dev
```

```bash
node test/e2e-mock.mjs         # the full loop with a scripted agent (26 checks)
node test/e2e-stacks.mjs       # the runtime on every stack
ADMIN_TOKEN=$(cat /tmp/liquid-mock/admin-token) node test/e2e-advanced.mjs   # apply for everyone, liquid check, auto-repair after an update, promote, proxy
```

Each run uses fresh people, so the suites can run again and again against the same server. Two more suites
send real requests to Claude through a normal `liquid dev` server on :4400:

```bash
node test/e2e-real.mjs         # real requests across the demo stacks
node test/e2e-real-world.mjs   # real requests on the real-world apps (portals, canvas, auth, virtualization, shadow DOM, forms)
node test/e2e-real-projects.mjs # real requests on Medusa and Wagtail through their own Liquid servers and logins
```

The data tests and the cluster tests use Postgres at `PG_TEST_URL` (or `localhost:5433` if one is running) and skip
otherwise.

`npm test` also runs:

```bash
node test/identity.test.mjs         # JWKS from a sign-in provider (RS/PS/ES/EdDSA), claims, owner rules, rotation, tenants
node test/deploy-features.test.mjs  # base path, caching and compression, readiness, rate limits, secrets from files,
                                    # an outbound proxy, SMTP and signed webhooks, alerts, signed capability calls
node test/code-tools.test.mjs       # the agent's code tools on a 25,000-file monorepo: complete listings, .gitignore,
                                    # secrets never read, the server stays responsive while it searches
node test/operations.test.mjs       # Prometheus metrics, request ids, background jobs, liquid check from CI, settings key
                                    # rotation, settings locked to configuration, redaction, a person's export and erasure
node test/cluster.test.mjs          # two servers on one Postgres: shared secrets and settings, cross-server pushes and runs,
                                    # schedules in step, exactly-once claims, a cap across servers, jobs read anywhere,
                                    # cleanup after a crash, liquid db copy
```

and in a browser:

```bash
node test/e2e-hardening.mjs   # strict CSP + Trusted Types, Liquid under /liquid, blocked event streams (polling),
                              # session renewal, privacy markers, framework-owned DOM, owner options
node test/e2e-overlays.mjs    # the widget over the app's overlays: a modal <dialog>, Radix/MUI/focus-trap style traps,
                              # inert siblings, fullscreen, the app's shortcuts, right-to-left (BROWSER=firefox|webkit too)
node test/e2e-real-overlays.mjs   # the same against real Radix (shadcn-admin) and MUI (Material Kit) dialogs; needs both
                                  # apps up (demos/real-world/*/start.sh)
```

The browser suite can also run against Liquid on Postgres, or against two Liquid servers sharing it behind a load
balancer that alternates every request ([`test/round-robin.mjs`](../test/round-robin.mjs)):

```bash
node test/round-robin.mjs 4410 http://127.0.0.1:4411 http://127.0.0.1:4412   # then start two servers on 4411 and 4412
                                                                             # with the same LIQUID_DATABASE_URL
node test/e2e-mock.mjs
```

## Tested stacks

The `demos/` folder holds the same back-office app ("Ops Desk") built eleven ways, each with a "version 2"
release that renames classes and moves columns, to prove changes survive and repair:
vanilla multi-page (BEM), React + Vite (CSS Modules, hashed classes, live polling), Next.js App Router (SSR,
hydration, Tailwind), Vue 3 (scoped styles), Svelte 5, Flask + HTMX (server-rendered partial swaps), Lit
(everything in shadow DOM), Angular (emulated encapsulation), a strict-CSP app (nonce + strict-dynamic), and
Streamlit (via the proxy). `node demos/start-all.mjs` starts them all (`--v2` for the update).

`demos/real-world/` holds harder, real codebases (`node demos/real-world/start.mjs`): three open-source
apps from GitHub (fetched at tested commits and patched by `node demos/real-world/clones.mjs`) (shadcn-admin: Radix + TanStack with portals and a command palette; Mosaic: Tailwind +
Chart.js canvases; Material Kit: Next.js + MUI with hashed class names and a sign-in), a Docusaurus docs site,
an Astro blog with islands, a login-protected Django admin, a stress page (5,000 rows updating 4x a second,
three levels of nested shadow roots, an iframe form, right-to-left text, a dialog) and a 10,000-row
virtualized grid where rows are created and destroyed while scrolling.

Two large projects (also fetched by `clones.mjs`) are installed with `liquid init` and run on Postgres (setup notes in
`demos/real-world/README.md`): **Medusa** (`demos/real-world/medusa`, Medusa's DTC starter: a Turborepo with a
Next.js 16 storefront and the React admin, seeded through its own checkout by `medusa-seed.mjs`) and the
**Wagtail bakery demo** (`demos/real-world/bakerydemo`: Django templates for the public site, the Wagtail admin and
its rich editor). Each has its own Liquid server and a database connector, and people sign in through the apps'
own logins.

Strict Content-Security-Policies work: Liquid styles itself with constructable stylesheets, and change code
loads as a blob module or, under host-allowlist policies, as a module served by the Liquid server.

## Edge cases covered by the tests

- **Rendering**: virtual-DOM re-renders, client-side routing, SSR + hydration (Next.js, Docusaurus, Astro
  islands), HTMX partial swaps, multi-page navigation, sorting/filtering/pagination, virtualized lists (rows
  created and destroyed while scrolling), three levels of nested shadow roots, portals (Radix dialogs and
  sheets), canvas charts, same-origin iframes, right-to-left text, hashed class names (CSS Modules, MUI/emotion,
  Svelte), scoped styles (Vue, Angular), Tailwind utility classes.
- **Security policies**: nonce + `strict-dynamic` CSP (blob modules), host-allowlist CSP that blocks eval and
  blobs (modules served by the Liquid server), Trusted-Types-safe widget rendering, and no CSP violations in the
  app's console (fonts the policy would block are never requested).
- **Scale**: 5,000 rows updating four times a second while a change watches every row (60 fps, no long tasks);
  big first passes are time-sliced; huge snapshots are compacted.
- **People and sessions**: per-person isolation, two tabs in sync, signed/forged/expired tokens, owners vs
  everyone else, apply-for-everyone with per-person hiding, offline (changes apply from cache, writes queue),
  safe mode, pausing, sign-in-protected apps (Django admin, Material Kit).
- **The agent loop**: failed checks retried, unsafe code rejected before it reaches a browser, crashes contained,
  clarifying questions (picked or typed answers), requests that need the developer, stopping mid-request,
  navigating to another page mid-request, refining a kept change into a new version, pointing at an element,
  a 409 for a second concurrent request, daily budgets.
- **Keeping changes working**: an app update renames classes and columns; the change breaks; Liquid captures
  the new page, rewrites the change, re-tests it in the browser and swaps it in, with no flash of the old
  version; `liquid check` flags the break in CI first.
- **Forms**: fields a template pre-fills or the browser autofills are marked as filled in the snapshot (their
  values never leave the page), so "remember what I type" saves as the person types and restores through the
  native setter, which React and form libraries notice, without overwriting what someone has started typing.
- **AI providers**: tool calling over the OpenAI wire format (missing call ids, invalid JSON arguments, unknown tools,
  truncated output, retries with `Retry-After`, wrong keys), Gemini's stricter schemas, provider switches with no
  restart, keys encrypted and never returned, settings surviving a restart, a changed `LIQUID_SETTINGS_KEY`, a fresh
  server with no AI explaining itself to the owner while people get a polite message, and the dashboard working when
  `origins` lists only the embedding app.
- **Coexistence**: the app's own shortcuts (⌘K palettes) keep working, typing in Liquid never triggers them,
  and the launcher moves clear of chat bubbles or devtools buttons already in its corner.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
