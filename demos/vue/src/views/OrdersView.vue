<script setup>
import { computed, ref, watch } from 'vue';
import { api } from '../api.js';
import { V2 } from '../version.js';
import { STATUS_OPTIONS, pluralOrders, sortOrders } from '../format.js';
import OrdersTable from '../components/OrdersTable.vue';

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
const tableClasses = V2
  ? { table: 'sales-ledger__table', th: 'sales-ledger__col', row: 'sales-ledger__entry' }
  : { table: 'orders-table', th: 'orders-table__heading', row: 'orders-table__row' };

const q = ref('');
const status = ref('');
const data = ref(null);
const error = ref('');
const sort = ref({ key: 'createdAt', dir: 'desc' });
let seq = 0;

async function load() {
  const mine = ++seq;
  try {
    const d = await api.orders({ status: status.value, q: q.value.trim() });
    if (mine === seq) { data.value = d; error.value = ''; }
  } catch (e) {
    if (mine === seq) error.value = e.message;
  }
}
// Fetch on load and whenever the filters change.
watch([q, status], load, { immediate: true });

const rows = computed(() => (data.value ? sortOrders(data.value.orders, sort.value.key, sort.value.dir) : []));
const state = computed(() => (error.value ? 'error' : data.value ? 'ready' : 'loading'));
const count = computed(() => pluralOrders(rows.value.length));

function onSort(key) {
  const cur = sort.value;
  sort.value = cur.key === key ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
}
</script>

<template>
  <div class="orders-view">
    <!-- Version 2 markup: renamed blocks, toolbar moved inside the ledger, extra scroller div -->
    <section v-if="V2" class="sales-ledger">
      <div class="ledger-filters">
        <div class="ledger-filters__query">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
          <input v-model="q" type="search" class="ledger-filters__input" :placeholder="placeholder" :aria-label="placeholder" />
        </div>
        <select v-model="status" class="ledger-filters__status" aria-label="Status">
          <option v-for="o in STATUS_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>
      <div class="sales-ledger__scroller">
        <OrdersTable :classes="tableClasses" :rows="rows" :columns="columns" :sort="sort" :state="state" :error="error" @sort="onSort" />
      </div>
      <footer class="sales-ledger__footer">{{ count }}</footer>
    </section>

    <!-- Version 1 markup -->
    <template v-else>
      <div class="orders-toolbar">
        <div class="orders-toolbar__search">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
          <input v-model="q" type="search" class="orders-toolbar__input" :placeholder="placeholder" :aria-label="placeholder" />
        </div>
        <select v-model="status" class="orders-toolbar__status" aria-label="Status">
          <option v-for="o in STATUS_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>
      <div class="orders-table-wrap">
        <OrdersTable :classes="tableClasses" :rows="rows" :columns="columns" :sort="sort" :state="state" :error="error" @sort="onSort" />
        <p class="orders-table-wrap__count">{{ count }}</p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.orders-view { display: flex; flex-direction: column; gap: 16px; }

/* ---------- v1 ---------- */
.orders-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
}
.orders-toolbar__search {
  position: relative;
  flex: 0 1 340px;
  display: flex;
  align-items: center;
  color: var(--ink-3);
}
.orders-toolbar__search svg { position: absolute; left: 11px; pointer-events: none; }
.orders-toolbar__input,
.orders-toolbar__status,
.ledger-filters__status {
  height: 36px;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  background: var(--surface);
  outline: none;
}
.orders-toolbar__input { width: 100%; padding: 0 12px 0 34px; }
.orders-toolbar__input:focus,
.orders-toolbar__status:focus,
.ledger-filters__status:focus { border-color: var(--teal); box-shadow: 0 0 0 3px rgba(15, 118, 110, 0.14); }
.orders-toolbar__status,
.ledger-filters__status { padding: 0 10px; cursor: pointer; }

.orders-table-wrap {
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  overflow: hidden;
}
.orders-table-wrap__count {
  padding: 11px 18px;
  border-top: 1px solid var(--line);
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--ink-3);
}

/* ---------- v2 ---------- */
.sales-ledger {
  border: 1px solid var(--line);
  border-top: 3px solid var(--teal);
  border-radius: 8px;
  background: var(--surface);
  overflow: hidden;
}
.ledger-filters {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 18px;
  background: var(--surface-muted);
  border-bottom: 1px solid var(--line);
}
.ledger-filters__query {
  flex: 0 1 380px;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: 999px;
  background: var(--surface);
  color: var(--ink-3);
}
.ledger-filters__query:focus-within { border-color: var(--teal); box-shadow: 0 0 0 3px rgba(15, 118, 110, 0.14); }
.ledger-filters__input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--ink); }
.ledger-filters__status { margin-left: auto; }
.sales-ledger__scroller { overflow-x: auto; }
.sales-ledger__footer {
  padding: 11px 18px;
  border-top: 1px solid var(--line);
  text-align: right;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-3);
}
</style>
