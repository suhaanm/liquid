import { NextResponse } from 'next/server';
import { getFx } from '@/lib/store';

export const dynamic = 'force-dynamic';

export function GET() {
  return NextResponse.json(getFx());
}
