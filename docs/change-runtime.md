# The change runtime (ctx)

Changes are the body of `async function (ctx) { … }`. Everything registers its own cleanup, so turning a
change off removes every trace without a reload:

`ctx.watch(selector, el => cleanup?)` (every current and future match, once each; `{ track: 'text' }` to
re-run when text changes in place) · `ctx.css` · `ctx.create` · `ctx.like(exemplar)` · `ctx.inject` ·
`ctx.patch` · `ctx.hide` · `ctx.on` (delegated, shadow-aware) · `ctx.keys('g o' | 'mod+k')` ·
`ctx.table(sel).addColumn/onRows/toCSV` · `ctx.store` · `ctx.api` · `ctx.app` · `ctx.server.call` ·
`ctx.download` · `ctx.toast` · `ctx.navigate` · `ctx.click` · `ctx.format` · `ctx.parseNumber` · timers · `ctx.onRoute`.
Selectors can pierce shadow DOM with `>>>` (`"ops-app >>> table"`, `">>> table"`). The full reference is in
`src/server/agent/prompt.js`.

## What a change may do

Change code runs in the page with the page's powers. Two layers keep what an agent could be talked into (instructions
planted in the page it reads) from doing harm; neither is a sandbox, and the hard controls are approvals, publishing
from the dashboard and the page's own Content-Security-Policy ([security](security.md)).

- **The server's lint**, before any browser gets the code (`src/server/validate.js`; the list is shared with the
  browser in `src/shared/safety.js`):
  - no `script`, `iframe`, `frame`, `frameset`, `object`, `embed`, `applet`, `portal`, `base`, `meta`, `link` or `form`
    elements (`ctx.create`, `ctx.like`, `document.createElement(NS)`, markup in strings, even when the name is built
    from parts or decoded from `atob`); `document.createElement` needs a written-out name;
  - no `on*` attributes, `srcdoc`, `action`, `formaction`, `ping`, `javascript:`/`vbscript:` addresses or `data:` links;
    attribute names are written out (`setAttribute(name, …)`, `toggleAttribute(name)`, `attrs: { [name]: … }`, spread
    or variable `attrs` and computed names in markup are refused);
  - addresses are read the way browsers read them (WHATWG URL: punycode, short and octal IPv4, backslashes, tabs and
    newlines dropped), with the constant parts of concatenations, template literals, `[...].join()`, `atob`,
    `String.fromCharCode` and `const` names: loading anything (images, styles, `url()`, `image-set()`, `@import`,
    `@font-face` sources, `href` on anything but a link) is limited to the page's own host and port (or either default
    port: the same app over http and https) and `runtime.allowHosts` (`cdn.example.net` means ports 80 and 443,
    `cdn.example.net:8443` that port, `localhost:*` any); an address whose host is decided at run time is refused;
  - `href` is a link (any site) only on `<a>` and `<area>`: `ctx.create('a', { attrs: { href } })`, an `a` the code
    created or picked by a selector ending in `a` (`ctx.watch('nav a', …)`), `<a href>` in markup;
  - no `.click()` and no synthetic click events (they follow links and send forms without the person): `ctx.click(el)`
    presses one of the app's own buttons; no `location` assignments (`ctx.navigate(path)` goes to pages of the app);
  - names resolve through scopes (a parameter called `Function` somewhere never hides the real one elsewhere), and
    declaring a local named `Function`, `eval`, `window`, `document`, `location`, `Liquid` and the like is refused;
    built-in prototypes (`Object.prototype`, `HTMLElement.prototype`, `Object.getPrototypeOf(x)`) are read, never
    changed or handed around; timers get functions; the checks stay fast at the size limits (a too-deep expression is
    refused, never a stalled server);
  - Liquid itself is off limits: `Liquid`, `liquidSettings`, `liquidQueue`, `__liquid…`, its widget, `data-token`, its
    API paths (`/v1/admin/…`, `…/v1/changes/…`) and its own server's address; no `import()`, `import.meta`, computed
    keys on `window`, `document`, `navigator`, `location` (or `ownerDocument`), or methods picked at run time
    (`obj[name]()`).
