# Server functions

A change can include per-person server code: scheduled jobs, outside data, emails to the person, notifications and calls to your own backend. It runs in a QuickJS WebAssembly sandbox with memory, CPU, network and output limits.

Configured under `functions` in `liquid.config.json`:

| Setting | Meaning |
|---|---|
| `enabled` | turn server functions on or off (default on) |
| `allowHosts` | hosts `ctx.fetch` may reach, e.g. `["api.exchangerate.host", "*.example.com", "localhost:5100"]` |
| `secrets` | `{ "FX_KEY": "env:FX_KEY" }` or `{ "FX_KEY": { "value": "file:/run/secrets/fx", "hosts": ["api.fx.com"] } }`. Functions write `{{secret:FX_KEY}}` in a header; it is substituted on the server, never visible, and masked if echoed back |
| `limits` | `memoryMB` (32), `timeoutMs` (5000), `cpuMs` (2000), `maxFetches` (8), `maxFetchBytes` (1 MB) |
| `defaultTimezone` | for schedules when the person's time zone is unknown |
| `maxEmailsPerDay` | per person (20) |

Schedules run once however many Liquid servers you run (each firing is claimed in the database), at most once a
minute, in the person's time zone. A change that was switched off or edited on another server is checked again before
each firing.

## Email

Email goes to the person who owns the change, never anyone else. Providers (`email.provider`):

| Provider | Settings |
|---|---|
| `outbox` (default) | stored, visible in the dashboard and copied to the person's Liquid inbox |
| `smtp` | `"smtp": { "host": "smtp.office365.com", "port": 587, "auth": { "user": "env:SMTP_USER", "pass": "env:SMTP_PASS" } }` (or a URL such as `"env:SMTP_URL"`). Works with Office 365, Google Workspace, Amazon SES, SendGrid, Postmark, Mailgun and any other SMTP service |
| `resend` | `RESEND_API_KEY` |
| `webhook` | POSTs `{ to, from, subject, text, html, id, project, userId }` to `webhook`, signed: `X-Liquid-Timestamp` and `X-Liquid-Signature` = hex HMAC-SHA256 of `<timestamp>.<body>` with `webhookSecret` (or `LIQUID_SECRET`) |

`email.from` is the sender. Sends that fail are tried again after 5, 30 and 120 minutes; the dashboard's outbox shows
each email's status.

## Your own backend

Server functions call your endpoints through `capabilities` (see [What the AI can see](agent-context.md)). Each call is
signed with `X-Liquid-User`, `X-Liquid-Timestamp` and `X-Liquid-Signature`, plus `X-Liquid-Signature-V2`, which also
covers the method, the path with its query string, and the person's email and tenant (sent as `X-Liquid-Email` and
`X-Liquid-Tenant`). `liquidCapability()` (Node) and `verify_request(headers, body, method=…, path=…)` (Python) check
it. A capability can set `timeoutMs` (8000, up to 60000).


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
