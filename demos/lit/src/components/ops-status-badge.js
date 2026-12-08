import { LitElement, html, css } from 'lit';
import { STATUS_LABEL } from '../lib/format.js';

// v1 status badge: <ops-status-badge status="pending"> -> shadow: <span class="badge badge--pending">
export class OpsStatusBadge extends LitElement {
  static properties = { status: { type: String, reflect: true } };
  static styles = css`
    :host { display: inline-block; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font: 600 12px/16px var(--font); white-space: nowrap; }
    .badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
    .badge--pending { background: #fdf0dc; color: #9a5a05; }
    .badge--paid { background: #e8e6fb; color: #4535b8; }
    .badge--shipped { background: #e1f4ea; color: #1d7148; }
    .badge--refunded { background: #efedea; color: #6b6660; }
  `;
  render() {
    return html`<span class="badge badge--${this.status}" part="badge">${STATUS_LABEL[this.status] || this.status}</span>`;
  }
}
customElements.define('ops-status-badge', OpsStatusBadge);
