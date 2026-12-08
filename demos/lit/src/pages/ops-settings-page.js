import { LitElement, html, css } from 'lit';
import { getMe } from '../lib/api.js';
import { base } from '../lib/styles.js';

const ZONES = ['UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Asia/Kolkata', 'Asia/Tokyo'];

export class OpsSettingsPage extends LitElement {
  static properties = { displayName: { state: true }, saved: { state: true } };
  static styles = [base, css`
    .card { max-width: 640px; }
    form { display: flex; flex-direction: column; gap: 20px; padding: 6px 20px 20px; }
    .field { display: flex; flex-direction: column; gap: 6px; }
    label { font-weight: 600; }
    .control { width: 100%; max-width: 360px; }
    .check { display: flex; align-items: flex-start; gap: 10px; }
    .check input { width: 16px; height: 16px; margin: 3px 0 0; accent-color: var(--accent); }
    .hint { color: var(--ink-2); font-size: 13px; font-weight: 400; }
    .actions { display: flex; align-items: center; gap: 12px; padding-top: 16px; border-top: 1px solid var(--line); }
    .saved { display: inline-flex; align-items: center; gap: 6px; color: #1d7148; font-weight: 600; }
  `];

  constructor() {
    super();
    this.displayName = '';
    this.saved = false;
  }

  connectedCallback() {
    super.connectedCallback();
    getMe().then((me) => { if (!this.displayName) this.displayName = me.name; }).catch(() => {});
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearTimeout(this._timer);
  }

  _submit(e) {
    e.preventDefault();
    this.saved = true;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => { this.saved = false; }, 2000);
  }

  render() {
    return html`
      <section class="card">
        <header class="card-head">
          <div>
            <h2 class="card-title">Preferences</h2>
            <p class="card-sub">Personal settings for your Ops Desk account.</p>
          </div>
        </header>
        <form @submit=${this._submit} novalidate>
          <div class="field">
            <label for="display-name">Display name</label>
            <input class="control" id="display-name" name="displayName" type="text" autocomplete="name" .value=${this.displayName} @input=${(e) => { this.displayName = e.target.value; }}>
          </div>
          <div class="check">
            <input id="email-notifications" name="emailNotifications" type="checkbox" checked>
            <label for="email-notifications">Email notifications<br><span class="hint">Alerts for orders that need your attention.</span></label>
          </div>
          <div class="field">
            <label for="timezone">Timezone</label>
            <select class="control" id="timezone" name="timezone">
              ${ZONES.map((z) => html`<option value=${z} ?selected=${z === 'Europe/London'}>${z}</option>`)}
            </select>
          </div>
          <div class="actions">
            <button class="btn btn-primary" type="submit">Save</button>
            <span class="saved" role="status">${this.saved ? 'Saved' : ''}</span>
          </div>
        </form>
      </section>`;
  }
}
customElements.define('ops-settings-page', OpsSettingsPage);
