// Stress Lab: everything here is plain DOM, no framework, no network.

// ---------- deterministic data ----------
let seed = 20261208;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

const SECTORS = ['Technology', 'Healthcare', 'Energy', 'Financials', 'Industrials', 'Utilities', 'Materials', 'Consumer', 'Telecom', 'Real estate'];
const NAME_A = ['North', 'Blue', 'Silver', 'Quantum', 'Bright', 'Iron', 'Summit', 'Cedar', 'Nova', 'Harbor', 'Atlas', 'Pioneer', 'Vertex', 'Golden', 'Crystal', 'Swift'];
const NAME_B = ['Systems', 'Labs', 'Dynamics', 'Holdings', 'Networks', 'Energy', 'Foods', 'Robotics', 'Health', 'Logistics', 'Materials', 'Capital', 'Media', 'Motors', 'Bio', 'Works'];
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const ROWS = 5000;
const UPDATES_PER_TICK = 400;
const TICK_MS = 250;
const fmtMoney = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtInt = new Intl.NumberFormat('en-US');

const rows = [];
const usedSymbols = new Set();
for (let i = 0; i < ROWS; i++) {
  let sym;
  do {
    const len = 3 + Math.floor(rand() * 2);
    sym = Array.from({ length: len }, () => pick(LETTERS)).join('');
  } while (usedSymbols.has(sym));
  usedSymbols.add(sym);
  const price = 5 + rand() * 495;
  rows.push({ id: i + 1, sym, name: `${pick(NAME_A)} ${pick(NAME_B)}`, sector: pick(SECTORS), open: price, price, volume: Math.floor(rand() * 5_000_000) });
}

// ---------- table ----------
const tbody = document.getElementById('market-body');
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const now = () => new Date().toLocaleTimeString('en-US', { hour12: false });
const startTime = now();
tbody.innerHTML = rows
  .map((r) => `<tr data-id="${r.id}"><td class="num muted">${r.id}</td><td class="sym">${r.sym}</td><td>${esc(r.name)}</td><td><span class="sector">${r.sector}</span></td><td class="num price">${fmtMoney.format(r.price)}</td><td class="num chg">0.00</td><td class="num pct">0.00%</td><td class="num vol">${fmtInt.format(r.volume)}</td><td class="time muted">${startTime}</td></tr>`)
  .join('');
// Cache cell references so each tick only writes textContent/className.
const cells = Array.from(tbody.rows, (tr) => ({ tr, price: tr.cells[4], chg: tr.cells[5], pct: tr.cells[6], vol: tr.cells[7], time: tr.cells[8] }));

let live = true;
let ticks = 0;
let writes = 0;
const tickEl = document.getElementById('tick-count');
const writeEl = document.getElementById('cell-count');
const dot = document.getElementById('live-dot');

function tick() {
  if (!live) return;
  const t = now();
  for (let k = 0; k < UPDATES_PER_TICK; k++) {
    const i = Math.floor(Math.random() * ROWS);
    const r = rows[i];
    const c = cells[i];
    r.price = Math.max(0.5, r.price * (1 + (Math.random() - 0.5) * 0.02));
    r.volume += Math.floor(Math.random() * 5000);
    const diff = r.price - r.open;
    const dir = diff >= 0 ? 'up' : 'down';
    c.price.textContent = fmtMoney.format(r.price);
    c.chg.textContent = (diff >= 0 ? '+' : '') + fmtMoney.format(diff);
    c.pct.textContent = (diff >= 0 ? '+' : '') + ((diff / r.open) * 100).toFixed(2) + '%';
    c.vol.textContent = fmtInt.format(r.volume);
    c.time.textContent = t;
    c.chg.className = `num chg ${dir}`;
    c.pct.className = `num pct ${dir}`;
    writes += 5;
  }
  ticks++;
  tickEl.textContent = fmtInt.format(ticks);
  writeEl.textContent = fmtInt.format(writes);
  dot.classList.toggle('blink');
}
setInterval(tick, TICK_MS);

const toggleBtn = document.getElementById('toggle-live');
toggleBtn.addEventListener('click', () => {
  live = !live;
  toggleBtn.textContent = live ? 'Pause updates' : 'Resume updates';
  toggleBtn.setAttribute('aria-pressed', String(!live));
  dot.classList.toggle('paused', !live);
});

