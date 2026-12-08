import { getJson, money, shortDate, relativeTime, statusTag, esc } from '../lib.js';

const POLL_MS = 5000;

export function mount(root) {
  root.innerHTML = `
    <div class="kpi-row">
      <div class="kpi"><span class="kpi-label">Revenue</span><strong class="kpi-value" data-kpi="revenue">—</strong><span class="kpi-note">Excluding refunds</span></div>
      <div class="kpi"><span class="kpi-label">Pending</span><strong class="kpi-value" data-kpi="pending">—</strong><span class="kpi-note">Need payment</span></div>
      <div class="kpi"><span class="kpi-label">Shipped</span><strong class="kpi-value" data-kpi="shipped">—</strong><span class="kpi-note">Left the warehouse</span></div>
      <div class="kpi"><span class="kpi-label">Average order</span><strong class="kpi-value" data-kpi="avgOrder">—</strong><span class="kpi-note">Non-refunded orders</span></div>
    </div>
    <div class="split">
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Recent orders</h2>
          <a class="text-link" href="/orders">All orders →</a>
        </div>
        <table class="data-table recent-table">
          <thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Date</th><th class="num">Amount</th></tr></thead>
          <tbody id="recent-body"><tr><td class="table-empty" colspan="5">Loading…</td></tr></tbody>
        </table>
      </section>
      <section class="panel">
        <div class="panel-head">
          <h2 class="panel-title">Activity</h2>
          <span class="live-tag">Live</span>
        </div>
        <ul class="feed" id="activity-feed" aria-live="polite"><li class="feed-empty">Loading…</li></ul>
      </section>
    </div>`;

  let alive = true;

  getJson('/api/stats').then((s) => {
    if (!alive) return;
    const v = { revenue: money(s.revenue), pending: s.pending, shipped: s.shipped, avgOrder: money(s.avgOrder) };
    for (const [k, val] of Object.entries(v)) root.querySelector(`[data-kpi="${k}"]`).textContent = val;
  }).catch(() => {});

  getJson('/api/orders').then(({ orders }) => {
    if (!alive) return;
    root.querySelector('#recent-body').innerHTML = orders.slice(0, 5).map((o) => `
      <tr data-id="${esc(o.id)}">
        <td><a class="id-link" href="/orders/${encodeURIComponent(o.id)}">${esc(o.id)}</a></td>
        <td>${esc(o.customer.name)}</td>
        <td>${statusTag(o.status)}</td>
        <td class="muted">${shortDate(o.createdAt)}</td>
        <td class="num">${money(o.amount)}</td>
      </tr>`).join('');
  }).catch((err) => {
    if (alive) root.querySelector('#recent-body').innerHTML = `<tr><td class="table-empty" colspan="5">Couldn't load orders (${esc(err.message)})</td></tr>`;
  });

  const feed = root.querySelector('#activity-feed');
  async function poll() {
    try {
      const events = await getJson('/api/activity');
      if (!alive) return;
      feed.innerHTML = events.length
        ? events.map((e) => `
          <li class="feed-item" data-event-id="${esc(e.id)}">
            <span class="feed-marker" aria-hidden="true"></span>
            <span class="feed-text">${esc(e.text)}</span>
            <time class="feed-time" datetime="${esc(e.at)}">${relativeTime(e.at)}</time>
          </li>`).join('')
        : '<li class="feed-empty">Nothing yet.</li>';
    } catch {
      /* keep showing the last good feed */
    }
  }
  poll();
  const timer = setInterval(poll, POLL_MS);

  return () => { alive = false; clearInterval(timer); };
}
