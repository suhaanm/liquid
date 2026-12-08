// In-memory data store for the Ops Desk API. Loaded once from
// demos/shared/orders.json; shipping an order mutates memory only.
// Server-only: imported by route handlers and server components.
import fs from 'node:fs';
import path from 'node:path';
import type { ActivityEvent, Fx, Order, OrderSummary, Stats, User } from './types';

interface Store {
  orders: Order[];
  users: User[];
  fx: Fx;
  events: ActivityEvent[];
  lastEventAt: number;
  seq: number;
}

const EVENT_EVERY_MS = 4000;

function dataFile(): string {
  return process.env.OPS_DESK_DATA ?? path.join(process.cwd(), '..', 'shared', 'orders.json');
}

function money(n: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}

const CARRIERS = ['DHL', 'UPS', 'FedEx', 'Royal Mail'];

// Plausible activity lines, picked deterministically from the order list.
const TEMPLATES: Array<(o: Order, n: number) => string> = [
  (o) => `${o.id} marked paid`,
  (o) => `New order from ${o.customer.company}`,
  (o, n) => `${o.id} shipped via ${CARRIERS[n % CARRIERS.length]}`,
  (o) => `Payment of ${money(o.amount)} received for ${o.id}`,
  (o) => `${o.customer.name} updated the delivery address on ${o.id}`,
  (o) => `Refund requested for ${o.id}`,
  (o) => `${o.id} packed and ready to ship`,
  (o) => `New order from ${o.customer.name} (${o.customer.company})`,
];

function makeEvent(s: Pick<Store, 'orders' | 'seq'>, at: number): ActivityEvent {
  const n = s.seq;
  const order = s.orders[(n * 7 + 3) % s.orders.length];
  const text = TEMPLATES[n % TEMPLATES.length](order, n);
  return { id: `evt-${n}`, at: new Date(at).toISOString(), text };
}

function load(): Store {
  const raw = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ dataFile(), 'utf8')) as { orders: Order[]; users: User[]; fx: Fx };
  const now = Date.now();
  const store: Store = { orders: raw.orders, users: raw.users, fx: raw.fx, events: [], lastEventAt: now, seq: 1 };
  // Seed 8 events spread over the last half hour (oldest first).
  for (let i = 7; i >= 0; i--) {
    store.events.push(makeEvent(store, now - (i * 4 + 1) * 60_000));
    store.seq++;
  }
  return store;
}

// Keep one store per server process (survives dev HMR and is shared between
// route handlers and server components).
const g = globalThis as unknown as { __opsDeskStore?: Store };
function db(): Store {
  if (!g.__opsDeskStore) g.__opsDeskStore = load();
  return g.__opsDeskStore;
}

export function currentUser(cookieValue?: string | null): User {
  const { users } = db();
  return users.find((u) => u.id === cookieValue) ?? users[0];
}

export function summary(order: Order): OrderSummary {
  const { items, ...rest } = order;
  return rest;
}

export interface OrderQuery {
  status?: string | null;
  q?: string | null;
  sort?: string | null;
  dir?: string | null;
}

export function listOrders(query: OrderQuery = {}): OrderSummary[] {
  const status = (query.status ?? '').toLowerCase();
  const q = (query.q ?? '').trim().toLowerCase();
  const sort = query.sort === 'amount' || query.sort === 'customer' ? query.sort : 'createdAt';
  const dir = query.dir === 'asc' || query.dir === 'desc' ? query.dir : sort === 'customer' ? 'asc' : 'desc';

  let rows = db().orders;
  if (status && status !== 'all') rows = rows.filter((o) => o.status === status);
  if (q) {
    rows = rows.filter(
      (o) =>
        o.id.toLowerCase().includes(q) ||
        o.customer.name.toLowerCase().includes(q) ||
        o.customer.company.toLowerCase().includes(q),
    );
  }
  const sorted = [...rows].sort((a, b) => {
    let c = 0;
    if (sort === 'amount') c = a.amount - b.amount;
    else if (sort === 'customer') c = a.customer.name.localeCompare(b.customer.name);
    else c = a.createdAt.localeCompare(b.createdAt);
    return dir === 'asc' ? c : -c;
  });
  return sorted.map(summary);
}

export function getOrder(id: string): Order | undefined {
  return db().orders.find((o) => o.id === id);
}

export function shipOrder(id: string): Order | undefined {
  const order = getOrder(id);
  if (order) order.status = 'shipped';
  return order;
}

export function getStats(): Stats {
  const { orders } = db();
  const count = (s: string) => orders.filter((o) => o.status === s).length;
  const billable = orders.filter((o) => o.status !== 'refunded');
  const revenue = Math.round(billable.reduce((sum, o) => sum + o.amount, 0) * 100) / 100;
  return {
    revenue,
    pending: count('pending'),
    paid: count('paid'),
    shipped: count('shipped'),
    refunded: count('refunded'),
    avgOrder: billable.length ? Math.round((revenue / billable.length) * 100) / 100 : 0,
  };
}

/** Latest 8 events, newest first. A call made >= 4s after the previous new event appends one. */
export function getActivity(): ActivityEvent[] {
  const s = db();
  const now = Date.now();
  if (now - s.lastEventAt >= EVENT_EVERY_MS) {
    s.events.push(makeEvent(s, now));
    s.seq++;
    s.lastEventAt = now;
    if (s.events.length > 50) s.events.splice(0, s.events.length - 50);
  }
  return s.events.slice(-8).reverse();
}

export function getFx(): Fx {
  return db().fx;
}
