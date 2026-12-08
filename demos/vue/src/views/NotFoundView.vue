<template>
  <div class="missing">
    <h2 class="missing__title">Page not found</h2>
    <p>That page does not exist. <RouterLink to="/">Go to Overview</RouterLink></p>
  </div>
</template>

<style scoped>
.missing {
  padding: 48px;
  border: 1px dashed var(--line-strong);
  border-radius: 8px;
  text-align: center;
  color: var(--ink-3);
}
.missing__title { margin-bottom: 6px; font-family: var(--serif); color: var(--ink); }
.missing a { color: var(--teal); font-weight: 600; }
</style>
