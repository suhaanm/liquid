# The change runtime (ctx)

Changes are the body of `async function (ctx) { … }`. Everything registers its own cleanup, so turning a
change off removes every trace without a reload:

`ctx.watch(selector, el => cleanup?)` (every current and future match, once each; `{ track: 'text' }` to
re-run when text changes in place) · `ctx.css` · `ctx.create` · `ctx.like(exemplar)` · `ctx.inject` ·
`ctx.patch` · `ctx.hide` · `ctx.on` (delegated, shadow-aware) · `ctx.keys('g o' | 'mod+k')` ·
`ctx.table(sel).addColumn/onRows/toCSV` · `ctx.store` · `ctx.api` · `ctx.app` · `ctx.server.call` ·
`ctx.download` · `ctx.toast` · `ctx.navigate` · `ctx.format` · `ctx.parseNumber` · timers · `ctx.onRoute`.
Selectors can pierce shadow DOM with `>>>` (`"ops-app >>> table"`, `">>> table"`). The full reference is in
`src/server/agent/prompt.js`.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
