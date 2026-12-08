import { html } from 'lit';
import { V2 } from './version.js';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const money = (n) => usd.format(Number(n) || 0);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function formatDate(iso) {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function ago(iso) {
  const secs = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (secs < 45) return 'Just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  return hours < 24 ? `${hours} hr ago` : formatDate(iso);
}

export const STATUS_LABEL = { pending: 'Pending', paid: 'Paid', shipped: 'Shipped', refunded: 'Refunded' };
export const CHANNEL_LABEL = { web: 'Web', phone: 'Phone', partner: 'Partner' };
export const COUNTRY = { GB: 'United Kingdom', US: 'United States', IN: 'India', DE: 'Germany', FR: 'France', JP: 'Japan', NG: 'Nigeria', BR: 'Brazil' };

// v1 renders <ops-status-badge status>; the v2 release swapped it for <ops-status-pill state>.
export const statusChip = (status) => (V2
  ? html`<ops-status-pill state=${status}></ops-status-pill>`
  : html`<ops-status-badge status=${status}></ops-status-badge>`);
