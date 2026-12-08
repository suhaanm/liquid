<script>
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { clock, money, shortDate, timeAgo } from '../lib/format.js';
  import StatusBadge from '../components/StatusBadge.svelte';

  const POLL_MS = 5000;
  let stats = $state(null);
  let recent = $state(null);
  let activity = $state([]);
  let polledAt = $state(Date.now());

  const cards = $derived([
    { key: 'revenue', label: 'Revenue', value: stats ? money(stats.revenue) : '—', sub: 'excl. refunds' },
    { key: 'pending', label: 'Pending', value: stats ? stats.pending : '—', sub: 'awaiting payment' },
    { key: 'shipped', label: 'Shipped', value: stats ? stats.shipped : '—', sub: 'out the door' },
    { key: 'average', label: 'Average order', value: stats ? money(stats.avgOrder) : '—', sub: 'excl. refunds' },
  ]);

  $effect(() => {
    let alive = true;
    api.stats().then((s) => { if (alive) stats = s; }).catch(() => {});
    api.orders().then((d) => { if (alive) recent = d.orders.slice(0, 5); }).catch(() => { if (alive) recent = []; });

    const poll = () =>
      api.activity()
        .then((events) => { if (alive) { activity = events; polledAt = Date.now(); } })
        .catch(() => {});
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  });
</script>

<div class="dash">
  <section class="kpis" aria-label="Key figures">
    {#each cards as card (card.key)}
      <div class="kpi">
        <h3 class="kpi-label">{card.label}</h3>
        <p class="kpi-value">{card.value}</p>
        <p class="kpi-sub">{card.sub}</p>
      </div>
    {/each}
  </section>

  <div class="split">
    <section class="box">
      <header class="box-head">
        <h2 class="box-title">Recent orders</h2>
        <a href="/orders" class="box-link">Open orders</a>
      </header>
      <table class="mini">
        <thead>
          <tr><th>Order</th><th>Customer</th><th>Status</th><th>Date</th><th class="r">Amount</th></tr>
        </thead>
        <tbody>
          {#if recent === null}
            <tr><td colspan="5" class="none">Loading…</td></tr>
          {:else}
            {#each recent as o (o.id)}
              <tr class="link-row" onclick={() => navigate(`/orders/${o.id}`)}>
                <td class="id">{o.id}</td>
                <td>{o.customer.name}</td>
                <td><StatusBadge status={o.status} /></td>
                <td>{shortDate(o.createdAt)}</td>
                <td class="r money">{money(o.amount)}</td>
              </tr>
            {/each}
          {/if}
        </tbody>
      </table>
    </section>

    <section class="box">
      <header class="box-head">
        <h2 class="box-title">Activity</h2>
        <span class="pulse" title="Refreshes every 5 seconds">live · {clock(new Date(polledAt).toISOString())}</span>
      </header>
      <ul class="stream">
        {#each activity as e (e.id)}
          <li class="ev">
            <time class="ev-time" datetime={e.at} title={`${shortDate(e.at)} ${clock(e.at)} UTC`}>{timeAgo(e.at, polledAt)}</time>
            <span class="ev-text">{e.text}</span>
          </li>
        {:else}
          <li class="none">Waiting for events…</li>
        {/each}
      </ul>
    </section>
  </div>
</div>

<style>
  .dash { display: flex; flex-direction: column; gap: 22px; }
  .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
  .kpi {
    padding: 16px 18px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: linear-gradient(180deg, var(--panel-2), var(--panel));
  }
  .kpi-label { font-size: 12.5px; font-weight: 500; color: var(--muted); }
  .kpi-value {
    margin-top: 8px;
    font-family: var(--mono);
    font-size: 25px;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .kpi:first-child .kpi-value { color: var(--amber-2); }
  .kpi-sub { margin-top: 2px; font-size: 12px; color: var(--muted); }

  .split { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(280px, 1fr); gap: 18px; align-items: start; }
  .box { border: 1px solid var(--line); border-radius: 12px; background: var(--panel); overflow: hidden; }
  .box-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px;
    border-bottom: 1px solid var(--line);
  }
  .box-title { font-size: 14px; font-weight: 650; }
  .box-link { color: var(--amber); font-size: 13px; font-weight: 600; text-decoration: none; }
  .box-link:hover { color: var(--amber-2); text-decoration: underline; }
  .pulse { font-family: var(--mono); font-size: 11.5px; color: #3ddc97; }

  .mini { width: 100%; font-size: 13px; }
  .mini th {
    padding: 8px 18px;
    text-align: left;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    background: var(--panel-2);
    border-bottom: 1px solid var(--line);
  }
  .mini td { padding: 10px 18px; border-bottom: 1px solid var(--line); color: var(--text-2); white-space: nowrap; }
  .mini tbody tr:last-child td { border-bottom: 0; }
  .link-row { cursor: pointer; }
  .link-row:hover td { background: var(--panel-2); }
  .id { font-family: var(--mono); font-size: 12.5px; color: var(--text) !important; }
  .r { text-align: right !important; }
  .money { font-family: var(--mono); font-size: 12.5px; color: var(--text) !important; }
  .none { padding: 26px 18px !important; text-align: center; color: var(--muted); }

  .stream { list-style: none; margin: 0; padding: 6px 0; }
  .ev { display: grid; grid-template-columns: 76px 1fr; gap: 10px; padding: 9px 18px; }
  .ev:first-child { background: rgba(245, 165, 36, 0.06); }
  .ev:first-child .ev-text { color: var(--amber-2); }
  .ev-time { font-family: var(--mono); font-size: 11.5px; color: var(--muted); padding-top: 1px; }
  .ev-text { color: var(--text-2); }

  @media (max-width: 1080px) {
    .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .split { grid-template-columns: 1fr; }
  }
</style>
