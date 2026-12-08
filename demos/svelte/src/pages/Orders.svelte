<script>
  import { api } from '../lib/api.js';
  import { navigate } from '../lib/router.svelte.js';
  import { V2 } from '../lib/version.js';
  import { CHANNEL_LABELS, STATUS_OPTIONS, money, pluralOrders, shortDate, sortOrders } from '../lib/format.js';
  import StatusBadge from '../components/StatusBadge.svelte';

  const COL = {
    id: { key: 'id', label: 'Order' },
    customer: { key: 'customer', label: 'Customer' },
    status: { key: 'status', label: 'Status' },
    channel: { key: 'channel', label: 'Channel' },
    createdAt: { key: 'createdAt', label: 'Date' },
    amount: { key: 'amount', label: 'Amount', numeric: true },
  };
  // Version 2: "Amount" is renamed "Total" and moves to the 3rd column.
  const columns = V2
    ? [COL.id, COL.customer, { ...COL.amount, label: 'Total' }, COL.status, COL.channel, COL.createdAt]
    : [COL.id, COL.customer, COL.status, COL.channel, COL.createdAt, COL.amount];
  const placeholder = V2 ? 'Find an order' : 'Search orders';

  let q = $state('');
  let status = $state('');
  let data = $state(null);
  let error = $state('');
  let sort = $state({ key: 'createdAt', dir: 'desc' });
  let seq = 0;

  // Fetch on load and whenever the filters change.
  $effect(() => {
    const filters = { status, q: q.trim() };
    const mine = ++seq;
    api.orders(filters)
      .then((d) => { if (mine === seq) { data = d; error = ''; } })
      .catch((e) => { if (mine === seq) error = e.message; });
  });

  const rows = $derived(data ? sortOrders(data.orders, sort.key, sort.dir) : []);
  const count = $derived(pluralOrders(rows.length));

  function sortBy(key) {
    sort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
  }
  function openRow(event, id) {
    if (event.target instanceof Element && event.target.closest('a')) return; // the id link navigates itself
    navigate(`/orders/${id}`);
  }
</script>

