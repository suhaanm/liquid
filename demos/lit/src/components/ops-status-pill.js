import { LitElement, html, css } from 'lit';
import { STATUS_LABEL } from '../lib/format.js';

// v2 status pill: <ops-status-pill state="pending"> -> shadow: <mark class="pill pill-pending">
export class OpsStatusPill extends LitElement {
  static properties = { state: { type: String, reflect: true } };
  static styles = css`
    :host { display: inline-block; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 6px; border: 1px solid; background: transparent; font: 700 11px/16px var(--font); letter-spacing: 0.05em; text-transform: uppercase; white-space: nowrap; }
    .pill-pending { color: #9a5a05; border-color: #f0c98a; background: #fffaf2; }
    .pill-paid { color: #4535b8; border-color: #c5bff3; background: #f7f6ff; }
    .pill-shipped { color: #1d7148; border-color: #a9dcc0; background: #f3fbf6; }
    .pill-refunded { color: #6b6660; border-color: #d9d5cf; background: #faf9f7; }
  `;
  render() {
    return html`<mark class="pill pill-${this.state}" part="pill">${STATUS_LABEL[this.state] || this.state}</mark>`;
  }
}
customElements.define('ops-status-pill', OpsStatusPill);
