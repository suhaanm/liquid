// Formatting helpers shared by server and client components. Everything is
// deterministic (fixed locale, UTC) so server HTML and client hydration match.

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 1234 -> "$1,234.00" */
export function formatMoney(value: number): string {
  return money.format(value);
}

/** ISO date -> "29 Nov 2026" */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** ISO date -> "08:30" (UTC) */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

const COUNTRIES: Record<string, string> = {
  GB: 'United Kingdom',
  US: 'United States',
  IN: 'India',
  DE: 'Germany',
  FR: 'France',
  JP: 'Japan',
  NG: 'Nigeria',
  BR: 'Brazil',
};

export function countryName(code: string): string {
  return COUNTRIES[code] ?? code;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}
