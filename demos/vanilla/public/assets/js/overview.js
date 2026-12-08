import { initShell, getJson, formatMoney, formatDate, timeAgo, statusBadge, escapeHtml } from './lib.js';

initShell();

const POLL_MS = 5000;

async function loadStats() {
  try {
    const s = await getJson('/api/stats');
    const values = { revenue: formatMoney(s.revenue), pending: String(s.pending), shipped: String(s.shipped), avgOrder: formatMoney(s.avgOrder) };
    for (const [key, value] of Object.entries(values)) {
      const el = document.querySelector(`[data-stat="${key}"]`);
      if (el) el.textContent = value;
    }
  } catch {
    document.querySelectorAll('[data-stat]').forEach((el) => { el.textContent = '—'; });
  }
}

async function loadRecent() {
  const body = document.querySelector('.recent-orders__body');
  try {
    const { orders } = await getJson('/api/orders?sort=createdAt&dir=desc');
    body.innerHTML = orders.slice(0, 5).map((o) => `
      <tr class="recent-orders__row" data-id="${escapeHtml(o.id)}">
        <td class="recent-orders__cell"><a class="recent-orders__link" href="/orders/${encodeURIComponent(o.id)}">${escapeHtml(o.id)}</a></td>
        <td class="recent-orders__cell">${escapeHtml(o.customer.name)}</td>
        <td class="recent-orders__cell">${statusBadge(o.status)}</td>
        <td class="recent-orders__cell recent-orders__cell--muted">${formatDate(o.createdAt)}</td>
        <td class="recent-orders__cell recent-orders__cell--numeric">${formatMoney(o.amount)}</td>
      </tr>`).join('');
  } catch (err) {
    body.innerHTML = `<tr><td class="recent-orders__empty" colspan="5">Couldn't load orders: ${escapeHtml(err.message)}</td></tr>`;
  }
}

const list = document.querySelector('.activity__list');
let events = [];

function renderActivity() {
  if (!events.length) {
    list.innerHTML = '<li class="activity__item activity__item--placeholder">No activity yet.</li>';
    return;
  }
  list.innerHTML = events.map((e) => `
    <li class="activity__item" data-event-id="${escapeHtml(e.id)}">
      <span class="activity__dot" aria-hidden="true"></span>
      <p class="activity__text">${escapeHtml(e.text)}</p>
      <time class="activity__time" datetime="${escapeHtml(e.at)}">${timeAgo(e.at)}</time>
    </li>`).join('');
}

async function pollActivity() {
  try {
    events = await getJson('/api/activity');
  } catch {
    // keep the last good list; try again on the next tick
  }
  renderActivity();
}

loadStats();
loadRecent();
pollActivity();
setInterval(pollActivity, POLL_MS);
