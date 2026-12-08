# Ops Desk demo apps (test fixtures for Liquid)

Liquid lets each signed-in person change a web app by typing a request. These demo apps are the
fixtures we test it against. Every app implements the **same small back-office product, "Ops Desk"**,
in a different stack, with deliberately different markup and styling conventions, so changes have to
work across very different DOMs.

They are fixtures, but they must look like real, tidy products (not bare HTML), work fully, and start
with one command.

## Data and API (identical in every stack)

Data lives in `demos/shared/orders.json` (`{ orders, users, fx }`, 48 orders). Load it at startup and
keep state in memory (shipping an order mutates memory only).

| Method & path | Response |
|---|---|
| `GET /api/me` | the current user: `users[0]` by default; `users[1]` when the cookie `demo_user=u_2` is set or `?as=u_2` is passed to any page (which sets the cookie) |
| `GET /api/orders?status=&q=&sort=&dir=` | `{ orders: [summary...], total }` where summary = order without `items`. `q` matches id, customer name, company (case-insensitive). `sort` in `createdAt` (default, desc) / `amount` / `customer` |
| `GET /api/orders/:id` | the full order, 404 `{error}` if missing |
| `POST /api/orders/:id/ship` | sets status `shipped`, returns the order |
| `GET /api/stats` | `{ revenue, pending, paid, shipped, refunded, avgOrder }` (revenue excludes refunded) |
| `GET /api/activity` | the latest 8 events `[{ id, at, text }]`; every call made ≥4s after the previous new event appends one plausible new event ("ORD-1012 marked paid", "New order from Kite & Co") |
| `GET /api/fx` | the `fx` object |

## Screens (same routes everywhere)

App shell: a left sidebar with the brand "Ops Desk" and nav links **Overview** (`/`), **Orders** (`/orders`),
**Settings** (`/settings`); a top bar with the page title and the current user's name (from `/api/me`).

1. **Overview `/`**: four stat cards (Revenue, Pending, Shipped, Average order), an **Activity** feed that
   polls `/api/activity` every 5 seconds and re-renders, and a "Recent orders" table of the latest 5.
2. **Orders `/orders`**: a toolbar with a search input (placeholder "Search orders") and a status select
   (All, Pending, Paid, Shipped, Refunded); a table with columns **Order, Customer, Status, Channel, Date, Amount**
   (Amount right-aligned, formatted `$1,234.00`; Status as a coloured badge; Date like `29 Nov 2026`).
   Clicking a column header sorts client-side; clicking a row opens the detail page. A footer shows "N orders".
   Data comes from `/api/orders` (fetch on load and when filters change).
3. **Order detail `/orders/:id`**: id + status badge, a **Mark as shipped** button (hidden when shipped)
   that calls the POST endpoint and updates the page, a customer card (name, email, company, country),
   an items table (Item, SKU, Qty, Price, Line total) and a back link to Orders.
4. **Settings `/settings`**: a form (Display name, Email notifications checkbox, Timezone select, Save
   button that shows "Saved" for 2 seconds; no persistence needed).

Client-side navigation in single-page apps must use real URLs (history API), not hash routes, except where noted.

## Version 2 (simulates the app shipping an update)

When started with env `DEMO_VERSION=2` (for Vite apps `VITE_DEMO_VERSION=2` is also fine, read at
build/dev time), the same app ships with markup changes a real release might make, so user changes that
relied on the old markup break and must be repaired:

- the Amount column header becomes **Total**, and the Amount column moves to be the 3rd column;
- the orders table's container/wrapper elements and class names change (rename classes, add a wrapper div);
- the status badge uses a different class name / element;
- the search input moves into a differently-named toolbar element and its placeholder becomes "Find an order";
- the nav label "Orders" becomes **Sales orders**.

Routes, API and features stay the same.

## Liquid hook

Put this in the document head (or the stack's equivalent), exactly once, with the app's stack name:

```html
<script src="http://localhost:4400/liquid.js" data-project="STACK" async></script>
```

It is harmless when the Liquid server is not running. Do not build anything else for Liquid.

## Stacks, folders and ports

| Folder | Stack | Port | Conventions that make it a hard case |
|---|---|---|---|
| `demos/api` | Node (no framework, `node:http`) shared JSON API | 5100 | serves the API above for the Vite SPAs (they proxy `/api` to it) |
| `demos/vanilla` | static HTML + vanilla JS, served by its own tiny node server with the API | 5101 | BEM class names, multi-page (real page loads per route) |
| `demos/react` | React 19 + Vite + react-router | 5102 | CSS Modules (hashed class names), frequent re-renders, live polling |
| `demos/next` | Next.js App Router, own route handlers for the API | 5103 | SSR + hydration, Tailwind utility classes, server components + client components |
| `demos/vue` | Vue 3 + Vite + vue-router | 5104 | scoped styles (`data-v-*` attributes) |
| `demos/svelte` | Svelte 5 + Vite (simple client router) | 5105 | scoped hashed `svelte-*` classes |
| `demos/flask` | Python Flask + Jinja + HTMX, own API | 5106 | server-rendered pages, HTMX partial swaps for the table, filters and activity feed |
| `demos/lit` | Lit web components + Vite | 5107 | everything inside open shadow roots |
| `demos/angular` | Angular (standalone components) | 5108 | emulated encapsulation (`_ngcontent-*` attributes), zone change detection |
| `demos/csp` | Node server, vanilla JS, strict Content-Security-Policy with a per-request nonce | 5109 | `script-src 'nonce-…' 'strict-dynamic'`; the Liquid script tag must carry the nonce; also allow `http://localhost:4400` in `connect-src` and `style-src` |
| `demos/streamlit` | Python Streamlit data app reading the same JSON | 5110 | React-rendered, re-renders on every interaction; cannot take a script tag (Liquid reaches it via its proxy) |

Each folder has: a `README.md` with the one start command, a start script (`npm start` or `./start.sh`),
`DEMO_VERSION=2` support, and nothing that needs internet at runtime.
The SPAs' Vite config proxies `/api` to `http://localhost:5100` so API calls are same-origin.
Python apps use a local virtualenv inside their folder (`.venv`), created by `./start.sh` if missing.
