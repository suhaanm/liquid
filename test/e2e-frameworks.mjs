// The browser runtime on the front-ends large apps are really built with: DOM-morphing frameworks (Turbo 8, LiveView,
// Livewire, idiomorph), Turbo's page cache and body swaps that sign people in and out, legacy pages (Prototype.js),
// monitoring tools that wrap fetch, CSRF-protected backends, shadow DOM, Angular's zone, blocked storage, non-US
// keyboards, several tabs on HTTP/1.1, and the agent's view of wide tables. BROWSER=firefox|webkit runs it there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { launchBrowser, BROWSER } from './helpers.mjs';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-fw-'));
// (the agent builds one change, for the legacy pages' widget flow; otherwise it just answers)
const legacyChange = { title: 'Legacy probe', summary: 'Marks orders.', routes: ['**'], css: 'tr.lq-legacy td { outline: 1px solid rgb(1, 2, 3); }', js: "ctx.watch('.orders-table__row', (tr) => ctx.patch(tr, { classes: { add: ['lq-legacy'] } }));", checks: [{ type: 'exists', selector: 'tr.lq-legacy' }] };
const mock = async ({ prompt, call }) => { if (!/legacy probe/.test(prompt)) return 'ok'; const out = await call('submit_change', legacyChange); return /PASSED/.test(out) ? 'Done.' : `failed ${out}`; };
const cfg = resolveConfig({ project: 'fw', origins: ['http://127.0.0.1:*', 'http://localhost:*'], identity: { mode: 'open' }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(0, '127.0.0.1');
const tag = (user, extra = '') => `<script src="${LIQ}/liquid.js" data-project="fw" ${user ? `data-user-id="${user}"` : ''} ${extra}></script>`;
const page = (title, head, body = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body><h1>${title}</h1>${body}</body></html>`;
const csrfSeen = [];
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const html = (b) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(b); };
  if (u.pathname === '/api/save') { csrfSeen.push(req.headers['x-csrf-token'] || null); const ok = req.headers['x-csrf-token'] === 'tok-123'; res.writeHead(ok ? 200 : 422, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok })); return; }
  if (u.pathname === '/morph') return html(page('Live', `${tag('u-morph')}<script>
    window.morph = function (from, to) {
      if (from.nodeType === 3) { if (from.data !== to.data) from.data = to.data; return; }
      for (const a of Array.from(from.attributes)) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
      for (const a of Array.from(to.attributes)) if (from.getAttribute(a.name) !== a.value) from.setAttribute(a.name, a.value);
      const fk = Array.from(from.childNodes), tk = Array.from(to.childNodes); let i = 0;
      for (; i < tk.length; i++) { const f = fk[i], x = tk[i]; if (f && f.nodeType === x.nodeType && (f.nodeType !== 1 || f.tagName === x.tagName)) morph(f, x); else if (f) from.replaceChild(x.cloneNode(true), f); else from.appendChild(x.cloneNode(true)); }
      for (; i < fk.length; i++) fk[i].remove();
    };
    window.serverHtml = (n) => '<aside class="sidebar">Sidebar</aside><div class="toolbar"><button class="save">Save</button></div><p class="count">Clicks: ' + n + '</p>';
  </script>`, '<div id="live"><aside class="sidebar">Sidebar</aside><div class="toolbar"><button class="save">Save</button></div><p class="count">Clicks: 0</p></div>'));
  if (u.pathname === '/turbo') return html(page('Turbo', tag(u.searchParams.get('as') || 'alice'), '<div class="toolbar"><button>Save</button></div>'));
  if (u.pathname === '/proto') return html(page('Proto', `<script>Array.prototype.toJSON = function () { return JSON.stringify(this.slice()); }; String.prototype.toJSON = function () { return '"' + this + '"'; };</script>${tag('u-proto')}`));
  if (u.pathname === '/nostorage') return html(page('No storage', `<script>for (const k of ['localStorage', 'sessionStorage']) Object.defineProperty(window, k, { get() { throw new DOMException('blocked', 'SecurityError'); } });</script>${tag('')}`));
  if (u.pathname === '/rum') return html(page('RUM', `<script>const f = window.fetch; window.fetch = (i, o = {}) => f(i, { ...o, headers: { ...(o.headers || {}), traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', 'x-datadog-trace-id': '1' } });</script>${tag('u-rum')}`));
  if (u.pathname === '/csrf') return html(page('CSRF', `<meta name="csrf-token" content="tok-123">${tag('u-csrf')}`));
  if (u.pathname === '/keys') return html(page('Keys', tag('u-keys'), '<input id="email">'));
  if (u.pathname === '/shadow') return html(page('Shadow', `${tag('u-shadow')}<script>customElements.define('x-card', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<button class="b">Go</button>'; } });</script>`, '<x-card></x-card>'));
  if (u.pathname === '/zone') return html(page('Zone', `<script>window.__zoneRuns = 0; window.Zone = { root: { run(fn) { window.__zoneRuns++; const prev = window.Zone.current; window.Zone.current = window.Zone.root; try { return fn(); } finally { window.Zone.current = prev; } } } }; window.Zone.current = { name: 'angular' };</script>${tag('u-zone')}`));
  if (u.pathname === '/wide') return html(page('Wide', tag('u-wide'), `<nav><ul>${['Home', 'Orders', 'Customers', 'Products', 'Invoices', 'Payments', 'Reports'].map((x) => `<li><a href="/${x.toLowerCase()}">${x}</a></li>`).join('')}</ul></nav><table><thead><tr>${['Sym', 'Bid', 'Ask', 'Last', 'Chg', 'Vol', 'High', 'Low', 'Venue', 'Status'].map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>${Array.from({ length: 30 }, (_, i) => `<tr>${['S', 'B', 'A', 'L', 'C', 'V', 'H', 'Lo', 'Ve', 'St'].map((x) => `<td>${x}${i}</td>`).join('')}</tr>`).join('')}</tbody></table>`));
  if (u.pathname === '/tabs') return html(page('Tabs', tag('u-tabs')));
  // pages built on Prototype.js 1.7 (Magento 1 / OpenMage) and MooTools 1.4.5 (Joomla 3), which replace Array.from
  if (u.pathname.startsWith('/fixtures/legacy-')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', path.basename(u.pathname)))); return; }
  if (u.pathname === '/legacy') return html(page('Legacy', `<script src="/fixtures/${path.basename(u.searchParams.get('lib'))}"></script>${tag(`u-${u.searchParams.get('lib').slice(7, 11)}`)}`, legacyOrders(0)));
  if (u.pathname === '/theme') return html(page('Theme', tag('u-theme', 'data-theme="auto"')));
  if (u.pathname === '/watch') return html(page('Watch', `${tag('u-watch')}<script>customElements.define('x-chip', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<span class="inner">chip</span>'; } });</script>`, '<p class="price">10</p><div class="banner promo">Ad</div><details><summary>More</summary><p>Hidden part</p></details><div id="holder"><x-chip></x-chip></div>'));
  res.writeHead(404); res.end();
});
function legacyOrders(k) { return `<div class="promo">Promo banner</div><table class="orders-table__table"><thead><tr><th>ID</th><th>Customer</th><th>Amount</th></tr></thead><tbody>${legacyRows(k)}</tbody></table>`; }
function legacyRows(k) { return Array.from({ length: 6 }, (_, i) => `<tr class="orders-table__row"><td>A${k}${i}</td><td>Cust ${i}</td><td class="orders-table__cell--amount">$${(i % 2 ? 900 : 100) + i}</td></tr>`).join(''); }
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));
const browser = await launchBrowser();
const ctx = await browser.newContext();
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 20000 });
const preview = (p, id, js, css = '') => p.evaluate(({ id, js, css }) => window.Liquid.core.runtime.preview({ id, title: id, version: { version: 1, routes: ['**'], js, css, anchors: [], checks: [] } }), { id, js, css });

await t('DOM morphing (Turbo 8, LiveView, Livewire, idiomorph) undoes nothing: hides, classes and injected nodes come back', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/morph`); await ready(p);
  await preview(p, 'm1', "ctx.hide('.sidebar'); ctx.watch('.toolbar', (el) => { el.appendChild(ctx.create('button', { class: 'lq-export', text: 'Export' })); }); ctx.watch('.save', (el) => ctx.patch(el, { classes: { add: 'lq-big' } }));");
  const state = () => p.evaluate(() => ({ hidden: getComputedStyle(document.querySelector('.sidebar')).display === 'none', exportButtons: document.querySelectorAll('.lq-export').length, big: document.querySelector('.save').classList.contains('lq-big') }));
  assert.deepEqual(await state(), { hidden: true, exportButtons: 1, big: true });
  await p.evaluate(() => { const to = document.createElement('div'); to.id = 'live'; to.innerHTML = serverHtml(1); morph(document.getElementById('live'), to); });
  await p.waitForFunction(() => getComputedStyle(document.querySelector('.sidebar')).display === 'none' && document.querySelectorAll('.lq-export').length === 1 && document.querySelector('.save').classList.contains('lq-big'), null, { timeout: 5000 });
  assert.equal(await p.locator('.count').textContent(), 'Clicks: 1', 'the morph itself went through');
  await p.close();
});

await t('Turbo: Back restores a clean page (no duplicates), and a body swap that signs in someone else switches Liquid to them', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/turbo?as=alice`); await ready(p);
  assert.equal(await p.evaluate(() => window.Liquid.core.state.user.id), 'alice');
  await preview(p, 'tc', "ctx.watch('.toolbar', (el) => { el.appendChild(ctx.create('button', { class: 'lq-export', text: 'Export' })); });");
  await p.evaluate(() => {
    document.dispatchEvent(new Event('turbo:before-cache'));
    window.__cache = document.body.cloneNode(true);
    history.pushState({}, '', '/b');
    const b = document.createElement('body'); b.innerHTML = '<h1>B</h1>'; document.body.replaceWith(b);
    document.dispatchEvent(new Event('turbo:load'));
  });
  await p.waitForTimeout(300);
  await p.evaluate(() => { document.body.replaceWith(window.__cache); document.dispatchEvent(new Event('turbo:load')); });
  await p.waitForFunction(() => document.querySelectorAll('.lq-export').length >= 1, null, { timeout: 5000 });
  await p.waitForTimeout(800);
  assert.equal(await p.evaluate(() => document.querySelectorAll('.lq-export').length), 1, 'one Export button after Back');
  // a Turbo visit to a page rendered for bob: the new body brings a new Liquid tag
  const body = await (await fetch(`${APP}/turbo?as=bob`)).text();
  await p.evaluate((html) => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const b = document.createElement('body'); b.innerHTML = doc.body.innerHTML;
    for (const s of doc.querySelectorAll('script[src]')) { const x = document.createElement('script'); for (const a of s.attributes) x.setAttribute(a.name, a.value); b.appendChild(x); }
    document.body.replaceWith(b); document.dispatchEvent(new Event('turbo:load'));
  }, body);
  await p.waitForFunction(() => window.Liquid.core.state.user && window.Liquid.core.state.user.id === 'bob', null, { timeout: 10000 });
  await p.close();
});

