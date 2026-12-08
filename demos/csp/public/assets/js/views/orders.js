import { VERSION, getJson, money, shortDate, statusTag, esc, CHANNEL } from '../lib.js';

const OPTIONS = '<option value="">All</option><option value="pending">Pending</option><option value="paid">Paid</option><option value="shipped">Shipped</option><option value="refunded">Refunded</option>';
const SEARCH_ICON = '<svg class="field-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m13.2 13.2 3.3 3.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';

const LABEL = { id: 'Order', customer: 'Customer', status: 'Status', channel: 'Channel', createdAt: 'Date', amount: VERSION === 2 ? 'Total' : 'Amount' };
const COLUMNS = VERSION === 2
  ? ['id', 'customer', 'amount', 'status', 'channel', 'createdAt']
  : ['id', 'customer', 'status', 'channel', 'createdAt', 'amount'];

// v1 and v2 ship different markup for the toolbar and the table container.
const TEMPLATE = VERSION === 2
  ? {
      html: (head) => `
        <section class="panel">
          <div class="query-bar" role="search">
            <div class="query-bar-field">${SEARCH_ICON}<input class="query-input" type="search" placeholder="Find an order" aria-label="Find an order" autocomplete="off"></div>
            <div class="query-bar-filters"><select class="query-status" aria-label="Status">${OPTIONS}</select></div>
          </div>
          <div class="ledger">
            <div class="ledger-frame">
              <table class="ledger-table">
                <thead><tr>${head}</tr></thead>
                <tbody class="ledger-rows"></tbody>
              </table>
            </div>
            <div class="ledger-meta"><span class="ledger-count"></span></div>
          </div>
        </section>`,
      search: '.query-input', status: '.query-status', body: '.ledger-rows', count: '.ledger-count',
    }
  : {
      html: (head) => `
        <section class="panel">
          <div class="table-tools">
            <div class="search-field">${SEARCH_ICON}<input class="search-input" type="search" placeholder="Search orders" aria-label="Search orders" autocomplete="off"></div>
            <select class="status-select" aria-label="Status">${OPTIONS}</select>
          </div>
          <div class="table-wrap">
            <table class="data-table orders-table">
              <thead><tr>${head}</tr></thead>
              <tbody class="orders-rows"></tbody>
            </table>
          </div>
          <div class="table-foot"><span class="row-count"></span></div>
        </section>`,
      search: '.search-input', status: '.status-select', body: '.orders-rows', count: '.row-count',
    };

const CELL = {
  id: (o) => `<td><a class="id-link" href="/orders/${encodeURIComponent(o.id)}">${esc(o.id)}</a></td>`,
  customer: (o) => `<td><span class="cust-name">${esc(o.customer.name)}</span><span class="cust-company">${esc(o.customer.company)}</span></td>`,
  status: (o) => `<td>${statusTag(o.status)}</td>`,
  channel: (o) => `<td class="muted">${esc(CHANNEL[o.channel] || o.channel)}</td>`,
  createdAt: (o) => `<td class="muted">${shortDate(o.createdAt)}</td>`,
  amount: (o) => `<td class="num">${money(o.amount)}</td>`,
};

const VALUE = {
  id: (o) => o.id,
  customer: (o) => o.customer.name.toLowerCase(),
  status: (o) => o.status,
  channel: (o) => o.channel,
  createdAt: (o) => o.createdAt,
  amount: (o) => o.amount,
};

export function mount(root) {
  const head = COLUMNS.map((k) => `<th class="sortable${k === 'amount' ? ' num' : ''}" data-key="${k}" aria-sort="none">${LABEL[k]}</th>`).join('');
  root.innerHTML = TEMPLATE.html(head);
  const search = root.querySelector(TEMPLATE.search);
  const status = root.querySelector(TEMPLATE.status);
  const body = root.querySelector(TEMPLATE.body);
  const count = root.querySelector(TEMPLATE.count);
  const ths = [...root.querySelectorAll('th[data-key]')];

  let rows = [];
  let sortKey = null;
  let sortDir = 'asc';
  let seq = 0;
  let alive = true;
  let debounce;

  function draw() {
    ths.forEach((th) => {
      const on = th.dataset.key === sortKey;
      th.classList.toggle('is-sorted', on);
      th.setAttribute('aria-sort', on ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    });
    let list = rows;
    if (sortKey) {
      const get = VALUE[sortKey];
      const d = sortDir === 'asc' ? 1 : -1;
      list = [...rows].sort((a, b) => (get(a) < get(b) ? -1 : get(a) > get(b) ? 1 : 0) * d);
    }
    body.innerHTML = list.length
      ? list.map((o) => `<tr class="clickable" data-id="${esc(o.id)}" tabindex="0">${COLUMNS.map((k) => CELL[k](o)).join('')}</tr>`).join('')
      : `<tr><td class="table-empty" colspan="${COLUMNS.length}">No orders match these filters.</td></tr>`;
    count.textContent = `${list.length} ${list.length === 1 ? 'order' : 'orders'}`;
  }

  async function load() {
    const mine = ++seq;
    const qs = new URLSearchParams();
    if (status.value) qs.set('status', status.value);
    if (search.value.trim()) qs.set('q', search.value.trim());
    try {
      const data = await getJson(`/api/orders${qs.toString() ? `?${qs}` : ''}`);
      if (!alive || mine !== seq) return;
      rows = data.orders;
      draw();
    } catch (err) {
      if (!alive || mine !== seq) return;
      body.innerHTML = `<tr><td class="table-empty" colspan="${COLUMNS.length}">Couldn't load orders (${esc(err.message)})</td></tr>`;
      count.textContent = '';
    }
  }

  body.innerHTML = `<tr><td class="table-empty" colspan="${COLUMNS.length}">Loading orders…</td></tr>`;
  search.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(load, 200); });
  status.addEventListener('change', load);
  ths.forEach((th) => th.addEventListener('click', () => {
    if (sortKey === th.dataset.key) sortDir = sortDir === 'asc' ? 'desc' : 'asc';
    else { sortKey = th.dataset.key; sortDir = 'asc'; }
    draw();
  }));
  const open = (tr) => window.dispatchEvent(new CustomEvent('ops:navigate', { detail: `/orders/${encodeURIComponent(tr.dataset.id)}` }));
  body.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (tr && !e.target.closest('a')) open(tr);
  });
  body.addEventListener('keydown', (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (tr && e.key === 'Enter') open(tr);
  });
  load();

  return () => { alive = false; clearTimeout(debounce); };
}
