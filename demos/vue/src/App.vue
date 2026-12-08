<script setup>
import { onMounted } from 'vue';
import AppSidebar from './components/AppSidebar.vue';
import AppTopbar from './components/AppTopbar.vue';
import { loadSession } from './session.js';

onMounted(loadSession);
</script>

<template>
  <div class="layout">
    <AppSidebar />
    <div class="layout__main">
      <AppTopbar />
      <main class="layout__content">
        <RouterView />
      </main>
    </div>
  </div>
</template>

<style scoped>
.layout {
  display: flex;
  min-height: 100vh;
  /* keeps the sidebar colour running the full height of long pages */
  background: linear-gradient(to right, var(--surface) 231px, var(--line) 231px, var(--line) 232px, transparent 232px);
}
.layout__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.layout__content {
  width: 100%;
  max-width: 1200px;
  padding: 26px 36px 60px;
}
</style>
