# Ops Desk — strict CSP (`demos/csp`)

Vanilla JS single-page app (history-API routing, ES modules) served by a `node:http` server that
sends a strict Content-Security-Policy with a **fresh nonce on every HTML response**. Embeds the
shared API (`../api/core.mjs`), so nothing else needs to run.

```sh
npm start                    # http://localhost:5109
DEMO_VERSION=2 npm start     # the "v2 release" markup
```

Policy (per request, `XYZ` = new random nonce):

```
default-src 'self'; script-src 'nonce-XYZ' 'strict-dynamic'; style-src 'self' 'nonce-XYZ' http://localhost:4400; connect-src 'self' http://localhost:4400; img-src 'self' data:
```

- Every `<script>` in the shell carries the nonce: the Liquid tag and the app entry module
  (`/assets/js/app.js`, whose static imports inherit the nonce). There is also one nonce'd inline
  `<style>` with the theme tokens.
- No inline event handlers, no `style=""` attributes, no `eval`; listeners are attached in JS.
- Routes `/`, `/orders`, `/orders/:id`, `/settings` all return the shell (404 status for an
  unknown path or a missing order id); the client router renders the view into `#view`.
- `?as=u_2` switches the user to Jo Park (cookie). API: `/api/*` as in `../api/README.md`.

## Version 2 markup changes

| | v1 | v2 |
|---|---|---|
| Nav label | `a.nav-item[data-route="orders"]` "Orders" | "Sales orders" |
| Search input | `div.table-tools > div.search-field > input.search-input`, placeholder "Search orders" | `div.query-bar[role=search] > div.query-bar-field > input.query-input`, placeholder "Find an order" |
| Status filter | `select.status-select` | `div.query-bar-filters > select.query-status` |
| Table container | `div.table-wrap > table.data-table.orders-table > tbody.orders-rows` | `div.ledger > div.ledger-frame > table.ledger-table > tbody.ledger-rows` |
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Footer | `div.table-foot > span.row-count` "48 orders" | `div.ledger-meta > span.ledger-count` "48 orders" |
| Status badge (everywhere) | `<span class="tag tag-pending">Pending</span>` | `<strong class="state-chip state-pending">Pending</strong>` |

Header cells are `th.sortable[data-key]` and rows `tr.clickable[data-id]` in both versions.
`<html data-demo-version="1|2">` tells you which version is running.
