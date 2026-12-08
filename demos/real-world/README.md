# Real-world zoo

Harder, real-world web apps for testing Liquid against complex DOMs and many page types. Every app has exactly one Liquid tag (`<script src="http://localhost:4400/liquid.js" data-project="<folder name>" async>`), runs without secrets, accounts or internet at runtime, and is started by `./start.sh` in its folder (the first run installs dependencies).

Five of these are open-source projects that are **not stored in this repository** (shadcn-admin, mosaic, material-kit, medusa and
bakerydemo keep their own licenses). Fetch them once, at the exact commits the tests use, with Liquid's small changes applied
from `patches/`:

```bash
node demos/real-world/clones.mjs            # or name some: node demos/real-world/clones.mjs mosaic medusa
```

Start everything: `node demos/real-world/start.mjs` (or name some: `node demos/real-world/start.mjs docs stress`). Logs go to `demos/real-world/.logs/<app>.log`. Ctrl+C stops all of them.

| App | Port | Start | Stack | Interesting URLs (page type) |
| --- | --- | --- | --- | --- |
| `shadcn-admin` | 5201 | `./start.sh` (Vite, strictPort) | Vite 8, React 19, shadcn/ui (Radix UI), TanStack Router/Table/Query, Tailwind 4 | [`/`](http://localhost:5201/) dashboard with tabs and Recharts chart · [`/tasks`](http://localhost:5201/tasks) data table with faceted filters, sorting, pagination, row selection; "Create" opens a side sheet in a portal · [`/users`](http://localhost:5201/users) data table; "Add User" modal dialog in a portal · [`/settings`](http://localhost:5201/settings) profile settings form (also `/settings/account`, `/settings/appearance`, `/settings/notifications`) · [`/chats`](http://localhost:5201/chats) two-pane chat inbox · Cmd/Ctrl+K anywhere: command palette (cmdk) |
| `mosaic` | 5202 | `./start.sh` (Vite, strictPort) | React 19, Vite 6, Tailwind 4, Chart.js canvas charts | [`/`](http://localhost:5202/) dashboard with 9 Chart.js canvases (one live-updating), date-range picker popover, search modal (header search icon), notification/help/profile dropdowns, collapsible sidebar, dark mode. Mosaic Lite ships only this one page; most sidebar links go to the vendor's premium site. |
| `material-kit` | 5203 | `./start.sh` (`next dev -p 5203`) | Next.js 15 App Router, React 19, MUI 7 / emotion (hashed class names), ApexCharts | [`/auth/sign-in`](http://localhost:5203/auth/sign-in) login form (mock auth: the demo account is prefilled, just click Sign in; dashboard pages redirect here until you do) · [`/dashboard`](http://localhost:5203/dashboard) KPI cards, charts, latest-orders table · [`/dashboard/customers`](http://localhost:5203/dashboard/customers) data table with checkboxes and pagination · [`/dashboard/account`](http://localhost:5203/dashboard/account) account form · [`/dashboard/settings`](http://localhost:5203/dashboard/settings) notification and password forms · [`/dashboard/integrations`](http://localhost:5203/dashboard/integrations) card grid |
| `docs` | 5204 | `./start.sh` (`docusaurus start --port 5204 --no-open`) | Docusaurus 3.10 classic (React, MDX, Rspack) | [`/`](http://localhost:5204/) marketing landing page · [`/docs/intro`](http://localhost:5204/docs/intro) docs article with sidebar and table of contents · [`/docs/tutorial-basics/markdown-features`](http://localhost:5204/docs/tutorial-basics/markdown-features) long article with code blocks and admonitions · [`/blog`](http://localhost:5204/blog) blog index · [`/blog/long-blog-post`](http://localhost:5204/blog/long-blog-post) blog article · [`/blog/tags`](http://localhost:5204/blog/tags) taxonomy list |
| `astro-blog` | 5205 | `./start.sh` (`astro dev --port 5205 --ignore-lock`) | Astro 7 official blog template, MDX, plus two Preact islands | [`/`](http://localhost:5205/) static home page · [`/blog/`](http://localhost:5205/blog/) post grid with a "Search posts" island (`client:load`, re-renders on every keystroke) · [`/blog/markdown-style-guide/`](http://localhost:5205/blog/markdown-style-guide/) long article with a "Reactions" island (`client:visible`) · [`/blog/using-mdx/`](http://localhost:5205/blog/using-mdx/) MDX article · [`/about/`](http://localhost:5205/about/) static content page |
| `django-admin` | 5206 | `./start.sh` (venv, migrate, seed once, runserver 127.0.0.1:5206) | Django 5.2 admin (server-rendered, session cookie + CSRF), SQLite | [`/admin/login/`](http://127.0.0.1:5206/admin/login/) login form (test login in `django-admin/seed.json`) · [`/admin/`](http://127.0.0.1:5206/admin/) login-protected app index · [`/admin/billing/customer/`](http://127.0.0.1:5206/admin/billing/customer/) login-protected list with search, filters, sortable columns · [`/admin/billing/customer/1/change/`](http://127.0.0.1:5206/admin/billing/customer/1/change/) edit form with collapsible fieldset and an inline invoice table · [`/admin/billing/invoice/`](http://127.0.0.1:5206/admin/billing/invoice/) list with editable status dropdowns (the whole list is one form), date drill-down, bulk actions · [`/admin/billing/invoice/add/`](http://127.0.0.1:5206/admin/billing/invoice/add/) add form with autocomplete widget |
| `stress` | 5208 | `./start.sh` (`node server.mjs`, no dependencies) | Hand-written vanilla HTML/CSS/JS, `node:http` | [`/#grid`](http://localhost:5208/#grid) 5,000-row table (no virtualization) whose cells update every 250 ms · [`/#shadow`](http://localhost:5208/#shadow) three levels of nested open shadow roots (custom elements, slots, buttons and inputs inside) · [`/#frame`](http://localhost:5208/#frame) same-origin iframe (`/frame.html`) with a form that POSTs to the server · [`/#rtl`](http://localhost:5208/#rtl) `dir="rtl"` Arabic panel with table and form · "New alert…" button: modal `<dialog>` with a form · [`/#longtext`](http://localhost:5208/#longtext) very long article, 2,000-char unbroken string, wide `<pre>`; sticky header throughout |
| `virtual-grid` | 5209 | `./start.sh` (Vite, strictPort) | Vite 8, React 19, TanStack Table v8, TanStack Virtual v3 | [`/`](http://localhost:5209/) 10,000-row virtualized table: only ~25 rows exist in the DOM, rows are created and destroyed while scrolling; sortable headers (shift-click for multi-sort), global search, status filter, row selection checkboxes |

## The two large projects (Postgres, installed with `liquid init`)

| Project | Ports | What it is |
| --- | --- | --- |
| `medusa` | storefront [8000](http://localhost:8000/dk), admin [9000/app](http://localhost:9000/app), Liquid 4420 | [Medusa's DTC starter](https://github.com/medusajs/dtc-starter): a Turborepo with the Medusa 2 backend and React admin, and a Next.js 16 storefront (product pages, cart, checkout, customer accounts) |
| `bakerydemo` | site [5210](http://127.0.0.1:5210), admin [5210/admin](http://127.0.0.1:5210/admin/), Liquid 4430 | [Wagtail's bakery demo](https://github.com/wagtail/bakerydemo): Django templates for the public site (blog, breads, recipes, locations) and the Wagtail admin with its rich page editor |

```bash
node demos/real-world/projects.mjs setup   # once: Postgres on :5433 (data in .pgdata/), migrations, demo content, logins, 11 seeded orders
node demos/real-world/projects.mjs start   # the apps and one Liquid server per project
node demos/real-world/projects.mjs stop
```

Both were set up with `liquid init` (see each project's `liquid.config.json` and `git diff`). Each has a data connector
on its database; Medusa's is open to shoppers for public product tables and their own orders. Test logins: the Medusa
admin and customers in `medusa/liquid-test-login.json`, the Wagtail admin in `bakerydemo/readme.md`. Medusa's own
installer cannot run from a folder whose path contains spaces, so the starter is cloned by `clones.mjs` and set up by `projects.mjs`.

## Notes

- **Liquid tag placement.** In `<head>` via `index.html` (shadcn-admin, mosaic, virtual-grid, stress), `headTags` in `docs/docusaurus.config.js`, `astro-blog/src/components/BaseHead.astro`, and `django-admin/templates/admin/base_site.html` (`{% block extrahead %}`, so every admin page including login has it). material-kit uses `next/script` with `strategy="afterInteractive"` in `src/app/layout.tsx`; Next.js inserts that tag at the end of `<body>` after hydration, not in `<head>`. The stress app's iframe page deliberately has no tag.
- **django-admin login.** `django-admin/seed.json` holds the throwaway superuser (username `admin`, generated password). `manage.py seed_demo` (run by `start.sh`) creates the user from it, writes a new `seed.json` if it is missing, and inserts 80 rows (20 customers, 60 invoices) once. To reset, delete `db.sqlite3` (and `seed.json` for a new password).
- **Changes to the cloned repos** (in `patches/<app>.patch`, applied by `clones.mjs`; each clone keeps its upstream `.git`, so `git -C demos/real-world/<app> diff` shows them):
  - shadcn-admin: port 5201 in `vite.config.ts`; Google Fonts replaced by self-hosted `@fontsource-variable/inter` and `manrope`; generated local avatar images for the `/avatars/*` files the repo references but doesn't ship, and for the chat avatars that pointed at randomuser.me.
  - mosaic: port 5202; Google Fonts replaced by `@fontsource/inter`; `vite.config.js` had `define: { 'process.env': process.env }`, which inlines the whole server environment (any API keys in your shell) into the browser bundle, so it is now `{}`.
  - material-kit: Liquid `next/script`; `.env.local` with non-secret values; Next.js telemetry off.
- **Created apps.** docs is the stock `create-docusaurus classic --javascript` site (blog author avatars now served locally instead of from github.com). astro-blog is the stock `create astro --template blog`, plus `@astrojs/preact` and two small islands in `src/components/islands/` (the template on its own ships no islands). `--ignore-lock` keeps `astro dev` in the foreground: Astro 7 otherwise detaches into a background daemon when it detects it is run by an AI agent.
- **Dev-mode extras you will see in the DOM.** TanStack Router and React Query devtools buttons (shadcn-admin, bottom corners), the Next.js dev indicator (material-kit), and the Astro dev toolbar (astro-blog).
- Django 5.2's `RelatedObjectLookups.js` uses an `unload` listener that recent Chromium blocks with a console error; `django-admin/static/` serves a copy with the upstream Django 6 fix (`pagehide`).
- Installs: the three cloned repos use their pnpm lockfiles through `npx pnpm@12` (no global pnpm needed), the others use npm, Django uses `.venv` with pinned `requirements.txt`.
