<p align="center">
  <img src="docs/brand/liquid-app-icon.svg" width="64" height="64" alt="Liquid logo: a cursor tip ending in a drop">
</p>

<h1 align="center">Liquid</h1>

<p align="center"><b>Let each person reshape your web app by asking.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/useliquid"><img src="https://img.shields.io/npm/v/useliquid?color=bdee63&labelColor=111" alt="npm version"></a>
  <a href="https://github.com/suhaanm/liquid/actions/workflows/ci.yml"><img src="https://github.com/suhaanm/liquid/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111?labelColor=111" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.13-111?labelColor=111" alt="Node 22.13 or newer">
</p>

<p align="center">
  <a href="https://suhaanm.github.io/liquid/">Website</a> ·
  <a href="docs/getting-started.md">Get started</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="docs/deploying.md">Deploy</a> ·
  <a href="docs/ai-providers.md">AI models</a>
</p>

<br>

![Medusa's admin with a Best sellers panel that Liquid added, and Liquid's bar offering Undo and Keep](website/img/hero-medusa-admin.jpg)

Add one script tag to your app. Anyone using it can press **Alt+L**, type what they want ("add a column with the amount in
pounds", "star orders and keep them at the top", "email me pending orders every weekday at 8"), and the AI writes the change,
applies it live, tests it in their browser and lets them **Keep** or **Undo** it. The change is theirs alone. You see every
change in a dashboard and can apply one for everyone, or turn it into a real commit on a branch.

## Quick start

```bash
curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh
```

```bash
cd ~/code/my-app
liquid init     # adds the script tag in the right file for your stack (shows the plan first)
liquid dev      # starts Liquid and prints your dashboard link
```

Open your app and press **Alt+L**.

You need **Node.js 22.13+** and an AI model: [Claude Code](https://claude.com/claude-code) signed in on your machine, or an API
key for Anthropic, OpenAI, Gemini, OpenRouter or another provider (or a local model), pasted into the dashboard.

<details>
<summary>Other ways to install</summary>

```bash
npm install -g useliquid    # the same package, with npm (on Windows, use this)
npx useliquid init          # no install at all
# the server, for deployments: signed identity, its own secrets (see docs/production.md)
docker run -p 4400:4400 -v liquid-data:/data -e LIQUID_IDENTITY=signed -e LIQUID_SECRET=$(openssl rand -hex 32) \
  -e LIQUID_SESSION_SECRETS=$(openssl rand -hex 32) -e LIQUID_SETTINGS_KEY=$(openssl rand -hex 32) \
  -e LIQUID_ADMIN_TOKEN=$(openssl rand -hex 24) -e LIQUID_ORIGINS=https://app.example.com ghcr.io/suhaanm/liquid:0.5.0
```

The install script puts Liquid in `~/.useliquid` and leaves out the Claude Code binary that can ship with the Claude Agent
SDK (a 190 MB download you don't need when Claude Code is installed or you use an API key). `npm install -g` always includes it.
</details>

## How it works

```
 your app ── liquid.js (widget + change runtime) ──► Liquid server ──► any AI model (Claude, OpenAI, Gemini, local…)
                 ▲  preview, checks, health            │  storage, runs, repair, schedules
                 └────────── results ──────────────────┤  WebAssembly sandbox for server functions
                                                       └► owner dashboard · liquid check (CI) · promote to code
```

1. **Ask in the app.** The widget sends the request with a privacy-aware snapshot of the page (never input values or secrets).
2. **The AI writes a change** using a small runtime of reversible primitives (`ctx.watch`, `ctx.table(...).addColumn`,
   `ctx.store`…), optionally reading your API, your source code or your database through read-only connectors.
3. **It's tested in the person's browser.** Each change declares checks; if one fails, the AI sees the exact failure and fixes
   it, up to five times, before the person sees Keep.
4. **It keeps working.** Changes survive re-renders, client-side navigation, virtual DOM, HTMX swaps and shadow DOM. When an
   app update breaks one, Liquid notices, rewrites it and re-tests it automatically.

## Features

- **Personal by default.** Each person's changes apply only for them. Owners can apply a change for everyone (people can still
  hide it; in a multi-tenant app, everyone in their tenant) or **Promote to code**: an agent implements it natively on a new
  branch and opens a pull request.
- **Any model, any cloud.** Claude (Anthropic API, Amazon Bedrock, Google Vertex AI, Microsoft Foundry), OpenAI, Azure OpenAI,
  Gemini, OpenRouter, Mistral, Groq, DeepSeek, xAI, Together, Ollama, LM Studio, or any OpenAI- or Anthropic-compatible
  gateway, with a fallback provider and daily budgets. Switch live from the dashboard. [More](docs/ai-providers.md)
- **Your sign-in.** Tokens straight from Auth0, Okta, Microsoft Entra ID, Cognito, Clerk, Firebase, Supabase or Keycloak
  (JWKS), your own keys, owner rules from roles or email domains, tenants. [More](docs/identity.md)
- **Built to deploy.** SQLite for one server, PostgreSQL for as many as you like behind any load balancer; Docker, Kubernetes
  and every major cloud; under your app's own domain; graceful shutdown, readiness, JSON logs, retention, rate limits,
  corporate proxies, Prometheus metrics, request ids, a cap on AI requests across servers. [More](docs/deploying.md)
- **Privacy built in.** Server-side redaction of emails, phone and card numbers, tokens or your own patterns before anything
  reaches the model, export or erasure of one person's data, settings key rotation, AI settings locked to configuration.
  [More](docs/security.md)
- **Real data, safely.** Postgres, MySQL and SQLite connectors (or a small plugin for anything else): read-only, owners-only and
  secret columns hidden by default, rows scoped to each person, every query parsed, checked and logged. [More](docs/data-connectors.md)
- **Server functions.** Per-person scheduled jobs, outside data, emails and calls to your backend, in a QuickJS WebAssembly
  sandbox with memory, CPU and network limits. [More](docs/server-functions.md)
- **Owner dashboard.** What people changed and asked for, health and repair history, agent runs with full timelines and cost,
  and an AI summary of what people want built next. [More](docs/owner-tools.md)
- **CI.** `liquid check --url …` loads your new build as each person, in a browser on the CI machine, and fails if a change
  no longer fits. Ready-made jobs for [GitHub Actions and GitLab CI](examples/ci); an [HTTP API](docs/api.md) and hooks
  for everything else.
- **Works with anything on the web.** A script tag, adapters for React, Next.js, Vue and Svelte, or a zero-setup proxy in front
  of any app (Rails, Django, Streamlit, Go, PHP…). Strict Content-Security-Policies and Trusted Types work, networks that
  block live updates fall back to polling, privacy markers you already use for session replay are respected, and the widget
  keeps working over modal dialogs, focus traps and fullscreen, in any language and right to left.
- **Safe failure.** Every change is validated and linted before it reaches a browser, errors are contained per change, and
  `?liquid=off` loads any page with no changes, and `?liquid=disabled` without Liquid at all (end-to-end tests,
  Lighthouse, screenshots). [Safety model](docs/security.md)

## Works with

Tested end to end on React + Vite, Next.js (App Router, SSR), Vue 3, Svelte 5, Angular, Lit (all shadow DOM), Flask + HTMX,
plain multi-page HTML, a strict-CSP app and Streamlit, plus real open-source projects: **Medusa** (Next.js storefront and React
admin on Postgres) and **Wagtail**'s bakery demo (Django templates and the Wagtail editor), each installed with `liquid init`
in under 25 lines. See [Tests and demo apps](docs/testing.md).

<table>
  <tr>
    <td><img src="website/img/r-store-spend.jpg" alt="Medusa storefront with a Total spent card"></td>
    <td><img src="website/img/r-wagtail-words.jpg" alt="Wagtail editor with a live word count"></td>
    <td><img src="website/img/d-overview-dark.jpg" alt="Liquid owner dashboard overview"></td>
  </tr>
  <tr>
    <td align="center"><sub>Storefront: "show how much I've spent"</sub></td>
    <td align="center"><sub>Wagtail: a live word count</sub></td>
    <td align="center"><sub>The owner dashboard</sub></td>
  </tr>
</table>

## Deploying

Changes live in Liquid's database and run in each person's browser, so making, keeping or undoing one never redeploys your app.
Run Liquid once next to your app (Docker image or Node; one server with SQLite, or several sharing PostgreSQL), point the
script tag at it over HTTPS (or serve it under your app's own domain), and pick the AI model in **Settings → AI provider**.
Ready-made [Docker Compose and Kubernetes files](examples/deploy) are included. See [Deploying to a server](docs/deploying.md).

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | install, `liquid init`, your first change, framework adapters |
| [AI providers](docs/ai-providers.md) | every supported model, switching live, keys and limits |
| [Deploying](docs/deploying.md) | SQLite or PostgreSQL, several servers, Docker, Kubernetes, clouds, reverse proxies, the emergency pause |
| [Production checklist](docs/production.md) · [Upgrading](docs/upgrading.md) | from `liquid init` to real users; moving between versions |
| [Identity](docs/identity.md) | sign-in providers (JWKS), signed tokens, owners, tenants |
| [What the AI can see](docs/agent-context.md) | the page, your API, your source code, what you expose |
| [Data connectors](docs/data-connectors.md) · [Server functions](docs/server-functions.md) | real data and per-person server code |
| [Configuration](docs/configuration.md) · [CLI](docs/cli.md) · [Browser API](docs/browser-api.md) · [HTTP API](docs/api.md) ([OpenAPI](docs/openapi.json)) · [`ctx` runtime](docs/change-runtime.md) | reference |
| [Troubleshooting](docs/troubleshooting.md) · [Errors](docs/errors.md) | when something doesn't work; every error code and what to do |

## Status

Liquid is new (version 0.x): expect rough edges, and pin a version for production. Things to know:

- Liquid's prompts were developed and tested with Claude. Other models get the same tools and safety net, but smaller models
  write weaker changes; try a few requests before switching everyone over.
- Changes run with the page's privileges in the person's own browser (that's why they're personal by default). Server code runs
  in a sandbox. Read the [safety model](docs/security.md) before opening Liquid to people you don't trust.
- Canvas-rendered content (charts, Streamlit's data grid) can be restyled and annotated around, not inside. Web apps only.
- Developed on macOS and tested on macOS and Linux (CI also runs Node 22 and 24); Windows is untested (WSL works).

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setting up the repo, running the tests
and the demo apps. Please report security issues privately ([SECURITY.md](SECURITY.md)).

## License

[MIT](LICENSE)
