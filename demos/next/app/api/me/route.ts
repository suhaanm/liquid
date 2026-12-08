import { NextResponse, type NextRequest } from 'next/server';
import { currentUser } from '@/lib/store';

export const dynamic = 'force-dynamic';

export function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get('as') ?? request.cookies.get('demo_user')?.value;
  return NextResponse.json(currentUser(id));
}
