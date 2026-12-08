import { LitElement, html, css } from 'lit';
import { getJson } from '../lib/api.js';
import { money, formatDate, statusChip, CHANNEL_LABEL, COUNTRY } from '../lib/format.js';
import { base } from '../lib/styles.js';

export class OpsOrderPage extends LitElement {
  static properties = { orderId: { type: String }, order: { state: true }, error: { state: true }, notFound: { state: true }, shipping: { state: true } };
  static styles = [base, css`
    .back { display: inline-flex; align-items: center; gap: 6px; align-self: flex-start; color: var(--ink-2); font-weight: 600; text-decoration: none; }
    .back:hover { color: var(--accent); }
    .back svg { width: 16px; height: 16px; }
    .hero { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 20px 22px; }
    .hero-title { display: flex; align-items: center; gap: 12px; }
    .hero-id { font-family: var(--mono); font-size: 21px; font-weight: 700; letter-spacing: -0.01em; }
    .hero-meta { margin-top: 4px; color: var(--ink-2); }
    .grid { display: grid; grid-template-columns: minmax(260px, 1fr) minmax(0, 2fr); gap: 22px; align-items: start; }
    dl { padding: 0 20px 14px; }
    .row { display: flex; justify-content: space-between; gap: 16px; padding: 10px 0; border-top: 1px solid var(--line-soft); }
    dt { color: var(--ink-2); }
    dd { font-weight: 550; text-align: right; overflow-wrap: anywhere; }
    tfoot td { border-top: 1px solid var(--line); font-weight: 700; }
    .error { padding: 14px 18px; border: 1px solid #f3c9c4; border-radius: 12px; background: #fdf3f2; color: #a8322a; font-weight: 550; }
    @media (max-width: 1000px) { .grid { grid-template-columns: 1fr; } }
  `];

  constructor() {
    super();
    this.order = null;
    this.error = null;
    this.notFound = false;
    this.shipping = false;
  }

  connectedCallback() {
    super.connectedCallback();
    this._load();
  }

  async _load() {
    try {
      this.order = await getJson(`/api/orders/${encodeURIComponent(this.orderId)}`);
    } catch (err) {
      if (err.status === 404) this.notFound = true;
      else this.error = err.message;
    }
  }

  async _ship() {
    this.shipping = true;
    try {
      this.order = await getJson(`/api/orders/${encodeURIComponent(this.orderId)}/ship`, { method: 'POST' });
      this.error = null;
    } catch (err) {
      this.error = `Couldn't mark as shipped (${err.message})`;
    } finally {
      this.shipping = false;
    }
  }

  render() {
    const o = this.order;
    return html`
      <div class="stack">
        <a class="back" href="/orders"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12 5 7 10l5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>Back to orders</a>
        ${this.notFound ? html`<p class="error" role="alert">Order ${this.orderId} not found.</p>` : html`
          <section class="card hero">
            <div>
              <div class="hero-title"><h2 class="hero-id">${this.orderId}</h2>${o ? statusChip(o.status) : ''}</div>
              <p class="hero-meta">${o ? `Placed ${formatDate(o.createdAt)} · ${CHANNEL_LABEL[o.channel] || o.channel} · ${o.items.length} ${o.items.length === 1 ? 'item' : 'items'}` : 'Loading order…'}</p>
            </div>
            ${o && o.status !== 'shipped' ? html`
              <button class="btn btn-primary" type="button" ?disabled=${this.shipping} @click=${this._ship}>${this.shipping ? 'Shipping…' : 'Mark as shipped'}</button>` : ''}
          </section>
          ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : ''}
          <div class="grid">
            <section class="card">
              <header class="card-head"><h3 class="card-title">Customer</h3></header>
              <dl>
                <div class="row"><dt>Name</dt><dd>${o?.customer.name ?? '—'}</dd></div>
                <div class="row"><dt>Email</dt><dd>${o?.customer.email ?? '—'}</dd></div>
                <div class="row"><dt>Company</dt><dd>${o?.customer.company ?? '—'}</dd></div>
                <div class="row"><dt>Country</dt><dd>${o ? (COUNTRY[o.country] ? `${COUNTRY[o.country]} (${o.country})` : o.country) : '—'}</dd></div>
              </dl>
            </section>
            <section class="card">
              <header class="card-head"><h3 class="card-title">Items</h3></header>
              <table>
                <thead><tr><th>Item</th><th>SKU</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Line total</th></tr></thead>
                <tbody>
                  ${(o?.items ?? []).map((it) => html`
                    <tr>
                      <td>${it.name}</td>
                      <td class="muted mono">${it.sku}</td>
                      <td class="num">${it.qty}</td>
                      <td class="num">${money(it.price)}</td>
                      <td class="num">${money(it.qty * it.price)}</td>
                    </tr>`)}
                </tbody>
                <tfoot><tr><td colspan="4">Order total</td><td class="num">${o ? money(o.amount) : '—'}</td></tr></tfoot>
              </table>
            </section>
          </div>`}
      </div>`;
  }
}
customElements.define('ops-order-page', OpsOrderPage);
