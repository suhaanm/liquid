<script>
  import { onMount } from 'svelte';
  import { router, match } from './lib/router.svelte.js';
  import { loadSession } from './lib/session.svelte.js';
  import Sidebar from './components/Sidebar.svelte';
  import Topbar from './components/Topbar.svelte';
  import Overview from './pages/Overview.svelte';
  import Orders from './pages/Orders.svelte';
  import OrderDetail from './pages/OrderDetail.svelte';
  import Settings from './pages/Settings.svelte';
  import NotFound from './pages/NotFound.svelte';

  const ROUTES = [
    { name: 'overview', pattern: '/', title: 'Overview' },
    { name: 'orders', pattern: '/orders', title: 'Orders' },
    { name: 'order', pattern: '/orders/:id', title: 'Order details' },
    { name: 'settings', pattern: '/settings', title: 'Settings' },
  ];

  function resolve(path) {
    const clean = path.replace(/\/+$/, '') || '/';
    for (const r of ROUTES) {
      const params = match(r.pattern, clean);
      if (params) return { ...r, params };
    }
    return { name: 'not-found', title: 'Not found', params: {} };
  }

  const route = $derived(resolve(router.path));

  $effect(() => {
    document.title = `${route.title} · Ops Desk`;
  });

  onMount(loadSession);
</script>

<div class="app">
  <Sidebar path={router.path} />
  <div class="main">
    <Topbar title={route.title} />
    <main class="content">
      {#if route.name === 'overview'}
        <Overview />
      {:else if route.name === 'orders'}
        <Orders />
      {:else if route.name === 'order'}
        {#key route.params.id}
          <OrderDetail id={route.params.id} />
        {/key}
      {:else if route.name === 'settings'}
        <Settings />
      {:else}
        <NotFound />
      {/if}
    </main>
  </div>
</div>

<style>
  .app {
    display: grid;
    grid-template-columns: 220px minmax(0, 1fr);
    min-height: 100vh;
    background: linear-gradient(to right, var(--rail) 219px, var(--line) 219px, var(--line) 220px, transparent 220px);
  }
  .main { display: flex; flex-direction: column; min-width: 0; }
  .content { width: 100%; max-width: 1220px; padding: 24px 32px 56px; }
</style>
