import { NextResponse } from 'next/server';
import { getOrder } from '@/lib/store';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, ctx: RouteContext<'/api/orders/[id]'>) {
  const { id } = await ctx.params;
  const order = getOrder(id);
  if (!order) return NextResponse.json({ error: `Order ${id} not found` }, { status: 404 });
  return NextResponse.json(order);
}
