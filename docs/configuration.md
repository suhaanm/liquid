# Configuration

```json
{
  "project": "my-app",
  "port": 4400,
  "origins": ["http://localhost:*"],
  "identity": { "mode": "open", "owners": ["your-user-id"] },
  "ai": { "provider": "auto", "model": "claude-opus-5-5", "effort": "medium", "maxConcurrent": 3, "budgetPerUserPerDayUsd": 10 },
  "source": { "root": "." },
  "functions": { "allowHosts": [], "secrets": {}, "defaultTimezone": "UTC" },
  "capabilities": [],
  "email": { "provider": "outbox", "from": "Liquid <liquid@localhost>" },
  "repair": { "auto": true, "maxAttempts": 2 },
  "promote": { "enabled": true, "branchPrefix": "liquid/" },
  "projects": { "other-app": { "source": { "root": "../other-app" } } }
}
```

`liquid init` writes a small version of this file; everything not in it has the defaults above. The file can also be
`liquid.config.mjs` or `liquid.config.js` exporting the object (or a function returning it).

One server can serve several projects (`projects` holds per-project overrides; the page's `data-project`
picks one).

| Key | Meaning |
|---|---|
| `project` | the default project id (defaults to the folder name) |
| `port`, `host` | where the server listens (`4400`, `127.0.0.1`) |
| `origins` | sites allowed to embed Liquid: exact origins, `*`, or patterns like `http://localhost:*` and `https://*.example.com` |
| `identity` | `mode` (`open` or `signed`), `secret`, `owners`; see [Identity](identity.md) |
| `ai` | provider, model, effort, limits and prices; see [AI providers](ai-providers.md) |
| `source.root` | the code the AI may read (never secret files) and Promote to code works in |
| `functions` | server functions; see [Server functions](server-functions.md) |
| `capabilities` | your backend endpoints that server functions can call; see [What the AI can see and use](agent-context.md) |
| `connectors`, `dataAccess` | data connectors; see [Data connectors](data-connectors.md) |
| `email` | `outbox` (default), `resend` or `webhook` |
| `repair` | `auto` repairs when an app update breaks a change, `maxAttempts` |
| `promote` | `enabled`, `branchPrefix` for Promote to code |
| `proxy` | `{ "target": "http://localhost:3000", "port": 4401 }` to always run the proxy with `liquid dev` |
| `envFiles` | extra `.env` files to read (default `.env`, `.env.local`) |
| `dataDir` | where Liquid keeps its database (`.liquid`) |

## Environment variables

`LIQUID_PORT`, `LIQUID_HOST`, `LIQUID_DATA_DIR`, `LIQUID_PROJECT`, `LIQUID_ORIGINS` (comma-separated),
`LIQUID_IDENTITY` (`open` or `signed`), `LIQUID_SECRET`, `LIQUID_OWNERS` (comma-separated), `LIQUID_ADMIN_TOKEN`,
`LIQUID_SETTINGS_KEY`, `LIQUID_PROVIDER` (any id from [AI providers](ai-providers.md)), `LIQUID_MODEL`, `LIQUID_EFFORT`,
`LIQUID_CLAUDE_PATH` (a specific Claude Code binary), `RESEND_API_KEY`, and each provider's key variable. They override
the config file; the AI settings saved in the dashboard override both. See [Deploying](deploying.md) for what each one
is for on a server.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
