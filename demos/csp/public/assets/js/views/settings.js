import { currentUser } from '../lib.js';

const ZONES = ['UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Asia/Kolkata', 'Asia/Tokyo'];

export function mount(root) {
  root.innerHTML = `
    <section class="panel settings-panel">
      <div class="panel-head">
        <div>
          <h2 class="panel-title">Your preferences</h2>
          <p class="panel-sub">Only you see these settings.</p>
        </div>
      </div>
      <form class="settings" id="settings-form" novalidate>
        <label class="field">
          <span class="field-label">Display name</span>
          <input class="input" name="displayName" type="text" autocomplete="name">
        </label>
        <label class="check">
          <input name="emailNotifications" type="checkbox" checked>
          <span><span class="field-label">Email notifications</span><span class="field-help">Daily digest and alerts for orders that need attention.</span></span>
        </label>
        <label class="field">
          <span class="field-label">Timezone</span>
          <select class="input" name="timezone">${ZONES.map((z) => `<option value="${z}"${z === 'Europe/London' ? ' selected' : ''}>${z}</option>`).join('')}</select>
        </label>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit">Save</button>
          <span class="save-note" role="status"></span>
        </div>
      </form>
    </section>`;

  const form = root.querySelector('#settings-form');
  const note = root.querySelector('.save-note');
  let alive = true;
  let timer;

  currentUser().then((me) => {
    if (alive && !form.displayName.value) form.displayName.value = me.name;
  }).catch(() => {});

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    note.textContent = 'Saved';
    note.classList.add('is-visible');
    clearTimeout(timer);
    timer = setTimeout(() => { note.textContent = ''; note.classList.remove('is-visible'); }, 2000);
  });

  return () => { alive = false; clearTimeout(timer); };
}
