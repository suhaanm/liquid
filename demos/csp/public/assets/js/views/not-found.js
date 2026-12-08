import { esc } from '../lib.js';

export function mount(root, path) {
  root.innerHTML = `
    <section class="panel empty">
      <h2 class="panel-title">Nothing at <code>${esc(path)}</code></h2>
      <p class="muted">The page may have moved. Try the overview instead.</p>
      <a class="btn btn-secondary" href="/">Go to Overview</a>
    </section>`;
  return null;
}