const filter = document.getElementById('grid-filter');
const visible = document.getElementById('grid-visible');
filter.addEventListener('input', () => {
  const q = filter.value.trim().toLowerCase();
  let shown = 0;
  rows.forEach((r, i) => {
    const hit = !q || r.sym.toLowerCase().includes(q) || r.name.toLowerCase().includes(q);
    cells[i].tr.hidden = !hit;
    if (hit) shown++;
  });
  visible.textContent = `${fmtInt.format(shown)} shown`;
});

// ---------- nested shadow roots ----------
const STATUS = {
  online: { label: 'Online', color: '#16a34a' },
  busy: { label: 'Busy', color: '#dc2626' },
  away: { label: 'Away', color: '#d97706' },
  offline: { label: 'Offline', color: '#6b7280' },
};

class StatusBadge extends HTMLElement {
  static observedAttributes = ['status'];
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: inline-flex; }
        .badge { display: inline-flex; align-items: center; gap: 6px; padding: 2px 10px 2px 8px; border-radius: 999px; font: 600 12px/20px system-ui, sans-serif; background: color-mix(in srgb, var(--c) 12%, white); color: var(--c); border: 1px solid color-mix(in srgb, var(--c) 30%, white); }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--c); }
      </style>
      <span class="badge" part="badge"><span class="dot"></span><span class="label"></span></span>`;
  }
  attributeChangedCallback() { this.render(); }
  connectedCallback() { this.render(); }
  render() {
    const s = STATUS[this.getAttribute('status')] || STATUS.offline;
    const badge = this.shadowRoot.querySelector('.badge');
    badge.style.setProperty('--c', s.color);
    this.shadowRoot.querySelector('.label').textContent = s.label;
  }
}

class MemberCard extends HTMLElement {
  constructor() {
    super();
    this.likes = 0;
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: block; }
        .card { display: grid; grid-template-columns: 44px 1fr auto; gap: 12px; align-items: center; padding: 14px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; }
        .avatar { width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center; color: #fff; font: 700 15px system-ui, sans-serif; background: linear-gradient(135deg, #6366f1, #0ea5e9); }
        .name { font: 600 15px/1.3 system-ui, sans-serif; color: #111827; }
        .role { font: 13px/1.4 system-ui, sans-serif; color: #6b7280; }
        .meta { display: flex; gap: 8px; align-items: center; margin-top: 6px; }
        .actions { display: flex; flex-direction: column; gap: 6px; align-items: flex-end; }
        button { font: 500 13px system-ui, sans-serif; padding: 6px 10px; border-radius: 8px; border: 1px solid #d1d5db; background: #f9fafb; cursor: pointer; }
        button:hover { background: #f3f4f6; }
        input { font: 13px system-ui, sans-serif; padding: 6px 8px; border: 1px solid #d1d5db; border-radius: 8px; width: 140px; }
        .notes { grid-column: 1 / -1; display: flex; gap: 8px; }
      </style>
      <div class="card" part="card">
        <div class="avatar" aria-hidden="true"></div>
        <div>
          <div class="name"><slot name="name">Unnamed</slot></div>
          <div class="role"><slot name="role"></slot></div>
          <div class="meta"><status-badge></status-badge></div>
        </div>
        <div class="actions">
          <button type="button" class="kudos">Kudos <span class="count">0</span></button>
          <button type="button" class="cycle">Change status</button>
        </div>
        <div class="notes"><input type="text" placeholder="Add a note…" aria-label="Note" /><button type="button" class="save">Save</button></div>
      </div>`;
    const root = this.shadowRoot;
    root.querySelector('.kudos').addEventListener('click', () => { root.querySelector('.count').textContent = ++this.likes; });
    root.querySelector('.cycle').addEventListener('click', () => {
      const keys = Object.keys(STATUS);
      const next = keys[(keys.indexOf(this.getAttribute('status')) + 1) % keys.length];
      this.setAttribute('status', next);
    });
    root.querySelector('.save').addEventListener('click', () => {
      const input = root.querySelector('input');
      if (input.value.trim()) toast(`Note saved for ${this.querySelector('[slot=name]')?.textContent}`);
      input.value = '';
    });
  }
  static observedAttributes = ['status'];
  attributeChangedCallback() { this.sync(); }
  connectedCallback() {
    const name = this.querySelector('[slot=name]')?.textContent || '?';
    this.shadowRoot.querySelector('.avatar').textContent = name.split(' ').map((p) => p[0]).join('').slice(0, 2);
    this.sync();
  }
  sync() { this.shadowRoot.querySelector('status-badge')?.setAttribute('status', this.getAttribute('status') || 'offline'); }
}

