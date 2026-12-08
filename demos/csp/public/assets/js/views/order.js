import { getJson, money, shortDate, statusTag, esc, CHANNEL, COUNTRY } from '../lib.js';

export function mount(root, id) {
  let alive = true;
  root.innerHTML = `
    <a class="back-link" href="/orders">← Back to orders</a>
    <div class="order-head">
      <div>
        <div class="order-title"><h2 class="order-id">${esc(id)}</h2><span class="order-status"></span></div>
        <p class="order-sub">Loading order…</p>
      </div>
      <button class="btn btn-primary ship-btn" type="button" hidden>Mark as shipped</button>
    </div>
    <div class="alert" role="alert" hidden></div>
    <div class="order-grid">
      <section class="panel">
        <div class="panel-head"><h3 class="panel-title">Customer</h3></div>
        <dl class="facts">
          <div class="fact"><dt>Name</dt><dd data-fact="name">—</dd></div>
          <div class="fact"><dt>Email</dt><dd data-fact="email">—</dd></div>
          <div class="fact"><dt>Company</dt><dd data-fact="company">—</dd></div>
          <div class="fact"><dt>Country</dt><dd data-fact="country">—</dd></div>
        </dl>
      </section>
      <section class="panel">
        <div class="panel-head"><h3 class="panel-title">Items</h3></div>
        <table class="data-table items-table">
          <thead><tr><th>Item</th><th>SKU</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Line total</th></tr></thead>
          <tbody class="items-rows"></tbody>
          <tfoot><tr class="total-row"><td colspan="4">Total</td><td class="num" data-fact="total">—</td></tr></tfoot>
        </table>
      </section>
    </div>`;

  const $ = (s) => root.querySelector(s);
  const ship = $('.ship-btn');
  const alert = $('.alert');
  const fact = (k, v) => { $(`[data-fact="${k}"]`).textContent = v; };

  function fill(o) {
    $('.order-status').innerHTML = statusTag(o.status);
    $('.order-sub').textContent = `${shortDate(o.createdAt)} · ${CHANNEL[o.channel] || o.channel} · ${o.items.length} line ${o.items.length === 1 ? 'item' : 'items'}`;
    ship.hidden = o.status === 'shipped';
    fact('name', o.customer.name);
    fact('email', o.customer.email);
    fact('company', o.customer.company);
    fact('country', COUNTRY[o.country] ? `${COUNTRY[o.country]} (${o.country})` : o.country);
    fact('total', money(o.amount));
    $('.items-rows').innerHTML = o.items.map((it) => `
      <tr>
        <td>${esc(it.name)}</td>
        <td class="muted mono">${esc(it.sku)}</td>
        <td class="num">${it.qty}</td>
        <td class="num">${money(it.price)}</td>
        <td class="num">${money(it.qty * it.price)}</td>
      </tr>`).join('');
  }

  getJson(`/api/orders/${encodeURIComponent(id)}`).then((o) => { if (alive) fill(o); }).catch((err) => {
    if (!alive) return;
    $('.order-sub').textContent = '';
    alert.textContent = err.status === 404 ? `Order ${id} not found.` : `Couldn't load the order (${err.message}).`;
    alert.hidden = false;
    if (err.status === 404) $('.order-grid').hidden = true;
  });

  ship.addEventListener('click', async () => {
    ship.disabled = true;
    ship.textContent = 'Marking…';
    try {
      const o = await getJson(`/api/orders/${encodeURIComponent(id)}/ship`, { method: 'POST' });
      if (alive) { fill(o); alert.hidden = true; }
    } catch (err) {
      if (alive) { alert.textContent = `Couldn't mark as shipped (${err.message}).`; alert.hidden = false; }
    } finally {
      ship.disabled = false;
      ship.textContent = 'Mark as shipped';
    }
  });

  return () => { alive = false; };
}
