<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../api.js';
import { clock, money, shortDate, timeAgo } from '../format.js';
import StatusBadge from '../components/StatusBadge.vue';

const POLL_MS = 5000;
const router = useRouter();
const stats = ref(null);
const recent = ref(null);
const activity = ref([]);
const polledAt = ref(Date.now());
let timer = null;
let alive = true;

const cards = computed(() => {
  const s = stats.value;
  return [
    { key: 'revenue', label: 'Revenue', value: s ? money(s.revenue) : '—', note: 'Net of refunds' },
    { key: 'pending', label: 'Pending', value: s ? s.pending : '—', note: 'Awaiting payment' },
    { key: 'shipped', label: 'Shipped', value: s ? s.shipped : '—', note: 'Left the warehouse' },
    { key: 'average', label: 'Average order', value: s ? money(s.avgOrder) : '—', note: 'Excluding refunds' },
  ];
});

async function poll() {
  try {
    const events = await api.activity();
    if (alive) { activity.value = events; polledAt.value = Date.now(); }
  } catch { /* keep the last feed */ }
}

onMounted(() => {
  api.stats().then((s) => { stats.value = s; }).catch(() => {});
  api.orders().then((d) => { recent.value = d.orders.slice(0, 5); }).catch(() => { recent.value = []; });
  poll();
  timer = setInterval(poll, POLL_MS);
});
onBeforeUnmount(() => { alive = false; clearInterval(timer); });
</script>

<template>
  <div class="overview">
    <section class="overview__stats" aria-label="Key figures">
      <div v-for="card in cards" :key="card.key" class="stat" :class="`stat--${card.key}`">
        <h3 class="stat__label">{{ card.label }}</h3>
        <p class="stat__value">{{ card.value }}</p>
        <p class="stat__note">{{ card.note }}</p>
      </div>
    </section>

    <div class="overview__grid">
      <section class="panel">
        <header class="panel__head">
          <h2 class="panel__title">Recent orders</h2>
          <RouterLink to="/orders" class="panel__more">All orders →</RouterLink>
        </header>
        <table class="recent">
          <thead>
            <tr>
              <th>Order</th>
              <th>Customer</th>
              <th>Status</th>
              <th>Date</th>
              <th class="recent__num">Amount</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="recent === null"><td colspan="5" class="recent__empty">Loading…</td></tr>
            <tr v-for="o in recent || []" :key="o.id" class="recent__row" @click="router.push(`/orders/${o.id}`)">
              <td class="recent__id">{{ o.id }}</td>
              <td>{{ o.customer.name }}</td>
              <td><StatusBadge :status="o.status" /></td>
              <td>{{ shortDate(o.createdAt) }}</td>
              <td class="recent__num">{{ money(o.amount) }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="panel">
        <header class="panel__head">
          <h2 class="panel__title">Activity</h2>
          <span class="panel__live">Updated {{ clock(new Date(polledAt).toISOString()) }} UTC</span>
        </header>
        <ul class="feed">
          <li v-if="!activity.length" class="feed__empty">Waiting for events…</li>
          <li v-for="e in activity" :key="e.id" class="feed__item">
            <p class="feed__text">{{ e.text }}</p>
            <time class="feed__time" :datetime="e.at" :title="`${shortDate(e.at)} ${clock(e.at)} UTC`">{{ timeAgo(e.at, polledAt) }}</time>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.overview { display: flex; flex-direction: column; gap: 26px; }

.overview__stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
}
.stat { padding: 18px 22px 16px; }
.stat + .stat { border-left: 1px solid var(--line); }
.stat__label {
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--ink-3);
}
.stat__value {
  margin-top: 8px;
  font-family: var(--serif);
  font-size: 30px;
  font-weight: 700;
  line-height: 1.1;
  font-variant-numeric: lining-nums tabular-nums;
}
.stat__note { margin-top: 4px; font-size: 12.5px; color: var(--ink-3); }
.stat--revenue .stat__value { color: var(--teal-dark); }

.overview__grid {
  display: grid;
  grid-template-columns: minmax(0, 1.7fr) minmax(280px, 1fr);
  gap: 22px;
  align-items: start;
}
.panel { border: 1px solid var(--line); border-radius: 8px; background: var(--surface); overflow: hidden; }
.panel__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: 16px 20px 12px;
}
.panel__title { font-family: var(--serif); font-size: 18px; font-weight: 700; }
.panel__more { color: var(--teal); font-weight: 600; text-decoration: none; font-size: 13px; }
.panel__more:hover { text-decoration: underline; }
.panel__live { font-size: 12px; color: var(--ink-3); }

.recent { width: 100%; }
.recent th {
  padding: 8px 20px;
  border-top: 1px solid var(--line);
  border-bottom: 1px solid var(--line);
  background: var(--surface-muted);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  text-align: left;
  color: var(--ink-3);
}
.recent td { padding: 11px 20px; border-bottom: 1px solid var(--line); white-space: nowrap; }
.recent tbody tr:last-child td { border-bottom: 0; }
.recent__row { cursor: pointer; }
.recent__row:hover td { background: #f3f9f7; }
.recent__id { font-family: var(--mono); font-size: 12.5px; font-weight: 600; }
.recent__num { text-align: right !important; font-variant-numeric: tabular-nums; }
.recent__empty { text-align: center; color: var(--ink-3); padding: 28px !important; }

.feed { list-style: none; margin: 0; padding: 0 20px 10px; border-top: 1px solid var(--line); }
.feed__empty { padding: 22px 0; text-align: center; color: var(--ink-3); }
.feed__item {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 14px;
  padding: 11px 0;
}
.feed__item + .feed__item { border-top: 1px solid var(--line); }
.feed__item:first-child .feed__text { color: var(--teal-dark); font-weight: 600; }
.feed__text { color: var(--ink); }
.feed__time { flex: none; font-size: 12px; color: var(--ink-3); }

@media (max-width: 1080px) {
  .overview__stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .overview__grid { grid-template-columns: 1fr; }
}
</style>