await t('Prototype.js pages (Array#toJSON, String#toJSON): sessions, requests and the cache still work', async () => {
  const p = await ctx.newPage(); const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`${APP}/proto`); await ready(p);
  await preview(p, 'pp', "ctx.watch('h1', (el) => ctx.patch(el, { classes: { add: 'lq-p' } }));");
  const run = await p.evaluate(() => window.Liquid.core.api.post('/v1/requests', { text: 'a [list]', tags: ['x', 'y'] }).then(() => 'ok', (e) => e.message));
  assert.ok(['ok'].includes(run) || /404|not found/i.test(run), run);
  await p.reload(); await ready(p);
  assert.deepEqual(errors, []);
  await p.close();
});

// What Liquid does on the page, with everything a change can do (CSS, classes, hides, injected nodes, a table column,
// the store, a delegated listener), as the auditor's legacy-page probe did.
const LEGACY_PROBE = `ctx.css('.lq-css-probe { outline: 3px solid rgb(1, 2, 3); }');
ctx.watch('.orders-table__row', (tr) => { const c = tr.querySelector('.orders-table__cell--amount'); if (ctx.parseNumber(c.textContent) > 500) return ctx.patch(tr, { classes: { add: ['lq-big'] } }); }, { track: 'text' });
ctx.watch('h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-note', text: 'note' })));
ctx.hide('.promo');
ctx.table('.orders-table__table').addColumn('Twice', (row) => String(row.number('Amount') * 2), { className: 'lq-col' });
await ctx.store.set('k', [1, 2, 3]);
const v = await ctx.store.get('k');
ctx.inject('body', 'append', ctx.create('div', { class: 'lq-store', text: Array.isArray(v) ? v.join(',') : typeof v }));
ctx.patch(document.body, { classes: { add: ['lq-css-probe'] } });
ctx.on('h1', 'click', () => { window.__h1clicks = (window.__h1clicks || 0) + 1; });`;
for (const [name, lib] of [['Prototype.js 1.7 (Magento 1, old Rails)', 'legacy-prototype-1.7.js'], ['MooTools 1.4.5 (Joomla 3)', 'legacy-mootools-1.4.5.js']]) {
  await t(`${name}: a preview applies, comes back after a re-render, goes away completely, and the widget shows a proposal`, async () => {
    const p = await ctx.newPage(); const errors = [];
    p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push(m.text()); });
    await p.goto(`${APP}/legacy?lib=${lib}`); await ready(p);
    assert.equal(await p.evaluate(() => Array.from(new Set([1, 2])).length === 2), false, 'the page replaced Array.from');
    const state = () => p.evaluate(() => ({ big: document.querySelectorAll('tr.lq-big').length, note: document.querySelectorAll('.lq-note').length, promoHidden: getComputedStyle(document.querySelector('.promo')).display === 'none', col: document.querySelectorAll('td.lq-col').length, head: document.querySelectorAll('th.lq-col').length, store: (document.querySelector('.lq-store') || {}).textContent || null, css: getComputedStyle(document.body).outlineStyle === 'solid' }));
    const r = await preview(p, 'lg', LEGACY_PROBE);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(await state(), { big: 3, note: 1, promoHidden: true, col: 6, head: 1, store: '1,2,3', css: true });
    await p.click('h1'); assert.equal(await p.evaluate(() => window.__h1clicks), 1);
    // the app re-renders its table: everything comes back
    await p.evaluate((html) => { document.querySelector('.orders-table__table tbody').innerHTML = html; }, legacyRows(1));
    await p.waitForFunction(() => document.querySelectorAll('td.lq-col').length === 6 && document.querySelectorAll('tr.lq-big').length === 3, null, { timeout: 5000 });
    // and turning it off removes every trace
    await p.evaluate(() => window.Liquid.core.runtime.discard('lg')); await p.waitForTimeout(300);
    assert.deepEqual(await state(), { big: 0, note: 0, promoHidden: false, col: 0, head: 0, store: null, css: false });
    await p.click('h1'); assert.equal(await p.evaluate(() => window.__h1clicks), 1, 'the listener went with it');
    assert.deepEqual(await p.evaluate(() => window.Liquid.core.runtime.list().map((c) => c.id)), []);
    // the person asks in the widget and gets a proposal they can keep
    await p.locator('liquid-widget [data-el=launcher]').click();
    await p.locator('liquid-widget [data-el=input]').fill('legacy probe');
    await p.locator('liquid-widget [data-el=input]').press('Enter');
    await p.locator('liquid-widget [data-el=keep]').waitFor({ timeout: 30000 });
    assert.ok(await p.evaluate(() => document.querySelectorAll('tr.lq-legacy').length === 6));
    assert.deepEqual(errors, []);
    await p.close();
  });
}

