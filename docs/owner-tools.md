# Owner tools

- **Dashboard** (`/dashboard`): overview (active people, changes in use, keep rate, auto-repairs, cost, a
  14-day chart, what needs attention), every change with code, versions, health, runs and function runs,
  requests people sent you, server functions (run now, schedules, outbox), agent runs with full timelines,
  people, settings and copy-paste setup snippets, plus **Summarise**: Claude reads every request and kept
  change and tells you what to build next.
- **Apply for everyone** copies a person's change as a global change (schedules are dropped; the person's own
  copy is switched off so it doesn't apply twice). Everyone can still hide it for themselves.
- **Promote to code** implements a kept change natively in your codebase, on a new branch. With `source.root` (a git
  repository with a commit) the branch stays in your local repository. With `source.repository` and a token, Liquid
  pushes the branch and opens a **pull request** (GitHub, GitHub Enterprise) or merge request (GitLab) for you to review;
  other forges get the pushed branch. `promote.push: false` keeps it local; `promote.pullRequest: false` only pushes.
- **Repair now** re-runs a repair from the last captured snapshot.
- **Owners open the dashboard from the widget** (Owner dashboard) with their own session: no shared admin token, and
  only their project (and, in a multi-tenant app, their tenant).
- **Audit log** (`GET /v1/admin/audit`): every owner and admin action (apply for everyone, delete, promote, repair, run a
  function, AI settings), who did it and when.

## Alerts

```json
"alerts": { "webhook": "env:SLACK_WEBHOOK_URL", "events": ["needs-attention", "repair-failed", "request", "suggestion", "budget"] }
```

Liquid tells you (once per event per hour, from one server) when a change stops fitting the app and can't be repaired,
when someone sends a request or suggests a change for everyone, and when the app's daily AI budget runs out. The body has
`text` (what Slack, Teams, Discord and Google Chat show) plus the details as fields; with `alerts.secret` it is signed
like Liquid's other webhooks.
- **`liquid check --url http://localhost:3000`** loads the app as each person in headless Chromium and checks
  every change (exit code 1 if any broke; `--repair` starts repairs; `--json` for CI). The browser runs where the
  command runs (your CI job, with Playwright installed): Liquid plans which pages to load as whom, and records what CI
  found, so the server needs no browser and no request runs long. Without Playwright on that machine, or with
  `--on-server`, it runs on the Liquid server as a background job instead.
- **Insights** in the dashboard runs as a background job too, so a proxy's timeout never cuts it off.
- **A person's data**: the People page exports everything Liquid holds about someone (JSON), or erases it: their own
  changes, stored data, requests, runs, notifications and emails. Changes they applied for everyone stay, without their
  name. Both are in the audit log. API: `GET /v1/admin/users/:id/export`, `DELETE /v1/admin/users/:id`.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
