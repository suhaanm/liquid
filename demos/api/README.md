# Ops Desk — shared JSON API (`demos/api`)

Plain `node:http`, no dependencies. Serves the Ops Desk API on **http://localhost:5100** for the
Vite single-page apps (they proxy `/api` here).

```sh
npm start            # = node server.mjs   (PORT=5100 by default)
```

`DEMO_VERSION=2 npm start` is accepted (the API itself is identical in v2; only `GET /` reports the version).

## Endpoints

| Method & path | Response |
|---|---|
| `GET /api/me` | current user: `users[0]` (Sam Rivera) by default; `users[1]` (Jo Park) with cookie `demo_user=u_2` or `?as=u_2` (which also sets the cookie; `?as=u_1` switches back) |
| `GET /api/orders?status=&q=&sort=&dir=` | `{ orders: [summary…], total }`, summary = order without `items`. `status` = pending/paid/shipped/refunded (empty or `all` = everything). `q` matches id, customer name, company (case-insensitive). `sort` = `createdAt` (default) / `amount` / `customer`. `dir` = `asc`/`desc`; default `desc` for createdAt and amount, `asc` for customer |
| `GET /api/orders/:id` | full order, or `404 { "error": "Order X not found" }` |
| `POST /api/orders/:id/ship` | sets status `shipped` (in memory only) and returns the order; 404 if missing |
| `GET /api/stats` | `{ revenue, pending, paid, shipped, refunded, avgOrder }` (revenue and avgOrder exclude refunded orders) |
| `GET /api/activity` | latest 8 events `[{ id, at, text }]`, newest first. A call made ≥4 s after the previous new event appends one new event (deterministic sequence) |
| `GET /api/fx` | the `fx` object |

Unknown `/api/*` paths return `404 { error }`; wrong methods return `405`. Data is loaded from
`demos/shared/orders.json` at startup; restart the server to reset state.

## Reusing the API in another server

`core.mjs` exports `createApi()`, which `demos/vanilla` and `demos/csp` embed:

```js
import { createApi } from '../api/core.mjs';
const api = createApi();                 // fresh in-memory state per call
http.createServer(async (req, res) => {
  if (await api.handle(req, res)) return; // handled /api/*
  api.applyUserSwitch(req, res);          // honour ?as=u_2 on page requests
  // ...serve pages
});
```

It also exposes `getOrder(id)`, `listOrders()`, `getStats()`, `userFor(req)` etc. for server-side use.