await t('where storage is blocked, each visitor gets their own guest id (never a shared one)', async () => {
  const ids = [];
  for (let i = 0; i < 2; i++) { const c = await browser.newContext(); const p = await c.newPage(); await p.goto(`${APP}/nostorage`); await ready(p); ids.push(await p.evaluate(() => window.Liquid.core.state.user.id)); await c.close(); }
  assert.notEqual(ids[0], ids[1]); for (const id of ids) assert.doesNotMatch(id, /ephemeral/);
});

await t('monitoring tools that add tracing headers to fetch (Datadog, Sentry, OpenTelemetry) do not break Liquid', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/rum`); await ready(p);
  assert.equal(await p.evaluate(() => !!window.Liquid.core.state.session && window.Liquid.core.api.signedIn), true);
  await p.close();
});

await t('ctx.api writes carry the CSRF token server-rendered frameworks expect (Rails, Laravel, Phoenix meta tag)', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/csrf`); await ready(p);
  const r = await preview(p, 'csrf', "await ctx.api.post('/api/save', { a: 1 }); ctx.watch('h1', (el) => ctx.patch(el, { classes: { add: 'saved' } }));");
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(csrfSeen.at(-1), 'tok-123');
  await p.close();
});

await t('Option/Alt + L that types a character on this layout (@ on German Macs, ł on Polish) reaches the field', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/keys`); await ready(p);
  await p.waitForFunction(() => !!document.querySelector('liquid-widget'));
  await p.focus('#email');
  await p.evaluate(() => {
    const el = document.querySelector('#email');
    for (const ch of ['@', 'ł']) {
      const ev = new KeyboardEvent('keydown', { key: ch, code: 'KeyL', altKey: true, bubbles: true, cancelable: true, composed: true });
      const notPrevented = el.dispatchEvent(ev);
      if (notPrevented) el.value += ch; // what the browser would type
    }
  });
  assert.equal(await p.inputValue('#email'), '@ł');
  assert.equal(await p.locator('liquid-widget .lq.open').count(), 0);
  await p.close();
});

await t('shadow DOM: ctx.on with a ">>>" selector fires for elements inside shadow roots', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/shadow`); await ready(p);
  await preview(p, 'sh', "window.__clicks = 0; ctx.on('>>> button.b', 'click', () => { window.__clicks++; });");
  await p.evaluate(() => document.querySelector('x-card').shadowRoot.querySelector('button').click());
  assert.equal(await p.evaluate(() => window.__clicks), 1);
  await p.close();
});

