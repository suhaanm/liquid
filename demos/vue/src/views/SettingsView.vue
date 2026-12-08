<script setup>
import { onBeforeUnmount, ref, watch } from 'vue';
import { session } from '../session.js';

const timezones = [
  ['UTC', 'UTC'],
  ['Europe/London', 'London (GMT)'],
  ['Europe/Berlin', 'Berlin (CET)'],
  ['America/New_York', 'New York (ET)'],
  ['America/Los_Angeles', 'Los Angeles (PT)'],
  ['Asia/Kolkata', 'Kolkata (IST)'],
  ['Asia/Tokyo', 'Tokyo (JST)'],
];

const displayName = ref(session.user ? session.user.name : '');
const touched = ref(false);
const emailNotifications = ref(true);
const timezone = ref('UTC');
const saved = ref(false);
let timer = null;

// Prefill the display name once /api/me has loaded (unless the user already typed).
watch(() => session.user, (user) => {
  if (user && !touched.value) displayName.value = user.name;
});

function save() {
  saved.value = true;
  clearTimeout(timer);
  timer = setTimeout(() => { saved.value = false; }, 2000);
}
onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <form class="settings" @submit.prevent="save">
    <section class="settings__section">
      <div class="settings__intro">
        <h2 class="settings__heading">Profile</h2>
        <p class="settings__help">The name teammates see on orders you touch.</p>
      </div>
      <div class="settings__fields">
        <label class="field" for="display-name">
          <span class="field__label">Display name</span>
          <input id="display-name" v-model="displayName" name="displayName" class="field__control" @input="touched = true" />
        </label>
      </div>
    </section>

    <section class="settings__section">
      <div class="settings__intro">
        <h2 class="settings__heading">Preferences</h2>
        <p class="settings__help">Notifications and how times are shown.</p>
      </div>
      <div class="settings__fields">
        <label class="toggle">
          <input v-model="emailNotifications" type="checkbox" name="emailNotifications" class="toggle__input" />
          <span class="toggle__text">
            <strong>Email notifications</strong>
            <small>Get an email when an order is refunded or stuck in pending.</small>
          </span>
        </label>
        <label class="field" for="timezone">
          <span class="field__label">Timezone</span>
          <select id="timezone" v-model="timezone" name="timezone" class="field__control">
            <option v-for="[value, label] in timezones" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
      </div>
    </section>

    <div class="settings__actions">
      <button type="submit" class="settings__save" :class="{ 'settings__save--done': saved }">{{ saved ? 'Saved' : 'Save' }}</button>
    </div>
  </form>
</template>

<style scoped>
.settings {
  max-width: 820px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
}
.settings__section {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 24px;
  padding: 22px 24px;
}
.settings__section + .settings__section { border-top: 1px solid var(--line); }
.settings__heading { font-family: var(--serif); font-size: 17px; font-weight: 700; }
.settings__help { margin-top: 4px; font-size: 13px; color: var(--ink-3); }
.settings__fields { display: flex; flex-direction: column; gap: 18px; }

.field { display: flex; flex-direction: column; gap: 6px; }
.field__label { font-size: 12px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--ink-2); }
.field__control {
  max-width: 340px;
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  background: var(--surface);
  outline: none;
}
.field__control:focus { border-color: var(--teal); box-shadow: 0 0 0 3px rgba(15, 118, 110, 0.14); }

.toggle { display: flex; align-items: flex-start; gap: 10px; cursor: pointer; }
.toggle__input { width: 17px; height: 17px; margin: 2px 0 0; accent-color: var(--teal); }
.toggle__text { display: flex; flex-direction: column; }
.toggle__text strong { font-weight: 600; }
.toggle__text small { font-size: 12.5px; color: var(--ink-3); }

.settings__actions {
  display: flex;
  justify-content: flex-end;
  padding: 14px 24px;
  border-top: 1px solid var(--line);
  background: var(--surface-muted);
  border-radius: 0 0 8px 8px;
}
.settings__save {
  min-width: 100px;
  height: 38px;
  padding: 0 18px;
  border: 0;
  border-radius: 6px;
  background: var(--teal);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
.settings__save:hover { background: var(--teal-dark); }
.settings__save--done, .settings__save--done:hover { background: #2f7d32; }
</style>
