import { LitElement, html, css } from 'lit';

export class OpsStatCard extends LitElement {
  static properties = { label: { type: String }, value: { type: String }, note: { type: String }, tone: { type: String, reflect: true } };
  static styles = css`
    :host { display: block; }
    .stat { box-sizing: border-box; position: relative; height: 100%; padding: 18px 20px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
    .stat::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 3px; background: var(--tone, var(--accent)); }
    :host([tone="amber"]) { --tone: #e2a33b; }
    :host([tone="green"]) { --tone: #3aa874; }
    :host([tone="slate"]) { --tone: #8a847c; }
    .label { color: var(--ink-2); font: 500 13px/1.4 var(--font); }
    .value { margin: 6px 0 2px; color: var(--ink); font: 650 26px/1.15 var(--font); letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
    .note { color: var(--ink-3); font: 12px/1.4 var(--font); }
  `;
  render() {
    return html`<div class="stat"><div class="label">${this.label}</div><div class="value">${this.value ?? '—'}</div><div class="note">${this.note}</div></div>`;
  }
}
customElements.define('ops-stat-card', OpsStatCard);
