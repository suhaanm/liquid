import { LitElement, html, css } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { getMe } from '../lib/api.js';
import { V2 } from '../lib/version.js';

const ICONS = {
  overview: html`<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 16.5v-6M8 16.5v-10M12.5 16.5v-7M17 16.5v-12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  orders: html`<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3.5h10l1 13H4zM7.5 6.5a2.5 2.5 0 0 0 5 0" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/></svg>`,
  settings: html`<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="2.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M10 3v2M10 15v2M3 10h2M15 10h2M5.1 5.1l1.4 1.4M13.5 13.5l1.4 1.4M5.1 14.9l1.4-1.4M13.5 6.5l1.4-1.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
};

const NAV = [
  { key: 'overview', href: '/', label: 'Overview' },
  { key: 'orders', href: '/orders', label: V2 ? 'Sales orders' : 'Orders' },
  { key: 'settings', href: '/settings', label: 'Settings' },
];

function resolve(pathname) {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/') return { nav: 'overview', title: 'Overview', view: () => html`<ops-overview-page></ops-overview-page>` };
  if (path === '/orders') return { nav: 'orders', title: 'Orders', view: () => html`<ops-orders-page></ops-orders-page>` };
  if (path === '/settings') return { nav: 'settings', title: 'Settings', view: () => html`<ops-settings-page></ops-settings-page>` };
  const m = path.match(/^\/orders\/([^/]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    return { nav: 'orders', title: 'Order details', view: () => html`<ops-order-page .orderId=${id}></ops-order-page>` };
  }
  return { nav: null, title: 'Page not found', view: () => html`<ops-not-found-page .path=${path}></ops-not-found-page>` };
}

// App shell + history-API router. Link clicks anywhere in the (nested, open) shadow trees
// bubble here as composed events; we read the real <a> from composedPath().
export class OpsApp extends LitElement {
  static properties = { path: { state: true }, user: { state: true } };

  static styles = css`
    :host {
      --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
      --bg: #f6f5f3;
      --surface: #ffffff;
      --surface-2: #faf9f7;
      --line: #e7e4df;
      --line-soft: #f0eeea;
      --line-strong: #d6d2cb;
      --ink: #1f1d1a;
      --ink-2: #6b6660;
      --ink-3: #a29d96;
      --accent: #5b4bd5;
      --accent-strong: #4a3bc0;
      --accent-tint: #eceafc;
      --radius: 14px;
      --shadow: 0 1px 2px rgba(31, 29, 26, 0.04), 0 1px 1px rgba(31, 29, 26, 0.02);
      display: block;
      min-height: 100vh;
      background: var(--bg);
      color: var(--ink);
      font: 14px/1.5 var(--font);
      -webkit-font-smoothing: antialiased;
    }
    .shell { display: grid; grid-template-columns: 248px minmax(0, 1fr); min-height: 100vh; }
    * { box-sizing: border-box; }
    a { color: inherit; }

    .rail { position: sticky; top: 0; display: flex; flex-direction: column; height: 100vh; padding: 22px 16px; border-right: 1px solid var(--line); background: var(--surface-2); }
    .brand { display: flex; align-items: center; gap: 11px; padding: 2px 10px 26px; color: var(--ink); text-decoration: none; }
    .brand-mark { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 10px; background: linear-gradient(135deg, #6d5ce6, #4a3bc0); color: #fff; box-shadow: 0 2px 6px rgba(74, 59, 192, 0.3); }
    .brand-mark svg { width: 18px; height: 18px; }
    .brand-name { font-size: 16px; font-weight: 700; letter-spacing: -0.015em; }
    .menu { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
    .menu-link { display: flex; align-items: center; gap: 11px; padding: 9px 12px; border-radius: 10px; color: var(--ink-2); font-weight: 550; text-decoration: none; }
    .menu-link svg { width: 18px; height: 18px; flex: none; }
    .menu-link:hover { background: #f0eeea; color: var(--ink); }
    .menu-link[aria-current="page"] { background: var(--surface); color: var(--accent); box-shadow: 0 0 0 1px var(--line), var(--shadow); }
    .rail-foot { margin-top: auto; padding: 12px; border-radius: 12px; background: var(--accent-tint); color: var(--accent-strong); font-size: 12px; line-height: 1.4; }
    .rail-foot strong { display: block; font-size: 13px; }

    .main { display: flex; flex-direction: column; min-width: 0; }
    .topbar { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 22px 36px 6px; }
    .title { margin: 0; font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
    .user { display: flex; align-items: center; gap: 10px; padding: 4px 14px 4px 4px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); font-weight: 550; }
    .avatar { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 50%; background: var(--accent-tint); color: var(--accent-strong); font-size: 12px; font-weight: 700; }
    .outlet { width: 100%; max-width: 1220px; padding: 18px 36px 56px; }

    @media (max-width: 760px) {
      .shell { grid-template-columns: 1fr; }
      .rail { position: static; height: auto; flex-direction: row; align-items: center; gap: 12px; padding: 12px; overflow-x: auto; }
      .brand { padding: 0; }
      .menu { flex-direction: row; }
      .rail-foot { display: none; }
      .topbar, .outlet { padding-left: 16px; padding-right: 16px; }
    }
  `;

  constructor() {
    super();
    this.path = window.location.pathname;
    this.user = null;
    this._onPop = () => { this.path = window.location.pathname; };
    this._onClick = (e) => this._interceptLink(e);
    this._onNavigate = (e) => this.navigate(e.detail);
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('popstate', this._onPop);
    this.addEventListener('click', this._onClick);
    this.addEventListener('ops-navigate', this._onNavigate);
    getMe().then((u) => { this.user = u; }).catch(() => { this.user = { name: 'Offline' }; });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('popstate', this._onPop);
    this.removeEventListener('click', this._onClick);
    this.removeEventListener('ops-navigate', this._onNavigate);
  }

  navigate(href) {
    const url = new URL(href, window.location.origin);
    if (url.pathname + url.search !== window.location.pathname + window.location.search) {
      history.pushState(null, '', url.pathname + url.search);
    }
    this.path = url.pathname;
    window.scrollTo(0, 0);
  }

  _interceptLink(e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.composedPath().find((n) => n instanceof HTMLAnchorElement && n.hasAttribute('href'));
    if (!a || a.target || a.hasAttribute('download')) return;
    const url = new URL(a.href, window.location.href);
    if (url.origin !== window.location.origin || url.pathname.startsWith('/api/')) return;
    e.preventDefault();
    this.navigate(url.pathname + url.search);
  }

  willUpdate(changed) {
    if (changed.has('path')) {
      this._route = resolve(this.path);
      document.title = `${this._route.title} · Ops Desk`;
    }
  }

  render() {
    const route = this._route;
    const initials = this.user?.name ? this.user.name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase() : '';
    return html`
      <div class="shell">
      <aside class="rail">
        <a class="brand" href="/">
          <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="10" cy="10" r="1.8" fill="currentColor"/></svg></span>
          <span class="brand-name">Ops Desk</span>
        </a>
        <nav aria-label="Main">
          <ul class="menu">
            ${NAV.map((item) => html`
              <li><a class="menu-link" href=${item.href} data-nav=${item.key} aria-current=${route.nav === item.key ? 'page' : 'false'}>${ICONS[item.key]}<span>${item.label}</span></a></li>`)}
          </ul>
        </nav>
        <div class="rail-foot"><strong>Holiday cut-off</strong>Ship by 18 Dec for delivery before the 24th.</div>
      </aside>
      <div class="main">
        <header class="topbar">
          <h1 class="title">${route.title}</h1>
          <div class="user">
            <span class="avatar" aria-hidden="true">${initials}</span>
            <span class="user-name">${this.user?.name ?? ' '}</span>
          </div>
        </header>
        <main class="outlet">${keyed(this.path, route.view())}</main>
      </div>
      </div>`;
  }
}
customElements.define('ops-app', OpsApp);
