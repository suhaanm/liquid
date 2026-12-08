# Ops Desk: Angular demo (port 5108)

The Ops Desk back-office (see `../SPEC.md`) built with Angular 22: standalone components, the
Angular router with real URLs, zone.js change detection and default emulated view encapsulation
(component styles scoped with `_ngcontent-*` / `_nghost-*` attributes). It is a Liquid test fixture.

The API comes from the shared server in `../api` (port 5100). Start that first; the Angular dev
server proxies `/api` to `http://localhost:5100` (`proxy.conf.json`).

```bash
npm install   # first time only
npm start     # ng serve on http://localhost:5108
```

Version 2 (simulated release with markup changes):

```bash
DEMO_VERSION=2 npm start
```

`npm start` runs `scripts/write-demo-config.mjs` first (npm `prestart`), which writes
`src/app/demo-config.generated.ts` from `DEMO_VERSION`. `npm run build` does the same via `prebuild`.

## Notes

- The Liquid script tag is in `src/index.html` `<head>` (`data-project="angular"`).
- `?as=u_2` on any page sets the `demo_user` cookie before the app loads the current user from
  `/api/me` (cookies are shared across localhost ports, so the API sees it too).
- Order status badges are an `<app-status-badge>` component, so the badge element sits inside that
  host element.
- Click/keyboard updates render on Angular's next change-detection tick (event coalescing is on),
  so wait for the DOM rather than reading it synchronously after an event.

## Version 2 markup changes

| | Version 1 | Version 2 |
|---|---|---|
| Orders columns | Order, Customer, Status, Channel, Date, **Amount** (6th) | Order, Customer, **Total** (3rd), Status, Channel, Date |
| Table wrapper | `div.orders-card > table.orders-table` | `section.sales-panel > div.sales-panel__scroll > table.sales-grid` |
| Footer | `div.orders-footer > span.orders-count` "N orders" | `footer.sales-panel__foot > span.sales-panel__count` "N orders" |
| Status badge | `app-status-badge > span.status-pill.status-pill--paid` | `app-status-badge > em.state-tag[data-state="paid"]` |
| Toolbar / search | `div.orders-toolbar > div.search-field > input.search-input[placeholder="Search orders"]` | `div.filter-bar > div.filter-bar__search > input.filter-bar__input[placeholder="Find an order"]` |
| Status select | `div.orders-toolbar > select.status-filter` | `div.filter-bar > label.filter-bar__status > select.filter-bar__select` |
| Nav label | Orders | Sales orders |

Routes, API and behaviour are identical in both versions.