- **The runtime in the browser** refuses the same elements, attributes and address schemes when `ctx.create`,
  `ctx.like` or `ctx.patch` are asked for them with names only known at run time: the change is switched off at once
  with the reason (`Refused: …`), even if its code catches the error. Markup a change inserts (`ctx.inject`,
  `ctx.patch(el, { html })`, `html:` of `ctx.create`/`ctx.like`) is parsed in a document of its own where nothing runs
  or loads, cleaned of refused elements and attributes (a `<form>` keeps its contents), and only then moved into the
  page; so are nodes it hands over (children, `ctx.inject` of a node, a column's cells). Inserted markup also loses
  every `<style>`, and anything inserted loses `url()`/`image-set()`/`@import` in style attributes and `srcset`
  candidates that point at another site (an `<img src>` from another host stays; a `<style>` the change makes with
  `ctx.create` stays unless it loads from another site). Data the app shows may carry markup, so cleaning never
  switches a change off: health and previews note it as `environment: [{ kind: 'sanitized' }]`. What a change hands
  over (a tag, attributes, a patch) is read once and the same reading is checked and used.
- **Links leave the app only on a real click**: a scripted click (`el.click()`, a dispatched click event) on a change's
  own link to another site, or on a link whose address a change set, is cancelled. `ctx.click(el)` refuses a link to
  another site and a button that sends a form to another site (also through a child of the button, a `<label>` for it,
  or a button of an unknown type, which submits).
- **Buttons never send the page's form**: a `<button>` from `ctx.create` or `ctx.like` is `type="button"` unless the
  change gives a type, and `ctx.like` of a submit, image or reset button makes a plain button (ASP.NET WebForms, JSF,
  SharePoint and APEX pages wrap the whole page in one form).

## Over time

- **Cleanups belong to the element.** What `ctx.patch`, `ctx.inject`, `ctx.hide`, `ctx.on`, a nested `ctx.watch`
  (or `ctx.onCleanup`) does inside a `ctx.watch` callback is undone when that element leaves the page or the callback
  runs again, so an app that re-renders a table every few seconds never piles up old rows in memory. Elsewhere it is
  undone when the change is turned off, or when the function they return is called (then it is forgotten too; so are
  `ctx.timeout` and `ctx.frame` once they have run).
- **Turning a change off restores exactly.** Styles, attributes, classes, hides and text are stacked per element:
  with two changes on one element, turning one off hands each value back to the other (or to the page); an element
  two changes hide stays hidden until both are off. A value the app wrote since is never overwritten with a stale
  one. Only writes made through `ctx` are undone; validation warns about direct writes to the page
  (`el.classList.add`, `el.style.x =`, `setAttribute`, `document.title =`) unless the watch callback returns a cleanup.
- **Live text.** Text a `ctx.watch` callback wrote with `ctx.patch(el, { text })` is written again when the app
  rewrites (or replaces) it. With `{ track: 'text' }` the callback re-runs when the app changes the element's text;
  what the callback itself wrote never re-triggers it.
- **Health.** Once per page and version (after a change starts, and after each client-side navigation) Liquid checks
  the change's anchors, the selectors its CSS and code use, and its cheap checks (`exists`, `visible`, `hidden`,
  `style`, `attr`, `count` with only `min`). A selector or check counts once it held on that page in two page views
  in a row (this browser remembers, per change version and page); one that only shows up sometimes (after a click,
  for some data) never counts, and neither does a selector naming the change's own output (classes and attributes it
  adds or creates) or a state of the app's data (a hand-written class like `.overdue`, a state attribute like
  `[aria-selected]`): generated class names, ids, tags and structural attributes are what a page keeps. Existence
  checks on such selectors aren't repeated, and a `style`/`attr` check with nothing to look at is skipped. When
  something that held is gone, the change is reported `broken` with `missing` entries marked `implicit: true` (and
  `kind`: `css`, `watch`, `query`, `hide`, `on`, `table`, `inject`) and `failedChecks`; `dead: true` means nothing its
  code relies on is left (CSS rules alone never make a change dead). Reports carry the page's `language` and `route`.
