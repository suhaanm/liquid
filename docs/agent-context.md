# What the AI can see and use

The agent works from four sources, all automatic except the last two which you opt into:

1. **The page**: a compact, privacy-aware snapshot (structure, text, layout boxes, shadow roots; input values
   and secrets are never sent), the frameworks in use, and your design tokens and exemplar elements so new UI
   matches your look (it reuses your classes, including Vue/Angular/Svelte scoped-style attributes).
2. **Your API traffic**: the endpoints the page called, with response shapes and short redacted samples, so
   changes can call your real API (`ctx.api.get('/api/orders')`, same origin, the person's own session). Relative
   URLs (in requests and in the snapshot's links) are resolved as the browser does, against the page's `<base href>`.
3. **Your source code** (`source.root`): read-only file listing, reading and search, for requests from owners
   (`source.agentAccess`: `owners` by default, `everyone`, or `none`): the people using your app can't have the agent
   read your code to them. Secret files (`.env*`, keys and keystores, cloud and CI credentials, `.git`, `.ssh`,
   framework secret configs such as `database.yml`, `appsettings.*.json`, `wp-config.php`, Terraform state, databases)
   are never readable, what it reads passes through redaction (API keys and tokens at least), and a search pattern that
   would take too long is stopped without slowing the server. Large monorepos are fine: files are listed from git (honouring
   `.gitignore`) up to 200,000 of them, search uses ripgrep when it is installed (it is in the Docker image), and
   neither ever blocks the server. This is what lets it understand routes, data models and
   business logic, and it powers Promote to code. On a server without the code checked out, let Liquid keep its own
   copy:

   ```json
   "source": { "repository": "https://github.com/acme/app.git", "token": "env:GITHUB_TOKEN", "branch": "main", "path": "apps/web" }
   ```

   It clones it (shallow) at start and refreshes it every 10 minutes; the token is sent as a header on each git command
   and never stored in the clone. A read-only token is enough for the agent; Promote's pull requests need write access.
4. **What you expose**: hand live state and actions to changes.

   ```js
   // works before liquid.js has loaded (an async tag), after, and when it never loads (an ad blocker): never throws
   window.liquidQueue = window.liquidQueue || [];
   window.liquidQueue.push(['expose', 'cart', { description: 'Items in the cart', get: () => store.cart, call: ({ sku }) => store.add(sku) }]);
   // React: useLiquidExpose('cart', { description, get: () => cart, call: addItem })
   ```

   and, for server functions, **server capabilities**: endpoints on your backend that Liquid calls with a signed
   request (`X-Liquid-User`, `X-Liquid-Timestamp`, `X-Liquid-Signature`; verify with `liquidCapability()` /
   `verify_request()`):

   ```json
   "capabilities": [{ "name": "holdings", "url": "http://localhost:3000/internal/holdings", "method": "GET", "description": "The person's portfolio holdings" }]
   ```




## What you tell it

```json
"context": {
  "instructions": "Use our <Badge> and <DataTable> components' classes. Money is in pence. Never touch the checkout.",
  "files": ["docs/design-system.md", "docs/glossary.md"]
}
```

`instructions` (text, or `"file:docs/liquid.md"`) and `files` (read from `source.root`) go into every request, so the AI
follows your conventions and knows your domain. Up to 30 KB.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
