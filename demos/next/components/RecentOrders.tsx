'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { formatDate, formatMoney } from '@/lib/format';
import type { OrderSummary } from '@/lib/types';
import StatusBadge from './StatusBadge';

export default function RecentOrders({ orders, version }: { orders: OrderSummary[]; version: 1 | 2 }) {
  const router = useRouter();
  return (
    <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
        <h2 className="text-sm font-semibold text-slate-900">Recent orders</h2>
        <Link href="/orders" className="text-sm font-medium text-indigo-600 hover:text-indigo-500">
          View all
        </Link>
      </div>
      <table className="min-w-full text-sm">
        <thead>
          <tr className="text-left text-xs font-medium text-slate-500">
            <th className="px-5 py-2.5 font-medium">Order</th>
            <th className="px-5 py-2.5 font-medium">Customer</th>
            <th className="px-5 py-2.5 font-medium">Status</th>
            <th className="px-5 py-2.5 font-medium">Date</th>
            <th className="px-5 py-2.5 text-right font-medium">Amount</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {orders.map((o) => (
            <tr
              key={o.id}
              onClick={() => router.push(`/orders/${o.id}`)}
              className="cursor-pointer transition-colors hover:bg-slate-50"
            >
              <td className="whitespace-nowrap px-5 py-3 font-medium text-slate-900">{o.id}</td>
              <td className="px-5 py-3 text-slate-700">{o.customer.name}</td>
              <td className="px-5 py-3">
                <StatusBadge status={o.status} version={version} />
              </td>
              <td className="whitespace-nowrap px-5 py-3 text-slate-500">{formatDate(o.createdAt)}</td>
              <td className="whitespace-nowrap px-5 py-3 text-right font-medium tabular-nums text-slate-900">{formatMoney(o.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
