<script>
  import { session } from '../lib/session.svelte.js';
  import { initials } from '../lib/format.js';

  let { title } = $props();
</script>

<header class="top">
  <h1 class="page-title">{title}</h1>
  <div class="who">
    <span class="online" aria-hidden="true"></span>
    <span class="who-name">{session.user ? session.user.name : ''}</span>
    <span class="who-avatar" aria-hidden="true">{session.user ? initials(session.user.name) : ''}</span>
  </div>
</header>

<style>
  .top {
    position: sticky;
    top: 0;
    z-index: 5;
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 60px;
    padding: 0 32px;
    border-bottom: 1px solid var(--line);
    background: rgba(13, 15, 19, 0.85);
    backdrop-filter: blur(10px);
  }
  .page-title { font-size: 17px; font-weight: 650; letter-spacing: 0.005em; }
  .who {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 4px 4px 12px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--panel);
  }
  .online { width: 7px; height: 7px; border-radius: 50%; background: #3ddc97; }
  .who-name { font-size: 13px; font-weight: 600; min-width: 3em; }
  .who-avatar {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: 7px;
    background: var(--panel-3);
    color: var(--amber-2);
    font-size: 11px;
    font-weight: 700;
  }
</style>
