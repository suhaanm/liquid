<script>
  import { api } from '../lib/api.js';
  import { CHANNEL_LABELS, clock, countryName, money, shortDate } from '../lib/format.js';
  import StatusBadge from '../components/StatusBadge.svelte';

  let { id } = $props();
  let order = $state(null);
  let error = $state(null);
  let shipping = $state(false);
  let actionError = $state('');

  $effect(() => {
    let alive = true;
    api.order(id).then((o) => { if (alive) order = o; }).catch((e) => { if (alive) error = e; });
    return () => { alive = false; };
  });

  const units = $derived(order ? order.items.reduce((n, it) => n + it.qty, 0) : 0);

  async function markShipped() {
    shipping = true;
    actionError = '';
    try {
      order = await api.ship(id);
    } catch (e) {
      actionError = e.message;
    } finally {
      shipping = false;
    }
  }
</script>

<div class="detail">
  <a href="/orders" class="back">
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
    Back to orders
  </a>

  {#if error}
    <div class="msg">
      <h2>{error.status === 404 ? 'Order not found' : 'Something went wrong'}</h2>
      <p>{error.status === 404 ? `There is no order with id ${id}.` : error.message}</p>
    </div>
  {:else if !order}
    <div class="msg">Loading order…</div>
  {:else}
    <section class="head">
      <div>
        <div class="head-row">
          <h2 class="oid">{order.id}</h2>
          <StatusBadge status={order.status} />
        </div>
        <p class="meta">
          <span>{shortDate(order.createdAt)} · {clock(order.createdAt)} UTC</span>
          <span>{CHANNEL_LABELS[order.channel] || order.channel}</span>
          <span class="meta-total">{money(order.amount)}</span>
        </p>
      </div>
      {#if order.status !== 'shipped'}
        <button type="button" class="ship" onclick={markShipped} disabled={shipping}>Mark as shipped</button>
      {/if}
    </section>
    {#if actionError}<p class="err" role="alert">{actionError}</p>{/if}

    <div class="cols">
      <section class="card">
        <h3 class="card-title">Customer</h3>
        <dl class="kv">
          <div><dt>Name</dt><dd>{order.customer.name}</dd></div>
          <div><dt>Email</dt><dd><a href={`mailto:${order.customer.email}`}>{order.customer.email}</a></dd></div>
          <div><dt>Company</dt><dd>{order.customer.company}</dd></div>
          <div><dt>Country</dt><dd>{countryName(order.country)}</dd></div>
        </dl>
      </section>

      <section class="card">
        <div class="card-top">
          <h3 class="card-title">Items</h3>
          <span class="dim">{order.items.length} lines · {units} units</span>
        </div>
        <table class="items">
          <thead>
            <tr><th>Item</th><th>SKU</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Line total</th></tr>
          </thead>
          <tbody>
            {#each order.items as it, i (`${it.sku}-${i}`)}
              <tr>
                <td class="strong">{it.name}</td>
                <td class="mono">{it.sku}</td>
                <td class="r mono">{it.qty}</td>
                <td class="r mono">{money(it.price)}</td>
                <td class="r mono strong">{money(it.qty * it.price)}</td>
              </tr>
            {/each}
          </tbody>
          <tfoot>
            <tr><td colspan="4">Total</td><td class="r mono">{money(order.amount)}</td></tr>
          </tfoot>
        </table>
      </section>
    </div>
  {/if}
</div>

<style>
  .detail { display: flex; flex-direction: column; gap: 16px; }
  .back {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    align-self: flex-start;
    color: var(--muted);
    font-weight: 600;
    text-decoration: none;
  }
  .back:hover { color: var(--amber-2); }
  .msg {
    padding: 40px;
    border: 1px dashed var(--line-2);
    border-radius: 12px;
    text-align: center;
    color: var(--muted);
  }
  .msg h2 { margin-bottom: 4px; color: var(--text); font-size: 18px; }

  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
    padding: 20px 22px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: radial-gradient(120% 140% at 0% 0%, rgba(245, 165, 36, 0.08), transparent 55%), var(--panel);
  }
  .head-row { display: flex; align-items: center; gap: 12px; }
  .oid { font-family: var(--mono); font-size: 22px; font-weight: 600; letter-spacing: -0.01em; }
  .meta { display: flex; gap: 14px; margin-top: 6px; color: var(--muted); font-size: 13px; }
  .meta span + span::before { content: '•'; margin-right: 14px; color: var(--line-2); }
  .meta-total { font-family: var(--mono); color: var(--text-2); }
  .ship {
    height: 38px;
    padding: 0 16px;
    border: 0;
    border-radius: 9px;
    background: var(--amber);
    color: var(--amber-ink);
    font-weight: 700;
    cursor: pointer;
  }
  .ship:hover { background: var(--amber-2); }
  .ship:disabled { opacity: 0.6; cursor: progress; }
  .err { color: #fca5a5; font-weight: 600; }

  .cols { display: grid; grid-template-columns: minmax(250px, 1fr) minmax(0, 2fr); gap: 16px; align-items: start; }
  .card { border: 1px solid var(--line); border-radius: 12px; background: var(--panel); overflow: hidden; }
  .card-title { font-size: 14px; font-weight: 650; }
  .card > .card-title { padding: 14px 18px 4px; }
  .card-top { display: flex; justify-content: space-between; align-items: center; padding: 14px 18px; border-bottom: 1px solid var(--line); }
  .dim { font-size: 12px; color: var(--muted); }
  .kv { padding: 4px 18px 12px; }
  .kv div { display: flex; justify-content: space-between; gap: 16px; padding: 9px 0; }
  .kv div + div { border-top: 1px solid var(--line); }
  .kv dt { color: var(--muted); }
  .kv dd { text-align: right; overflow-wrap: anywhere; color: var(--text); }
  .kv a { color: var(--amber); text-decoration: none; }
  .kv a:hover { text-decoration: underline; }

  .items { width: 100%; font-size: 13px; }
  .items th {
    padding: 8px 18px;
    text-align: left;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    background: var(--panel-2);
    border-bottom: 1px solid var(--line);
  }
  .items td { padding: 10px 18px; border-bottom: 1px solid var(--line); color: var(--text-2); }
  .items tfoot td { border-bottom: 0; background: var(--panel-2); color: var(--text); font-weight: 700; }
  .r { text-align: right !important; }
  .mono { font-family: var(--mono); font-size: 12.5px; }
  .strong { color: var(--text) !important; font-weight: 600; }

  @media (max-width: 960px) { .cols { grid-template-columns: 1fr; } }
</style>
