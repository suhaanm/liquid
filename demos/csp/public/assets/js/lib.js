// Shared helpers for the Ops Desk (csp) single-page app.
// Note: this app runs under a strict CSP. Never build markup with inline style="" or on*="" attributes.
export const VERSION = document.documentElement.dataset.demoVersion === '2' ? 2 : 1;

export async function getJson(path, options = {}) {
  const res = await fetch(path, { headers: { Accept: 'application/json' }, credentials: 'same-origin', ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const money = (n) => usd.format(Number(n) || 0);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const shortDate = (iso) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

export function relativeTime(iso) {
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 45) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  return hours < 24 ? `${hours}h ago` : shortDate(iso);
}

export const STATUS = { pending: 'Pending', paid: 'Paid', shipped: 'Shipped', refunded: 'Refunded' };
export const CHANNEL = { web: 'Web', phone: 'Phone', partner: 'Partner' };
export const COUNTRY = { GB: 'United Kingdom', US: 'United States', IN: 'India', DE: 'Germany', FR: 'France', JP: 'Japan', NG: 'Nigeria', BR: 'Brazil' };

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// v1: <span class="tag tag-pending">   v2: <strong class="state-chip state-pending">
export function statusTag(status) {
  const s = esc(status);
  const label = esc(STATUS[status] || status);
  return VERSION === 2
    ? `<strong class="state-chip state-${s}" data-status="${s}">${label}</strong>`
    : `<span class="tag tag-${s}" data-status="${s}">${label}</span>`;
}

let me;
export function currentUser() {
  if (!me) {
    const as = new URLSearchParams(window.location.search).get('as');
    me = getJson(`/api/me${as ? `?as=${encodeURIComponent(as)}` : ''}`);
  }
  return me;
}
