'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { BoxIcon, CogIcon, HomeIcon, LogoMark } from './icons';

export default function Sidebar({ version }: { version: 1 | 2 }) {
  const pathname = usePathname();
  const nav = [
    { href: '/', label: 'Overview', Icon: HomeIcon, active: pathname === '/' },
    { href: '/orders', label: version === 2 ? 'Sales orders' : 'Orders', Icon: BoxIcon, active: pathname.startsWith('/orders') },
    { href: '/settings', label: 'Settings', Icon: CogIcon, active: pathname.startsWith('/settings') },
  ];

  return (
    <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col bg-slate-950 text-slate-300">
      <div className="flex h-16 items-center gap-2.5 border-b border-white/5 px-5">
        <span className="grid size-8 place-items-center rounded-lg bg-indigo-500 text-white shadow-lg shadow-indigo-500/30">
          <LogoMark className="size-5" />
        </span>
        <span className="text-[15px] font-semibold tracking-tight text-white">Ops Desk</span>
      </div>

      <nav className="flex-1 px-3 py-5" aria-label="Main">
        <p className="px-3 pb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">Workspace</p>
        <ul className="space-y-1">
          {nav.map(({ href, label, Icon, active }) => (
            <li key={href}>
              <Link
                href={href}
                aria-current={active ? 'page' : undefined}
                className={`group flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active ? 'bg-white/10 text-white' : 'text-slate-400 hover:bg-white/5 hover:text-white'
                }`}
              >
                <Icon className={`size-[18px] ${active ? 'text-indigo-300' : 'text-slate-500 group-hover:text-slate-300'}`} />
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <div className="m-3 rounded-lg bg-white/5 p-3 text-xs text-slate-400">
        <p className="font-medium text-slate-200">Northwind Commerce</p>
        <p className="mt-0.5">Fulfilment · EU-West</p>
      </div>
    </aside>
  );
}
