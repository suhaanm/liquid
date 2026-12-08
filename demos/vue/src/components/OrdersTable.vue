<script setup>
import { useRouter } from 'vue-router';
import { CHANNEL_LABELS, money, shortDate } from '../format.js';
import StatusBadge from './StatusBadge.vue';

// `classes` = { table, th, row }: the class names changed in Version 2.
defineProps({
  rows: { type: Array, required: true },
  columns: { type: Array, required: true },
  sort: { type: Object, required: true },
  classes: { type: Object, required: true },
  state: { type: String, default: 'ready' }, // loading | error | ready
  error: { type: String, default: '' },
});
const emit = defineEmits(['sort']);
const router = useRouter();
const open = (id) => router.push(`/orders/${id}`);
</script>

<template>
  <table :class="classes.table">
    <thead>
      <tr>
        <th
          v-for="col in columns"
          :key="col.key"
          :class="[classes.th, { 'is-num': col.numeric, 'is-sorted': sort.key === col.key, 'is-asc': sort.key === col.key && sort.dir === 'asc' }]"
          :aria-sort="sort.key === col.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'"
          @click="emit('sort', col.key)"
        >{{ col.label }}</th>
      </tr>
    </thead>
    <tbody>
      <tr v-if="state === 'loading'"><td :colspan="columns.length" class="is-empty">Loading orders…</td></tr>
      <tr v-else-if="state === 'error'"><td :colspan="columns.length" class="is-empty">Could not load orders: {{ error }}</td></tr>
      <tr v-else-if="!rows.length"><td :colspan="columns.length" class="is-empty">No orders match these filters.</td></tr>
      <tr v-for="o in rows" :key="o.id" :class="classes.row" @click="open(o.id)">
        <template v-for="col in columns" :key="col.key">
          <td v-if="col.key === 'id'" class="is-id">
            <RouterLink :to="`/orders/${o.id}`" @click.stop>{{ o.id }}</RouterLink>
          </td>
          <td v-else-if="col.key === 'customer'" class="is-strong">{{ o.customer.name }}</td>
          <td v-else-if="col.key === 'status'"><StatusBadge :status="o.status" /></td>
          <td v-else-if="col.key === 'channel'">{{ CHANNEL_LABELS[o.channel] || o.channel }}</td>
          <td v-else-if="col.key === 'createdAt'">{{ shortDate(o.createdAt) }}</td>
          <td v-else-if="col.key === 'amount'" class="is-num is-strong">{{ money(o.amount) }}</td>
        </template>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
table { width: 100%; }
th {
  padding: 10px 18px;
  border-bottom: 1px solid var(--line-strong);
  background: var(--surface-muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  text-align: left;
  color: var(--ink-3);
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}
th:hover { color: var(--ink); }
th.is-sorted { color: var(--teal-dark); }
th.is-sorted::after { content: ' ↓'; }
th.is-asc::after { content: ' ↑'; }
td {
  padding: 13px 18px;
  border-bottom: 1px solid var(--line);
  color: var(--ink-2);
  white-space: nowrap;
}
tbody tr:last-child td { border-bottom: 0; }
tbody tr[class] { cursor: pointer; }
tbody tr[class]:hover td { background: #f3f9f7; }
.is-num { text-align: right; font-variant-numeric: tabular-nums; }
.is-strong { color: var(--ink); font-weight: 600; }
.is-id { font-family: var(--mono); font-size: 12.5px; font-weight: 600; }
.is-id a { color: var(--ink); text-decoration: none; }
.is-id a:hover { color: var(--teal); text-decoration: underline; }
.is-empty { padding: 36px 18px; text-align: center; color: var(--ink-3); }
</style>