class TeamBoard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: block; }
        .board { display: grid; gap: 10px; padding: 12px; border-radius: 14px; background: #f8fafc; border: 1px dashed #cbd5e1; }
        .bar { display: flex; justify-content: space-between; align-items: center; font: 13px system-ui, sans-serif; color: #475569; }
        .bar strong { color: #0f172a; }
      </style>
      <div class="board" part="board">
        <div class="bar"><span><strong class="count">0</strong> members</span><span>shadow root #1</span></div>
        <slot></slot>
      </div>`;
    this.shadowRoot.querySelector('slot').addEventListener('slotchange', () => {
      this.shadowRoot.querySelector('.count').textContent = this.querySelectorAll('member-card').length;
    });
  }
}
customElements.define('status-badge', StatusBadge);
customElements.define('member-card', MemberCard);
customElements.define('team-board', TeamBoard);

// ---------- dialog ----------
const dialog = document.getElementById('alert-dialog');
const symbolSelect = document.getElementById('alert-symbol');
symbolSelect.innerHTML = rows.slice(0, 50).map((r) => `<option value="${r.sym}">${r.sym} · ${esc(r.name)}</option>`).join('');
const openDialog = () => dialog.showModal();
document.getElementById('open-dialog').addEventListener('click', openDialog);
document.querySelectorAll('[data-open-dialog]').forEach((b) => b.addEventListener('click', openDialog));
dialog.addEventListener('close', () => {
  if (dialog.returnValue === 'save') {
    const data = new FormData(document.getElementById('alert-form'));
    toast(`Alert saved: ${data.get('symbol')} ${data.get('condition')} ${data.get('threshold')}`);
  }
});
dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close('cancel'); });

// ---------- toast ----------
const toastEl = document.getElementById('toast');
let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 3000);
}

// ---------- very long text ----------
const WORDS = ('service account agreement provider customer data processing liability warranty termination notice period subscription renewal payment invoice fee tax jurisdiction law dispute arbitration confidentiality information disclosure security breach incident availability uptime support response maintenance window update feature modification suspension acceptable use content license intellectual property trademark feedback third party integration export deletion retention backup region transfer compliance audit certification indemnification remedy damages limitation exclusion force majeure assignment amendment waiver severability entire agreement counterpart electronic signature').split(' ');
const sentence = () => {
  const n = 12 + Math.floor(rand() * 18);
  const w = Array.from({ length: n }, () => pick(WORDS));
  w[0] = w[0][0].toUpperCase() + w[0].slice(1);
  return w.join(' ') + '.';
};
const para = () => Array.from({ length: 4 + Math.floor(rand() * 5) }, sentence).join(' ');
const article = document.getElementById('long-article');
const parts = [];
for (let s = 1; s <= 12; s++) {
  parts.push(`<h3>${s}. ${pick(WORDS)[0].toUpperCase()}${pick(WORDS).slice(1)} and ${pick(WORDS)}</h3>`);
  for (let p = 0; p < 4; p++) parts.push(`<p>${para()}</p>`);
  if (s % 4 === 0) parts.push(`<ul>${Array.from({ length: 5 }, () => `<li>${sentence()}</li>`).join('')}</ul>`);
}
article.innerHTML = parts.join('');
const tokenChars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
document.getElementById('long-token').textContent = 'unbroken-' + Array.from({ length: 2000 }, () => tokenChars[Math.floor(rand() * tokenChars.length)]).join('');
document.getElementById('long-log').textContent = Array.from({ length: 6 }, (_, i) =>
  `2026-12-08T09:${String(10 + i).padStart(2, '0')}:00.000Z INFO request_id=${Math.floor(rand() * 1e12)} method=GET path=/api/v1/accounts/${Math.floor(rand() * 1e6)}/invoices?include=line_items,customer,payments,refunds,disputes,credit_notes&expand=customer.default_payment_method,customer.address,customer.tax_ids&limit=100&starting_after=inv_${Math.floor(rand() * 1e9)} status=200 duration_ms=${Math.floor(rand() * 900)} user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"`
).join('\n');

// ---------- KPIs ----------
const countNodes = () => {
  let n = document.getElementsByTagName('*').length;
  const walk = (root) => root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) { n += el.shadowRoot.querySelectorAll('*').length; walk(el.shadowRoot); } });
  walk(document);
  return n;
};
document.getElementById('kpi-nodes').textContent = fmtInt.format(countNodes());
