# Script tag and browser API

`Liquid.init(options)` · `Liquid.identify(user, token)` · `Liquid.expose(name, definition)` → unexpose ·
`Liquid.open(prompt?)` · `Liquid.close()` · `Liquid.pause()` / `resume()` · `Liquid.on(event, fn)` ·
`Liquid.changes`. Script tag attributes: `data-project`, `data-server`, `data-token`, `data-user-id`,
`data-user-name`, `data-user-email`, `data-position` (`bottom-right`…), `data-theme` (`dark` default, `light`, `auto`),
`data-shortcut` (`alt+l`), `data-widget="false"` (runtime only, no UI), `data-api-origins`, `data-fonts` (Liquid loads
Geist from its server except on pages with a strict Content-Security-Policy, where it uses the system font rather than
fill your console with violations; `true` or `false` overrides). Before the script loads you can set
`window.liquidSettings = { … }`.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
