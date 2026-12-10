# Owner tools

- **Dashboard** (`/dashboard`): overview (active people, changes in use, keep rate, auto-repairs, cost, a
  14-day chart, what needs attention), every change with code, versions, health, runs and function runs,
  requests people sent you, server functions (run now, schedules, outbox), agent runs with full timelines,
  people, settings and copy-paste setup snippets, plus **Summarise**: Claude reads every request and kept
  change and tells you what to build next.
- **Apply for everyone** copies a person's change as a global change (schedules are dropped; the person's own
  copy is switched off so it doesn't apply twice). A change already applied for everyone doesn't offer it again (widget
  and dashboard), and pressing it twice (a retry, two tabs) gives back the same copy (`{ existing: true }`). Everyone can still hide it for themselves. In the widget the owner
  first sees what the change does (its pages, CSS and JavaScript, scrollable) and confirms; in the dashboard the first
  press asks and the Code tab shows it. With `policy.everyone.approvals` the answer is a request: the widget says
  "Waiting for N approvals" (also after keeping a new version of a change for everyone). Where the server takes changes
  for everyone only from the dashboard (`policy.everyone.publishFrom: 'dashboard'`), the widget says **Publish from the
  dashboard** with a button that opens it. The same powers asked for by your page's code wait for the owner in the
  widget: see [Owner powers asked for by page code](#owner-powers-asked-for-by-page-code).
- **Approvals** (shown when the server has them): every change for everyone waiting for other owners, its code
  compared line by line with what everyone runs now, and its audience; **Approve** or **Reject** (with a reason). The
  owner who asked can't approve their own request: the buttons say why. A decision names exactly the request shown
  (`approvalId`): if it was replaced meanwhile (a new version or audience), nothing is decided, the dashboard says "This
  request changed since you opened it" and shows what waits now. If an approval is recorded but applying the change
  fails, the request waits again, marked **Applying failed** with the error; **Approve again** retries.
- **Rollout** of a change for everyone (in its drawer): the share who get it (counted by organisation or by person, a
  stable choice, so nobody flips back and forth while it ramps up) and, optionally, only some organisations. Saved as
  its `audience` (`PATCH /v1/admin/changes/:id`); rules and dates set through the API are kept.
- **Promote to code** implements a kept change natively in your codebase, on a new branch. With `source.root` (a git
  repository with a commit) the branch stays in your local repository. With `source.repository` and a token, Liquid
  pushes the branch and opens a **pull request** (GitHub, GitHub Enterprise) or merge request (GitLab) for you to review;
  other forges get the pushed branch. `promote.push: false` keeps it local; `promote.pullRequest: false` only pushes.
- **Repair now** re-runs a repair from the last captured snapshot.
- **Owners open the dashboard from the widget** (Owner dashboard) with their own session: no shared admin token, and
  only their project (and, in a multi-tenant app, their tenant). See [Signing in to the dashboard](#signing-in-to-the-dashboard).
- **Audit log** (dashboard, and `GET /v1/admin/audit?limit=&before=`): every owner and admin action (apply for
  everyone, approvals, rollouts, delete, promote, repair, run a function, AI settings), who did it and when, newest
  first; **Load older** pages back, and **CSV** / **JSON** export everything, up to the newest 500,000 entries (it
  says so when there are more; cells a spreadsheet would run as a formula are written as plain text). Admins and auditors
  can tick **All projects** to read (and export) every project's log at once (`project=*`).
- **Brand** (`brand: { name, icon }`): the dashboard's title and corner, and in the widget the orb's and bar's icon
  (only ever an image) and the name wherever the widget would say "Liquid".

- **Emergency pause** (Settings → Emergency pause, admin role; see [Pausing Liquid](#pausing-liquid)).
- **Hooks** (dashboard): each hook's queue (how many deliveries wait, the oldest, the next try, and whether it is failing,
  with its streak and last error, or resting after repeated timeouts), and every webhook delivery (event, hook, status,
  tries, error); **Send test** sends a `ping`
  event, **Redeliver failed** queues the failed deliveries again (a hook gets its events in order, so a failed one
  holds back the later ones until it goes through or is given up), and a failed or dropped row can be sent again on
  its own. The test shows each hook's answer (delivered, or the HTTP status or error), so a hook that refuses it says
  so. Auditors and deployers see the list only.
- **Long lists** (changes, runs, requests, people, server function runs, the outbox, the data access log, hook
  deliveries) show a page at a time with **Load more**.
- **Overwritten changes**: when another script on the page keeps writing over what a change wrote (the app's own code
  updating the same elements), the change stops fighting it and its Health tab names the elements ("another script on
  the page keeps changing …"). Not the change's fault; it isn't repaired.
- **Page-setup notes**: when browsers report that the page refused something Liquid needs (a Content-Security-Policy
  or Trusted Types refusal, blocked storage), the overview says so for a week and the change's Health tab lists them
  (owners also get the `environment` alert, once a day). These are not faults in the change, and
  Liquid doesn't repair them.
- **On a phone** the dashboard fits the screen: tables scroll inside their cards, toolbars wrap, a change opens as a
  full-screen sheet, and fields are 16 px on touch screens so iOS doesn't zoom in.
- **Older servers** sharing the database (a rolling deploy or a rollback not finished): every page of the dashboard says
  "2 servers still run 0.4.1: they ignore approvals, pauses, audiences and deprovisioning until they are updated" and
  names them (host and version), from `olderServers` in `GET /v1/admin/overview`, until they are gone. A warning the
  server attaches to an answer (`warnings`, for example after setting a rollout while such a server runs) is shown as
  a longer toast. See [upgrading](upgrading.md) for rolling deploys and rollbacks.
- **Under a path prefix** (`basePath`, a proxy that forwards only `/liquid/*`) the dashboard loads its scripts, styles
  and fonts under that prefix.

## Owner powers asked for by page code

An owner's session can put code live for everyone. The widget's own buttons are the owner's clicks; the same powers
called from the page's code (`Liquid.makeGlobal()`, `Liquid.approve()` / `reject()`, `Liquid.restore()` or `remove()`
of a change for everyone, `run.keep()` of a new version of one; see [browser API](browser-api.md)) could also come from
something else running in the page (an injected script, a change being previewed). So each of them waits for the owner:

- The widget opens a sheet that says what would happen and that **this page's code asked** (with the page's host), and
  shows the change's pages, server functions, CSS and JavaScript, like its own Apply for everyone review. The code is
  the server's copy (fetched from the admin API: the current version, or the version the request names), never a copy
  page code could have rewritten; Confirm waits until it is shown. Focus starts on Cancel; the sheet is announced to
  screen readers.
- Only the owner's own click on its **Confirm** button says yes (the call then goes ahead); **Cancel**, Escape, closing
  Liquid, two minutes without an answer, a script changing the sheet's words or attributes, or a change to the widget's
  styles (a `<style>` added to it, a rule of its stylesheet rewritten) say no, and the call is refused with code
  `declined`. Several calls wait their turn (three at most behind the one shown; more are declined).
- While it asks, Liquid is in the **top layer** (shown as a popover, above anything of the page's on any z-index), the
  page can't style its sheet or bar (their `::part` names are taken off), and the panel drops its translucency.
- A click counts only when it is a real one, dispatched by the browser to that very button (checked with the event
  getters and DOM methods as they were when `liquid.js` loaded, so page scripts that replace `addEventListener`,
  `getComputedStyle`, `elementFromPoint` or an event's `isTrusted` later change nothing), and lands on Liquid as shown:
  the button, the sheet and the widget fully opaque (opacity 0.9 or more along the way), visible, with no `filter`,
  `mix-blend-mode`, `clip-path`, or scale or rotation between them and the screen (in the top layer that is up to the
  widget's element; where there is none, up to the page's root, with nothing of the page's after the widget), the
  question's words readable, the widget the topmost element at the click (a key press, or an assistive technology's
  click, is checked at the button's centre), and nothing shown in the top layer after Liquid (such a click is refused and
  Liquid goes back on top). Where the browser offers it (IntersectionObserver v2, Chromium), the browser's own verdict
  that Confirm is fully visible and unobscured is required too. Confirm stays disabled for half a second after the sheet
  appears, so a click aimed at the page as it pops up is not a yes. A refused real click says "Liquid can't do that
  while something covers it."
- The widget's own owner buttons follow the same rule: **Apply for everyone** in the review (which also shows the
  server's copy of the code), **Keep** of a new version of a change for everyone (⌘/Ctrl+Enter too), restoring or
  deleting a change for everyone; opening the review and **Promote to code** need the person's own click. The **Owner
  dashboard** link opens with the owner's session only on their click, and the session is never written into the widget.
- Without a widget on the page these calls are refused (`needs-confirmation`) unless `liquidSettings.ownerApi =
  'trusted'` (for apps whose page scripts are all their own and whose CSP is strict).
- Where the server takes changes for everyone only from the dashboard or only from an admin (403
  `publish-from-dashboard` / `publish-needs-admin`), the widget says **Publish from the dashboard** or **Publishing needs
  an admin**, with a button that opens the dashboard at the change.

This is a layer, not a wall: the widget's shadow root is open, so a script with the page's powers can still try to
mislead the person in ways no check in the page can see (rewrite the app around Liquid, imitate it, show something
convincing before the sheet appears). The hard controls are on the server: who may publish
(`policy.everyone.publishFrom: 'dashboard'` or `'admin'`), approvals by a second owner (`policy.everyone.approvals`),
and where owner sessions may be used from (`owners.from`); use them on sites with content their users write. See
[governance](governance.md#who-may-publish-publishfrom) and [security](security.md).

## Signing in to the dashboard

- **Admin token** (`liquid token`, or the link `liquid dev` prints): kept for that browser tab only (sessionStorage):
  closing the tab signs out. A token an older dashboard kept in localStorage is moved to the tab once and deleted.
- **Owner's own session**: the widget's **Owner dashboard** link (one project; in a multi-tenant app one tenant).
- **Behind a sign-in proxy** (`identity.header` or trusted identity headers): with no token the dashboard asks the
  server for a session on its own origin (`POST /v1/session` with `{ project }`: the project last picked, else the
  server's own). Owners of that project get in, and so does anyone an `admin.rules` entry gives an admin role (with
  that role, across the projects the rule allows). Signed in but neither: the dashboard says who you are and lets you
  type another project to sign in to. Picking another project in the corner signs in to that one.
- **`dashboard.signInUrl`** only adds a **Sign in** link (to your company's sign-in page) above the admin-token field
  when the dashboard has no session. It does **not** sign anyone in by itself or receive tokens: after signing in there,
  the person must come back through something that tells Liquid who they are, i.e. the sign-in proxy in front of Liquid
  (the same-origin session above). Without such a proxy, owners of apps that use signed tokens open the dashboard from
  the widget's Owner dashboard link.

**`admin.origins`** (configuration) limits which web pages may call the admin API from a browser. With
`admin.origins: []` only the dashboard itself may: the widget's owner tools that use the admin API from your app's
pages (the pending approvals in an owner's list of changes, applying a change for everyone, promoting it to code) stop
working there; owners use the dashboard for them.

The corner shows who is signed in and the role. What each role sees (the server checks every call; the dashboard
only hides what would be refused):

| Role | Sees | Can't (hidden) |
| --- | --- | --- |
| `admin` | everything | — |
| `deployer` | every page; Promote to code | apply for everyone, rollout, repair, turn off, delete, approve, AI settings, erase people, pause |
| `auditor` | every page, read-only (overview, changes, runs, audit, people, data log, approvals list) | every action |
| owner (own session) | their project, every action of an owner | pause, other projects |

Roles come from `adminTokens` entries (`{ name, token, role, projects, from }`) or `admin.rules` for people signed in
through the proxy; see [configuration](configuration.md).

## Pausing Liquid

An admin stops changes for one project at once, in every open browser, from **Settings → Emergency pause** (or
`POST /v1/admin/pause { scope, reason }`, `liquid pause --scope everyone|all`): **Changes for everyone** (`"everyone"`: people keep their own
changes) or **Every change** (`"all"`: personal ones too, and no new requests). Browsers drop the paused changes at
once and start without them until it's lifted; requests and the dashboard keep working (except new requests under
`"all"`). The overview and the corner say it's paused, why and by whom; owners see a quiet note in the widget ("Liquid is
paused by an admin"); people see nothing. **Resume** (or `DELETE /v1/admin/pause`, `liquid resume`) brings everything back.
`LIQUID_PAUSED=proj1,proj2` (or `*`) in the server's environment pauses too; it outlasts a Resume until it is removed.
Pause and resume are in the audit log and sent to hooks (`project.paused`, `project.resumed`).

## Alerts

```json
"alerts": { "webhook": "env:SLACK_WEBHOOK_URL", "events": ["needs-attention", "repair-failed", "repair-ready", "request", "suggestion", "budget", "budget-warning", "environment"] }
```

Without `events`, every event is sent. Each is sent once per event per hour, from one server. The body has `text` (what
Slack, Teams, Discord and Google Chat show) plus the details as fields (`changeId`, `url` when there is one); with
`alerts.secret` it is signed like Liquid's other webhooks.

| Event | When |
| --- | --- |
| `needs-attention` | a change stopped fitting the app and couldn't be repaired automatically |
| `repair-failed` | Liquid gave up repairing a change after its last attempt |
| `repair-ready` | a repaired change for everyone waits for an owner to use it (until then it stays off for everyone) |
| `request` | someone sent the owners a request |
| `suggestion` | someone suggested one of their changes for everyone |
| `budget` | a daily AI limit (app, organisation, owner or whole server) is used up: new requests wait for tomorrow |
| `budget-warning` | a daily AI limit is 80 % used (once a day per limit) |
| `environment` | pages report that their setup (Content-Security-Policy, Trusted Types, blocked storage) stops changes from running: not a broken change (once a day) |

When the AI model in use has no price, budgets can't be counted: the overview says "AI budgets are not enforced" and
names the model; enter its prices in Settings → AI provider → Advanced and limits (`ai.prices`).
- **`liquid check --url http://localhost:3000`** loads the app as each person in headless Chromium and checks
  every change (exit code 1 if any broke; `--repair` starts repairs; `--json` for CI). The browser runs where the
  command runs (your CI job, with Playwright installed): Liquid plans which pages to load as whom, and records what CI
  found, so the server needs no browser and no request runs long. Without Playwright on that machine, or with
  `--on-server`, it runs on the Liquid server as a background job instead.
- **Insights** in the dashboard runs as a background job too, so a proxy's timeout never cuts it off.
- **A person's data**: the People page exports everything Liquid holds about someone (JSON), or erases it: their own
  changes, stored data, requests, runs, notifications and emails. Changes they applied for everyone stay, without their
  name. Both are in the audit log. API: `GET /v1/admin/users/:id/export`, `DELETE /v1/admin/users/:id`.

## The widget for everyone

- **Keyboard.** Alt+L (or your `data-shortcut`) opens Liquid; Enter on the orb does too. Focus follows the bar: from the
  field to the status while Liquid works, to the result when it arrives (Tab reaches Refine, Undo and Keep; ⌘/Ctrl+Enter
  keeps). Escape closes a menu, then a sheet, then Liquid, and focus goes back to the control (or page element) it came
  from. A question's options are buttons: ↑ from the empty field reaches them, their number picks one, and an answer typed
  as just that number picks it too. In Your changes, Enter on a name renames it (double-click with a mouse), Space flips
  its switch, and deleting asks first. The menu under More works with the arrow keys. **Point at something** works
  without a mouse: Enter on it, then ↑ ↓ (or Tab) walk the page's elements in order, ← widens to the enclosing one, →
  narrows, Enter chooses, Escape cancels.
- **Screen readers** hear every state change (working, the result and whether it was tested, a question and its
  options, an answer, an error) in a polite live region, unless focus has just moved to the same words. Closed, the bar
  is inert: nothing in it can be tabbed to or read out.
- **Input methods.** Enter that picks a Japanese, Chinese or Korean candidate never sends, saves a name or answers, and
  Escape that cancels one never closes Liquid (Safari's late keyCode 229 Enter included).
- **High contrast and motion.** Windows high-contrast (forced colours) keeps the bar's edges, the switches, status dots
  and focus ring in system colours; with reduced motion nothing spins or slides.
- **Contrast.** Every text colour meets WCAG AA (4.5:1) in both themes. `data-accent` takes any CSS colour (`#4f46e5`,
  `rgb()`, `hsl()`, `oklch()`, a named colour or `var(--brand)` from your page): the text on it is white or near-black,
  whichever contrasts more, and where the accent is drawn on the widget itself (the orb, icons, the focus ring) it is
  lightened or darkened until it reaches 3:1, so a dark brand colour stays visible on the dark widget.
- **Touch.** Switches are at least 36×24 and, on touch screens, buttons 40px with a row's actions always shown.
- **Cost.** People who never open Liquid get the orb only: the bar, its field and its sheets are built on first use.

## Placing the widget

`Liquid.configure()` changes these at runtime (an unknown option logs a warning). From your app's code, call it through
the queue, which works whether or not Liquid has loaded yet (see [Calling Liquid from your code](browser-api.md#calling-liquid-from-your-code)):

```js
(window.liquidQueue = window.liquidQueue || []).push(['configure', { orb: false, position: 'top-left' }]);
// your own button opens it:
myButton.addEventListener('click', () => (window.liquidQueue = window.liquidQueue || []).push(['open']));
```

- `orb: false` hides the orb (your own button calls `Liquid.open()`), `orb: true` brings it back;
- `position: 'top-left'` (or `top-right`, `bottom-left`, `bottom-right`) moves it;
- `shortcut: 'alt+k'` (or `mod+k`: ⌘ on a Mac, Ctrl elsewhere) replaces Alt+L;
- `container: '#liquid-slot'` (or an element; also `data-container`, `liquidSettings.container`) puts the panel inside
  that element of your layout, always shown, in the page's tab order, instead of floating with an orb. The shortcut
  moves focus into it and back. `container: null`, or the element going away, makes it float again. There,
  `Liquid.on('open')` and `'close'` report focus coming into the panel and leaving it, and `data-exclude` still hides it.

A person who may not ask for changes on a page (`policy.ask`, sent as `features.ask: false`) gets no field and no
point-at button: the widget is their list of changes, which they can still switch on and off.

### Theming the widget

Set CSS custom properties on `liquid-widget` or `:root` in your own stylesheet (they reach inside the widget's shadow
root):

| Property | What it sets | Default |
| --- | --- | --- |
| `--liquid-font` | text font | Geist, then the system UI font |
| `--liquid-mono-font` | code and key hints | Geist Mono, then the system monospace |
| `--liquid-accent` | the accent (orb icon, buttons, focus ring); text on it and its contrast are worked out as for `data-accent`, which wins when both are set | lime (dark), near-black (light) |
| `--liquid-surface` | the orb's and panel's background | #111 (dark), #fcfcfc (light) |
| `--liquid-text` | the panel's text | #eee (dark), #202020 (light) |
| `--liquid-radius` | corners of the bar and the sheet | 18px / 16px |
| `--liquid-z` | the widget's layer (`data-z-index` wins) | 2147483647 (the highest; added last, the widget wins a tie with a banner or chat bubble on it) |
| `--liquid-size` | a scale for the orb and the panel (`1.25` = 25 % bigger) | 1 |

From `--liquid-surface` (and `--liquid-text`, when given) the widget works out its secondary colours (muted and faint
text, lines, hover and raised rows) so they keep 4.5:1 on your surface, and checks the accent (3:1) against it; with a
surface and no text colour the text is near-white or near-black, whichever reads. A `--liquid-text` you set is used as
given, so keep it readable (4.5:1). Set `data-theme` to match the surface (`light` for a light one; the default is
`dark`): shadows and the theme's own accent follow the theme. Finer control: the
main pieces are exposed as parts, `liquid-widget::part(orb)`, `::part(bar)`, `::part(sheet)`, `::part(input)` and
`::part(button)` (every button in the panel, except the Cancel and Confirm of the owner confirmation sheet):

```css
:root { --liquid-font: "Inter", sans-serif; --liquid-accent: #4f46e5; --liquid-radius: 10px; }
liquid-widget::part(orb) { box-shadow: 0 0 0 2px #4f46e5; }
```

### What the widget adds to your page

- **Above your layers.** A modal `<dialog>`, an element with `aria-modal="true"`, a focus trap that pulls focus back,
  fullscreen, and your own popovers in the top layer (`popover="manual"` overlays, menus) never cover it: Liquid moves
  into the dialog or fullscreen element and shows itself in the top layer above them, and back again when they close.
  It follows them through events (`toggle`, `close`, `cancel`, `fullscreenchange`) and a `MutationObserver` on
  `open` / `aria-modal` / `popover` attributes and on elements added or removed, not by polling: on a page where nothing
  happens the widget wakes no timer, apart from one check every 30 seconds while the tab is shown (a modal shown only
  by a class, a colour set in a stylesheet), and none in a hidden tab.

- **Closed**, it is one button (the orb) in the accessibility tree: the live region that reads out what Liquid is doing
  (`role="status"`) and the panel are created when it first opens, so your tests' `getByRole('status')` and ARIA
  snapshots stay as they are. The panel's code itself (`liquid.panel.js`, about 21 KB compressed) and its fonts (Geist,
  about 140 KB) also load on that first open, so visitors who never open Liquid download neither; until then the orb's
  hint uses the system monospace. While the panel's code loads, a `<script>` element is in the page for a moment (it is
  removed again), and the orb shows that it is busy. To leave Liquid out of a test run or a Lighthouse audit entirely, add `liquid=disabled` to
  the page URL (or `data-disabled` on the tag); see [browser API](browser-api.md).
- **Session replay and analytics** tools are told to leave the widget out: the `liquid-widget` element carries
  `class="rr-block ph-no-capture fs-exclude sentry-block lr-hide"` and `data-private data-hj-suppress
  data-clarity-mask="true"` (rrweb and PostHog, FullStory, Sentry Replay, LogRocket, Hotjar, Microsoft Clarity), so
  what people type into it (a prompt with an e-mail address) and what the AI answers isn't recorded.
  `data-recordable` on the tag (or `liquidSettings.recordable = true`) lets them record it.

## Translating the widget

Every word the widget shows, tooltips, screen-reader labels and announcements included, can be renamed or translated
by its English text with `data-labels` (JSON) or `labels`, in the language of `data-lang` / `lang` (default: the page's
`lang`). Messages with values use `{names}`; a message that counts something (`{n}`) can give one form per plural
category of the language (`zero`, `one`, `two`, `few`, `many`, `other`, from `Intl.PluralRules`):

```html
<script>
  // before the Liquid tag
  window.liquidSettings = { ...window.liquidSettings, lang: 'de', labels: {
    'Change anything…': 'Ändere irgendetwas…',
    'Building it on {branch}': 'Wird auf {branch} gebaut',
    'Tested on this page · {n} checks passed': { one: 'Auf dieser Seite getestet · {n} Prüfung bestanden', other: 'Auf dieser Seite getestet · {n} Prüfungen bestanden' },
    'Finding “{text}”': 'Suche „{text}“',
  } };
</script>
```

Numbers, relative times ("vor 5 Min.") and the elapsed timer use `Intl` in that language. The words are English (and
`Intl` uses English) until labels are given. With labels in a right-to-left language, or on a page with `dir="rtl"`, the
widget turns right-to-left (`data-dir` / `dir` forces it). **`Liquid.configure({ labels, lang, dir })`** switches
language at runtime (your app's own language menu) and re-renders the widget; `labels: {}` goes back to English:

```js
(window.liquidQueue = window.liquidQueue || []).push(['configure', { lang: 'fr', labels: frenchLabels }]);
```

Messages from the server (the steps shown while Liquid works, errors) arrive in English with a template beside them:
steps carry `labelKey` and `labelVars` (`"Finding “{text}”"`, `{ text: "Orders" }`), errors `messageKey` and
`messageVars`. Translate the template and the widget uses it; without a translation it shows the server's English.
Agent text (answers, questions, change titles) is written in the person's language by the agent itself.

Only the widget's own words are looked up: change titles, the agent's text and code are always shown as they are, and
`data-lang` written with an underscore (`ar_EG`) is read as `ar-EG`.

The dashboard is in English. Its own words go through one function and its numbers, prices, dates and durations through
`Intl`, so a translation can be dropped in the same way: `localStorage` `liquid:dashboard-labels` (the same JSON shape)
and `liquid:dashboard-lang`. Titles, names, prompts, routes and code are never translated.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
