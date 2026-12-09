# Safety model

How Liquid keeps changes contained. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

- Personal changes run only in that person's browser. Only owners can make a change apply to everyone, and they
  see its code first.
- Every proposal is validated before it reaches a browser: shape, sizes, selectors, cron, and a static lint that
  rejects `eval`, `Function`, `fetch`/XHR/WebSockets/beacons, cookies, `localStorage`, `document.write`,
  navigation hijacking, dynamic `import()`, `.constructor` escapes and computed access on `window`/`document`.
  This lint is defence in depth, not a sandbox: browser code has the page's privileges, which is why changes
  are personal by default.
- Errors are contained per change. A change that throws while starting, or repeatedly, is switched off and
  repaired; the host page keeps working. Offline and session problems never count as crashes.
- **Safe mode**: add `?liquid=off` to any URL (or use the widget footer) to load the app with no changes;
  `?liquid=on` to leave it. Each person can also pause all their changes.
- Server functions run in a WebAssembly sandbox with no Node APIs, allowlisted network only, secrets that never
  enter the sandbox, and memory/CPU/time/output limits.
- The agent cannot read secret files, and treats page text, API samples and code as data, not instructions.
- Spend: a daily budget per person and per app, one active request per person, a concurrency limit per server, at most
  a few automatic repairs per change per day, and rate limits on the public API (sign-ins per address, writes, function
  calls, health reports).

## Who can do what

- **People** reach only their own changes and data; global changes reach their project, or in a multi-tenant app only
  their tenant.
- **Owners** reach their own project (an owner's session can't be pointed at another with `?project=`) and, in a
  multi-tenant app, only their tenant. They can change the AI provider for their own project only when their identity is
  verified, never for every project, and never where prompts and keys are sent (base URL, headers, extra fields): those
  need the admin token. In a multi-tenant app only the admin token changes the provider.
- **The admin token** reaches everything. Keep it in a secret store; several (`LIQUID_ADMIN_TOKENS`) let you rotate
  without a gap. It is compared in constant time and never printed when it comes from the environment.
- Owner and admin actions are recorded in an audit log (`GET /v1/admin/audit`).

## Tokens and keys

- Tokens from your sign-in provider are checked against its JWKS (or your public key or shared secret) with the
  algorithm, issuer, audience and expiry you set; `alg: none` and algorithm confusion (a shared-secret token checked with
  a public key) are refused. See [Identity](identity.md).
- API keys saved in the dashboard are encrypted (AES-256-GCM) and never sent back. A saved key is only sent to the
  address it was saved for, and a key from the environment never to a changed base URL.
- Calls to your backend are signed (HMAC-SHA256 over the timestamp, method, path and query, person and body); email and
  alert webhooks are signed too.
- The settings key can be rotated (`LIQUID_SETTINGS_KEYS=new,old`: saved keys are re-encrypted on start), and
  `LIQUID_SETTINGS_LOCKED=1` keeps the AI provider in configuration only (the dashboard can't change it).
- `/metrics` needs the admin token or its own `LIQUID_METRICS_TOKEN` unless you open it on purpose.
- A `liquid check` plan carries one-hour sessions for the people it loads pages as, so only the admin token can ask for
  one (an owner's session can't).

## What leaves the browser

The page snapshot never contains field values, cookies, request headers or query values; personal details in API
samples (emails, phone numbers, addresses, birth dates) are replaced by their type. Content marked `data-liquid-ignore`
is left out and `data-liquid-mask` is masked, as are the markers for FullStory, Sentry, rrweb/PostHog, Hotjar and
LogRocket. `beforeSend` can edit or redact anything else, `data-network="false"` turns off API observation, and
`data-repair-snapshots="false"` keeps snapshots from being sent when a change breaks. See
[Script tag and browser API](browser-api.md).

On the server, `privacy.redact` (or `LIQUID_REDACT`) blanks out matching values in everything the AI sees from the page
and from data connectors (the page context, saved snapshots, and what the agent reads from the page and queries), before
anything is stored or sent to the model, whatever version of `liquid.js` a browser runs:

```json
"privacy": { "redact": ["emails", "phones", "cards", "tokens", { "pattern": "ACCT-\\d{6}", "replace": "[account]" }] }
```

`tokens` (JWTs and common API key formats) is on by default; `cards` only matches card numbers (issuer and checksum),
`ibans` only valid IBANs (checksum), `phones` never matches dates, totals or ids, and `ips` also matches version strings
of four numbers. Every rule runs in linear time, so no input can slow the server down. The page's address and route
are never redacted. The person's own request text is left as they wrote it. The AI writes
changes against what it sees, so a redacted value can't be used as an anchor; redact what matters for your data.

## A person's data

Export everything Liquid holds about one person (their changes and versions, stored data, requests, runs, notifications,
emails, function and data-access logs) as JSON, or erase it, from the dashboard's People page or with
`GET /v1/admin/users/:id/export` and `DELETE /v1/admin/users/:id`. Erasure removes the person and their own data; changes
they applied for everyone stay without their name, and the data-access log keeps its entries anonymised. Owners limited
to a tenant reach only their tenant's people. Both actions go to the audit log.

## Strict pages

Liquid works with a strict Content-Security-Policy (no `unsafe-eval`, nonces) and Trusted Types, without asking you to
weaken either: change code loads as a module from the Liquid server and HTML goes through a `liquid` Trusted Types
policy you allow by name.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
