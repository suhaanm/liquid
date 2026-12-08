import { LitElement, html, css } from 'lit';
import { getJson, navigate } from '../lib/api.js';
import { money, formatDate, statusChip, CHANNEL_LABEL } from '../lib/format.js';
import { base } from '../lib/styles.js';
import { V2 } from '../lib/version.js';

const STATUSES = [['', 'All'], ['pending', 'Pending'], ['paid', 'Paid'], ['shipped', 'Shipped'], ['refunded', 'Refunded']];
const COLUMNS = V2
  ? [['id', 'Order'], ['customer', 'Customer'], ['amount', 'Total'], ['status', 'Status'], ['channel', 'Channel'], ['createdAt', 'Date']]
  : [['id', 'Order'], ['customer', 'Customer'], ['status', 'Status'], ['channel', 'Channel'], ['createdAt', 'Date'], ['amount', 'Amount']];
const VALUE = {
  id: (o) => o.id,
  customer: (o) => o.customer.name.toLowerCase(),
  status: (o) => o.status,
  channel: (o) => o.channel,
  createdAt: (o) => o.createdAt,
  amount: (o) => o.amount,
};
const searchIcon = html`<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m13.2 13.2 3.3 3.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;

export class OpsOrdersPage extends LitElement {
  static properties = {
    orders: { state: true }, error: { state: true }, q: { state: true }, status: { state: true },
    sortKey: { state: true }, sortDir: { state: true },
  };

  static styles = [base, css`
    /* v1 toolbar */
    .toolbar { display: flex; align-items: center; gap: 12px; padding: 16px 20px; }
    .search { position: relative; flex: 1; max-width: 360px; }
    .search svg, .filters-row__search svg { position: absolute; left: 12px; top: 50%; width: 16px; height: 16px; color: var(--ink-3); transform: translateY(-50%); pointer-events: none; }
    .search-box, .find-input { width: 100%; padding-left: 36px; }
    .status-filter, .filters-row__status { min-width: 150px; }
    /* v2 filters row */
    .filters-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; background: var(--surface-2); border-bottom: 1px solid var(--line); }
    .filters-row__search { position: relative; flex: 1; max-width: 420px; }
    .filters-row__status-wrap { display: flex; align-items: center; gap: 8px; color: var(--ink-2); font-size: 13px; }

    th[data-key] { cursor: pointer; user-select: none; }
    th[data-key]:hover { color: var(--ink); }
    th[data-key]::after { content: ""; display: inline-block; width: 12px; margin-left: 4px; color: var(--accent); }
    th.num[data-key]::after { width: 0; margin-left: 2px; }
    th[aria-sort="ascending"]::after { content: "↑"; }
    th[aria-sort="descending"]::after { content: "↓"; }
    th[aria-sort="ascending"], th[aria-sort="descending"] { color: var(--accent); }
    tbody tr[data-id] { cursor: pointer; }
    tbody tr[data-id]:hover { background: #f8f7ff; }
    tbody tr[data-id]:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
    .customer { display: block; font-weight: 550; }
    .company { display: block; color: var(--ink-3); font-size: 12px; }

    /* v1 container */
    .table-container { overflow-x: auto; }
    .result-count { padding: 12px 20px; border-top: 1px solid var(--line); color: var(--ink-2); font-size: 13px; }
    /* v2 container */
    .sales-panel__scroll { overflow-x: auto; }
    .sales-panel__scroll th { border-top: 0; }
    .sales-panel__footer { display: flex; justify-content: flex-end; padding: 12px 20px; border-top: 1px solid var(--line); background: var(--surface-2); color: var(--ink-2); font-size: 13px; font-weight: 600; }
  `];

  constructor() {
    super();
    this.orders = null;
    this.error = null;
    this.q = '';
    this.status = '';
    this.sortKey = null;
    this.sortDir = 'asc';
    this._seq = 0;
  }

  connectedCallback() {
    super.connectedCallback();
    this._load();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearTimeout(this._debounce);
  }

  async _load() {
    const seq = ++this._seq;
    const params = new URLSearchParams();
    if (this.status) params.set('status', this.status);
    if (this.q.trim()) params.set('q', this.q.trim());
    const qs = params.toString();
    try {
      const data = await getJson(`/api/orders${qs ? `?${qs}` : ''}`);
      if (seq !== this._seq) return;
      this.orders = data.orders;
      this.error = null;
    } catch (err) {
      if (seq === this._seq) this.error = err.message;
    }
  }

  _onSearch(e) {
    this.q = e.target.value;
    clearTimeout(this._debounce);
    this._debounce = setTimeout(() => this._load(), 200);
  }

  _onStatus(e) {
    this.status = e.target.value;
    this._load();
  }

  _sortBy(key) {
    if (this.sortKey === key) this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
    else { this.sortKey = key; this.sortDir = 'asc'; }
  }

  _open(e, id) {
    if (e.target.closest && e.target.closest('a')) return;
    navigate(this, `/orders/${encodeURIComponent(id)}`);
  }

  get _rows() {
    if (!this.orders) return [];
    if (!this.sortKey) return this.orders;
    const get = VALUE[this.sortKey];
    const dir = this.sortDir === 'asc' ? 1 : -1;
    return [...this.orders].sort((a, b) => (get(a) < get(b) ? -1 : get(a) > get(b) ? 1 : 0) * dir);
  }

  _cell(key, o) {
    switch (key) {
      case 'id': return html`<td><a class="order-id" href="/orders/${encodeURIComponent(o.id)}">${o.id}</a></td>`;
      case 'customer': return html`<td><span class="customer">${o.customer.name}</span><span class="company">${o.customer.company}</span></td>`;
      case 'status': return html`<td>${statusChip(o.status)}</td>`;
      case 'channel': return html`<td class="muted">${CHANNEL_LABEL[o.channel] || o.channel}</td>`;
      case 'createdAt': return html`<td class="muted">${formatDate(o.createdAt)}</td>`;
      case 'amount': return html`<td class="num">${money(o.amount)}</td>`;
      default: return html`<td></td>`;
    }
  }

  _table(tableClass) {
    const rows = this._rows;
    return html`
      <table class=${tableClass}>
        <thead>
          <tr>${COLUMNS.map(([key, label]) => html`
            <th data-key=${key} class=${key === 'amount' ? 'num' : ''}
                aria-sort=${this.sortKey === key ? (this.sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                @click=${() => this._sortBy(key)}>${label}</th>`)}</tr>
        </thead>
        <tbody>
          ${this.orders === null
            ? html`<tr class="empty-row"><td colspan="6">${this.error ? `Couldn't load orders (${this.error})` : 'Loading orders…'}</td></tr>`
            : rows.length === 0
              ? html`<tr class="empty-row"><td colspan="6">No orders match your filters.</td></tr>`
              : rows.map((o) => html`
                <tr data-id=${o.id} tabindex="0" @click=${(e) => this._open(e, o.id)} @keydown=${(e) => { if (e.key === 'Enter') this._open(e, o.id); }}>
                  ${COLUMNS.map(([key]) => this._cell(key, o))}
                </tr>`)}
        </tbody>
      </table>`;
  }

  get _count() {
    if (this.orders === null) return ' ';
    const n = this._rows.length;
    return `${n} ${n === 1 ? 'order' : 'orders'}`;
  }

  _statusOptions() {
    return STATUSES.map(([value, label]) => html`<option value=${value} ?selected=${this.status === value}>${label}</option>`);
  }

  render() {
    if (V2) {
      return html`
        <section class="card">
          <div class="filters-row">
            <div class="filters-row__search">
              ${searchIcon}
              <input class="control find-input" type="search" placeholder="Find an order" aria-label="Find an order" autocomplete="off" .value=${this.q} @input=${this._onSearch}>
            </div>
            <label class="filters-row__status-wrap">Status
              <select class="control filters-row__status" @change=${this._onStatus}>${this._statusOptions()}</select>
            </label>
          </div>
          <div class="sales-panel">
            <div class="sales-panel__scroll">${this._table('sales-table')}</div>
            <div class="sales-panel__footer">${this._count}</div>
          </div>
        </section>`;
    }
    return html`
      <section class="card">
        <div class="toolbar">
          <label class="search">
            ${searchIcon}
            <input class="control search-box" type="search" placeholder="Search orders" aria-label="Search orders" autocomplete="off" .value=${this.q} @input=${this._onSearch}>
          </label>
          <select class="control status-filter" aria-label="Filter by status" @change=${this._onStatus}>${this._statusOptions()}</select>
        </div>
        <div class="table-container">
          ${this._table('orders-grid')}
          <p class="result-count">${this._count}</p>
        </div>
      </section>`;
  }
}
customElements.define('ops-orders-page', OpsOrdersPage);
