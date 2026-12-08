# Ops Desk — Svelte

Svelte 5 (runes) + Vite, with a small history-API router (`src/lib/router.svelte.js`). Styles are
Svelte-scoped, so elements carry hashed `svelte-*` classes. One of the Liquid test fixtures
described in [`../SPEC.md`](../SPEC.md).

## Start

```sh
npm install   # first time only
npm start     # http://localhost:5105
```

The app calls the shared API, which Vite proxies from `/api` to `http://localhost:5100`. Start that
first: `node ../api/server.mjs` (or `npm start` in `../api`).

- **Version 2:** `DEMO_VERSION=2 npm start` (`VITE_DEMO_VERSION=2` works too, and so does `npm run start:v2`).
- **Switch user:** open any page with `?as=u_2` (Jo Park). This sets the `demo_user` cookie. `?as=u_1` switches back.
- Port 5105 is fixed (`strictPort`). `OPS_DESK_API_URL` optionally points the proxy at a different API.

## Routes

`/` Overview · `/orders` Orders · `/orders/:id` order detail · `/settings` Settings. The router uses
`pushState`/`popstate`, and same-origin `<a href>` clicks become client-side navigations.

## What Version 2 changes (Orders page)

| | Version 1 | Version 2 |
|---|---|---|
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Toolbar | `div.bar > label.search > input.search-input` above the table | `div.sheet > div.controls > span.find > input.find-input` inside the sheet |
| Placeholder | `Search orders` | `Find an order` |
| Table wrapper | `div.grid-wrap > table.grid` | `div.sheet > div.sheet-body > table.sheet-table` (extra wrapper div) |
| Header cells / rows | `th.col` / `tr.line` | `th.head` / `tr.entry` |
| Footer | `div.count` | `div.sheet-foot` |
| Status badge (everywhere) | `<span class="badge pending">` | `<b class="tag tag-pending">` |
| Nav label | `Orders` | `Sales orders` |
