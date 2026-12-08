<script setup>
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { V2 } from '../version.js';

const route = useRoute();
const links = [
  { to: '/', label: 'Overview', icon: 'M4 13h6V4H4zM14 20h6v-9h-6zM4 20h6v-4H4zM14 7h6V4h-6z' },
  { to: '/orders', label: V2 ? 'Sales orders' : 'Orders', icon: 'M6 3h12l2 4v13H4V7zM4 7h16M9 11h6' },
  { to: '/settings', label: 'Settings', icon: 'M4 7h10M18 7h2M4 17h4M12 17h8M14 4v6M8 14v6' },
];
const isActive = (to) =>
  to === '/' ? route.path === '/' : route.path === to || route.path.startsWith(`${to}/`);
const activeTo = computed(() => links.find((l) => isActive(l.to))?.to);
</script>

<template>
  <aside class="sidebar">
    <RouterLink to="/" class="sidebar__brand">
      <span class="sidebar__mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 8h12M6 12h12M6 16h7" /></svg>
      </span>
      <span class="sidebar__name">Ops Desk</span>
    </RouterLink>

    <nav class="sidebar__nav" aria-label="Primary">
      <RouterLink
        v-for="link in links"
        :key="link.to"
        :to="link.to"
        class="sidebar__link"
        :class="{ 'sidebar__link--active': activeTo === link.to }"
        :aria-current="activeTo === link.to ? 'page' : undefined"
      >
        <svg class="sidebar__icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path :d="link.icon" /></svg>
        <span>{{ link.label }}</span>
      </RouterLink>
    </nav>

    <div class="sidebar__footer">
      <p class="sidebar__org">Harbor &amp; Co. Fulfilment</p>
      <p class="sidebar__plan">Team plan · 4 seats</p>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  position: sticky;
  top: 0;
  flex: none;
  width: 232px;
  height: 100vh;
  display: flex;
  flex-direction: column;
  padding: 22px 16px;
  background: var(--surface);
  border-right: 1px solid var(--line);
}
.sidebar__brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px 26px;
  text-decoration: none;
}
.sidebar__mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 6px;
  background: var(--teal);
  color: #fff;
}
.sidebar__name {
  font-family: var(--serif);
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.sidebar__nav { display: flex; flex-direction: column; gap: 2px; }
.sidebar__link {
  position: relative;
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 9px 10px;
  border-radius: 6px;
  color: var(--ink-2);
  font-weight: 500;
  text-decoration: none;
}
.sidebar__link:hover { background: var(--surface-muted); color: var(--ink); }
.sidebar__icon { color: var(--ink-3); }
.sidebar__link--active,
.sidebar__link--active:hover {
  background: var(--teal-wash);
  color: var(--teal-dark);
  font-weight: 600;
}
.sidebar__link--active::before {
  content: '';
  position: absolute;
  left: -16px;
  top: 6px;
  bottom: 6px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--teal);
}
.sidebar__link--active .sidebar__icon { color: var(--teal); }
.sidebar__footer {
  margin-top: auto;
  padding: 14px 10px 0;
  border-top: 1px solid var(--line);
}
.sidebar__org { font-weight: 600; font-size: 13px; }
.sidebar__plan { font-size: 12px; color: var(--ink-3); }
</style>
