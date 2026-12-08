<script setup>
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { session } from '../session.js';
import { initials } from '../format.js';

const route = useRoute();
const title = computed(() => route.meta.title || 'Ops Desk');
const today = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date());
</script>

<template>
  <header class="topbar">
    <div class="topbar__heading">
      <p class="topbar__eyebrow">{{ today }}</p>
      <h1 class="topbar__title">{{ title }}</h1>
    </div>
    <div class="topbar__user">
      <span class="topbar__avatar" aria-hidden="true">{{ session.user ? initials(session.user.name) : '' }}</span>
      <span class="topbar__name">{{ session.user ? session.user.name : '' }}</span>
    </div>
  </header>
</template>

<style scoped>
.topbar {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
  padding: 22px 36px 18px;
  border-bottom: 1px solid var(--line);
  background: var(--paper);
}
.topbar__eyebrow {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ink-3);
}
.topbar__title {
  font-family: var(--serif);
  font-size: 28px;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.015em;
}
.topbar__user {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 14px 5px 5px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
}
.topbar__avatar {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--teal);
  color: #fff;
  font-size: 11px;
  font-weight: 700;
}
.topbar__name { font-weight: 600; font-size: 13.5px; min-width: 4em; }
</style>