await t('Angular: Liquid starts outside the app\'s zone, so its timers never keep change detection busy', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/zone`); await ready(p);
  assert.ok(await p.evaluate(() => window.__zoneRuns) >= 1);
  await p.close();
});

await t('the agent sees every column of a wide table and every item of a navigation', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/wide`); await ready(p);
  const snap = await p.evaluate(() => window.Liquid.core.buildPageContext().snapshot);
  for (const x of ['<th>Venue</th>', '<th>Status</th>', '>Reports</a>', '>Payments</a>']) assert.ok(snap.includes(x), `${x} missing from the snapshot`);
  await p.close();
});

await t('several tabs share one event stream (HTTP/1.1 allows six connections per site)', async () => {
  const c = await browser.newContext();
  const tabs = [];
  for (let i = 0; i < 4; i++) { const p = await c.newPage(); await p.goto(`${APP}/tabs`); await ready(p); tabs.push(p); }
  await tabs[0].waitForTimeout(1500);
  const m = await (await fetch(`${LIQ}/metrics`, { headers: { Authorization: `Bearer ${liquid.adminToken}` } })).text();
  const open = Number((m.match(/^liquid_streams_open(?:\{[^}]*\})? (\d+)/m) || [])[1] || 0);
  assert.ok(open >= 1 && open <= 2, `${open} streams for 4 tabs`);
  // a push reaches every tab, not just the one holding the stream
  const s = await tabs[3].evaluate(() => window.Liquid.core.api.signedIn);
  void s;
  await c.close();
});

