# Script tag and browser API

```html
<script src="https://liquid.example.com/liquid.js" data-project="my-app" data-token="…" async></script>
```

The server is taken from the script's own address (its folder, so `/liquid/liquid.js` on your domain means the server
is `/liquid`); `data-server` overrides it. Before the script loads you can set `window.liquidSettings = { … }` with the
same options in camelCase (every one of them, `auto` and `disabled` included; where both give an option,
`liquidSettings` wins over the tag, and `Liquid.init(options)` over both), or pass them to `Liquid.init(options)` when
bundling Liquid yourself.

- `data-project` (`project`): the project; without it the project is the page's host (`app.example.com`, or
  `localhost:5173`), which is fine for one app on one server.
- `data-auto="false"` (`auto`): don't start from the script tag; call `Liquid.init(options)` yourself (once the person
  is known, or after consent: see [Consent](#consent)). Nothing is stored or requested until then; calls made before
  then wait.
- `data-disabled` (`disabled`): Liquid stays off on this page entirely; see [Tests, Lighthouse and
  crawlers](#tests-lighthouse-screenshots-and-crawlers).
- `data-debug` (`debug`): put the running core on `Liquid.core`, for tests and the console only; see
  [Debugging](#debugging).
- `data-owner-api="trusted"` (`ownerApi`): owner powers asked for by your page's code go ahead without the owner
  confirming them; see [Owner powers from your code](#owner-powers-from-your-code).

Script re-inserters (Cloudflare Rocket Loader, some tag managers and consent tools) that run a bare copy of the tag
without its `data-*` attributes are handled: the settings are read from the page's own tag with the same `src`.

## Calling Liquid from your code

The tag is usually `async`, and an ad blocker, a privacy extension or a consent manager may hold it back or never let
it load, so `window.Liquid` may not exist yet (or ever) when your code runs. Call it through `window.liquidQueue`,
which works before Liquid loads, after, and when it never does (nothing happens then, and nothing throws):

```html
<script>
  window.liquidQueue = window.liquidQueue || [];
  window.liquidQueue.push(['expose', 'cart', { description: 'Items in the cart', get: () => store.cart, call: ({ sku }) => store.add(sku) }]);
  window.liquidQueue.push(['identify', { id: currentUser.id, name: currentUser.name }]);
</script>
<script src="https://liquid.example.com/liquid.js" data-project="my-app" async></script>
```

Each item is `[method, ...args]` for any `Liquid.*` method, or a function that is given `Liquid` once it has started
(`window.liquidQueue.push((Liquid) => Liquid.on('kept', track))`). Items run in order: `expose` and `identify` at once
(an `identify` before Liquid starts is who it starts with, in one session), the rest once Liquid has started. Once
Liquid is on the page, `window.liquidQueue.push(…)` runs straight away, so the same line works anywhere in your code. A
malformed item or an unknown method warns once in the console. Code that runs only after Liquid has loaded (an
`onload` handler, a bundled adapter) can call `Liquid.*` directly; elsewhere guard it (`window.Liquid &&
window.Liquid.open()`) or use the queue.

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
| `data-theme` | `theme` | `dark` (default), `light`, `auto` (follows the app's own dark mode switch: `html.dark`, `data-theme`, `data-bs-theme`, `color-scheme`; else the system setting) |
| `data-accent="#4f46e5"` | `accent` | the accent colour (orb, buttons, highlights) |
| `data-shortcut` | `shortcut` | `alt+l` (default); `mod` means ⌘ on a Mac and Ctrl elsewhere |
| `data-orb="false"` | `orb` | no floating button; the shortcut and `Liquid.open()` still work (open it from your own menu) |
| `data-widget="false"` | `widget` | no UI at all: changes still apply, and your own UI can drive requests with `Liquid.ask()` ([Headless](#headless)) |
| `data-container="#liquid-slot"` | `container` | render the panel inside that element (a selector, or the element) instead of floating over the page |
| `data-z-index` | `zIndex` | if something of yours must sit above the widget |
| `data-labels='{"Keep":"Behalten"}'` | `labels` | rename or translate any of the widget's words, by their English text (every word it shows, tooltips and messages included; messages with values use `{names}`, e.g. `"Building it on {branch}"`, and plural ones take their forms, e.g. `{"one": "{n} Prüfung bestanden", "other": "{n} Prüfungen bestanden"}`); see [Translating the widget](owner-tools.md#translating-the-widget) |
| `data-lang="de"` | `lang` | the language Liquid answers in (default: the page's `lang`) |
| `data-dir="rtl"` | `dir` | right-to-left; automatic on an RTL page that gives Liquid its own labels |
| `data-exclude="/checkout/**,/admin/billing"` | `exclude` | routes where Liquid stays out of the way entirely (no orb, no changes, and nothing noted about the app's API calls made there) |
| `data-fonts` | `fonts` | Liquid loads Geist from its server except where the page's Content-Security-Policy would block it; `true`/`false` overrides |
| `data-frames="true"` | `frames` | show the widget inside an iframe whose parent page also runs Liquid on the same server and project (off by default; no double orb) |
| `data-disabled` | `disabled` | Liquid stays off on this page entirely (no widget, session, stream, storage or observers); `liquid=disabled` in the page's address does the same ([Tests, Lighthouse and crawlers](#tests-lighthouse-screenshots-and-crawlers)) |
| `data-bots="run"` | `bots` | run Liquid for crawlers and prerender services too (off for them by default) |
| `data-reload-when-outdated="false"` | `reloadWhenOutdated` | when the server retires this copy of Liquid (`LIQUID_MIN_CLIENT_VERSION`), don't reload the page by itself; by default it reloads only while the tab is hidden, nothing is running and nothing is typed, at most once per 10 minutes, and `Liquid.on('outdated')` fires either way |

Colours, fonts, corner radius, size and stacking also follow CSS custom properties from your page (`--liquid-accent`,
`--liquid-font`, …) and its pieces can be styled with `::part()`: see [Theming the widget](owner-tools.md#theming-the-widget).
What the widget adds to your page (one `<liquid-widget>` element, and the classes that keep replay tools out) is in
[What the widget adds to your page](owner-tools.md#what-the-widget-adds-to-your-page).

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
| `data-trusted-types="name"` | `trustedTypesPolicy` | the Trusted Types policy name Liquid creates (default `liquid`; add it to your `trusted-types` directive); naming it also tells Liquid the page enforces Trusted Types, so it doesn't probe |
| `data-csp="strict"` | `csp` | the page's Content-Security-Policy forbids `eval`: Liquid goes straight to loading changes as modules, without probing (each probe is a violation report) |
| `data-recordable` | `recordable` | let session-replay and analytics tools record the widget (masked for them by default: see [Error trackers and session replay](#error-trackers-and-session-replay)) |
| `nonce="…"` | `nonce` | under a nonce-based Content-Security-Policy, Liquid's styles carry the same nonce |
| `data-csrf="false"` | `csrf` | changes' writes to your own API (`ctx.api.post` etc.) carry the CSRF token your framework expects: Rails, Laravel and Phoenix (`<meta name="csrf-token">`), Spring (`_csrf` meta tags), Django (`csrftoken` cookie), Laravel/Angular (`XSRF-TOKEN` cookie), ASP.NET (`__RequestVerificationToken`). On by default for same-origin writes |
| | `sharedStream: false` | one live-update connection per tab instead of one per browser (the tabs share one by default: browsers allow six connections per site over HTTP/1.1) |

Elements marked `data-liquid-ignore` are left out of what the AI sees; `data-liquid-mask` keeps their structure but
replaces their text with dots. The markers apps already use for session-replay tools work too: `.fs-exclude`/`.fs-mask`
(FullStory), `.sentry-block`/`.sentry-mask`, `.rr-block`/`.rr-mask` (rrweb, PostHog), `data-hj-suppress` (Hotjar),
`data-private` and `.lr-hide` (LogRocket), `.ph-no-capture`. Field values are never sent; neither are request headers,
query values or personal details in API samples.

Liquid works on pages with a strict Content-Security-Policy (no `unsafe-eval`, no `unsafe-inline`, nonces,
`strict-dynamic`) and with Trusted Types enforced: changes load as modules from the Liquid server, the widget's panel
loads (on first open) from where `liquid.js` came from, HTML and the panel's address go through the `liquid` policy, and
Liquid remembers what a page allows so it doesn't trip the policy on every visit.

### Strict CSP and Trusted Types, step by step

1. Allow the Liquid server in `script-src`, `connect-src` and (for its font) `font-src`; with nonces, put the page's
   nonce on Liquid's tag (`nonce="…"`): its styles carry it too, and so does the script element that loads the widget's
   panel (`liquid.panel.js`, from the same place as `liquid.js`) the first time it opens. With `'strict-dynamic'` that
   element is allowed because `liquid.js` made it.
2. Say the page is strict: `data-csp="strict"`. Liquid then never tries `eval` (no violation report on a fresh
   profile, nothing for your CSP reporting endpoint).
3. With `require-trusted-types-for 'script'`, add Liquid's policy to the `trusted-types` directive: `trusted-types
   liquid` (or your own name with `data-trusted-types="my-policy"`, which also skips the Trusted Types probe). The
   policy is created once per page, also when Liquid is destroyed and started again. Besides HTML it makes one kind of
   script URL: the panel's own address, which `liquid.js` asks for (anything else page code asks of it is refused).
   Without it the orb still shows, but the panel can't load (opening says Liquid couldn't open, and the console says
   why). A change that needs the policy on a page whose directive doesn't allow it is reported to the owners as a
   setup problem, not as a broken change, and never starts a paid repair.

```html
<script src="https://liquid.example.com/liquid.js" data-project="my-app" data-csp="strict" data-trusted-types="liquid" nonce="r4nd0m" async></script>
```

### Subresource Integrity

An `integrity` hash pins one exact `liquid.js`. It works when the tag's version matches the server's: ask the server for
the current one (`GET https://liquid.example.com/liquid.js.json` answers `{ version, integrity, url }`), use that `url`
on the Liquid server (it is a path: `https://liquid.example.com` + `/liquid.js?v=<version>`) with its `integrity`, and upgrade the tag together with the server.
`liquid.js` carries the hash of the widget's panel (`liquid.panel.js`, loaded on first open) and checks it, so the
one hash in your tag covers both. A tag still pinned to an older version is served
without long caching and fails the check after an upgrade, so pin only if you deploy both together; otherwise bundle
`useliquid/client` with your app (your own build then carries the hash).

## JavaScript API

`Liquid.init(options)` · `Liquid.identify(user, token)` (and `identify(null)` on sign-out) ·
`Liquid.expose(name, definition)` → unexpose · `Liquid.open(prompt?)` (warns once, and does nothing, when there is no
widget; the first time, the panel's code loads first, and the orb shows it is busy meanwhile: `Liquid.on('open')` fires
once it has opened) · `Liquid.close()` (also cancels an open still waiting for the panel: it then never opens) · `Liquid.pause()` / `resume()` ·
`Liquid.configure({ theme, accent, labels, lang, dir, orb, position, shortcut, container })` (your app's own theme,
language or layout switch; the widget re-renders; other keys warn) · `Liquid.ask(prompt, options)` → run ·
`Liquid.setEnabled(changeId, on)` · `Liquid.remove(changeId)` · `Liquid.restore(changeId, version)` ·
`Liquid.useVersion(changeId, version)` (the same as `restore`) · `Liquid.rename(changeId, title)` ·
`Liquid.versions(changeId)` → versions, newest first · `Liquid.suggest(changeId, note?)` (for everyone: the owners are
told) · `Liquid.sendRequest(text, { runId? })` (a request for the app's developers) · `Liquid.notifications()` → the
person's notifications · `Liquid.markRead(id | ids)` · `Liquid.makeGlobal(changeId, { tenant?, audience? })` (owners:
a kept change for everyone; `{ pending: true, approvalsNeeded }` when it needs approval) · `Liquid.approvals()` →
what waits for approval, with its code (owners) · `Liquid.approve(changeId, { approvalId })` ·
`Liquid.reject(changeId, { approvalId, reason? })` ·
`Liquid.on(event, fn)` → unsubscribe · `Liquid.changes` · `Liquid.session` (the server's session answer: who the person
is, `owner`, `features`, `brand`; never the session token) · `Liquid.adminPause` · `Liquid.disabled` (true when Liquid
is off on this page) ·
`Liquid.destroy({ forget? })` (removes everything: widget, changes, streams, timers, requests in flight even mid-start,
and its hooks on `fetch`, `XMLHttpRequest`, `history` and `attachShadow`, which get the page's own functions back
where nothing else wrapped them since; `forget: true` also clears what Liquid keeps in this browser).
Calls made before Liquid has started are queued (`ask`, `setEnabled`, `remove`, `restore` and the calls above that
read or write the person's changes need it started and are refused before then: with the script tag it starts at
once; through [`window.liquidQueue`](#calling-liquid-from-your-code) they wait). When Liquid is off on the page, every
call is a harmless no-op that resolves to an empty value. TypeScript types ship with the package.

### Owner powers from your code

An owner's session can put code live for everyone, so the calls that do (`Liquid.makeGlobal`, `Liquid.approve`,
`Liquid.reject`, `Liquid.restore` / `useVersion` and `Liquid.remove` of a change for everyone, and `run.keep()` of a new
version of a change for everyone) never go ahead on page code's word alone: anything running in the page could make
them (an injected script, a change being previewed). Liquid shows the owner what will happen (the change, its pages, its
code and what it reaches) in the widget, and goes ahead only when the owner clicks Confirm there. A custom approvals
screen works the same way:

```js
const waiting = await Liquid.approvals();               // [{ changeId, title, approvalId, version, code, … }]
await Liquid.approve(waiting[0].changeId, { approvalId: waiting[0].approvalId });  // the owner confirms in the widget
```

Without a widget on the page (`data-widget="false"`) these calls fail with `code: 'needs-confirmation'`; when the owner
cancels, with `code: 'declined'`. What the server refuses keeps its own `code` (and `status`, `data`): for instance
`publish-from-dashboard` (with `data.url`, the change in the dashboard) where the project publishes only from there. `data-owner-api="trusted"` (`ownerApi: 'trusted'`) lets them through without asking:
only for apps where every script on the page is your own (no user-written content shown, a strict Content-Security-
Policy), and it is read once, when Liquid first starts on the page. People who aren't owners get the server's answer
(403) as before. For sites with user-written content, the strong control is publishing only from the dashboard
(`policy.everyone.publishFrom: "dashboard"`, see [security](security.md)).

The runs your code is handed (`Liquid.ask`, `Liquid.on('runs')`) are the same runs the widget follows, with this one
difference in `keep()`; the session token itself is never on any object your code (or anything else in the page) can
reach, and an owner's session is not kept in sessionStorage (each page load signs them in).

### Debugging

`Liquid.core` (a view of the running core: its state, the change runtime, the page context) exists only with debugging
on: `liquidSettings.debug = true` or `data-debug` in your own page, or `?liquid=debug` in the address, which opens it
only for people who are not owners (a link anyone can send must not hand a page's scripts an owner's session). It is
read once, when Liquid first starts on the page (a later `Liquid.init({ debug })` can't turn it on), and its shape may
change between versions. It is a plain object, never the core itself: owner powers through it (`makeGlobal`,
`promote`, `restore`, `remove`, `setEnabled`, and writes through `core.api` to owner routes) ask the owner to confirm
in the widget like `Liquid.*` does (tests that drive them without a widget start the page with `ownerApi: 'trusted'`),
its runs are the same views `Liquid.ask` returns, and the session token is in none of it. Apps use `Liquid.session`,
`Liquid.adminPause` and the methods above.

What Liquid hands your code is a copy: `Liquid.changes`, `Liquid.session`, the data of `Liquid.on(…)` events, and a
run's `proposal`, `meta`, `events`, `outcome` and `done` (those frozen). Changing them changes nothing in Liquid.

## Headless

With `data-widget="false"` (or alongside the widget) your own UI can do everything the widget does. The analytics
events `request`, `kept` and `undone` fire either way.

```js
async function askLiquid(text, pickedRow) {               // e.g. your own field's submit handler
  if (!window.Liquid) return show('Liquid is not available'); // not loaded (yet, or blocked): see window.liquidQueue
  const run = window.Liquid.ask(text, { element: pickedRow });
  run.on('step', (s) => showProgress(s.label));          // 'started', 'status', 'step', 'proposal', 'verified',
  run.on('question', (q) => askPerson(q.question, q.options).then((a) => run.reply(a)));  // 'question', 'done', …
  const outcome = await run.done;                        // never rejects
  if (outcome.status === 'proposal') {                   // the change is already live on the page, as a preview
    if (await personLikesIt(outcome.change, outcome.report)) await run.keep(); else await run.undo();
  } else if (outcome.status === 'answered') show(outcome.text);
  else if (outcome.status === 'cannot') show(outcome.reason);       // needs the app's developer
  else if (outcome.status === 'error') show(outcome.message);       // outcome.code: 'policy-ask', 'disabled', …
}
```

- `Liquid.ask(prompt, { changeId?, element? })` returns the run at once (`run.id` is set when the server takes the
  request): `changeId` refines an existing change, `element` is what the person points at. `run.on(event, fn)` calls
  `fn(data, type)` (past events are replayed; `'*'` for all) and returns an unsubscribe function. `run.keep()`,
  `run.undo()`, `run.reply(text)`, `run.cancel()`. `run.done` settles with `{ status }`: `proposal` (with `change`,
  `report`, `summary`), `answered` (`text`), `cannot` (`reason`, `request`), `error` (`message`, `code`), `cancelled`,
  or `kept` / `undone` if that came first (`cancelled` too when `Liquid.identify()` or `Liquid.destroy()` ends it). A
  request that can't start (offline, a request already running, not allowed for this person by `policy.ask`) ends with
  an `error` event. `done` (with `summary`) is a request that finished without a proposal or an answer. Keeping a new
  version of a change for everyone that needs approval answers `{ pending: true }`, and the page keeps running what
  everyone runs until it is approved. `attachments` (an array, sent as `context.attachments`) is reserved: the agent
  doesn't read it yet.
- A request survives an unreliable network. Each one carries a request id (`run.requestId`): if the answer to sending
  it is lost (a phone changing networks, a proxy reset), Liquid sends it again with the same id and the server answers
  with the run it already started, never a second one. If the person already has a request going (in another tab, or
  from before a reload), the new one follows it instead of failing. Test results and Undo are sent again until they get
  through (an Undo made offline goes out when the connection is back, or on the next page, unless the change was kept
  meanwhile). Only the tab that started a request follows it, and only while the agent works; when that tab closes or
  leaves the page mid-request, the next page or another tab of the person's in view takes it over at once.
- `Liquid.changes` lists the person's changes (and those for everyone); `Liquid.setEnabled(id, on)` switches one on or
  off for them (a change for everyone is hidden or shown just for them), `Liquid.remove(id)` deletes one,
  `Liquid.restore(id, version)` goes back to an earlier version; `Liquid.on('changes', fn)` follows the list.
- `Liquid.session` is the server's session answer: `features.ask === false` means this person may not ask
  here (hide your own ask field), `features.approvals` how many other owners must approve a change for everyone, and
  `brand` the project's `{ name, icon }`.
- A custom UI can do the rest of what the widget does: `Liquid.rename`, `Liquid.versions` and `Liquid.useVersion` for
  a change's history, `Liquid.suggest` (a person proposing their change for everyone), `Liquid.sendRequest` (what the
  agent could not do, for the developers), `Liquid.notifications()` and `Liquid.markRead(ids)`, and for owners
  `Liquid.makeGlobal`, `Liquid.approvals`, `Liquid.approve` and `Liquid.reject` (confirmed in the widget: see
  [Owner powers from your code](#owner-powers-from-your-code)).

### Framework hooks

The adapters follow Liquid's state for you (each is safe in server rendering: empty values there):

```jsx
import { useLiquidChanges, useLiquidSession, useLiquidRun } from 'useliquid/react';

function MyLiquidPanel() {
  const changes = useLiquidChanges();            // re-renders as the list changes
  const session = useLiquidSession();            // the session answer, or null
  const { ask, status, proposal, question, keep, undo, reply } = useLiquidRun();
  if (session && session.features && session.features.ask === false) return null;
  return question ? <Choices q={question} onPick={reply} />
    : proposal && status === 'ready' ? <><button onClick={keep}>Keep</button><button onClick={undo}>Undo</button></>
    : <AskField busy={status === 'running'} onAsk={(text) => ask(text)} count={changes.length} />;
}
```

- `useliquid/react`: `useLiquidChanges()`, `useLiquidSession()`, `useLiquidRun(run?)` → `{ run, status, proposal,
  question, outcome, working, ask, keep, undo, reply, cancel, reset }` (`status` is `'idle'` before a request, then
  the run's: `'running'`, `'waiting'` while a question is open, `'ready'`, `'kept'`, `'discarded'`, …).
- `useliquid/vue`: composables with the same names, returning refs (`changes.value`, `status.value`).
- `useliquid/svelte`: stores `liquidChanges` and `liquidSession` (`$liquidChanges`), and `liquidRun()`, a store
  (`$req.status`) with `ask`, `keep`, `undo`, `reply`, `cancel`, `reset`.

## Pages Liquid shares with other things

- **One project per page.** A second Liquid script tag for another project or server is ignored with a console
  warning (micro-frontends and portals should share one project); a second tag for the same project only takes over
  who the person is when the first one is gone, after a page swap, or when it names a person where there was none.
  It never signs anyone out. `Liquid.init({ user })` while Liquid runs identifies that person.
- **Iframes.** Inside a frame whose parent runs Liquid for the same server and project, the widget stays hidden (no
  double orb) unless `data-frames="true"`; a parent running another project doesn't hide it. Sandboxed frames (origin
  `null`) work once `null` is in `LIQUID_ORIGINS`, each with its own live connection.
- **Hybrid apps.** The app's web view has its own origin: list it in `origins` (or `LIQUID_ORIGINS`) like any other.
  Navigation, `ctx.api` and the agent's view of links compare the scheme and host, so custom schemes work.

  | Platform | Origin to list |
  |---|---|
  | Capacitor on iOS | `capacitor://localhost` |
  | Capacitor on Android | `https://localhost` (`http://localhost` with `androidScheme: "http"`) |
  | Cordova on iOS (cordova-ios 6+) | `app://localhost` (or the `scheme`/`hostname` you set; Ionic's web view: `ionic://localhost`) |
  | Cordova on Android (cordova-android 10+) | `https://localhost` |
  | Tauri on macOS and Linux | `tauri://localhost` |
  | Tauri on Windows and Android | `http://tauri.localhost` (`https://tauri.localhost` with `useHttpsScheme`) |
  | Electron | `null` for pages loaded from `file://`; your scheme and host for a custom protocol (`app://…`); the dev server's origin in development |

  `http://localhost:*` also matches `http://localhost` without a port.
- **Tabs.** The open tabs of one browser share one live connection: the visible tab holds it, and a hidden one (or
  one in the back/forward cache) hands it over, so every visible tab keeps getting updates.
- **Prerendered pages** (speculation rules) start Liquid only when they are shown.
- **Saved copies of a page** (a crawler's or prerender service's render, HTML cached by a CDN or a service worker):
  whatever Liquid had added to the copy (its nodes and styles, an empty widget host, elements it hid) is taken away
  when Liquid starts, before it applies anything, so a change that is off now never shows and nothing shows twice.
- **Storage.** Liquid keeps a few small entries in localStorage. When the app has filled it, Liquid first removes its
  own stale entries, then keeps the device id in a first-party `liquid_device` cookie and sessionStorage instead; where
  localStorage is missing or refused (an Android web view with DOM storage off) the cookie keeps it. The cookie is
  only written for signed-out visitors. Safari (with
  Intelligent Tracking Prevention) deletes storage written by scripts after 7 days without a visit: a signed-out
  visitor who comes back later is a new guest (signed-in people keep everything: it lives on the server).
- **An older copy of Liquid on the page** (a pinned script tag next to a newer adapter): calls it doesn't support warn
  once and do nothing, instead of throwing.
- **Another library called `Liquid`** (a global `window.Liquid` that isn't this one): Liquid still starts, leaves the
  name to it and says so in the console; reach it through `window.liquidQueue` (functions in the queue are given it)
  or `import { Liquid } from 'useliquid/client'`.
- **`<base href>`** (Angular, apps under a sub-path): the URLs Liquid tells the agent about (the app's requests, its
  links) and relative URLs in `ctx.api` and `ctx.navigate` resolve against the page's base, as the browser does.

## Front-ends Liquid is built for

- **Server-rendered apps that swap the page** (Turbo/Hotwire, htmx, Livewire, pjax, Phoenix LiveView): changes come
  back after each navigation, DOM morphing (Turbo 8, LiveView, Livewire, idiomorph) that resets Liquid's hides, classes
  or added elements is noticed and undone, the copies of each page these libraries keep for Back (Turbo's page cache,
  htmx's history cache in localStorage, Livewire's and pjax's) never hold a change (Liquid takes them off just before
  the copy is made, on `turbo:before-cache`, `htmx:beforeHistorySave`, `livewire:navigating`, `pjax:beforeReplace`,
  and puts them back when the next page is in), and a page swap that signs someone else in (a new `data-token` or
  `data-user-id` on the new page's tag) switches Liquid to them.
- **Angular**: Liquid runs outside the app's zone, so its timers never keep change detection busy or the app unstable.
- **Web components and shadow DOM**: `>>>` selectors reach into open (and later-created closed) shadow roots, in
  `watch`, `on` and checks alike.
- **Legacy pages** with Prototype.js 1.7 (Magento 1 / OpenMage, old Rails and Scriptaculous) or MooTools 1.4 (Joomla 3):
  their replacements for `Array.from` and their `toJSON` and other additions to built-in prototypes don't reach Liquid
  (tested on faithful copies of both: previews, Undo, changes coming back after the page re-renders, the widget's flow).
- **Monitoring tools** that wrap `fetch` and add tracing headers (Datadog RUM, Sentry, New Relic, OpenTelemetry).
- **Storage blocked** (Safari's "block all cookies", sandboxed frames): signed-out visitors still each get their own
  identity, never a shared one.
- **Keyboards**: Option/Alt + L that types a character on the person's layout (`@` on German Macs, `ł` on Polish ones)
  reaches the field; the shortcut is configurable (`data-shortcut`).
- **Phones**: the widget stays above the on-screen keyboard and the home indicator, and its field never makes iOS zoom.
- **Very large, busy pages**: watchers only look at what changed since the last frame, all of them share one short
  main-thread slice per task (the rest continues in the next task), the page context sent with a request is built in
  several short tasks, and the widget is built when the browser is idle, after changes apply.
- **Long-running single-page apps**: what a change does to an element is cleaned up when the element goes, so memory
  stays flat however often the app re-renders; changes are health-checked again after client-side navigations.
- **Apps that manage their own styles or document**: assigning `document.adoptedStyleSheets` keeps the changes' CSS,
  and replacing the whole `<html>` element keeps the changes running.
- **Pages in any language**: `ctx.parseNumber` and `ctx.format` follow the page's `lang` (`"1.234,56 €"`,
  `"Rp 1.500.000"`, Arabic-Indic digits). See [the change runtime](change-runtime.md).

If the script tag and a bundled adapter both end up on a page, there is still one Liquid: the second hands every call to
the first. Adapters (`useliquid/react`, `/vue`, `/svelte`, `/next`) are safe to import in server-rendered code; they
start Liquid in the browser only.

## Tests, Lighthouse, screenshots and crawlers

Liquid keeps a live connection open, adds a button, and applies people's changes, none of which your end-to-end tests,
performance audits or visual snapshots expect. Turn it off for them:

- **In the address**: `?liquid=disabled` (or `#liquid=disabled`) on the page's URL. Nothing of Liquid starts: no
  widget, no session, no live connection (Playwright's `waitUntil: 'networkidle'` settles), no storage, no hooks on
  `fetch` or `history`. Handy for Lighthouse and screenshot services.
- **In the page**: `data-disabled` on the tag, or `window.liquidSettings = { disabled: true }` set by your test setup
  (Playwright: `await context.addInitScript(() => { window.liquidSettings = { disabled: true }; })`).
- **Not loading it at all**: `await page.route('**/liquid.js*', (route) => route.abort())`, Cypress
  `cy.intercept('**/liquid.js*', { forceNetworkError: true })` (the `*` also catches a pinned `liquid.js?v=…`).
  Your app keeps working when its calls go through [`window.liquidQueue`](#calling-liquid-from-your-code).

While off, `Liquid.disabled` is true and every `Liquid.*` call is a harmless no-op (`Liquid.ask()` ends at once with
`{ status: 'error', code: 'disabled' }`). Tests of your Liquid integration itself leave it on: plain headless Chrome
(Playwright, Puppeteer, `liquid check`) is never treated as a crawler.

**Crawlers and prerender services** (Googlebot, Bingbot, DuckDuckBot, Baiduspider, YandexBot, Applebot, the link-preview
bots of Facebook, X, LinkedIn, Slack, Discord and Telegram, AI crawlers, Prerender.io, Rendertron, …) get no Liquid:
their copy of the page must not hold a person's changes or the widget. `data-bots="run"` (`bots: 'run'`) runs it for
them anyway.

## Consent

Where analytics-style storage needs consent first, start Liquid only once the person agrees:

```html
<script src="https://liquid.example.com/liquid.js" data-project="my-app" data-auto="false" async></script>
<script>
  window.liquidQueue = window.liquidQueue || [];
  onConsentGiven(() => window.liquidQueue.push(['init']));        // your consent manager's callback
  onConsentWithdrawn(() => window.liquidQueue.push(['destroy', { forget: true }]));
</script>
```

With `data-auto="false"` (or `liquidSettings.auto = false`) Liquid stores nothing, sets no cookie and makes no request
until `Liquid.init()`. A `destroy` queued before Liquid has started also keeps the tag from starting it (until
`init`), so withdrawing consent early is never undone by a late-loading script. `Liquid.destroy({ forget: true })` takes it off the page and clears everything it keeps in this
browser (localStorage and sessionStorage entries under `liquid:`, the `liquid_device` cookie); what a signed-in person
kept lives on the server and comes back when they consent again. Liquid's own font loads from the Liquid server the first
time the panel opens (`data-fonts="false"` keeps it to system fonts).

## Error trackers and session replay

- **Error trackers** (Sentry, Datadog, Bugsnag, Rollbar): errors thrown by a change's code are the change's: Liquid
  catches them (they show in the change's health and start a repair) and they don't reach `window.onerror`. To keep
  anything else of Liquid's out of your tracker, ignore its script: Sentry `denyUrls: [/\/liquid\.js/]`
  (Datadog `beforeSend`, Bugsnag `onError` likewise). Without `crossorigin` on the tag a browser reports errors from a
  cross-origin script only as "Script error."; with `crossorigin="anonymous"` (the server sends the CORS header) they
  come with a stack, which also lets the tracker filter them by file.
- **Session replay and product analytics** (FullStory, LogRocket, Hotjar, Microsoft Clarity, PostHog, rrweb, Sentry
  Replay): the widget is masked for them by default, so what a person types to Liquid and its answers are never
  recorded and its clicks are not autocaptured; `data-recordable` lets them record it. Which markers it carries:
  [What the widget adds to your page](owner-tools.md#what-the-widget-adds-to-your-page). Elements of your page marked
  for these tools are also kept out of what Liquid's agent sees (see [Privacy and strict pages](#privacy-and-strict-pages)).

## Emergency pause

An admin can pause Liquid for a project ([owner tools](owner-tools.md)): `everyone` turns off the changes for
everyone, `all` every change, personal ones too. Open pages take them off at once and forget their cached copy;
starting pages wait for the server's answer before applying what they cached (an answer seen in the last 10 minutes
counts), except when the server can't be reached at all: Liquid being down isn't Liquid being paused. Resuming brings
them back (each page asks again at a random moment within a few seconds; a tab that missed the notice learns it from
the next change list it fetches). `Liquid.adminPause` and
`Liquid.on('admin-pause')` say which pause is on; the widget tells owners.

## Networks

Live updates use server-sent events, one connection per browser shared by its tabs (the tab holding it hands over when
it closes or goes to the background). A stream that goes quiet for 45 seconds is replaced. Reconnecting waits a
random time up to a backoff that grows to 30 seconds (and a server shutting down tells browsers to come back within
its own window), so a restart never brings every browser back in the same second; the catch-up after a reconnect
also waits a random moment of up to 2 seconds. Only a stream that connects but stays silent (twice) counts as held
back by a proxy, never one that failed because the network dropped: then Liquid polls every 20 seconds (± 25 %),
remembers it for the page's other streams, and tries streaming again every 3 to 5 minutes. Hidden tabs let their
stream go after a minute and catch up when they come back (this also keeps pages eligible for the back/forward
cache). Sessions renew themselves, and a renewal that fails on the network is tried again later. An answer that
isn't from Liquid (a captive portal's or a proxy's HTML page) is never taken for one: the changes stay as they were,
and error pages are reported in one line. Data a change saves (`ctx.store`) while offline is sent when the connection
is back or on the next page; such a write that would replace a newer value saved meanwhile on another device is
dropped for the newer one (writes made online always go through). A change's saved data is read from the server only
when the change first uses it (changes that never call `ctx.store` cost no request), several in one request where the
server can. What Liquid notes about the app's own API calls
(endpoints, shapes, short samples for the agent) is never recorded on routes in `data-exclude`, not even for a response
that arrives after the page has left such a route; in samples, people's names, addresses, contact details, free-text
notes and card details appear only as their type (`"[string]"`). When Liquid can't be reached at all, the console says why it may be: the page's origin missing
from `origins` / `LIQUID_ORIGINS`, or a Content-Security-Policy without the Liquid server in `connect-src`. When a change
changes, the server pushes a short notice: a page that already has that version fetches nothing, the person's own
changes are fetched at once, and a change for everyone is fetched by each open browser at a random moment within a
window that grows with the number of browsers connected (3 seconds up to a minute), so thousands of them never ask at
once; several notices within the window make one request, which asks for the list as of the newest notice (so a
server whose cached list is older reads it again), and asks a server that stamps its lists only for what changed
since the list the page has (merged into it; the whole list when that can't be done). A notice marked `force` (a rollout window opening or closing,
hiding a change for one person) is always fetched.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
