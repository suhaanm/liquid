# Ops Desk: Next.js demo (port 5103)

The Ops Desk back-office (see `../SPEC.md`) built with Next.js 16 (App Router), React 19 and
Tailwind CSS 4. It is a Liquid test fixture: SSR + hydration, Tailwind utility classes only,
server components for the initial data and client components for the interactive parts.

```bash
npm install   # first time only
npm start     # next dev on http://localhost:5103
```

Version 2 (simulated release with markup changes):

```bash
DEMO_VERSION=2 npm start
```

Production build (optional): `npm run build && npm run start:prod` (also honours `DEMO_VERSION=2`,
read at request time).

## How it is put together

- `app/api/**/route.ts`: the spec's API as route handlers, backed by an in-memory store
  (`lib/store.ts`) loaded once from `../shared/orders.json` (override with `OPS_DESK_DATA=/path`).
- `proxy.ts`: `?as=u_2` on any URL sets the `demo_user` cookie (and the current request sees it).
- `app/layout.tsx`: app shell (sidebar + top bar) and the Liquid script via `next/script`
  (`strategy="afterInteractive"`, `data-project="next"`). Next injects it client-side after
  hydration (it ends up in `<body>`), plus a `<link rel="preload">` in the head.
- Server components render the first paint (stats, recent orders, orders table, order detail);
  client components handle filters, header sorting, the 5-second activity poll, Mark as shipped
  and the Settings form. Dates and times are formatted in UTC so SSR and hydration always match.

## Version 2 markup changes

| | Version 1 | Version 2 |
|---|---|---|
| Orders columns | Order, Customer, Status, Channel, Date, **Amount** (6th) | Order, Customer, **Total** (3rd), Status, Channel, Date |
| Table wrapper | `div.overflow-hidden.rounded-xl.border > table.min-w-full` | `section.rounded-2xl.ring-1 > div.overflow-x-auto > table.w-full.table-auto` |
| Status badge | `<span class="inline-flex rounded-full ring-1 ring-inset …">Paid</span>` | `<mark class="inline-flex rounded-md …"><i class="size-1.5 rounded-full …"></i>Paid</mark>` |
| Search | `div.rounded-xl.border.p-3 > div.relative > input[placeholder="Search orders"]` | `form[role="search"].rounded-full > input[placeholder="Find an order"]` |
| Nav label | Orders | Sales orders |
| Footer | `div.border-t.bg-slate-50 > span` "N orders" | `footer > span` "N orders" |

Routes, API and behaviour are identical in both versions.
