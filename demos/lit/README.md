# Ops Desk — Lit (`demos/lit`)

Lit 3 web components built with Vite. Every screen renders inside **open shadow roots**, nested
several levels deep: `<ops-app>` → page element (`<ops-orders-page>` …) → `<ops-status-badge>` /
`<ops-stat-card>` / `<ops-activity-feed>`. History-API routing (`/`, `/orders`, `/orders/:id`,
`/settings`) is handled by `<ops-app>`.

The app needs the shared API on port 5100; Vite proxies `/api` there.

```sh
npm start                    # http://localhost:5107  (installs deps on first run; needs the API running)
DEMO_VERSION=2 npm start     # the "v2 release" markup (VITE_DEMO_VERSION=2 also works; read at dev/build time)
npm run start:all            # convenience: starts ../api (5100) and Vite together
```

Start the API separately with `cd ../api && npm start`. `?as=u_2` on any page sets the
`demo_user` cookie (a small Vite middleware), so `/api/me` returns Jo Park. Vite listens on
`localhost` (use `http://localhost:5107`, not `127.0.0.1`, on machines where localhost is IPv6).

## Version 2 markup changes (all inside shadow roots)

| | v1 | v2 |
|---|---|---|
| Nav label (`ops-app` shadow) | `a.menu-link[data-nav="orders"]` "Orders" | "Sales orders" |
| Search input (`ops-orders-page` shadow) | `div.toolbar > label.search > input.search-box`, placeholder "Search orders" | `div.filters-row > div.filters-row__search > input.find-input`, placeholder "Find an order" |
| Status filter | `select.status-filter` | `label.filters-row__status-wrap > select.filters-row__status` |
| Table container | `div.table-container > table.orders-grid` | `div.sales-panel > div.sales-panel__scroll > table.sales-table` |
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Footer | `p.result-count` "48 orders" | `div.sales-panel__footer` "48 orders" |
| Status badge (everywhere) | `<ops-status-badge status="pending">` → shadow `<span class="badge badge--pending">Pending</span>` | `<ops-status-pill state="pending">` → shadow `<mark class="pill pill-pending">Pending</mark>` (CSS uppercases it visually) |

Header cells are `th[data-key]` and rows `tr[data-id]` in both versions.
