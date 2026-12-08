const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 1234 -> "$1,234.00" */
export const money = (n) => usd.format(Number(n) || 0);

/** ISO -> "29 Nov 2026" (UTC, so every machine renders the same date) */
export function shortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** ISO -> "08:30" (UTC) */
export function clock(iso) {
  const d = new Date(iso);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export function timeAgo(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return shortDate(iso);
}

export const STATUS_LABELS = { pending: 'Pending', paid: 'Paid', shipped: 'Shipped', refunded: 'Refunded' };
export const STATUS_OPTIONS = [
  { value: '', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'paid', label: 'Paid' },
  { value: 'shipped', label: 'Shipped' },
  { value: 'refunded', label: 'Refunded' },
];
export const CHANNEL_LABELS = { web: 'Web', phone: 'Phone', partner: 'Partner' };
export const COUNTRIES = {
  GB: 'United Kingdom', US: 'United States', IN: 'India', DE: 'Germany',
  FR: 'France', JP: 'Japan', NG: 'Nigeria', BR: 'Brazil',
};
export const countryName = (code) => (COUNTRIES[code] ? `${COUNTRIES[code]} (${code})` : code);

export const initials = (name = '') =>
  name.split(/\s+/).filter(Boolean).map((p) => p[0]).join('').slice(0, 2).toUpperCase();

export const pluralOrders = (n) => `${n} ${n === 1 ? 'order' : 'orders'}`;

const SORT_VALUE = {
  id: (o) => o.id,
  customer: (o) => o.customer.name.toLowerCase(),
  status: (o) => o.status,
  channel: (o) => o.channel,
  createdAt: (o) => o.createdAt,
  amount: (o) => o.amount,
};

/** Client-side sort used by the Orders table. Ties fall back to the order id. */
export function sortOrders(list, key, dir) {
  const value = SORT_VALUE[key] || SORT_VALUE.createdAt;
  return [...list].sort((a, b) => {
    const va = value(a), vb = value(b);
    const c = va < vb ? -1 : va > vb ? 1 : a.id.localeCompare(b.id);
    return dir === 'asc' ? c : -c;
  });
}

export const cx = (...classes) => classes.filter(Boolean).join(' ');
