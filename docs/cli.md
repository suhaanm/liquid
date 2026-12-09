# CLI

The `liquid` command comes from the [`useliquid`](https://www.npmjs.com/package/useliquid) npm package (see
[Getting started](getting-started.md)). Without installing it, any command also runs as `npx useliquid <command>`.

| Command | What it does |
|---|---|
| `liquid init [--yes] [--dry-run] [--server URL] [--no-db]` | find every app in the folder (monorepos too), add the script tag in the right file for each stack, offer a read-only database connector, write `liquid.config.json` and add `.liquid/` to `.gitignore`. Shows the plan first |
| `liquid dev [--port 4400] [--proxy URL] [--proxy-port 4401]` | start the server (and optionally the zero-setup proxy in front of your app). Prints the dashboard link |
| `liquid start [--port] [--host]` | the same as `liquid dev`; the name to use on servers. Shuts down gracefully on SIGTERM |
| `liquid proxy <url> [--port 4401] [--server URL]` | proxy only, in front of an app, pointing at a running server |
| `liquid check --url <app> [--server URL] [--users a,b] [--repair] [--json] [--on-server] [--headed] [--timeout ms]` | load the app as each person in headless Chromium and verify every change still fits (for CI; exit code 1 if any broke). The browser runs on this machine when Playwright is installed here (`npm i -D playwright`); otherwise, or with `--on-server`, on the Liquid server as a background job |
| `liquid sign <user> [--name] [--email] [--owner] [--expires 3600]` | print a signed user token, for testing signed identity |
| `liquid doctor [--ai]` | check Node, the AI provider in effect (and where it was set), config, source access, git, data connectors and Playwright; `--ai` also sends one small test request |
| `liquid token` | print the dashboard link with its admin token (read from PostgreSQL when Liquid stores its data there) |
| `liquid db copy --to <postgres-url> [--from file]` | copy everything from the SQLite file into PostgreSQL, to move to several servers. Safe to run again |
| `liquid --version` | print the version |

Every command accepts `--config <file>` (default: `liquid.config.{json,mjs,js}` in the current folder, or
`LIQUID_CONFIG`) and `--project <name>` (default: the folder name). `liquid doctor` also reports the storage in use.

Liquid reads `.env` and `.env.local` next to the config, so connector URLs and keys can stay in the environment
(`"env:DATABASE_URL"`). Set `NO_COLOR=1` for plain output, `LIQUID_DEBUG=1` for stack traces, and
`LIQUID_LOG_FORMAT=json` for one JSON object per log line.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
