import { LitElement, html, css } from 'lit';
import { base } from '../lib/styles.js';

export class OpsNotFoundPage extends LitElement {
  static properties = { path: { type: String } };
  static styles = [base, css`
    .card { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; padding: 28px; }
    code { font-family: var(--mono); font-size: 0.9em; padding: 2px 6px; border-radius: 6px; background: var(--surface-2); }
  `];
  render() {
    return html`
      <section class="card">
        <h2 class="card-title">Nothing lives at <code>${this.path}</code></h2>
        <p class="muted">Check the address or head back to the overview.</p>
        <a class="btn btn-ghost" href="/">Go to Overview</a>
      </section>`;
  }
}
customElements.define('ops-not-found-page', OpsNotFoundPage);
