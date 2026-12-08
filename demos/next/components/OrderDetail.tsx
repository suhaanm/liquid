'use client';

import Link from 'next/link';
import { useState } from 'react';
import { capitalize, countryName, formatDate, formatMoney, formatTime, initials } from '@/lib/format';
import type { Order } from '@/lib/types';
import { ArrowLeftIcon, TruckIcon } from './icons';
import StatusBadge from './StatusBadge';

export default function OrderDetail({ initialOrder, version }: { initialOrder: Order; version: 1 | 2 }) {
  const [order, setOrder] = useState(initialOrder);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function markShipped() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(order.id)}/ship`, { method: 'POST' });
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      setOrder((await res.json()) as Order);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const units = order.items.reduce((n, it) => n + it.qty, 0);

  return (
    <div className="space-y-6">
      <Link href="/orders" className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-indigo-600">
        <ArrowLeftIcon className="size-4" />
        Back to orders
      </Link>

      <div className="flex flex-wrap items-center justify-between gap-6 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div>
          <div className="flex items-center gap-3">
            <h2 className="text-2xl font-semibold tracking-tight text-slate-900">{order.id}</h2>
            <StatusBadge status={order.status} version={version} />
          </div>
          <p className="mt-1.5 text-sm text-slate-500">
            Placed {formatDate(order.createdAt)} at {formatTime(order.createdAt)} UTC · {capitalize(order.channel)} channel · {units}{' '}
            {units === 1 ? 'unit' : 'units'}
          </p>
        </div>
        <div className="flex items-center gap-6">
          <div className="text-right">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Order total</p>
            <p className="text-2xl font-semibold tabular-nums text-slate-900">{formatMoney(order.amount)}</p>
          </div>
          {order.status !== 'shipped' && (
            <button
              type="button"
              onClick={markShipped}
              disabled={busy}
              aria-busy={busy}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-500 disabled:cursor-wait disabled:opacity-60"
            >
              {busy ? (
                <span className="size-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />
              ) : (
                <TruckIcon className="size-4" />
              )}
              Mark as shipped
            </button>
          )}
        </div>
        {error && <p className="w-full text-sm text-rose-600">{error}</p>}
      </div>

      <div className="grid items-start gap-6 lg:grid-cols-3">
        <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm lg:col-span-2">
          <div className="border-b border-slate-100 px-5 py-4">
            <h3 className="text-sm font-semibold text-slate-900">Items</h3>
          </div>
          <table className="min-w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium text-slate-500">
              <tr>
                <th className="px-5 py-2.5 font-medium">Item</th>
                <th className="px-5 py-2.5 font-medium">SKU</th>
                <th className="px-5 py-2.5 text-right font-medium">Qty</th>
                <th className="px-5 py-2.5 text-right font-medium">Price</th>
                <th className="px-5 py-2.5 text-right font-medium">Line total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {order.items.map((it, i) => (
                <tr key={`${it.sku}-${i}`}>
                  <td className="px-5 py-3 font-medium text-slate-900">{it.name}</td>
                  <td className="px-5 py-3 font-mono text-xs text-slate-500">{it.sku}</td>
                  <td className="px-5 py-3 text-right tabular-nums text-slate-700">{it.qty}</td>
                  <td className="px-5 py-3 text-right tabular-nums text-slate-700">{formatMoney(it.price)}</td>
                  <td className="px-5 py-3 text-right font-medium tabular-nums text-slate-900">{formatMoney(it.qty * it.price)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-slate-200 bg-slate-50">
                <td colSpan={4} className="px-5 py-3 text-right text-sm font-medium text-slate-600">
                  Total
                </td>
                <td className="px-5 py-3 text-right font-semibold tabular-nums text-slate-900">{formatMoney(order.amount)}</td>
              </tr>
            </tfoot>
          </table>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
          <div className="border-b border-slate-100 px-5 py-4">
            <h3 className="text-sm font-semibold text-slate-900">Customer</h3>
          </div>
          <div className="flex items-center gap-3 px-5 pt-5">
            <span className="grid size-10 place-items-center rounded-full bg-slate-100 text-sm font-semibold text-slate-600">
              {initials(order.customer.name)}
            </span>
            <div className="leading-tight">
              <p className="font-medium text-slate-900">{order.customer.name}</p>
              <p className="text-sm text-slate-500">{order.customer.company}</p>
            </div>
          </div>
          <dl className="space-y-3 px-5 py-5 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-slate-500">Name</dt>
              <dd className="text-right text-slate-900">{order.customer.name}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-slate-500">Email</dt>
              <dd className="truncate text-right">
                <a href={`mailto:${order.customer.email}`} className="text-indigo-600 hover:underline">
                  {order.customer.email}
                </a>
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-slate-500">Company</dt>
              <dd className="text-right text-slate-900">{order.customer.company}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-slate-500">Country</dt>
              <dd className="text-right text-slate-900">
                {countryName(order.country)} ({order.country})
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  );
}
