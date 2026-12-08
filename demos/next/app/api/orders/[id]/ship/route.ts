import { NextResponse } from 'next/server';
import { shipOrder } from '@/lib/store';

export const dynamic = 'force-dynamic';

export async function POST(_request: Request, ctx: RouteContext<'/api/orders/[id]/ship'>) {
  const { id } = await ctx.params;
  const order = shipOrder(id);
  if (!order) return NextResponse.json({ error: `Order ${id} not found` }, { status: 404 });
  return NextResponse.json(order);
}
