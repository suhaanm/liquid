import { notFound } from 'next/navigation';
import OrderDetail from '@/components/OrderDetail';
import { getOrder } from '@/lib/store';
import { demoVersion } from '@/lib/version';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: PageProps<'/orders/[id]'>) {
  const { id } = await params;
  return { title: id };
}

export default async function OrderPage({ params }: PageProps<'/orders/[id]'>) {
  const { id } = await params;
  const order = getOrder(decodeURIComponent(id));
  if (!order) notFound();
  // Pass a copy so later in-memory mutations never leak into this render.
  return <OrderDetail initialOrder={structuredClone(order)} version={demoVersion()} />;
}
