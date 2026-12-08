# Ops Desk – Flask + Jinja + HTMX (port 5106)

Liquid test fixture: the Ops Desk back office (see `../SPEC.md`) as a server-rendered Flask app.
Pages are Jinja templates; the orders table body, the search/status filters, column sorting, the
"Mark as shipped" action, the settings form and the Overview activity feed update through HTMX
partial swaps. htmx 2.0.11 is vendored in `static/htmx.min.js` (no internet needed at runtime).

## Start

```bash
./start.sh                  # release 1 on http://localhost:5106
DEMO_VERSION=2 ./start.sh   # release 2 (changed markup, same routes and API)
```

`start.sh` creates `.venv` in this folder on first run, installs the pinned `requirements.txt`, and
runs `app.py`. Optional env: `PORT` (default 5106), `HOST` (default 127.0.0.1).

## Routes

Pages: `/`, `/orders` (accepts `q`, `status`, `sort`, `dir`), `/orders/<id>`, `/settings`.
Any page accepts `?as=u_2` (sets the `demo_user` cookie).

JSON API (same as every Ops Desk stack): `GET /api/me`, `GET /api/orders?status=&q=&sort=&dir=`,
`GET /api/orders/<id>`, `POST /api/orders/<id>/ship`, `GET /api/stats`, `GET /api/activity`, `GET /api/fx`.

HTMX partials (all return HTML fragments):

| Request | Returns |
|---|---|
| `GET /orders/rows?q=&status=&sort=&dir=` | `<tr>` rows for the orders `<tbody>`, plus out-of-band swaps (wrapped in `<template>`) for the `<thead>` sort state, hidden sort inputs and the "N orders" footer. Sets `HX-Push-Url: /orders?…` so the URL follows the filters. |
| `GET /partials/activity` | `<li>` items for the activity feed (`hx-trigger="every 5s"` on the Overview). |
| `POST /orders/<id>/ship` | the order header (badge + actions) with `HX-Request`; a redirect to the detail page without it. |
| `POST /settings` | the "Saved" status text (cleared after 2 s by `static/app.js`). |

## Release 2 (`DEMO_VERSION=2`)

| | Release 1 | Release 2 |
|---|---|---|
| Nav label | `Orders` | `Sales orders` |
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Table wrapper | `div.panel.table-panel > table.data-table.orders-table#orders-table` | `section.card.sales-card > div.sales-card__scroll > table.grid.sales-grid#sales-table` |
| Table parts | `thead#orders-head`, `tbody#orders-body.orders-table__body`, `tr.orders-table__row`, footer `div.table-footer > span#orders-count` | `thead#sales-head`, `tbody#sales-body.sales-grid__body`, `tr.sales-grid__row`, footer `footer.sales-card__footer > span#sales-count` |
| Status badge | `<span class="badge badge-paid">Paid</span>` | `<mark class="pill pill--paid" data-status="paid">Paid</mark>` |
| Toolbar | `form#orders-filters.toolbar > div.toolbar__search > input#order-search.search-input` | `form#sales-filters.filter-bar > div.filter-bar__find > input#order-find.find-input` |
| Search placeholder | `Search orders` | `Find an order` |
| Status select | `select#status-filter.status-select` (direct child of the toolbar) | `select#status-filter.state-picker` inside `div.filter-bar__status` |

`<html data-demo-version="1|2">` and the sidebar footer ("Release 1.0" / "Release 2.0") show which
release is running.
