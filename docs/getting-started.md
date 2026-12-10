# Getting started

This page takes you from nothing to your first change in a few minutes.

## What you need

- **Node.js 22.13 or newer.** Liquid stores its data with Node's built-in SQLite. Check with `node -v`.
- **An AI model**, either of:
  - [Claude Code](https://claude.com/claude-code) installed and signed in on your machine (run `claude` once and log in). Liquid
    uses that sign-in, so there is no key to paste.
  - An API key for Anthropic, OpenAI, Gemini, OpenRouter, Mistral, Groq, DeepSeek, xAI or Together, or a local model through
    Ollama or LM Studio. You paste it into the dashboard after Liquid starts. See [AI providers](ai-providers.md).
- A web app you can run locally: React, Next.js, Vue, Svelte, Angular, plain HTML, Django, Rails, Laravel, Streamlit…

## 1. Install the `liquid` command

```bash
curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh
```

The installer checks your Node version, installs the [`useliquid`](https://www.npmjs.com/package/useliquid) npm package into
`~/.useliquid` (no sudo), and adds `~/.useliquid/bin` to your PATH. Run it again any time to upgrade; add `-s -- --uninstall`
after `sh` to remove it.

Prefer npm directly? Either of these works (and is what you use on Windows):

```bash
npm install -g useliquid      # then: liquid …
npx useliquid init            # no install: run any command through npx
```

With npm, the Claude Code binary that can ship with the Claude Agent SDK comes along as an optional dependency (a 190 MB
download). Liquid only needs it when Claude Code isn't installed and you still want to use it, so the install script leaves it
out; Liquid then runs the `claude` on your PATH. Set `USELIQUID_FULL=1` before the script to include it.

## 2. Add Liquid to your app

```bash
cd ~/code/my-app
liquid init
```

`liquid init` looks at the folder and shows a plan before it writes anything:

- **Every app in it**, monorepos included (npm/yarn workspaces, nested `pnpm-workspace.yaml` globs, Turborepo, Nx, a
  `frontend/` + `backend/` pair), each as its own project. API-only apps (Node, Nest) are left alone.
- **The exact edit for each stack**:
  - JavaScript: the Next.js root layout (`next/script`, reusing an existing import and a middleware CSP nonce) or
    `pages/_document` (created if missing), `index.html` for Vite (every page of a multi-page app) / CRA / Angular / Lit /
    Ember / plain HTML, `src/app.html` for SvelteKit (with `%sveltekit.nonce%` under a CSP), `app/root.tsx` for Remix and
    React Router, the root route of TanStack Start and SolidStart, the shared head component for Astro, the base layout of
    Eleventy, a Medusa admin Vite plugin.
  - Server-rendered apps, even when they also have a `package.json` for Vite or Tailwind: Rails (`Current.user` or
    `current_user`, and the CSP nonce), Laravel and Inertia (`@auth`), the Django or Flask base template (the one the others
    extend), Wagtail admin hooks, Phoenix's `root.html.heex`, ASP.NET `_Layout.cshtml` / Blazor `App.razor`, Spring Thymeleaf
    layouts, a WordPress theme's `functions.php` (or a must-use plugin), a Shopify theme's `layout/theme.liquid` (passing the
    signed-in customer).
  - Static sites: Hugo and Jekyll layouts or head partials, a Hexo injector script; never the generated `public/` or
    `_site/`, nor anything else your `.gitignore` lists.
  - Nuxt, Docusaurus, Gatsby and Streamlit get one precise manual step, and an app that sets a Content-Security-Policy is
    reminded to allow Liquid's server. Edits match the file's indentation and line endings, and running it again changes
    nothing.
- **Your database**: if `.env` has `DATABASE_URL` (or a SQLite file is present) it offers a read-only, owners-only connector that
  names the variable (`"env:DATABASE_URL"`), so the URL never lands in the config. See [Data connectors](data-connectors.md).

It writes `liquid.config.json` and adds `.liquid/` (Liquid's local data) to your `.gitignore`. An existing configuration
(`liquid.config.json`, `.mjs` or `.js`) is kept as it is, and the project ids in it are used in the tags. Flags: `--yes` (no
prompt), `--dry-run` (only show the plan), `--server URL` (`localhost:5000` works too; also sets the port), `--no-db`.

The edit itself is a single script tag, so you can also add it by hand to any HTML page:

```html
<script src="http://localhost:4400/liquid.js" data-project="my-app" async></script>
```

`async` never slows your page down. Changes a person kept come from a cache and apply as soon as the script runs; on a
slow network an `async` script can run after the first paint, so the page may show its original look for a moment. To
avoid that, put the tag in `<head>` without `async` (it is small, and the widget itself is built later, when the
browser is idle).

## 3. Run it

```bash
liquid dev
```

This starts the Liquid server on port 4400 and prints a dashboard link (with its admin token). Start your app as usual, open it,
and press **Alt+L** (⌥L on a Mac), or click the small orb in the corner.

Try something like:

- "add a column with the amount in pounds"
- "star orders and keep them at the top"
- "show how long ago each order was placed"
- "email me pending orders every weekday at 8"

Liquid writes the change, applies it live as a preview, tests it in your browser and shows **Keep** and **Undo**. Kept changes
are yours alone and come back on every visit.

If you have no Claude Code sign-in, the first request tells you that no AI provider is set up: open the dashboard link, go to
**Settings → AI provider**, choose a provider, paste a key, press **Test connection** and **Save**. The next request uses it.

## No code changes at all

Put Liquid in front of any app that is already running and open the proxy URL instead:

```bash
liquid dev --proxy http://localhost:3000     # your app with Liquid injected, at http://localhost:4401
```

Pages that stream keep streaming (the tag goes in as soon as the `<head>` has arrived), and the app's cookies keep their
`Secure` flag, which browsers accept on `localhost`.

## Framework adapters

The script tag is all most apps need. For tighter integration (passing the signed-in user, exposing app state to changes) install
the package in your app and use an adapter:

```bash
npm install useliquid
```

In a front-end project, `npm install useliquid --omit=optional` leaves out the Claude Code binary the server can use
(the largest part of the package's dependencies). Every entry point ships TypeScript types, for every `moduleResolution`
(`node10`, `node16`/`nodenext`, `bundler`), and works outside a bundler too (plain Node, webpack 5, rspack). `useliquid/browser`
is the classic script: import it for its side effect (it defines `window.Liquid`); `useliquid/client` is the module.

```jsx
// React (Vite, CRA, Remix…)
import { LiquidProvider, useLiquidExpose } from 'useliquid/react';
<LiquidProvider project="my-app" user={{ id: me.id, name: me.name, email: me.email }}>
  <App />
</LiquidProvider>

// Next.js app/layout.tsx
import { LiquidScript, signLiquidToken } from 'useliquid/next';
<LiquidScript project="my-app" token={await signLiquidToken(session.user)} />

// Vue
import { LiquidPlugin } from 'useliquid/vue';
app.use(LiquidPlugin, { project: 'my-app', user: { id, name } });

// Svelte
import { initLiquid, liquidExpose } from 'useliquid/svelte';
```

Python apps (Flask, Django, FastAPI) can use [`python/liquid_software.py`](../python/liquid_software.py) (standard library only):
`sign_token(...)`, `verify_request(...)` and `script_tag(...)`.

## On real projects

On two large open-source projects, Medusa (a Turborepo with a Next.js storefront and a React admin) and the Wagtail bakery demo
(Django templates and the Wagtail admin), `liquid init` made 2 small edits each (8 and 22 lines). The only hand-written addition
was a 10-line route telling Liquid which storefront customer is signed in.

## Next steps

- [Identity](identity.md): tell Liquid who each person is, and who the owners are.
- [What the AI can see and use](agent-context.md): your page, your API traffic, your source code, and what you expose.
- [Owner tools](owner-tools.md): the dashboard, Apply for everyone, Promote to code, and `liquid check` in CI.
- [From your machine to production](production.md): signed identity, owners, secrets and a smoke test, the checklist
  for real users; then [Deploying](deploying.md) to run Liquid next to your production app.
- [Troubleshooting](troubleshooting.md) and [Errors](errors.md) if something doesn't work.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
