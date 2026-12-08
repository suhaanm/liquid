import { NextResponse, type NextRequest } from 'next/server';
import { listOrders } from '@/lib/store';

export const dynamic = 'force-dynamic';

export function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const orders = listOrders({ status: sp.get('status'), q: sp.get('q'), sort: sp.get('sort'), dir: sp.get('dir') });
  return NextResponse.json({ orders, total: orders.length });
}
