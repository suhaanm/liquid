<script setup>
import { computed, ref, watch } from 'vue';
import { api } from '../api.js';
import { CHANNEL_LABELS, clock, countryName, money, shortDate } from '../format.js';
import StatusBadge from '../components/StatusBadge.vue';

const props = defineProps({ id: { type: String, required: true } });
const order = ref(null);
const error = ref(null);
const shipping = ref(false);
const actionError = ref('');

watch(
  () => props.id,
  async (id) => {
    order.value = null;
    error.value = null;
    try {
      const o = await api.order(id);
      if (id === props.id) order.value = o;
    } catch (e) {
      if (id === props.id) error.value = e;
    }
  },
  { immediate: true },
);

const units = computed(() => (order.value ? order.value.items.reduce((n, it) => n + it.qty, 0) : 0));

async function markShipped() {
  shipping.value = true;
  actionError.value = '';
  try {
    order.value = await api.ship(props.id);
  } catch (e) {
    actionError.value = e.message;
  } finally {
    shipping.value = false;
  }
}
</script>

<template>
  <div class="order">
    <RouterLink to="/orders" class="order__back">← Back to orders</RouterLink>

    <div v-if="error" class="order__notice">
      <h2>{{ error.status === 404 ? 'Order not found' : 'Something went wrong' }}</h2>
      <p>{{ error.status === 404 ? `There is no order with id ${id}.` : error.message }}</p>
    </div>
    <div v-else-if="!order" class="order__notice">Loading order…</div>

    <template v-else>
      <header class="order__header">
        <div>
          <div class="order__title-row">
            <h2 class="order__id">{{ order.id }}</h2>
            <StatusBadge :status="order.status" />
          </div>
          <p class="order__meta">
            Placed {{ shortDate(order.createdAt) }}, {{ clock(order.createdAt) }} UTC · via {{ CHANNEL_LABELS[order.channel] || order.channel }}
          </p>
        </div>
        <div class="order__actions">
          <button v-if="order.status !== 'shipped'" type="button" class="order__ship" :disabled="shipping" @click="markShipped">
            Mark as shipped
          </button>
        </div>
      </header>
      <p v-if="actionError" class="order__error" role="alert">{{ actionError }}</p>

      <div class="order__layout">
        <section class="order__card customer">
          <h3 class="order__card-title">Customer</h3>
          <dl class="customer__list">
            <dt>Name</dt><dd>{{ order.customer.name }}</dd>
            <dt>Email</dt><dd><a :href="`mailto:${order.customer.email}`">{{ order.customer.email }}</a></dd>
            <dt>Company</dt><dd>{{ order.customer.company }}</dd>
            <dt>Country</dt><dd>{{ countryName(order.country) }}</dd>
          </dl>
        </section>

        <section class="order__card items">
          <div class="items__head">
            <h3 class="order__card-title">Items</h3>
            <span class="items__summary">{{ order.items.length }} lines · {{ units }} units</span>
          </div>
          <table class="items__table">
            <thead>
              <tr>
                <th>Item</th>
                <th>SKU</th>
                <th class="is-num">Qty</th>
                <th class="is-num">Price</th>
                <th class="is-num">Line total</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(it, i) in order.items" :key="`${it.sku}-${i}`">
                <td class="is-strong">{{ it.name }}</td>
                <td class="is-mono">{{ it.sku }}</td>
                <td class="is-num">{{ it.qty }}</td>
                <td class="is-num">{{ money(it.price) }}</td>
                <td class="is-num is-strong">{{ money(it.qty * it.price) }}</td>
              </tr>
            </tbody>
            <tfoot>
              <tr>
                <td colspan="4">Order total</td>
                <td class="is-num">{{ money(order.amount) }}</td>
              </tr>
            </tfoot>
          </table>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.order { display: flex; flex-direction: column; gap: 18px; }
.order__back { align-self: flex-start; color: var(--teal); font-weight: 600; text-decoration: none; }
.order__back:hover { text-decoration: underline; }
.order__notice {
  padding: 40px;
  border: 1px dashed var(--line-strong);
  border-radius: 8px;
  text-align: center;
  color: var(--ink-3);
}
.order__notice h2 { margin-bottom: 4px; font-family: var(--serif); color: var(--ink); }

.order__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--line);
}
.order__title-row { display: flex; align-items: center; gap: 12px; }
.order__id { font-family: var(--serif); font-size: 26px; font-weight: 700; }
.order__meta { margin-top: 4px; color: var(--ink-3); }
.order__ship {
  height: 38px;
  padding: 0 18px;
  border: 0;
  border-radius: 6px;
  background: var(--teal);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
  box-shadow: inset 0 -2px 0 rgba(0, 0, 0, 0.15);
}
.order__ship:hover { background: var(--teal-dark); }
.order__ship:disabled { opacity: 0.6; cursor: progress; }
.order__error { color: #a32b2b; font-weight: 600; }

.order__layout {
  display: grid;
  grid-template-columns: minmax(250px, 1fr) minmax(0, 2fr);
  gap: 20px;
  align-items: start;
}
.order__card { border: 1px solid var(--line); border-radius: 8px; background: var(--surface); overflow: hidden; }
.order__card-title { font-family: var(--serif); font-size: 17px; font-weight: 700; }
.customer { padding: 16px 20px; }
.customer__list {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 10px 16px;
  margin-top: 12px;
}
.customer__list dt {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.07em;
  text-transform: uppercase;
  color: var(--ink-3);
  padding-top: 2px;
}
.customer__list dd { overflow-wrap: anywhere; font-weight: 500; }
.customer__list a { color: var(--teal); }

.items__head { display: flex; justify-content: space-between; align-items: baseline; padding: 16px 20px 12px; }
.items__summary { font-size: 12.5px; color: var(--ink-3); }
.items__table { width: 100%; }
.items__table th {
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
.items__table td { padding: 11px 20px; border-bottom: 1px solid var(--line); }
.items__table tfoot td { border-bottom: 0; font-weight: 700; background: var(--surface-muted); }
.is-num { text-align: right !important; font-variant-numeric: tabular-nums; }
.is-strong { font-weight: 600; }
.is-mono { font-family: var(--mono); font-size: 12.5px; }

@media (max-width: 960px) { .order__layout { grid-template-columns: 1fr; } }
</style>