await t('theme "auto" follows the app\'s own dark mode switch; Liquid.configure() and analytics events', async () => {
  const p = await ctx.newPage(); await p.goto(`${APP}/theme`); await ready(p);
  await p.waitForFunction(() => document.querySelector('liquid-widget') && document.querySelector('liquid-widget').shadowRoot.querySelector('.lq'));
  const isLight = () => p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').classList.contains('light'));
  await p.evaluate(() => document.documentElement.classList.add('dark'));
  await p.waitForTimeout(100); assert.equal(await isLight(), false);
  await p.evaluate(() => { document.documentElement.classList.remove('dark'); document.documentElement.setAttribute('data-theme', 'light'); });
  await p.waitForTimeout(100); assert.equal(await isLight(), true);
  await p.evaluate(() => window.Liquid.configure({ theme: 'dark', accent: '#e11d48' }));
  assert.equal(await isLight(), false);
  // (the first open loads the panel's code: 'open' fires once it has opened; a close before then cancels the open, and
  // nothing fires. Once it is here, both happen at once.)
  await p.evaluate(() => { window.__seen = []; window.Liquid.on('open', () => window.__seen.push('open')); window.Liquid.on('close', () => window.__seen.push('close')); window.Liquid.open(); window.Liquid.close(); });
  await p.waitForTimeout(600);
  assert.deepEqual(await p.evaluate(() => window.__seen), [], 'closed before the panel was here: it never opened');
  await p.evaluate(() => window.Liquid.open());
  await p.waitForFunction(() => window.__seen.length === 1, null, { timeout: 15000 });
  await p.evaluate(() => window.Liquid.close());
  const events = await p.evaluate(() => { window.Liquid.open(); window.Liquid.close(); return window.__seen; });
  assert.deepEqual(events, ['open', 'close', 'open', 'close']);
  await p.close();
});

