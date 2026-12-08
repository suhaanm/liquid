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
- Per-person daily budget (`ai.budgetPerUserPerDayUsd`), one active request per person, global concurrency limit.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
