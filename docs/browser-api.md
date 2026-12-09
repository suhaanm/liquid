# Script tag and browser API

```html
<script src="https://liquid.example.com/liquid.js" data-project="my-app" data-token="…" async></script>
```

The server is taken from the script's own address (its folder, so `/liquid/liquid.js` on your domain means the server
is `/liquid`); `data-server` overrides it. Before the script loads you can set `window.liquidSettings = { … }` with the
same options in camelCase, or pass them to `Liquid.init(options)` when bundling Liquid yourself.

## Who the person is

| Attribute | Option | Meaning |
|---|---|---|
| `data-token` | `token` | a signed token for the person (see [Identity](identity.md)) |
| `data-user-id`, `-user-name`, `-user-email`, `-user-tenant` | `user` | the person, with open identity |
| `data-identity="/api/me"` | `identity` | ask this same-origin URL who is signed in (and again after navigation) |
| | `getToken: async () => token` | a fresh token when the session must be renewed (e.g. `auth0.getTokenSilently`) |
| `data-credentials="include"` | `credentials` | send cookies with Liquid's requests (for a sign-in proxy in front of everything; needs `cors.credentials` on the server) |
| | `apiHeaders: async (url) => ({ Authorization: … })` | headers for changes' calls to your own API (`ctx.api`), for APIs that take a bearer token from your sign-in SDK (Auth0, MSAL, Firebase) rather than cookies |

## How it looks and behaves

| Attribute | Option | Meaning |
|---|---|---|
| `data-position` | `position` | `bottom-right` (default), `bottom-left`, `top-right`, `top-left` |
| `data-lock-position` | `lockPosition` | people can't drag the orb elsewhere |
| `data-theme` | `theme` | `dark` (default), `light`, `auto` |
| `data-accent="#4f46e5"` | `accent` | the accent colour (orb, buttons, highlights) |
| `data-shortcut` | `shortcut` | `alt+l` (default); `mod` means ⌘ on a Mac and Ctrl elsewhere |
| `data-orb="false"` | `orb` | no floating button; the shortcut and `Liquid.open()` still work (open it from your own menu) |
| `data-widget="false"` | `widget` | no UI at all: changes still apply |
| `data-z-index` | `zIndex` | if something of yours must sit above the widget |
| `data-labels='{"Keep":"Behalten"}'` | `labels` | rename or translate any of the widget's words, by their English text (every word it shows, tooltips and messages included; messages with values use `{names}`, e.g. `"Building it on {branch}"`) |
| `data-dir="rtl"` | `dir` | right-to-left; automatic on an RTL page that gives Liquid its own labels |
| `data-exclude="/checkout/**,/admin/billing"` | `exclude` | routes where Liquid stays out of the way entirely (no orb, no changes) |
| `data-fonts` | `fonts` | Liquid loads Geist from its server except where the page's Content-Security-Policy would block it; `true`/`false` overrides |
| `data-frames="true"` | `frames` | show the widget inside an iframe whose parent page also runs Liquid (off by default; no double orb) |

The widget stays usable over the app's own overlays: while a modal `<dialog>` or a fullscreen element is open it moves
inside it (and into the browser's top layer), it follows focus traps (Radix/shadcn, MUI, Headless UI, Bootstrap,
focus-trap, react-focus-lock) into their container, and its clicks, keys, focus and scrolling never reach the app. So
typing in Liquid never triggers the app's keyboard shortcuts, and clicking it never closes the dialog being changed;
Escape in Liquid closes Liquid only.

## Privacy and strict pages

| Attribute | Option | Meaning |
|---|---|---|
| `data-network="false"` | `network` | don't look at the app's API traffic at all |
| `data-repair-snapshots="false"` | `repairSnapshots` | don't send a page snapshot when a change breaks (automatic repair then needs the owner) |
| | `beforeSend(context)` | see, edit or redact every page context before it leaves the browser; return the context |
| `data-api-origins` | `apiOrigins` | other origins of your API that changes may call (`ctx.api`) and the agent may observe |
| `data-trusted-types="name"` | `trustedTypesPolicy` | the Trusted Types policy name Liquid creates (default `liquid`; add it to your `trusted-types` directive) |
| `nonce="…"` | `nonce` | under a nonce-based Content-Security-Policy, Liquid's styles carry the same nonce |

Elements marked `data-liquid-ignore` are left out of what the AI sees; `data-liquid-mask` keeps their structure but
replaces their text with dots. The markers apps already use for session-replay tools work too: `.fs-exclude`/`.fs-mask`
(FullStory), `.sentry-block`/`.sentry-mask`, `.rr-block`/`.rr-mask` (rrweb, PostHog), `data-hj-suppress` (Hotjar),
`data-private` and `.lr-hide` (LogRocket), `.ph-no-capture`. Field values are never sent; neither are request headers,
query values or personal details in API samples.

Liquid works on pages with a strict Content-Security-Policy (no `unsafe-eval`, no `unsafe-inline`, nonces,
`strict-dynamic`) and with Trusted Types enforced: changes load as modules from the Liquid server, HTML goes through the
`liquid` policy, and Liquid remembers what a page allows so it doesn't trip the policy on every visit. Allow the Liquid
server in `script-src`, `connect-src` and (for its font) `font-src`.

## JavaScript API

`Liquid.init(options)` · `Liquid.identify(user, token)` (and `identify(null)` on sign-out) ·
`Liquid.expose(name, definition)` → unexpose · `Liquid.open(prompt?)` · `Liquid.close()` · `Liquid.pause()` /
`resume()` · `Liquid.on(event, fn)` (`changes`, `session`, `route`, `toast`, `runs`, `offline`, `excluded`, `*`) ·
`Liquid.changes` · `Liquid.destroy()` (removes everything: widget, changes, streams, timers).

If the script tag and a bundled adapter both end up on a page, there is still one Liquid: the second hands every call to
the first. Adapters (`useliquid/react`, `/vue`, `/svelte`, `/next`) are safe to import in server-rendered code; they
start Liquid in the browser only.

## Networks

Live updates use server-sent events. A stream that goes quiet for 45 seconds is replaced; where a proxy holds streams
back altogether, Liquid switches to polling by itself. Hidden tabs let their stream go after a minute and catch up when
they come back (this also keeps pages eligible for the back/forward cache). Sessions renew themselves.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
