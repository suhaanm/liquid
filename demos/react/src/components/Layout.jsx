import { useEffect } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { V2 } from '../version.js';
import { cx, initials } from '../format.js';
import { IconBox, IconCog, IconGrid, IconLogo } from './Icons.jsx';
import s from './Layout.module.css';

const NAV = [
  { to: '/', label: 'Overview', Icon: IconGrid, end: true },
  { to: '/orders', label: V2 ? 'Sales orders' : 'Orders', Icon: IconBox },
  { to: '/settings', label: 'Settings', Icon: IconCog },
];

function titleFor(pathname) {
  if (pathname === '/') return 'Overview';
  if (pathname === '/orders') return 'Orders';
  if (pathname.startsWith('/orders/')) return 'Order details';
  if (pathname === '/settings') return 'Settings';
  return 'Not found';
}

export default function Layout({ user }) {
  const { pathname } = useLocation();
  const title = titleFor(pathname.replace(/\/+$/, '') || '/');

  useEffect(() => {
    document.title = `${title} · Ops Desk`;
  }, [title]);

  return (
    <div className={s.shell}>
      <aside className={s.sidebar}>
        <Link to="/" className={s.brand}>
          <span className={s.logo}><IconLogo width={16} height={16} /></span>
          <span className={s.brandName}>Ops Desk</span>
        </Link>
        <p className={s.navHeading}>Workspace</p>
        <nav className={s.nav} aria-label="Main">
          {NAV.map(({ to, label, Icon, end }) => (
            <NavLink key={to} to={to} end={end} className={({ isActive }) => cx(s.navLink, isActive && s.active)}>
              <Icon />
              <span>{label}</span>
            </NavLink>
          ))}
        </nav>
        <div className={s.sidebarFoot}>
          <span className={s.statusDot} />
          All systems normal
        </div>
      </aside>

      <div className={s.main}>
        <header className={s.topbar}>
          <h1 className={s.title}>{title}</h1>
          <div className={s.user}>
            <span className={s.avatar} aria-hidden="true">{user ? initials(user.name) : ''}</span>
            <span className={s.userMeta}>
              <span className={s.userName}>{user ? user.name : ' '}</span>
              <span className={s.userRole}>{user ? `${user.role === 'ops' ? 'Operations' : user.role}` : ''}</span>
            </span>
          </div>
        </header>
        <main className={s.content}>
          <Outlet context={{ user }} />
        </main>
      </div>
    </div>
  );
}