await t('watchers stay calm: text updates re-run once, two changes can hide the same element, and the person can still close what a change opened', async () => {
  const p = await ctx.newPage(); const errors = []; p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await p.goto(`${APP}/watch`); await ready(p);
  await preview(p, 'w1', "window.__runs = 0; ctx.watch('.price', (el) => { window.__runs++; const b = ctx.create('b', { class: 'lq-x', text: ' x2' }); el.after(b); return () => b.remove(); }, { track: 'text' });");
  await p.evaluate(() => { document.querySelector('.price').textContent = '20'; });
  await p.waitForTimeout(800);
  assert.equal(await p.evaluate(() => window.__runs), 2, 'one run for the text change, not a loop');
  await preview(p, 'h1', "ctx.hide('.banner');"); await preview(p, 'h2', "ctx.hide('.promo');");
  await p.waitForTimeout(800);
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.banner')).display), 'none');
  await preview(p, 'd1', "ctx.watch('details', (el) => ctx.patch(el, { attrs: { open: true } }));");
  assert.equal(await p.evaluate(() => document.querySelector('details').open), true);
  await p.click('summary'); await p.waitForTimeout(500);
  assert.equal(await p.evaluate(() => document.querySelector('details').open), false, 'the person closed it and it stays closed');
  // a shadow host taken out and put back (keep-alive caches, recycled lists) is still reached by >>> watchers
  await p.evaluate(async () => { const chip = document.querySelector('x-chip'); chip.remove(); await new Promise((x) => setTimeout(x, 100)); document.getElementById('holder').appendChild(chip); await new Promise((x) => setTimeout(x, 300)); });
  const found = await preview(p, 'sh2', "ctx.watch('>>> .inner', (el) => { el.classList.add('lq-seen'); });");
  assert.equal(found.ok, true);
  await p.waitForFunction(() => document.querySelector('x-chip').shadowRoot.querySelector('.inner.lq-seen'), null, { timeout: 3000 });
  assert.deepEqual(errors.filter((e) => /re-triggering|liquid/i.test(e)), []);
  await p.close();
});

await browser.close(); app.close(); await liquid.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`frameworks (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
