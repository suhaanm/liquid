'use client';

import { usePathname } from 'next/navigation';
import { initials } from '@/lib/format';
import type { User } from '@/lib/types';

function titleFor(pathname: string): string {
  if (pathname === '/') return 'Overview';
  if (pathname === '/orders') return 'Orders';
  if (pathname.startsWith('/orders/')) return 'Order details';
  if (pathname.startsWith('/settings')) return 'Settings';
  return 'Ops Desk';
}

export default function TopBar({ user }: { user: User }) {
  const pathname = usePathname();
  return (
    <header className="sticky top-0 z-10 flex h-16 items-center justify-between border-b border-slate-200 bg-white/85 px-8 backdrop-blur">
      <h1 className="text-lg font-semibold tracking-tight text-slate-900">{titleFor(pathname)}</h1>
      <div className="flex items-center gap-3">
        <div className="text-right leading-tight">
          <p className="text-sm font-medium text-slate-900">{user.name}</p>
          <p className="text-xs text-slate-500">{user.email}</p>
        </div>
        <span className="grid size-9 place-items-center rounded-full bg-indigo-100 text-sm font-semibold text-indigo-700 ring-2 ring-white">
          {initials(user.name)}
        </span>
      </div>
    </header>
  );
}
