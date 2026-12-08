import { VERSION, initShell, getJson, formatMoney, formatDate, statusBadge, escapeHtml, CHANNEL_LABEL } from './lib.js';

initShell();

// The v2 release renamed the toolbar/table markup; keep the selectors in one place.
const UI = VERSION === 2
  ? { search: '.filter-bar__query', status: '.filter-bar__status', heading: '.sales-grid__col', body: '.sales-grid__body', footer: '.sales-grid__summary', block: 'sales-grid', headingClass: 'sales-grid__col', rowClass: 'sales-grid__row', cellClass: 'sales-grid__cell', emptyClass: 'sales-grid__empty' }
  : { search: '.toolbar__input', status: '.toolbar__select', heading: '.orders-table__heading', body: '.orders-table__body', footer: '.orders-table__footer', block: 'orders-table', headingClass: 'orders-table__heading', rowClass: 'orders-table__row', cellClass: 'orders-table__cell', emptyClass: 'orders-table__empty' };

const COLUMNS = VERSION === 2
  ? ['id', 'customer', 'amount', 'status', 'channel', 'createdAt']
  : ['id', 'customer', 'status', 'channel', 'createdAt', 'amount'];

const search = document.querySelector(UI.search);
const statusSelect = document.querySelector(UI.status);
const tbody = document.querySelector(UI.body);
const footer = document.querySelector(UI.footer);
const headings = [...document.querySelectorAll(UI.heading)];

const state = { orders: [], sortKey: null, sortDir: 'asc', loading: true, error: null };

const cellFor = {
  id: (o) => `<td class="${UI.cellClass} ${UI.cellClass}--id"><a class="${UI.block}__link" href="/orders/${encodeURIComponent(o.id)}">${escapeHtml(o.id)}</a></td>`,
  customer: (o) => `<td class="${UI.cellClass}"><span class="${UI.block}__customer">${escapeHtml(o.customer.name)}</span><span class="${UI.block}__company">${escapeHtml(o.customer.company)}</span></td>`,
  status: (o) => `<td class="${UI.cellClass}">${statusBadge(o.status)}</td>`,
  channel: (o) => `<td class="${UI.cellClass} ${UI.cellClass}--muted">${escapeHtml(CHANNEL_LABEL[o.channel] || o.channel)}</td>`,
  createdAt: (o) => `<td class="${UI.cellClass} ${UI.cellClass}--muted">${formatDate(o.createdAt)}</td>`,
  amount: (o) => `<td class="${UI.cellClass} ${UI.cellClass}--numeric">${formatMoney(o.amount)}</td>`,
};

const sortValue = {
  id: (o) => o.id,
  customer: (o) => o.customer.name.toLowerCase(),
  status: (o) => o.status,
  channel: (o) => o.channel,
  createdAt: (o) => o.createdAt,
  amount: (o) => o.amount,
};

function sorted() {
  if (!state.sortKey) return state.orders;
  const get = sortValue[state.sortKey];
  const dir = state.sortDir === 'asc' ? 1 : -1;
  return [...state.orders].sort((a, b) => {
    const va = get(a), vb = get(b);
    return (va < vb ? -1 : va > vb ? 1 : 0) * dir;
  });
}

function render() {
  for (const th of headings) {
    const active = th.dataset.sort === state.sortKey;
    th.setAttribute('aria-sort', active ? (state.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    th.classList.toggle(`${UI.headingClass}--sorted`, active);
  }
  if (state.loading && !state.orders.length) {
    tbody.innerHTML = `<tr><td class="${UI.emptyClass}" colspan="6">Loading orders…</td></tr>`;
    return;
  }
  if (state.error) {
    tbody.innerHTML = `<tr><td class="${UI.emptyClass}" colspan="6">Couldn't load orders: ${escapeHtml(state.error)}</td></tr>`;
    footer.textContent = '';
    return;
  }
  const rows = sorted();
  tbody.innerHTML = rows.length
    ? rows.map((o) => `<tr class="${UI.rowClass}" data-id="${escapeHtml(o.id)}" tabindex="0">${COLUMNS.map((c) => cellFor[c](o)).join('')}</tr>`).join('')
    : `<tr><td class="${UI.emptyClass}" colspan="6">No orders match your filters.</td></tr>`;
  footer.textContent = `${rows.length} ${rows.length === 1 ? 'order' : 'orders'}`;
}

let requestSeq = 0;
async function load() {
  const seq = ++requestSeq;
  const params = new URLSearchParams();
  if (statusSelect.value) params.set('status', statusSelect.value);
  if (search.value.trim()) params.set('q', search.value.trim());
  state.loading = true;
  try {
    const qs = params.toString();
    const data = await getJson(`/api/orders${qs ? `?${qs}` : ''}`);
    if (seq !== requestSeq) return;
    state.orders = data.orders;
    state.error = null;
  } catch (err) {
    if (seq !== requestSeq) return;
    state.error = err.message;
  }
  state.loading = false;
  render();
}

let debounce;
search.addEventListener('input', () => {
  clearTimeout(debounce);
  debounce = setTimeout(load, 200);
});
statusSelect.addEventListener('change', load);

for (const th of headings) {
  th.addEventListener('click', () => {
    const key = th.dataset.sort;
    if (state.sortKey === key) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
    else { state.sortKey = key; state.sortDir = 'asc'; }
    render();
  });
}

const open = (tr) => { window.location.href = `/orders/${encodeURIComponent(tr.dataset.id)}`; };
tbody.addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr || e.target.closest('a')) return;
  open(tr);
});
tbody.addEventListener('keydown', (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (tr && e.key === 'Enter') open(tr);
});

render();
load();
