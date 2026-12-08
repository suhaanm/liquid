import { initShell, getJson, formatMoney, formatDate, statusBadge, escapeHtml, CHANNEL_LABEL, COUNTRY } from './lib.js';

initShell();

const id = decodeURIComponent(window.location.pathname.split('/').filter(Boolean)[1] || '');
const $ = (sel) => document.querySelector(sel);
const statusSlot = $('.order-header__status');
const meta = $('.order-header__meta');
const shipButton = $('.order-header__ship');
const shipLabel = $('.order-header__ship .button__label');
const notice = $('.notice');
const grid = $('.order-detail__grid');

function setField(name, value) {
  const el = document.querySelector(`[data-field="${name}"]`);
  if (el) el.textContent = value;
}

function render(order) {
  statusSlot.innerHTML = statusBadge(order.status);
  meta.textContent = `Placed ${formatDate(order.createdAt)} · ${CHANNEL_LABEL[order.channel] || order.channel} order · ${order.items.length} ${order.items.length === 1 ? 'item' : 'items'}`;
  shipButton.hidden = order.status === 'shipped';
  setField('name', order.customer.name);
  setField('email', order.customer.email);
  setField('company', order.customer.company);
  setField('country', COUNTRY[order.country] ? `${COUNTRY[order.country]} (${order.country})` : order.country);
  setField('total', formatMoney(order.amount));
  $('.items-table__body').innerHTML = order.items.map((it) => `
    <tr class="items-table__row">
      <td class="items-table__cell">${escapeHtml(it.name)}</td>
      <td class="items-table__cell items-table__cell--muted">${escapeHtml(it.sku)}</td>
      <td class="items-table__cell items-table__cell--numeric">${it.qty}</td>
      <td class="items-table__cell items-table__cell--numeric">${formatMoney(it.price)}</td>
      <td class="items-table__cell items-table__cell--numeric">${formatMoney(it.qty * it.price)}</td>
    </tr>`).join('');
}

function showError(message) {
  notice.textContent = message;
  notice.hidden = false;
}

async function load() {
  try {
    render(await getJson(`/api/orders/${encodeURIComponent(id)}`));
  } catch (err) {
    meta.textContent = '';
    shipButton.hidden = true;
    if (err.status === 404) {
      grid.hidden = true;
      showError(`Order ${id} was not found. It may have been deleted or the link is wrong.`);
    } else {
      showError(`Couldn't load this order: ${err.message}`);
    }
  }
}

shipButton.addEventListener('click', async () => {
  shipButton.disabled = true;
  shipLabel.textContent = 'Shipping…';
  try {
    render(await getJson(`/api/orders/${encodeURIComponent(id)}/ship`, { method: 'POST' }));
    notice.hidden = true;
  } catch (err) {
    showError(`Couldn't mark as shipped: ${err.message}`);
  } finally {
    shipButton.disabled = false;
    shipLabel.textContent = 'Mark as shipped';
  }
});

load();
