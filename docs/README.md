# Liquid documentation

**Start here**

- [Getting started](getting-started.md): install, add Liquid to your app, your first change.
- [AI providers](ai-providers.md): Claude (API, Bedrock, Vertex AI, Foundry), OpenAI, Azure OpenAI, Gemini, OpenRouter, gateways, local models; fallback and budgets.
- [Deploying to a server](deploying.md): SQLite or PostgreSQL, several servers, Docker, Kubernetes, every major cloud, under your own domain, reverse proxies.
- [Going to production](production.md): from open to signed identity, the minimum production config, a smoke test.
- [Upgrading](upgrading.md): rolling upgrades and what changed between versions.
- [Troubleshooting](troubleshooting.md)

**Using Liquid**

- [Identity](identity.md): tokens from Auth0, Okta, Entra ID, Cognito, Clerk…; owners, tenants, signed-out visitors.
- [What the AI can see and use](agent-context.md): the page, your API traffic, your source code, what you expose.
- [Data connectors](data-connectors.md): Postgres, MySQL, SQLite or a plugin, with per-person rows and read-only defaults.
- [Server functions](server-functions.md): schedules, outside data and emails in a WebAssembly sandbox.
- [Owner tools](owner-tools.md): the dashboard, Apply for everyone, Promote to code, `liquid check`.
- [Governance](governance.md): approvals before everyone gets a change, who may ask where, budgets per group, gradual rollout, lifecycle hooks, instructions per group and page, agent tools, your own brand, the dashboard in your admin portal.
- [Safety model](security.md)

**Reference**

- [Configuration](configuration.md): `liquid.config.json` and environment variables.
- [CLI](cli.md)
- [Script tag and browser API](browser-api.md): every option, privacy markers, strict pages
- [The change runtime (`ctx`)](change-runtime.md)
- [HTTP API](api.md): every route, roles, paging, errors, event streams and webhook payloads ([OpenAPI](openapi.json)).
- [Error codes](errors.md): every code the server and CLI return, and what to do.

**Contributing**

- [Tests and demo apps](testing.md)
- [CONTRIBUTING.md](../CONTRIBUTING.md)
