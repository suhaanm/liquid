import { LitElement, html, css } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import { getJson } from '../lib/api.js';
import { ago } from '../lib/format.js';
import { base } from '../lib/styles.js';

const POLL_MS = 5000;

// Polls /api/activity every 5 seconds and re-renders.
export class OpsActivityFeed extends LitElement {
  static properties = { events: { state: true }, failed: { state: true } };
  static styles = [base, css`
    .live { display: inline-flex; align-items: center; gap: 6px; color: var(--accent); font-size: 12px; font-weight: 600; }
    .live i { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); animation: pulse 1.8s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: 0.3; transform: scale(0.8); } }
    ol { position: relative; padding: 4px 20px 16px; }
    li { position: relative; display: grid; grid-template-columns: 1fr auto; gap: 12px; padding: 9px 0 9px 22px; }
    li::before { content: ""; position: absolute; left: 3px; top: 15px; width: 8px; height: 8px; border-radius: 50%; background: var(--surface); border: 2px solid var(--line-strong); }
    li::after { content: ""; position: absolute; left: 7px; top: 27px; bottom: -9px; width: 2px; background: var(--line-soft); }
    li:last-child::after { display: none; }
    li:first-child::before { border-color: var(--accent); background: var(--accent); }
    .text { color: var(--ink); }
    time { color: var(--ink-3); font-size: 12px; white-space: nowrap; }
    .placeholder { padding: 12px 20px 20px; color: var(--ink-3); }
  `];

  constructor() {
    super();
    this.events = null;
    this.failed = false;
  }

  connectedCallback() {
    super.connectedCallback();
    this._poll();
    this._timer = setInterval(() => this._poll(), POLL_MS);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this._timer);
  }

  async _poll() {
    try {
      this.events = await getJson('/api/activity');
      this.failed = false;
    } catch {
      this.failed = true;
    }
  }

  render() {
    return html`
      <section class="card">
        <header class="card-head">
          <h2 class="card-title">Activity</h2>
          <span class="live"><i aria-hidden="true"></i>Live</span>
        </header>
        ${this.events === null
          ? html`<p class="placeholder">${this.failed ? 'Activity is unavailable right now.' : 'Loading activity…'}</p>`
          : html`<ol aria-live="polite">
              ${repeat(this.events, (e) => e.id, (e) => html`
                <li data-event-id=${e.id}>
                  <span class="text">${e.text}</span>
                  <time datetime=${e.at}>${ago(e.at)}</time>
                </li>`)}
            </ol>`}
      </section>`;
  }
}
customElements.define('ops-activity-feed', OpsActivityFeed);
