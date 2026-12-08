# Ops Desk — React

React 19 + Vite + react-router, styled with **CSS Modules** (hashed class names such as
`_toolbar_vvk6b_4`). The Overview activity feed polls every 5 s and re-renders the page.
One of the Liquid test fixtures described in [`../SPEC.md`](../SPEC.md).

## Start

```sh
npm install   # first time only
npm start     # http://localhost:5102
```

The app calls the shared API, which Vite proxies from `/api` to `http://localhost:5100`. Start that
first: `node ../api/server.mjs` (or `npm start` in `../api`).

- **Version 2:** `DEMO_VERSION=2 npm start` (`VITE_DEMO_VERSION=2` works too, and so does `npm run start:v2`).
- **Switch user:** open any page with `?as=u_2` (Jo Park). This sets the `demo_user` cookie. `?as=u_1` switches back.
- Port 5102 is fixed (`strictPort`). `OPS_DESK_API_URL` optionally points the proxy at a different API.

## Routes

`/` Overview · `/orders` Orders · `/orders/:id` order detail · `/settings` Settings. All routes use real
URLs (history API).

## What Version 2 changes (Orders page)

| | Version 1 | Version 2 |
|---|---|---|
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Toolbar | `div._toolbar_* > div._searchWrap_* > input._search_*` above the card | `section._ordersPanel_* > div._filterBar_* > label._findField_* > input._findInput_*` inside the card |
| Placeholder | `Search orders` | `Find an order` |
| Table wrapper | `div._tableCard_* > table._table_*` | `section._ordersPanel_* > div._panelScroll_* > table._ledger_*` (extra wrapper div) |
| Rows | `tr._row_*` | `tr._ledgerRow_*` |
| Footer | `div._tableFooter_*` | `div._panelFooter_*` |
| Status badge (everywhere) | `<span class="_badge_* _pending_*">` | `<mark class="_pill_* _pillPending_*">` |
| Nav label | `Orders` | `Sales orders` |
