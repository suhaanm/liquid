import { LitElement, html, css } from 'lit';
import { getJson } from '../lib/api.js';
import { money, formatDate, statusChip } from '../lib/format.js';
import { base } from '../lib/styles.js';

export class OpsOverviewPage extends LitElement {
  static properties = { stats: { state: true }, recent: { state: true }, error: { state: true } };
  static styles = [base, css`
    .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; }
    .columns { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(300px, 1fr); gap: 22px; align-items: start; }
    tbody tr:hover { background: var(--surface-2); }
    @media (max-width: 1000px) { .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } .columns { grid-template-columns: 1fr; } }
  `];

  constructor() {
    super();
    this.stats = null;
    this.recent = null;
    this.error = null;
  }

  connectedCallback() {
    super.connectedCallback();
    getJson('/api/stats').then((s) => { this.stats = s; }).catch(() => {});
    getJson('/api/orders').then((d) => { this.recent = d.orders.slice(0, 5); }).catch((e) => { this.error = e.message; });
  }

  render() {
    const s = this.stats;
    return html`
      <div class="stack">
        <div class="stats">
          <ops-stat-card label="Revenue" .value=${s ? money(s.revenue) : '—'} note="Excludes refunded orders"></ops-stat-card>
          <ops-stat-card label="Pending" tone="amber" .value=${s ? String(s.pending) : '—'} note="Waiting on payment"></ops-stat-card>
          <ops-stat-card label="Shipped" tone="green" .value=${s ? String(s.shipped) : '—'} note="Out the door"></ops-stat-card>
          <ops-stat-card label="Average order" tone="slate" .value=${s ? money(s.avgOrder) : '—'} note="Non-refunded orders"></ops-stat-card>
        </div>
        <div class="columns">
          <section class="card">
            <header class="card-head">
              <h2 class="card-title">Recent orders</h2>
              <a class="link" href="/orders">See all</a>
            </header>
            <table>
              <thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Date</th><th class="num">Amount</th></tr></thead>
              <tbody>
                ${this.recent === null
                  ? html`<tr class="empty-row"><td colspan="5">${this.error ? `Couldn't load orders (${this.error})` : 'Loading orders…'}</td></tr>`
                  : this.recent.map((o) => html`
                    <tr data-id=${o.id}>
                      <td><a class="order-id" href="/orders/${encodeURIComponent(o.id)}">${o.id}</a></td>
                      <td>${o.customer.name}</td>
                      <td>${statusChip(o.status)}</td>
                      <td class="muted">${formatDate(o.createdAt)}</td>
                      <td class="num">${money(o.amount)}</td>
                    </tr>`)}
              </tbody>
            </table>
          </section>
          <ops-activity-feed></ops-activity-feed>
        </div>
      </div>`;
  }
}
customElements.define('ops-overview-page', OpsOverviewPage);
