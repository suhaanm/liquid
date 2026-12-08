// Shared helpers for every Ops Desk (vanilla) page.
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

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const formatMoney = (n) => money.format(Number(n) || 0);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function formatDate(iso) {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function timeAgo(iso) {
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 45) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return formatDate(iso);
}

export const STATUS_LABEL = { pending: 'Pending', paid: 'Paid', shipped: 'Shipped', refunded: 'Refunded' };
export const CHANNEL_LABEL = { web: 'Web', phone: 'Phone', partner: 'Partner' };
export const COUNTRY = { GB: 'United Kingdom', US: 'United States', IN: 'India', DE: 'Germany', FR: 'France', JP: 'Japan', NG: 'Nigeria', BR: 'Brazil' };

export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// v1: <span class="badge badge--pending">   v2: <mark class="status-pill status-pill--pending">
export function statusBadge(status) {
  const label = escapeHtml(STATUS_LABEL[status] || status);
  const s = escapeHtml(status);
  return VERSION === 2
    ? `<mark class="status-pill status-pill--${s}" data-status="${s}">${label}</mark>`
    : `<span class="badge badge--${s}" data-status="${s}">${label}</span>`;
}

const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join('');

let mePromise;
export function getMe() {
  mePromise ||= getJson('/api/me');
  return mePromise;
}

// Fills the top bar with the signed-in user's name.
export async function initShell() {
  try {
    const me = await getMe();
    document.querySelectorAll('[data-js="user-name"]').forEach((el) => { el.textContent = me.name; });
    document.querySelectorAll('[data-js="user-initials"]').forEach((el) => { el.textContent = initials(me.name); });
  } catch {
    document.querySelectorAll('[data-js="user-name"]').forEach((el) => { el.textContent = 'Offline'; });
  }
}
