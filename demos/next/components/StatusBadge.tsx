import { capitalize } from '@/lib/format';

// Version 1: pill <span>. Version 2 ships a redesigned badge: a <mark> with a dot.
const PILL: Record<string, string> = {
  pending: 'bg-amber-50 text-amber-700 ring-amber-600/20',
  paid: 'bg-sky-50 text-sky-700 ring-sky-600/20',
  shipped: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20',
  refunded: 'bg-rose-50 text-rose-700 ring-rose-600/20',
};

const TAG: Record<string, string> = {
  pending: 'bg-amber-100/70 text-amber-900',
  paid: 'bg-sky-100/70 text-sky-900',
  shipped: 'bg-emerald-100/70 text-emerald-900',
  refunded: 'bg-rose-100/70 text-rose-900',
};

const DOT: Record<string, string> = {
  pending: 'bg-amber-500',
  paid: 'bg-sky-500',
  shipped: 'bg-emerald-500',
  refunded: 'bg-rose-500',
};

export default function StatusBadge({ status, version }: { status: string; version: 1 | 2 }) {
  if (version === 2) {
    return (
      <mark className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-semibold ${TAG[status] ?? 'bg-slate-100 text-slate-800'}`}>
        <i className={`size-1.5 rounded-full ${DOT[status] ?? 'bg-slate-400'}`} aria-hidden="true" />
        {capitalize(status)}
      </mark>
    );
  }
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${PILL[status] ?? 'bg-slate-50 text-slate-700 ring-slate-500/20'}`}>
      {capitalize(status)}
    </span>
  );
}
