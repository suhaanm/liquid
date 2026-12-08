// Ops Desk (csp): shell + history-API router. Loaded by a nonce-carrying module script;
// the static imports below inherit that nonce, which is what 'strict-dynamic' needs.
import { currentUser } from './lib.js';
import * as overview from './views/overview.js';
import * as orders from './views/orders.js';
import * as order from './views/order.js';
import * as settings from './views/settings.js';
import * as notFound from './views/not-found.js';

const ROUTES = [
  { pattern: /^\/$/, nav: 'overview', title: 'Overview', view: overview },
  { pattern: /^\/orders$/, nav: 'orders', title: 'Orders', view: orders },
  { pattern: /^\/orders\/([^/]+)$/, nav: 'orders', title: 'Order details', view: order },
  { pattern: /^\/settings$/, nav: 'settings', title: 'Settings', view: settings },
];

const viewEl = document.getElementById('view');
const titleEl = document.getElementById('page-title');
let cleanup = null;

function match(pathname) {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  for (const r of ROUTES) {
    const m = path.match(r.pattern);
    if (m) return { ...r, params: m.slice(1).map(decodeURIComponent) };
  }
  return { nav: null, title: 'Page not found', view: notFound, params: [path] };
}

function render() {
  if (typeof cleanup === 'function') cleanup();
  cleanup = null;
  const route = match(window.location.pathname);
  titleEl.textContent = route.title;
  document.title = `${route.title} · Ops Desk`;
  document.querySelectorAll('.nav-item').forEach((a) => {
    const active = a.dataset.route === route.nav;
    a.classList.toggle('is-active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  viewEl.replaceChildren();
  cleanup = route.view.mount(viewEl, ...route.params);
}

export function navigate(href, { replace = false } = {}) {
  if (replace) history.replaceState(null, '', href);
  else history.pushState(null, '', href);
  render();
  window.scrollTo(0, 0);
}

// Intercept same-origin link clicks (no inline handlers anywhere - CSP forbids them).
document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest('a[href]');
  if (!a || a.target || a.hasAttribute('download')) return;
  const url = new URL(a.href, window.location.href);
  if (url.origin !== window.location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/assets/')) return;
  e.preventDefault();
  if (url.pathname + url.search !== window.location.pathname + window.location.search) navigate(url.pathname + url.search);
});
window.addEventListener('popstate', render);
window.addEventListener('ops:navigate', (e) => navigate(e.detail));

async function loadUser() {
  const nameEl = document.getElementById('user-name');
  try {
    const me = await currentUser();
    nameEl.textContent = me.name;
    document.getElementById('user-role').textContent = me.role === 'ops' ? 'Operations' : me.role;
    document.getElementById('user-avatar').textContent = me.name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  } catch {
    nameEl.textContent = 'Offline';
  }
}

loadUser();
render();
