// Ops Desk shared API logic (no dependencies, node:http compatible).
//
// Usage:
//   import { createApi } from '../api/core.mjs';
//   const api = createApi();
//   http.createServer(async (req, res) => {
//     if (await api.handle(req, res)) return;   // handled an /api/* request
//     api.applyUserSwitch(req, res);            // honour ?as=u_2 on pages
//     ...serve pages...
//   });
//
// Every call to createApi() loads demos/shared/orders.json fresh and keeps its own
// in-memory state, so each server that embeds the API has independent state.

import { readFileSync } from 'node:fs';

const DATA_URL = new URL('../shared/orders.json', import.meta.url);
const COOKIE = 'demo_user';
const ACTIVITY_INTERVAL_MS = 4000;
const ACTIVITY_LIMIT = 8;

export function loadData() {
  return JSON.parse(readFileSync(DATA_URL, 'utf8'));
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

export function sendJson(res, status, body, headers = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(json);
}

// Deterministic pseudo-random generator so the activity stream is reproducible.
function makeRng(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
}

const round2 = (n) => Math.round(n * 100) / 100;

export function createApi({ data = loadData(), now = () => Date.now() } = {}) {
  const orders = structuredClone(data.orders);
  const users = structuredClone(data.users);
  const fx = structuredClone(data.fx);
  const byId = new Map(orders.map((o) => [o.id, o]));
  const rng = makeRng(20261207);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];

  // ---- activity feed -------------------------------------------------------
  const companies = [...new Set(orders.map((o) => o.customer.company))];
  const templates = [
    (o) => `${o.id} marked paid`,
    (o) => `New order from ${o.customer.company}`,
    (o) => `${o.id} shipped to ${o.customer.name}`,
    (o) => `Payment received for ${o.id}`,
    (o) => `Refund requested for ${o.id}`,
    () => `New order from ${pick(companies)}`,
    (o) => `${o.customer.name} updated the delivery address on ${o.id}`,
    (o) => `Invoice sent for ${o.id}`,
  ];
  let eventSeq = 100;
  const makeEvent = (at) => ({ id: `evt_${++eventSeq}`, at: new Date(at).toISOString(), text: pick(templates)(pick(orders)) });
  const startedAt = now();
  const activity = [];
  for (const minsAgo of [64, 47, 33, 21, 14, 9, 5, 2]) activity.push(makeEvent(startedAt - minsAgo * 60_000));
  let lastNewEventAt = startedAt;

  function getActivity() {
    const t = now();
    if (t - lastNewEventAt >= ACTIVITY_INTERVAL_MS) {
      activity.push(makeEvent(t));
      lastNewEventAt = t;
      if (activity.length > 200) activity.splice(0, activity.length - 200);
    }
    return activity.slice(-ACTIVITY_LIMIT).reverse(); // newest first
  }

  // ---- users ---------------------------------------------------------------
  const findUser = (id) => users.find((u) => u.id === id);

  // Returns the user for this request. `?as=<id>` wins over the cookie.
  function userFor(req, url = new URL(req.url, 'http://localhost')) {
    const as = url.searchParams.get('as');
    if (as && findUser(as)) return findUser(as);
    const cookie = parseCookies(req.headers.cookie)[COOKIE];
    return findUser(cookie) || users[0];
  }

  // If the request carries a valid `?as=<id>`, set the demo_user cookie on the response.
  // Call this for page requests (and it is called for API requests automatically).
  function applyUserSwitch(req, res, url = new URL(req.url, 'http://localhost')) {
    const as = url.searchParams.get('as');
    if (as && findUser(as)) {
      const prev = res.getHeader('Set-Cookie');
      const cookie = `${COOKIE}=${encodeURIComponent(as)}; Path=/; SameSite=Lax`;
      res.setHeader('Set-Cookie', prev ? [].concat(prev, cookie) : cookie);
    }
    return userFor(req, url);
  }

  // ---- orders --------------------------------------------------------------
  const summary = ({ items, ...rest }) => rest;

  function listOrders({ status = '', q = '', sort = 'createdAt', dir = '' } = {}) {
    let list = orders;
    const st = String(status || '').toLowerCase();
    if (st && st !== 'all') list = list.filter((o) => o.status === st);
    const needle = String(q || '').trim().toLowerCase();
    if (needle) {
      list = list.filter((o) =>
        o.id.toLowerCase().includes(needle) ||
        o.customer.name.toLowerCase().includes(needle) ||
        o.customer.company.toLowerCase().includes(needle));
    }
    const key = ['createdAt', 'amount', 'customer'].includes(sort) ? sort : 'createdAt';
    const direction = dir === 'asc' || dir === 'desc' ? dir : key === 'customer' ? 'asc' : 'desc';
    const value = (o) => (key === 'customer' ? o.customer.name.toLowerCase() : key === 'amount' ? o.amount : o.createdAt);
    const sorted = [...list].sort((a, b) => {
      const va = value(a), vb = value(b);
      const c = va < vb ? -1 : va > vb ? 1 : a.id.localeCompare(b.id);
      return direction === 'asc' ? c : -c;
    });
    return { orders: sorted.map(summary), total: sorted.length };
  }

  const getOrder = (id) => byId.get(id) || null;

  function shipOrder(id) {
    const o = byId.get(id);
    if (!o) return null;
    o.status = 'shipped';
    return o;
  }

  function getStats() {
    const counts = { pending: 0, paid: 0, shipped: 0, refunded: 0 };
    let revenue = 0, counted = 0;
    for (const o of orders) {
      counts[o.status] = (counts[o.status] || 0) + 1;
      if (o.status !== 'refunded') { revenue += o.amount; counted++; }
    }
    return { revenue: round2(revenue), ...counts, avgOrder: counted ? round2(revenue / counted) : 0 };
  }

  // ---- HTTP ----------------------------------------------------------------
  // Handles /api/* requests. Resolves to true when the request was handled.
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (path !== '/api' && !path.startsWith('/api/')) return false;

    // Drain any request body (none of the endpoints need one).
    if (req.method !== 'GET' && req.method !== 'HEAD') { for await (const _ of req) { /* discard */ } }

    const user = applyUserSwitch(req, res, url);
    const isGet = req.method === 'GET' || req.method === 'HEAD';
    const notAllowed = () => sendJson(res, 405, { error: 'Method not allowed' });

    if (path === '/api/me') return isGet ? sendJson(res, 200, user) : notAllowed(), true;
    if (path === '/api/orders') {
      if (!isGet) return notAllowed(), true;
      const p = url.searchParams;
      sendJson(res, 200, listOrders({ status: p.get('status'), q: p.get('q'), sort: p.get('sort'), dir: p.get('dir') }));
      return true;
    }
    let m = path.match(/^\/api\/orders\/([^/]+)$/);
    if (m) {
      if (!isGet) return notAllowed(), true;
      const o = getOrder(decodeURIComponent(m[1]));
      o ? sendJson(res, 200, o) : sendJson(res, 404, { error: `Order ${decodeURIComponent(m[1])} not found` });
      return true;
    }
    m = path.match(/^\/api\/orders\/([^/]+)\/ship$/);
    if (m) {
      if (req.method !== 'POST') return notAllowed(), true;
      const o = shipOrder(decodeURIComponent(m[1]));
      o ? sendJson(res, 200, o) : sendJson(res, 404, { error: `Order ${decodeURIComponent(m[1])} not found` });
      return true;
    }
    if (path === '/api/stats') return isGet ? sendJson(res, 200, getStats()) : notAllowed(), true;
    if (path === '/api/activity') return isGet ? sendJson(res, 200, getActivity()) : notAllowed(), true;
    if (path === '/api/fx') return isGet ? sendJson(res, 200, fx) : notAllowed(), true;

    sendJson(res, 404, { error: `No API route for ${req.method} ${url.pathname}` });
    return true;
  }

  return { handle, applyUserSwitch, userFor, listOrders, getOrder, shipOrder, getStats, getActivity, users, fx };
}
