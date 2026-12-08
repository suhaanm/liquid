import { Pipe, PipeTransform } from '@angular/core';

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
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

export const formatMoney = (n: number) => money.format(n);

export function formatDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export const capitalize = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const countryName = (code: string) => COUNTRIES[code] ?? code;
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

/** 1234 -> "$1,234.00" */
@Pipe({ name: 'money' })
export class MoneyPipe implements PipeTransform {
  transform(value: number): string {
    return formatMoney(value);
  }
}

/** ISO date -> "29 Nov 2026" */
@Pipe({ name: 'opsDate' })
export class OpsDatePipe implements PipeTransform {
  transform(value: string): string {
    return formatDate(value);
  }
}

/** ISO date -> "08:30" (UTC) */
@Pipe({ name: 'opsTime' })
export class OpsTimePipe implements PipeTransform {
  transform(value: string): string {
    return formatTime(value);
  }
}

@Pipe({ name: 'capitalize' })
export class CapitalizePipe implements PipeTransform {
  transform(value: string): string {
    return capitalize(value);
  }
}
