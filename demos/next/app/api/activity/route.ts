import { NextResponse } from 'next/server';
import { getActivity } from '@/lib/store';

export const dynamic = 'force-dynamic';

export function GET() {
  return NextResponse.json(getActivity());
}
