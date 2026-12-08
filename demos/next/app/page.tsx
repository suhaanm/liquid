import ActivityFeed from '@/components/ActivityFeed';
import RecentOrders from '@/components/RecentOrders';
import { formatMoney } from '@/lib/format';
import { getActivity, getStats, listOrders } from '@/lib/store';
import { demoVersion } from '@/lib/version';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Overview' };

export default function OverviewPage() {
  const stats = getStats();
  const recent = listOrders().slice(0, 5);
  const events = getActivity();
  const version = demoVersion();

  const cards = [
    { label: 'Revenue', value: formatMoney(stats.revenue), hint: 'Excludes refunds', accent: 'bg-indigo-500' },
    { label: 'Pending', value: String(stats.pending), hint: `${stats.paid} paid, awaiting dispatch`, accent: 'bg-amber-500' },
    { label: 'Shipped', value: String(stats.shipped), hint: `${stats.refunded} refunded`, accent: 'bg-emerald-500' },
    { label: 'Average order', value: formatMoney(stats.avgOrder), hint: 'Across billable orders', accent: 'bg-sky-500' },
  ];

  return (
    <div className="space-y-6">
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map((c) => (
          <div key={c.label} className="relative overflow-hidden rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <span className={`absolute inset-x-0 top-0 h-0.5 ${c.accent}`} />
            <p className="text-sm font-medium text-slate-500">{c.label}</p>
            <p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums text-slate-900">{c.value}</p>
            <p className="mt-1 text-xs text-slate-400">{c.hint}</p>
          </div>
        ))}
      </section>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <RecentOrders orders={recent} version={version} />
        </div>
        <ActivityFeed initial={events} />
      </div>
    </div>
  );
}
