# Server functions

A change can include per-person server code: scheduled jobs, outside data, emails to the person, notifications and calls to your own backend. It runs in a QuickJS WebAssembly sandbox with memory, CPU, network and output limits.

Configured under `functions` in `liquid.config.json`:

| Setting | Meaning |
|---|---|
| `enabled` | turn server functions on or off (default on) |
| `allowHosts` | hosts `ctx.fetch` may reach, e.g. `["api.exchangerate.host", "*.example.com", "localhost:5100"]` |
| `secrets` | `{ "FX_KEY": "…" }` or `{ "FX_KEY": { "value": "…", "hosts": ["api.fx.com"] } }`. Functions write `{{secret:FX_KEY}}` in a header; it is substituted on the server, never visible, and masked if echoed back |
| `limits` | `memoryMB` (32), `timeoutMs` (5000), `cpuMs` (2000), `maxFetches` (8), `maxFetchBytes` (1 MB) |
| `defaultTimezone` | for schedules when the person's time zone is unknown |
| `maxEmailsPerDay` | per person (20) |

Email goes to the person who owns the change, never anyone else. Providers (`email.provider`): `outbox`
(default: stored, visible in the dashboard and copied to the person's Liquid inbox), `resend`
(`RESEND_API_KEY`), or `webhook` (POSTs JSON to your URL).


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
