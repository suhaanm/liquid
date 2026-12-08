<script>
  import { V2 } from '../lib/version.js';
  import { STATUS_LABELS } from '../lib/format.js';

  let { status } = $props();
  const label = $derived(STATUS_LABELS[status] || status);
</script>

<!-- v1: <span class="badge pending">   v2: <b class="tag tag-pending"> -->
{#if V2}
  <b
    class="tag"
    class:tag-pending={status === 'pending'}
    class:tag-paid={status === 'paid'}
    class:tag-shipped={status === 'shipped'}
    class:tag-refunded={status === 'refunded'}
  >{label}</b>
{:else}
  <span
    class="badge"
    class:pending={status === 'pending'}
    class:paid={status === 'paid'}
    class:shipped={status === 'shipped'}
    class:refunded={status === 'refunded'}
  >{label}</span>
{/if}

<style>
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 1px 8px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    line-height: 20px;
    white-space: nowrap;
    background: var(--panel-3);
    color: var(--text-2);
  }
  .badge::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .pending { background: rgba(245, 165, 36, 0.12); color: #ffbe4d; }
  .paid { background: rgba(96, 165, 250, 0.12); color: #8ec5ff; }
  .shipped { background: rgba(61, 220, 151, 0.12); color: #5ee6a8; }
  .refunded { background: rgba(248, 113, 113, 0.12); color: #fca5a5; }

  .tag {
    display: inline-block;
    padding: 0 7px;
    border: 1px solid currentColor;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.02em;
    line-height: 18px;
    white-space: nowrap;
  }
  .tag-pending { color: #f5b64a; }
  .tag-paid { color: #7cb8ff; }
  .tag-shipped { color: #4fd99b; }
  .tag-refunded { color: #f19595; }
</style>
