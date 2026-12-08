<script>
  import { V2 } from '../lib/version.js';

  let { path } = $props();

  const links = [
    { href: '/', label: 'Overview', icon: 'M3 12l9-8 9 8M5 10v10h5v-6h4v6h5V10' },
    { href: '/orders', label: V2 ? 'Sales orders' : 'Orders', icon: 'M4 4h16v4H4zM5 8v12h14V8M10 12h4' },
    { href: '/settings', label: 'Settings', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1' },
  ];

  const isActive = (href, p) => (href === '/' ? p === '/' : p === href || p.startsWith(`${href}/`));
</script>

<aside class="rail">
  <a href="/" class="brand">
    <span class="mark" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"><path d="M5 18V6l7 7 7-7v12" /></svg>
    </span>
    <span class="brand-name">Ops Desk</span>
  </a>

  <nav class="menu" aria-label="Main navigation">
    {#each links as link (link.href)}
      <a
        href={link.href}
        class="item"
        class:on={isActive(link.href, path)}
        aria-current={isActive(link.href, path) ? 'page' : undefined}
      >
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={link.icon} /></svg>
        <span>{link.label}</span>
      </a>
    {/each}
  </nav>

  <div class="rail-foot">
    <span class="kbd">LDN-2</span>
    <span>London warehouse</span>
  </div>
</aside>

<style>
  .rail {
    position: sticky;
    top: 0;
    height: 100vh;
    display: flex;
    flex-direction: column;
    padding: 18px 12px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 2px 10px 22px;
    text-decoration: none;
  }
  .mark {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    border-radius: 9px;
    background: var(--amber);
    color: var(--amber-ink);
  }
  .brand-name { font-weight: 700; font-size: 16px; letter-spacing: 0.01em; }
  .menu { display: flex; flex-direction: column; gap: 3px; }
  .item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 1px solid transparent;
    border-radius: 8px;
    color: var(--muted);
    font-weight: 500;
    text-decoration: none;
    transition: color 0.15s, background 0.15s;
  }
  .item:hover { color: var(--text); background: var(--panel); }
  .item.on {
    color: var(--amber-2);
    background: rgba(245, 165, 36, 0.08);
    border-color: rgba(245, 165, 36, 0.22);
  }
  .rail-foot {
    margin-top: auto;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px;
    color: var(--muted);
    font-size: 12px;
  }
  .kbd {
    padding: 1px 6px;
    border: 1px solid var(--line-2);
    border-radius: 5px;
    background: var(--panel);
    font-family: var(--mono);
    font-size: 11px;
  }
</style>
