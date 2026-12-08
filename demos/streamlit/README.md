# Ops Desk – Streamlit (port 5110)

Liquid test fixture: the Ops Desk back office (see `../SPEC.md`) as a Streamlit data app reading
`../shared/orders.json` directly (in memory, shared by all sessions; shipping mutates memory only).
Streamlit cannot take a script tag, so there is no Liquid hook here; Liquid reaches it through its proxy.

## Start

```bash
./start.sh                  # release 1 on http://localhost:5110
DEMO_VERSION=2 ./start.sh   # release 2 (renamed labels/columns/containers, same features)
```

`start.sh` creates `.venv` in this folder on first run, installs the pinned `requirements.txt`
(Streamlit 1.68.0 and its resolved dependencies), and runs
`streamlit run app.py --server.headless true --browser.gatherUsageStats false --server.port 5110`.
`.streamlit/config.toml` adds the theme, binds to 127.0.0.1, and sets `browser.serverAddress` so
Streamlit skips its startup lookup of the machine's external IP. Nothing needs internet at runtime.

## Screens

| URL | Screen |
|---|---|
| `/` | Overview: 4 metrics (Revenue, Pending, Shipped, Average order), Activity feed (an `st.fragment(run_every=5)` that re-reads the activity; a new event is added when ≥4 s have passed since the last one, as in `GET /api/activity`), Recent orders (latest 5) |
| `/orders` | Orders: search (live, filters as you type) and status select (All, Pending, Paid, Shipped, Refunded); `st.dataframe` with Order, Customer, Status, Channel, Date (`29 Nov 2026`), Amount (`$1,234.00`); "N orders" footer. Click a column header to sort (client-side). Click any cell to open the order |
| `/orders?id=ORD-1036` | Order detail: id + status badge, **Mark as shipped** (hidden once shipped), Customer card, Items table, "Back to Orders" |
| `/settings` | Form: Display name, Email notifications, Timezone, **Save** (shows "Saved" for 2 s) |

The sidebar has the "Ops Desk" brand and nav links (`st.page_link`); the top bar shows the page title
and the current user. `?as=u_2` on any page switches to Jo Park and sets the `demo_user` cookie; the
cookie is read on later visits (`?as=u_1` switches back).

## Release 2 (`DEMO_VERSION=2`)

Streamlit generates its own DOM, so the release-2 changes are made through labels, column order and
container/widget keys (each key becomes a `st-key-<key>` class on the element):

| | Release 1 | Release 2 |
|---|---|---|
| Nav label | `Orders` | `Sales orders` |
| Columns | Order, Customer, Status, Channel, Date, **Amount** | Order, Customer, **Total**, Status, Channel, Date |
| Toolbar | `.st-key-orders_toolbar` (horizontal block) | `.st-key-sales_filter_bar` (bordered card) > `.st-key-sales_filter_fields` |
| Search | `.st-key-order_search input`, label "Search", placeholder `Search orders` | `.st-key-find_order input`, label "Find", placeholder `Find an order` |
| Status select | `.st-key-status_filter` | `.st-key-sales_status` |
| Table wrapper | `.st-key-orders_table > … .st-key-orders_grid [data-testid=stDataFrame]` | `.st-key-sales_grid_card` (bordered) > `.st-key-sales_grid_wrap` > `.st-key-sales_grid_table [data-testid=stDataFrame]` |
| Count footer | `.st-key-orders_table .od-count` | `.st-key-sales_grid_card .od-count` |
| Status in tables | coloured chip (`MultiselectColumn`) | coloured text (pandas Styler) |
| Detail badge | `st.badge` → `<span class="stMarkdownBadge">Shipped</span>` inside `[data-testid=stMarkdownContainer]` | `<mark class="od-pill od-pill--shipped" data-status="shipped">` |

The sidebar footer reads "Release 1.0 · Streamlit" or "Release 2.0 · Streamlit".

## Notes for browser tests

- The grid is a canvas (glide-data-grid). Its accessible mirror (`[role=columnheader]`, `[role=row]`,
  `[role=gridcell]`) holds the header labels and the raw values of the visible rows.
- Use realistic clicks on the grid: move the mouse over it first and give the click a duration
  (e.g. `mouse.click(x, y, { delay: 100 })`). Glide ignores a click that has no pointer move before it
  after a re-render, and a zero-duration click on a header sorts and also selects a cell, which opens an order.
- Loading a sub-page URL directly (e.g. `/orders`) makes Streamlit's frontend probe
  `/orders/_stcore/health` and `/orders/_stcore/host-config` first, which log two 404s in the console.
  That is Streamlit's own behaviour.
