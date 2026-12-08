import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// `?as=u_2` on any page (or API call) switches the demo user: it sets the
// `demo_user` cookie on the response and on the current request so the page
// being rendered already sees the new user.
export function proxy(request: NextRequest) {
  const as = request.nextUrl.searchParams.get('as');
  if (!as) return NextResponse.next();
  request.cookies.set('demo_user', as);
  const response = NextResponse.next({ request: { headers: request.headers } });
  response.cookies.set({ name: 'demo_user', value: as, path: '/', sameSite: 'lax' });
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
