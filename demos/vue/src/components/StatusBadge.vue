<script setup>
import { computed } from 'vue';
import { V2 } from '../version.js';
import { STATUS_LABELS } from '../format.js';

const props = defineProps({ status: { type: String, required: true } });
const label = computed(() => STATUS_LABELS[props.status] || props.status);
</script>

<!-- v1: <span class="status-badge status-badge--paid">   v2: <em class="state-chip state-chip--paid"> -->
<template>
  <em v-if="V2" class="state-chip" :class="`state-chip--${status}`">{{ label }}</em>
  <span v-else class="status-badge" :class="`status-badge--${status}`">{{ label }}</span>
</template>

<style scoped>
.status-badge {
  display: inline-block;
  padding: 1px 8px;
  border: 1px solid;
  border-radius: 4px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  line-height: 18px;
  white-space: nowrap;
}
.status-badge--pending { color: #9a5b00; background: #fdf3e1; border-color: #f0d6a6; }
.status-badge--paid { color: #1d4f91; background: #e9f0fb; border-color: #c3d4ef; }
.status-badge--shipped { color: #0b6b4a; background: #e3f4ec; border-color: #b5ddca; }
.status-badge--refunded { color: #8a3b3b; background: #f8eceb; border-color: #e7c7c4; }

.state-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-style: normal;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
}
.state-chip::before {
  content: '';
  width: 8px;
  height: 8px;
  border-radius: 2px;
  background: currentColor;
}
.state-chip--pending { color: #a86200; }
.state-chip--paid { color: #22579f; }
.state-chip--shipped { color: #0b7650; }
.state-chip--refunded { color: #94403f; }
</style>
