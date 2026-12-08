# Ops Desk — vanilla (`demos/vanilla`)

Static, multi-page HTML + vanilla JS (ES modules) with **BEM** class names. Every route is a real
page load. A tiny `node:http` server serves the pages, the assets and the shared API
(`../api/core.mjs`, embedded, so nothing else needs to run).

```sh
npm start                    # http://localhost:5101
DEMO_VERSION=2 npm start     # the "v2 release" markup
```

Routes: `/` (Overview), `/orders`, `/orders/:id`, `/settings`. `?as=u_2` on any page switches the
user to Jo Park (cookie). API: `/api/*` as described in `../api/README.md`.

Layout: `views/*.html` are the pages; the server only resolves `<!--#include name-->` partials,
`<!--v1-->…<!--/v1-->` / `<!--v2-->…<!--/v2-->` blocks, `{{version}}`/`{{orderId}}`, and marks the
active sidebar link. Page scripts live in `public/assets/js/`, styles in `public/assets/css/app.css`.
A missing order (`/orders/NOPE`) and unknown paths return HTTP 404 with a styled page.

## Version 2 markup changes

| | v1 | v2 |
|---|---|---|
| Nav label | `.sidebar__label` "Orders" | "Sales orders" |
| Search input | `.toolbar > label.toolbar__search > input.toolbar__input`, placeholder "Search orders" | `.filter-bar > .filter-bar__search-box > input.filter-bar__query`, placeholder "Find an order" |
| Status filter | `select.toolbar__select` | `.filter-bar__filters > select.filter-bar__status` |
| Table container | `div.orders-table > table.orders-table__table` | `section.sales-grid > div.sales-grid__viewport > table.sales-grid__table` |
| Header cells / rows / cells | `th.orders-table__heading`, `tbody.orders-table__body`, `tr.orders-table__row`, `td.orders-table__cell` | `th.sales-grid__col`, `tbody.sales-grid__body`, `tr.sales-grid__row`, `td.sales-grid__cell` |
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Footer | `footer.orders-table__footer` "48 orders" | `div.sales-grid__summary` "48 orders" |
| Status badge (everywhere) | `<span class="badge badge--pending">Pending</span>` | `<mark class="status-pill status-pill--pending">Pending</mark>` |

`<html data-demo-version="1|2">` tells you which version is running.