- **Layouts.** Reports also say the `layout` (`phone` below 640 px wide, `tablet` below 1024 px, else `desktop`) and the
  `pointer` (`coarse` for a finger, `fine` for a mouse), and what held is counted per layout: an app that shows a
  sidebar on a desktop and a bottom bar on a phone never has the sidebar reported gone on the phone. A missing anchor
  says whether it held at this layout before (`established: true`, the page changed) or only elsewhere (a layout
  variant, which the server tells apart from a breakage). A window resized or a device rotated into another layout is
  checked once it settles (600 ms); a check the change of layout interrupts concludes nothing; resizes within a layout
  (a phone's address bar, the on-screen keyboard) cost nothing. Previews report the layout they were tested at.
- **Broken changes that pick by position** (`:nth-child`, `cells[2]`, `ctx.byText`) don't run their JS while the
  server marks them broken, on pages where their anchors are missing (their CSS still applies). They keep looking for
  their anchors (data that arrives late, a client-side navigation) and run in full once all are there, or once the
  server marks them repaired; meanwhile they report health like any other change.
- **Cost.** All watchers share one main-thread slice per task (30 ms); a scan that needs more continues in the next
  task, so dozens of changes on a page with thousands of rows don't freeze it. That includes a watcher's full query of
  the page (continued where it stopped, with the same matches while the page stays the same) and the cleanup of
  elements that left (a 10,000-row table re-rendered at once), and a watcher whose work is unfinished takes no
  shortcuts until it is done, so every row of a list replaced mid-way gets its column. Unfinished work continues after a
  frame, without the back-off that follows expensive scans. Health checks of all changes run
  together, as one poll. What several watchers would each work out again in one scan (the same selector's matches,
  whether an element is Liquid's own, whether it is hydrated) is worked out once. `ctx.store` is created the first time
  a change's code uses it, so changes that never touch it make no store request.
- **Apps that manage styles or the document**: an app that assigns `document.adoptedStyleSheets` keeps the changes'
  CSS (it is added back at once), and an app that replaces the whole `<html>` element keeps its changes (styles are
  checked after the page changes, at most twice a second; an idle page costs no timer).
- **Old libraries**: pages with Prototype.js 1.7 (Magento 1, old Rails) or MooTools 1.4.5 (Joomla 3), which replace
  `Array.from`, work: the runtime never uses it.

## Front-ends that move under a change

- **DOM morphers** (Phoenix LiveView's morphdom, Turbo 8 morphing, htmx with idiomorph) re-render whole containers and
  may turn one of Liquid's nodes into the app's next element of the same kind. Liquid's injected elements get an id of
  their own (morphers that match by id then remove them instead), and a node of Liquid's that loses its `data-liquid`
  mark while on the page is the app's from then on: turning the change off never removes it, Liquid's click handlers
  on it do nothing, and the watch callback that made it runs again and makes a fresh one. Added table columns come back
  after each morph.
- **History snapshots** (htmx's history cache, Livewire, pjax, Turbo's page cache) that put back HTML containing copies
  of Liquid's output: copies (`[data-liquid]` nodes and `data-liquid-hidden` hides that aren't the runtime's own)
  arriving within a second of a history navigation or restore event (`popstate`, a restored `pageshow`,
  `htmx:historyRestore`, a Turbo preview, `pjax:popstate`/`pjax:end`, `livewire:navigated`) are dropped, and so are
  copies of a change that isn't running at any time; a running change makes its output again for the restored
  elements. Clones of a running change's nodes made at other times (a drag library's mirror, the change's own
  `cloneNode`) stay; nodes the change's own code inserts become its own.
- **Busy apps** (tickers, LiveView pushes 15 times a second, recycled rows of virtual grids): a watch callback runs
  again whenever the app changes the element's text (`track: 'text'`) or undoes what the callback did, and every such
  re-run is right. Only their cost is limited: when a watcher's re-runs take more than 50 ms of a second, or an element
  re-runs more than 30 times a second, its re-runs wait for a trailing run at most 250 ms later. Something outside that
  keeps rewriting what a change wrote (an A/B testing tool, page translation) makes the change's health say
  `overridden: true` with `overriddenSelectors`, not an error. What callbacks write themselves never re-triggers them
  (text is compared after all of a scan's callbacks ran), and a node of its own that the change removes (a dismissed
  banner) stays removed.
- **Framework nodes** are never detached. `ctx.patch(el, { text | html })` edits text-only content in place and fills an
  empty element. On a page no framework renders, other content is replaced (undo puts the same nodes back). Where a
  framework renders the element or the page (development markers, Vue's `data-v-app`, Angular's `ng-version`, Solid's
  `data-hk`, React and Preact roots, comment anchors among the children), the children are kept hidden next to
  Liquid's content, because frameworks (production Vue, Svelte, Solid, Lit, Angular) insert before them later; form
  controls among them are disabled and ids moved off while hidden (restored on undo), so forms, labels and
  `getElementById` see only the visible copy. Children the framework adds afterwards are hidden too (inside a
  `ctx.watch`).
- **Hydration**: watch callbacks wait for server-rendered markup the page arrived with to hydrate: inside an Astro
  island still marked `ssr`, and on React pages inside a Suspense boundary React has yet to hydrate (`next/dynamic`, lazy
  components whose code is loading), or anywhere while a React page's root is unclaimed and the page is still loading.
  DOM added later (a React client app, a chart or editor inside a component, `dangerouslySetInnerHTML` content), React
  16 and Preact roots (they hydrate at once) and pages nobody claimed by the time they loaded never wait. One deadline
  for the whole page: 10 seconds after Liquid started.
- **Declarative shadow DOM** swapped in with `setHTMLUnsafe` (htmx, Turbo streams) is reached by `>>>` selectors.

## Timers, promises and the page's setup

- A change's code receives its own `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval`,
  `requestAnimationFrame`, `cancelAnimationFrame` and `queueMicrotask` under those names: errors thrown in them are the
  change's (its health, its repairs), never the app's error tracker's, callbacks run with `this` as `window`, and they
  are cleared when the change is turned off (started in a watch callback: when its element leaves). They take
  functions only: a string of code is refused (the change is switched off). `window.setTimeout` is the page's own;
  validation warns about it and refuses it unless it gets a function written there.
- A promise from `ctx.api`, `ctx.app`, `ctx.server.call`, `ctx.db` or `ctx.store` that rejects with nobody handling it
  is the change's error, not an unhandled rejection on the page: only a rejection handler (`catch`, a second argument to
  `then`, `await` in the change's code) counts as handling it; `then(fn)` and `finally` pass it on.
- `Liquid.destroy()` disconnects the runtime's observer, stops every watcher and puts back the functions it wrapped
  (`setHTMLUnsafe`, `Document.parseHTMLUnsafe`).
- **Environment problems** are the page's setup refusing something, not the change failing: a Trusted Types policy
  that leaves Liquid out, a Content-Security-Policy that blocks change code. They never switch a change off or start a
  repair; health reports them as `environment: [{ kind, message }]` with `status: 'ok'`, and a preview shows them (so the
  agent can use text instead of HTML).
- **Strict pages**: `data-csp="strict"` (or `csp: 'strict'`) tells Liquid the page refuses eval, so it loads change code
  as modules without trying eval first; `data-trusted-types="<name>"` names the policy the page allows, so HTML goes
  through it without trying a plain string first. Neither probe then logs a violation. Trusted Types policies are
  created once per name per page and kept across `Liquid.destroy()` and `Liquid.init()`.

## Numbers and dates in the page's language

`ctx.parseNumber(text, { locale })` reads numbers as people write them, in the page's language (`<html lang>`) unless
a locale is given: `"$1,234.56"`, `"1.234,56 €"`, `"Rp 1.500.000"`, `"1’234.50"`, `"(42)"`, Arabic-Indic and other
digits (`"١٬٢٣٤٫٥"`). A single `.` or `,` followed by three digits groups thousands where the language does (`"1.234"`
is 1234 on a German page, 1.234 on an English one) or when a currency follows the number (`"15.000 ₫"`). A page
without a `lang` is read the common way (`"1,234.5"`), never in the browser's language. A dash is a minus sign only
before the number: `"10 – 20"` and `"Jan 5 – Feb 3"` are ranges (the first number is returned).
`ctx.format.money(n, currency, locale)`, `.number(n, opts, locale)`, `.date(d, opts, locale)` and
`.relative(d, locale)` use the page's language too.

## Selectors that last

`ctx.selectorFor(el)` and the selectors Liquid gives the agent avoid generated names: CSS-in-JS hashes
(styled-components, Emotion/MUI, JSS, Stitches, vanilla-extract, Mantine, Astro, Svelte), CSS Modules hashes (it uses
the readable part instead: `[class*="Home_card__"]`) and generated ids (React `useId`, Angular Material, Ember,
component-library counters). Words a person reads (`aria-label`, `title`, `placeholder`) and positions
(`:nth-of-type`) are used only when nothing else identifies the element. Validation warns about generated names in a
change's CSS, code, anchors and checks.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
