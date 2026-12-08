<script>
  import { session } from '../lib/session.svelte.js';

  const timezones = [
    ['UTC', 'UTC'],
    ['Europe/London', 'London (GMT)'],
    ['Europe/Berlin', 'Berlin (CET)'],
    ['America/New_York', 'New York (ET)'],
    ['America/Los_Angeles', 'Los Angeles (PT)'],
    ['Asia/Kolkata', 'Kolkata (IST)'],
    ['Asia/Tokyo', 'Tokyo (JST)'],
  ];

  let displayName = $state(session.user ? session.user.name : '');
  let touched = $state(false);
  let emailNotifications = $state(true);
  let timezone = $state('UTC');
  let saved = $state(false);
  let timer;

  // Prefill the display name once /api/me has loaded (unless the user already typed).
  $effect(() => {
    if (session.user && !touched) displayName = session.user.name;
  });
  $effect(() => () => clearTimeout(timer));

  function save(event) {
    event.preventDefault();
    saved = true;
    clearTimeout(timer);
    timer = setTimeout(() => { saved = false; }, 2000);
  }
</script>

<form class="prefs" onsubmit={save}>
  <div class="group">
    <label for="display-name" class="lbl">Display name</label>
    <input id="display-name" name="displayName" class="ctl" bind:value={displayName} oninput={() => (touched = true)} />
    <p class="hint">Shown in the top bar and on order history.</p>
  </div>

  <div class="group">
    <span class="lbl">Notifications</span>
    <label class="switch">
      <input type="checkbox" name="emailNotifications" bind:checked={emailNotifications} />
      <span class="track" aria-hidden="true"></span>
      <span>Email notifications</span>
    </label>
    <p class="hint">A morning summary of pending and refunded orders.</p>
  </div>

  <div class="group">
    <label for="timezone" class="lbl">Timezone</label>
    <select id="timezone" name="timezone" class="ctl" bind:value={timezone}>
      {#each timezones as [value, label] (value)}
        <option {value}>{label}</option>
      {/each}
    </select>
  </div>

  <div class="foot">
    <button type="submit" class="save" class:done={saved}>{saved ? 'Saved' : 'Save'}</button>
  </div>
</form>

<style>
  .prefs {
    max-width: 640px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--panel);
  }
  .group { display: flex; flex-direction: column; gap: 8px; padding: 18px 20px; }
  .group + .group { border-top: 1px solid var(--line); }
  .lbl { font-weight: 600; color: var(--text); }
  .hint { font-size: 12.5px; color: var(--muted); }
  .ctl {
    max-width: 360px;
    height: 38px;
    padding: 0 12px;
    border: 1px solid var(--line-2);
    border-radius: 8px;
    background: var(--panel-2);
    color: var(--text);
    outline: none;
  }
  .ctl:focus { border-color: var(--amber); box-shadow: 0 0 0 3px rgba(245, 165, 36, 0.15); }

  .switch { position: relative; display: inline-flex; align-items: center; gap: 10px; cursor: pointer; align-self: flex-start; }
  .switch input { position: absolute; z-index: 1; opacity: 0; width: 34px; height: 20px; margin: 0; cursor: pointer; }
  .track {
    position: relative;
    width: 34px;
    height: 20px;
    border-radius: 999px;
    background: var(--panel-3);
    border: 1px solid var(--line-2);
    transition: background 0.15s;
  }
  .track::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--text-2);
    transition: transform 0.15s;
  }
  .switch input:checked + .track { background: var(--amber); border-color: var(--amber); }
  .switch input:checked + .track::after { transform: translateX(14px); background: var(--amber-ink); }
  .switch input:focus-visible + .track { outline: 2px solid var(--amber); outline-offset: 2px; }

  .foot { display: flex; justify-content: flex-end; padding: 14px 20px; border-top: 1px solid var(--line); background: var(--panel-2); border-radius: 0 0 12px 12px; }
  .save {
    min-width: 96px;
    height: 38px;
    padding: 0 16px;
    border: 0;
    border-radius: 9px;
    background: var(--amber);
    color: var(--amber-ink);
    font-weight: 700;
    cursor: pointer;
  }
  .save:hover { background: var(--amber-2); }
  .save.done { background: #3ddc97; }
</style>
