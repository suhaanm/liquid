# Owner tools

- **Dashboard** (`/dashboard`): overview (active people, changes in use, keep rate, auto-repairs, cost, a
  14-day chart, what needs attention), every change with code, versions, health, runs and function runs,
  requests people sent you, server functions (run now, schedules, outbox), agent runs with full timelines,
  people, settings and copy-paste setup snippets, plus **Summarise**: Claude reads every request and kept
  change and tells you what to build next.
- **Apply for everyone** copies a person's change as a global change (schedules are dropped; the person's own
  copy is switched off so it doesn't apply twice). Everyone can still hide it for themselves.
- **Promote to code** needs `source.root` to be a git repository with at least one commit.
- **Repair now** re-runs a repair from the last captured snapshot.
- **`liquid check --url http://localhost:3000`** loads the app as each person in headless Chromium and checks
  every change (exit code 1 if any broke; `--repair` starts repairs; `--json` for CI). Needs Playwright.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
