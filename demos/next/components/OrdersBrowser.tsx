'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { capitalize, formatDate, formatMoney } from '@/lib/format';
import type { OrderSummary } from '@/lib/types';
import { ArrowDownIcon, ArrowUpIcon, ChevronUpDownIcon, SearchIcon } from './icons';
import StatusBadge from './StatusBadge';

type SortKey = 'id' | 'customer' | 'status' | 'channel' | 'createdAt' | 'amount';
type Sort = { key: SortKey; dir: 'asc' | 'desc' };

const STATUSES = [
  { value: '', label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'paid', label: 'Paid' },
  { value: 'shipped', label: 'Shipped' },
  { value: 'refunded', label: 'Refunded' },
];

function sortValue(o: OrderSummary, key: SortKey): string | number {
  if (key === 'customer') return o.customer.name;
  if (key === 'amount') return o.amount;
  return o[key];
}

interface Props {
  initialOrders: OrderSummary[];
  initialStatus: string;
  initialQuery: string;
  version: 1 | 2;
}

export default function OrdersBrowser({ initialOrders, initialStatus, initialQuery, version }: Props) {
  const router = useRouter();
  const [q, setQ] = useState(initialQuery);
  const [status, setStatus] = useState(initialStatus);
  const [orders, setOrders] = useState(initialOrders);
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<Sort>({ key: 'createdAt', dir: 'desc' });
  const lastQs = useRef<string | null>(null);

  // Fetch on load and whenever the filters change (debounced while typing).
  useEffect(() => {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (q.trim()) params.set('q', q.trim());
    const qs = params.toString();
    const ctrl = new AbortController();
    const timer = setTimeout(
      async () => {
        if (lastQs.current !== null && lastQs.current !== qs) {
          window.history.replaceState(null, '', qs ? `/orders?${qs}` : '/orders');
        }
        lastQs.current = qs;
        setLoading(true);
        try {
          const res = await fetch(`/api/orders${qs ? `?${qs}` : ''}`, { signal: ctrl.signal, cache: 'no-store' });
          const data = (await res.json()) as { orders: OrderSummary[] };
          setOrders(data.orders);
        } catch (err) {
          if ((err as Error).name !== 'AbortError') console.warn('Could not load orders', err);
        } finally {
          if (!ctrl.signal.aborted) setLoading(false);
        }
      },
      lastQs.current === null ? 0 : 200,
    );
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [q, status]);

  const rows = useMemo(() => {
    return [...orders].sort((a, b) => {
      const va = sortValue(a, sort.key);
      const vb = sortValue(b, sort.key);
      const c = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb));
      return sort.dir === 'asc' ? c : -c;
    });
  }, [orders, sort]);

  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));

  const open = (id: string) => router.push(`/orders/${id}`);

  // Column definitions. Version 2 renames Amount to "Total" and moves it to 3rd.
  const amountCol = { key: 'amount' as const, label: version === 2 ? 'Total' : 'Amount', right: true };
  const cols: Array<{ key: SortKey; label: string; right?: boolean }> = [
    { key: 'id', label: 'Order' },
    { key: 'customer', label: 'Customer' },
    ...(version === 2 ? [amountCol] : []),
    { key: 'status', label: 'Status' },
    { key: 'channel', label: 'Channel' },
    { key: 'createdAt', label: 'Date' },
    ...(version === 2 ? [] : [amountCol]),
  ];

  const cell = (o: OrderSummary, key: SortKey): ReactNode => {
    switch (key) {
      case 'id':
        return <span className="font-medium text-slate-900">{o.id}</span>;
      case 'customer':
        return (
          <div className="leading-tight">
            <p className="text-slate-900">{o.customer.name}</p>
            <p className="text-xs text-slate-500">{o.customer.company}</p>
          </div>
        );
      case 'status':
        return <StatusBadge status={o.status} version={version} />;
      case 'channel':
        return <span className="text-slate-600">{capitalize(o.channel)}</span>;
      case 'createdAt':
        return <span className="whitespace-nowrap text-slate-500">{formatDate(o.createdAt)}</span>;
      case 'amount':
        return <span className="whitespace-nowrap font-medium tabular-nums text-slate-900">{formatMoney(o.amount)}</span>;
    }
  };

  const sortIcon = (key: SortKey) => {
    if (sort.key !== key) return <ChevronUpDownIcon className="size-3.5 text-slate-300 group-hover:text-slate-400" />;
    return sort.dir === 'asc' ? <ArrowUpIcon className="size-3.5 text-indigo-500" /> : <ArrowDownIcon className="size-3.5 text-indigo-500" />;
  };

  const statusSelect = (className: string) => (
    <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} className={className}>
      {STATUSES.map((s) => (
        <option key={s.value} value={s.value}>
          {s.label}
        </option>
      ))}
    </select>
  );

  const countLabel = `${orders.length} ${orders.length === 1 ? 'order' : 'orders'}`;

  const table = (
    <table className={version === 2 ? 'w-full table-auto text-left text-[13px]' : 'min-w-full divide-y divide-slate-200 text-sm'}>
      <thead className={version === 2 ? 'border-b border-slate-200 bg-white' : 'bg-slate-50'}>
        <tr>
          {cols.map((c) => (
            <th
              key={c.key}
              scope="col"
              aria-sort={sort.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
              onClick={() => toggleSort(c.key)}
              className={`group cursor-pointer select-none whitespace-nowrap px-4 py-3 ${
                version === 2 ? 'text-xs font-semibold tracking-wide text-slate-700' : 'text-xs font-medium text-slate-500'
              } ${c.right ? 'text-right' : 'text-left'}`}
            >
              <span className={`inline-flex items-center gap-1 align-middle ${c.right ? 'flex-row-reverse' : ''}`}>
                {c.label}
                {sortIcon(c.key)}
              </span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody className={version === 2 ? 'divide-y divide-slate-100/80' : 'divide-y divide-slate-100 bg-white'}>
        {rows.map((o) => (
          <tr
            key={o.id}
            tabIndex={0}
            onClick={() => open(o.id)}
            onKeyDown={(e) => e.key === 'Enter' && open(o.id)}
            className={`cursor-pointer outline-none transition-colors ${
              version === 2 ? 'hover:bg-indigo-50/40 focus-visible:bg-indigo-50/60' : 'hover:bg-slate-50 focus-visible:bg-slate-50'
            }`}
          >
            {cols.map((c) => (
              <td key={c.key} className={`px-4 py-3 ${c.right ? 'text-right' : ''}`}>
                {cell(o, c.key)}
              </td>
            ))}
          </tr>
        ))}
        {rows.length === 0 && (
          <tr>
            <td colSpan={cols.length} className="px-4 py-12 text-center text-sm text-slate-500">
              No orders match these filters.
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );

  if (version === 2) {
    return (
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <form
            role="search"
            onSubmit={(e) => e.preventDefault()}
            className="flex w-full max-w-md items-center gap-2 rounded-full bg-white px-4 py-2 shadow-sm ring-1 ring-slate-900/10 focus-within:ring-2 focus-within:ring-indigo-500"
          >
            <SearchIcon className="size-4 shrink-0 text-slate-400" />
            <input
              type="search"
              placeholder="Find an order"
              aria-label="Find an order"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="w-full bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400"
            />
          </form>
          <div className="flex items-center gap-2 text-sm text-slate-500">
            <span>Status</span>
            {statusSelect(
              'rounded-full bg-white px-3 py-2 text-sm font-medium text-slate-700 shadow-sm ring-1 ring-slate-900/10 outline-none focus:ring-2 focus:ring-indigo-500',
            )}
          </div>
        </div>

        <section className="rounded-2xl bg-white shadow-sm ring-1 ring-slate-900/10">
          <div className="overflow-x-auto">{table}</div>
          <footer className="flex items-center justify-between rounded-b-2xl border-t border-slate-100 px-4 py-3 text-xs font-medium text-slate-500">
            <span>{countLabel}</span>
            {loading && <span className="text-indigo-500">Refreshing…</span>}
          </footer>
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
        <div className="relative w-full max-w-sm">
          <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            placeholder="Search orders"
            aria-label="Search orders"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-2 pl-9 pr-3 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20"
          />
        </div>
        {statusSelect(
          'rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20',
        )}
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        {table}
        <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
          <span>{countLabel}</span>
          {loading && <span className="text-xs text-slate-400">Updating…</span>}
        </div>
      </div>
    </div>
  );
}