{#snippet searchIcon()}
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
{/snippet}

{#snippet statusSelect()}
  <select class="status-select" aria-label="Status" bind:value={status}>
    {#each STATUS_OPTIONS as o (o.value)}
      <option value={o.value}>{o.label}</option>
    {/each}
  </select>
{/snippet}

{#snippet table(tableClass, headClass, rowClass)}
  <table class={tableClass}>
    <thead>
      <tr>
        {#each columns as col (col.key)}
          <th
            class={headClass}
            class:num={col.numeric}
            class:sorted={sort.key === col.key}
            class:asc={sort.key === col.key && sort.dir === 'asc'}
            aria-sort={sort.key === col.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
            onclick={() => sortBy(col.key)}
          >{col.label}</th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#if error}
        <tr><td colspan={columns.length} class="none">Could not load orders: {error}</td></tr>
      {:else if !data}
        <tr><td colspan={columns.length} class="none">Loading orders…</td></tr>
      {:else}
        {#each rows as o (o.id)}
          <tr class={rowClass} onclick={(e) => openRow(e, o.id)}>
            {#each columns as col (col.key)}
              {#if col.key === 'id'}
                <td class="id"><a href={`/orders/${o.id}`}>{o.id}</a></td>
              {:else if col.key === 'customer'}
                <td class="cust">{o.customer.name}</td>
              {:else if col.key === 'status'}
                <td><StatusBadge status={o.status} /></td>
              {:else if col.key === 'channel'}
                <td>{CHANNEL_LABELS[o.channel] || o.channel}</td>
              {:else if col.key === 'createdAt'}
                <td>{shortDate(o.createdAt)}</td>
              {:else if col.key === 'amount'}
                <td class="num money">{money(o.amount)}</td>
              {/if}
            {/each}
          </tr>
        {:else}
          <tr><td colspan={columns.length} class="none">No orders match these filters.</td></tr>
        {/each}
      {/if}
    </tbody>
  </table>
{/snippet}

<div class="orders">
  {#if V2}
    <!-- Version 2 markup: the table lives in a "sheet", the toolbar became "controls" inside it -->
    <div class="sheet">
      <div class="controls">
        <span class="find">
          {@render searchIcon()}
          <input type="search" class="find-input" {placeholder} aria-label={placeholder} bind:value={q} />
        </span>
        {@render statusSelect()}
      </div>
      <div class="sheet-body">
        {@render table('sheet-table', 'head', 'entry')}
      </div>
      <div class="sheet-foot">{count}</div>
    </div>
  {:else}
    <div class="bar">
      <label class="search">
        {@render searchIcon()}
        <input type="search" class="search-input" {placeholder} aria-label={placeholder} bind:value={q} />
      </label>
      {@render statusSelect()}
    </div>
    <div class="grid-wrap">
      {@render table('grid', 'col', 'line')}
      <div class="count">{count}</div>
    </div>
  {/if}
</div>

<style>
  .orders { display: flex; flex-direction: column; gap: 14px; }

  /* shared controls */
  .status-select {
    height: 36px;
    padding: 0 10px;
    border: 1px solid var(--line-2);
    border-radius: 8px;
    background: var(--panel);
    color: var(--text);
    outline: none;
    cursor: pointer;
  }
  .status-select:focus { border-color: var(--amber); }

  /* ---- v1 ---- */
  .bar { display: flex; gap: 10px; align-items: center; }
  .search {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 1 340px;
    height: 36px;
    padding: 0 12px;
    border: 1px solid var(--line-2);
    border-radius: 8px;
    background: var(--panel);
    color: var(--muted);
  }
  .search:focus-within { border-color: var(--amber); box-shadow: 0 0 0 3px rgba(245, 165, 36, 0.15); }
  .search-input, .find-input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--text); }
  .grid-wrap { border: 1px solid var(--line); border-radius: 12px; background: var(--panel); overflow: hidden; }
  .count {
    padding: 10px 16px;
    border-top: 1px solid var(--line);
    font-family: var(--mono);
    font-size: 12px;
    color: var(--muted);
  }

  /* ---- table (both versions) ---- */
  .grid, .sheet-table { width: 100%; font-size: 13px; }
  .col, .head {
    padding: 9px 16px;
    text-align: left;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    background: var(--panel-2);
    border-bottom: 1px solid var(--line);
    white-space: nowrap;
    cursor: pointer;
    user-select: none;
  }
  .col:hover, .head:hover { color: var(--text); }
  .sorted { color: var(--amber-2); }
  .sorted::after { content: ' ▾'; }
  .sorted.asc::after { content: ' ▴'; }
  .num { text-align: right !important; }
  .line td, .entry td {
    padding: 11px 16px;
    border-bottom: 1px solid var(--line);
    color: var(--text-2);
    white-space: nowrap;
  }
  .line:nth-child(even) td { background: rgba(255, 255, 255, 0.015); }
  .line, .entry { cursor: pointer; }
  .line:hover td, .entry:hover td { background: var(--panel-2); }
  tbody tr:last-child td { border-bottom: 0; }
  .id { font-family: var(--mono); font-size: 12.5px; }
  .id a { color: var(--text); text-decoration: none; }
  .id a:hover { color: var(--amber-2); text-decoration: underline; }
  .cust { color: var(--text) !important; font-weight: 500; }
  .money { font-family: var(--mono); font-size: 12.5px; color: var(--text) !important; }
  .none { padding: 34px 16px; text-align: center; color: var(--muted); }

  /* ---- v2 ---- */
  .sheet {
    border: 1px solid var(--line-2);
    border-radius: 14px;
    background: var(--panel);
    overflow: hidden;
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.25);
  }
  .controls {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 14px;
    border-bottom: 1px solid var(--line);
  }
  .find {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 0 1 380px;
    height: 36px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--panel-3);
    color: var(--muted);
  }
  .find:focus-within { box-shadow: 0 0 0 2px var(--amber); }
  .sheet-body { overflow-x: auto; }
  .sheet-foot {
    padding: 10px 16px;
    border-top: 1px solid var(--line);
    background: var(--panel-2);
    text-align: right;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
</style>
