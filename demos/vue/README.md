# Ops Desk — Vue

Vue 3 + Vite + vue-router. Components use **`<style scoped>`**, so every element carries a `data-v-*`
attribute and the CSS selectors are scoped to it. One of the Liquid test fixtures described in
[`../SPEC.md`](../SPEC.md).

## Start

```sh
npm install   # first time only
npm start     # http://localhost:5104
```

The app calls the shared API, which Vite proxies from `/api` to `http://localhost:5100`. Start that
first: `node ../api/server.mjs` (or `npm start` in `../api`).

- **Version 2:** `DEMO_VERSION=2 npm start` (`VITE_DEMO_VERSION=2` works too, and so does `npm run start:v2`).
- **Switch user:** open any page with `?as=u_2` (Jo Park). This sets the `demo_user` cookie. `?as=u_1` switches back.
- Port 5104 is fixed (`strictPort`). `OPS_DESK_API_URL` optionally points the proxy at a different API.

## Routes

`/` Overview · `/orders` Orders · `/orders/:id` order detail · `/settings` Settings. All routes use real
URLs (`createWebHistory`).

Table headers, stat labels and v1 status badges are upper-cased with CSS `text-transform`. The DOM
text keeps its normal case (`Amount`, `Pending`).

## What Version 2 changes (Orders page)

| | Version 1 | Version 2 |
|---|---|---|
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Toolbar | `div.orders-toolbar > div.orders-toolbar__search > input.orders-toolbar__input` above the table | `section.sales-ledger > div.ledger-filters > div.ledger-filters__query > input.ledger-filters__input` inside the ledger |
| Placeholder | `Search orders` | `Find an order` |
| Status select | `select.orders-toolbar__status` | `select.ledger-filters__status` |
| Table wrapper | `div.orders-table-wrap > table.orders-table` | `section.sales-ledger > div.sales-ledger__scroller > table.sales-ledger__table` (extra wrapper div) |
| Header cells / rows | `th.orders-table__heading` / `tr.orders-table__row` | `th.sales-ledger__col` / `tr.sales-ledger__entry` |
| Footer | `p.orders-table-wrap__count` | `footer.sales-ledger__footer` |
| Status badge (everywhere) | `<span class="status-badge status-badge--pending">` | `<em class="state-chip state-chip--pending">` |
| Nav label | `Orders` | `Sales orders` |
