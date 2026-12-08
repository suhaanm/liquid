import OrdersBrowser from '@/components/OrdersBrowser';
import { listOrders } from '@/lib/store';
import { demoVersion } from '@/lib/version';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Orders' };

export default async function OrdersPage({ searchParams }: PageProps<'/orders'>) {
  const sp = await searchParams;
  const status = typeof sp.status === 'string' ? sp.status : '';
  const q = typeof sp.q === 'string' ? sp.q : '';
  const orders = listOrders({ status, q });
  return <OrdersBrowser initialOrders={orders} initialStatus={status} initialQuery={q} version={demoVersion()} />;
}
