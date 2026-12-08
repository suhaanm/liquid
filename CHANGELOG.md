# Changelog

All notable changes to Liquid are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/) (while in 0.x, minor versions may include breaking changes).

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

[0.1.0]: https://github.com/suhaanm/liquid/releases/tag/v0.1.0
