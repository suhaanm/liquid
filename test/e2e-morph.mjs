// Server-driven and fast-moving front-ends, in a real browser (no Liquid server or model needed): DOM morphers
// (morphdom as in Phoenix LiveView, idiomorph as in Turbo 8 / htmx) that take over Liquid's injected nodes, history
// snapshots put back with copies of Liquid's output, apps that update many times a second (tickers, LiveView pushes,
// recycled grid rows), outside scripts that keep overwriting a change (A/B tools), frameworks that keep references to
// their nodes (production Vue, Svelte-style comment anchors), hydration (Astro islands, React roots), declarative
// shadow DOM in swapped content, and change code using timers and promises. BROWSER=firefox|webkit runs it there.
import { launchBrowser, BROWSER } from './helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { PARAMS } from '../src/client/exec.js';
import { CHANGE_PARAMS } from '../src/server/validate.js';
import { isUnstableId } from '../src/shared/selectors.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = fs.readFileSync(path.join(root, 'dist/liquid.js'), 'utf8');
const morphers = fs.readFileSync(path.join(root, 'test/fixtures/morphers.js'), 'utf8');
const vuePath = path.join(root, 'demos/vue/node_modules/vue/dist/vue.global.prod.js');
const vue = fs.existsSync(vuePath) ? fs.readFileSync(vuePath, 'utf8') : null;

// React: server-rendered markup (react-dom/server here) hydrated in the page by a client bundle built on the spot. The
// page hydrates at once, except a lazy part (a Suspense boundary whose code arrives later, like next/dynamic).
const PAGE = `function Details() { return React.createElement('section', { className: 'details' }, React.createElement('h2', { className: 'details-title' }, 'Shipping'), React.createElement('p', { className: 'eta' }, 'Arrives in 3 days')); }
  function Page({ Late }) { const [n, setN] = React.useState(0); return React.createElement('div', { className: 'card' }, React.createElement('h3', { className: 'title' }, 'Lamp'), React.createElement('button', { className: 'add', onClick: () => setN(n + 1) }, 'Add'), React.createElement('span', { className: 'count' }, String(n)), React.createElement(React.Suspense, { fallback: null }, React.createElement(Late))); }`;
// (React and react-dom come with the dev install; without them the React half is skipped, like production Vue)
let ssr = '', client = '', clientApp = '';
try {
  const React = (await import('react')).default;
  const { renderToString } = await import('react-dom/server');
  const { Details, Page } = new Function('React', `${PAGE}; return { Details, Page };`)(React);
  ssr = renderToString(React.createElement(Page, { Late: Details }));
  client = (await build({ stdin: { contents: `import React from 'react'; import { hydrateRoot } from 'react-dom/client'; ${PAGE}
    window.__recoverable = [];
    const Late = React.lazy(() => new Promise((r) => { window.__release = () => r({ default: Details }); }));
    hydrateRoot(document.getElementById('react-root'), React.createElement(Page, { Late }), { onRecoverableError: (e) => window.__recoverable.push(String(e && e.message).slice(0, 120)) });`, resolveDir: root, loader: 'js' }, bundle: true, format: 'iife', write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error' })).outputFiles[0].text;
  clientApp = (await build({ stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client';
    function Chart() { const ref = React.useRef(null); React.useEffect(() => { const d = document.createElement('div'); d.className = 'legend'; d.textContent = 'Legend'; ref.current.appendChild(d); }, []); return React.createElement('div', { className: 'chart', ref }); }
    function Rich() { return React.createElement('div', { className: 'md', dangerouslySetInnerHTML: { __html: '<h2 class="cms">CMS</h2>' } }); }
    createRoot(document.getElementById('root')).render(React.createElement('main', null, React.createElement('h1', { className: 'title' }, 'Hi'), React.createElement(Chart), React.createElement(Rich)));`, resolveDir: root, loader: 'js' }, bundle: true, format: 'iife', write: false, minify: true, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error' })).outputFiles[0].text;
} catch (e) { console.log(`  (react / react-dom not installed: the React hydration part is skipped: ${e.message.split('\n')[0]})`); }

const pages = {
  '/r18': '<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>',
  // a page that replaces the global Promise before Liquid loads, like zone.js (Angular), core-js or bluebird: a class
  // whose then() relies on internal slots only its own constructor sets
  '/zone': `<!doctype html><html><head><script>(function () {
    const Native = Promise; const STATE = Symbol('state'); const QUEUE = Symbol('queue');
    class ZoneLikePromise {
      constructor(executor) { this[STATE] = 'pending'; this[QUEUE] = []; try { executor((v) => this._settle('fulfilled', v), (e) => this._settle('rejected', e)); } catch (e) { this._settle('rejected', e); } }
      _settle(state, value) {
        if (this[STATE] !== 'pending') return;
        if (state === 'fulfilled' && value && typeof value.then === 'function') { value.then((v) => this._settle('fulfilled', v), (e) => this._settle('rejected', e)); return; }
        this[STATE] = state; this.value = value; const q = this[QUEUE]; this[QUEUE] = []; for (const f of q) Native.resolve().then(f);
      }
      then(onFulfilled, onRejected) {
        const queue = this[QUEUE];
        return new ZoneLikePromise((res, rej) => {
          const run = () => { const f = this[STATE] === 'fulfilled' ? onFulfilled : onRejected; if (typeof f !== 'function') return (this[STATE] === 'fulfilled' ? res : rej)(this.value); try { res(f(this.value)); } catch (e) { rej(e); } };
          if (this[STATE] === 'pending') queue.push(run); else Native.resolve().then(run);
        });
      }
      catch(f) { return this.then(undefined, f); }
      finally(f) { return this.then((v) => { f(); return v; }, (e) => { f(); throw e; }); }
      static resolve(v) { return v instanceof ZoneLikePromise ? v : new ZoneLikePromise((r) => r(v)); }
      static reject(e) { return new ZoneLikePromise((_, r) => r(e)); }
      static all(list) { return new ZoneLikePromise((res, rej) => { const out = []; let left = list.length; if (!left) res(out); list.forEach((x, i) => ZoneLikePromise.resolve(x).then((v) => { out[i] = v; if (!--left) res(out); }, rej)); }); }
    }
    window.Promise = ZoneLikePromise;
  })();</script></head><body><h1 id="title">Hello</h1><div id="out"></div></body></html>`,
  '/react16': '<!doctype html><html><body><div id="root"><div data-reactroot=""><h1 id="title">Hello</h1><ul id="l"><li>a</li></ul></div></div></body></html>',
  '/nextfake': '<!doctype html><html><head><script>window.__NEXT_DATA__ = { props: {} };</script></head><body><div id="__next"><h1 id="title">Hello</h1></div></body></html>',
  '/preact': '<!doctype html><html><head><script>window.__NEXT_DATA__ = { props: {} };</script></head><body><div id="__next"><h1 id="title">Hello</h1></div><script>document.getElementById("__next").__k = { type: "preact-root" };</script></body></html>',
  '/form': '<!doctype html><html><body><form id="f"><label for="qty">Qty</label><div id="qty-box"><input name="qty" id="qty" value="1"></div><button type="button">Go</button></form></body></html>',
  '/vform': '<!doctype html><html><body><div id="app" data-v-app><form id="f"><label for="qty">Qty</label><div id="qty-box"><input name="qty" id="qty" value="1"></div></form></div></body></html>',
  '/live': `<!doctype html><html><head><script src="/morphers.js"></script></head><body><h1>Orders</h1><div id="live"></div><script>
    const state = { saves: 0, rows: [{ name: 'Ada', total: '120.00', status: 'Paid' }, { name: 'Bob', total: '75.50', status: 'Overdue' }, { name: 'Cy', total: '9.99', status: 'Paid' }] };
    window.appState = state;
    const render = () => '<div class="toolbar"><button class="save" phx-click="save">Save</button><button class="refresh" phx-click="refresh">Refresh</button></div><p class="status">Saved ' + state.saves + '</p>'
      + '<table class="orders"><thead><tr><th>Name</th><th>Total</th><th>Status</th></tr></thead><tbody>' + state.rows.map((r) => '<tr><td class="name">' + r.name + '</td><td class="total">' + r.total + '</td><td class="st">' + r.status + '</td></tr>').join('') + '</tbody></table>'
      + '<ul class="items">' + state.rows.map((r) => '<li>' + r.name + '</li>').join('') + '</ul>';
    window.patch = (mode) => { const html = render(); if (mode === 'morphdom') { const to = document.createElement('div'); to.id = 'live'; to.innerHTML = html; morphdom(document.getElementById('live'), to, { childrenOnly: true }); } else Idiomorph.morph(document.getElementById('live'), html, { morphStyle: 'innerHTML' }); };
    document.getElementById('live').innerHTML = render();
    document.addEventListener('click', (e) => { const t = e.target.closest('[phx-click]'); if (t && t.getAttribute('phx-click') === 'save') state.saves++; });
  </script></body></html>`,
  '/ticker': `<!doctype html><html><head><script src="/morphers.js"></script></head><body><p>Price: <span class="price">100.00</span></p><div id="rows"></div><script>
    let v = 100; window.stopTicker = false;
    const rows = () => ['AAPL', 'MSFT', 'GOOG'].map((s, i) => '<div class="row" data-sym="' + s + '"><span class="px">' + (v + i).toFixed(2) + '</span></div>').join('');
    document.getElementById('rows').innerHTML = rows();
    window.tick = (hz, morph) => setInterval(() => { if (window.stopTicker) return; v += 0.37; document.querySelector('.price').textContent = v.toFixed(2); if (morph) morphdom(document.getElementById('rows'), '<div id="rows">' + rows() + '</div>'); }, 1000 / hz);
  </script></body></html>`,
  '/grid': `<!doctype html><html><head><style>#vp{height:400px;overflow:auto;position:relative}#sp{position:relative}.vrow{position:absolute;left:0;right:0;height:20px}</style></head><body><div id="vp"><div id="sp"></div></div><script>
    const N = 5000, RH = 20, POOL = 24; const items = Array.from({ length: N }, (_, i) => ({ name: 'Customer ' + i, status: i % 7 === 0 ? 'Overdue' : 'Paid' }));
    const vp = document.getElementById('vp'), sp = document.getElementById('sp'); sp.style.height = N * RH + 'px';
    const pool = Array.from({ length: POOL }, () => { const r = document.createElement('div'); r.className = 'vrow'; r.innerHTML = '<span class="c-name"></span> <span class="c-status"></span>'; sp.appendChild(r); return r; });
    window.draw = () => { const first = Math.floor(vp.scrollTop / RH); for (let k = 0; k < POOL; k++) { const i = first + k; const r = pool[i % POOL]; const it = items[i]; if (!it) continue; r.style.transform = 'translateY(' + i * RH + 'px)'; const [a, , b] = r.childNodes; if (a.textContent !== it.name) { a.textContent = it.name; b.textContent = it.status; } } };
    vp.addEventListener('scroll', () => requestAnimationFrame(draw)); draw();
  </script></body></html>`,
  '/fw': `<!doctype html><html><head>${vue ? '<script src="/vue.js"></script>' : ''}</head><body>
    <div id="app"><div class="summary"><span>Items: {{ n }}</span><em v-if="n > 1" class="many">Many items!</em></div><button class="inc" @click="n++">Add</button></div>
    <div id="fake"><div class="box"><span class="v">0</span><!----></div></div>
    <script>
      window.__errs = [];
      ${vue ? "const app = Vue.createApp({ data: () => ({ n: 0 }) }); app.config.errorHandler = (e) => window.__errs.push(String(e.message)); window.vm = app.mount('#app');" : ''}
      // a framework that keeps references to its nodes and inserts before its comment anchor (Svelte {#if}, Solid, Lit)
      const box = document.querySelector('#fake .box'); const span = box.firstChild; const anchor = box.lastChild; let extra = null;
      window.fakeSet = (v) => { try { span.textContent = String(v); if (v > 1 && !extra) { extra = document.createElement('em'); extra.className = 'more'; extra.textContent = 'More'; box.insertBefore(extra, anchor); } } catch (e) { window.__errs.push(e.message); } };
    </script></body></html>`,
  '/island': `<!doctype html><html><head></head><body><astro-island ssr client="visible"><div class="card"><h3 class="card-title">Lamp</h3><p class="price">$40</p></div></astro-island></body></html>`,
  '/react': `<!doctype html><html><head><script>self.__next_f = self.__next_f || [];</script></head><body><div id="react-root">${ssr}</div><script src="/client.js"></script></body></html>`,
  '/dsd': '<!doctype html><html><head></head><body><div id="slot"></div></body></html>',
  '/plain': '<!doctype html><html><head></head><body><h1 id="title">Hello</h1><p id="box">Box</p><div id="restore"></div></body></html>',
};
const assets = { '/morphers.js': morphers, '/client.js': client, '/vue.js': vue || '', '/app.js': clientApp };

const browser = await launchBrowser();
const context = await browser.newContext();
await context.route('http://app.test/**', (r) => {
  const p = new URL(r.request().url()).pathname;
  if (assets[p] != null) return r.fulfill({ status: 200, contentType: 'text/javascript', body: assets[p] });
  if (p === '/api/missing') return r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"nope"}' });
  if (p === '/api/ok') return r.fulfill({ status: 200, contentType: 'application/json', body: '{"n":3}' });
  return r.fulfill({ status: pages[p] ? 200 : 404, contentType: 'text/html', body: pages[p] || 'nf' });
});
const open = async (p) => {
  const page = await context.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(e.message));
  await page.goto(`http://app.test${p}`);
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    window.__unhandled = [];
    window.addEventListener('unhandledrejection', (e) => window.__unhandled.push(String(e.reason && e.reason.message)));
    window.Liquid.init({ server: 'http://127.0.0.1:9', project: 'morph', widget: false });
    const rt = window.Liquid.core.runtime; window.__health = [];
    const emit = rt.emit; rt.emit = (type, data) => { if (type === 'health') window.__health.push(data); return emit(type, data); };
  });
  return page;
};
const apply = (page, id, js, extra = {}) => page.evaluate(({ id, js, extra }) => window.Liquid.core.runtime.preview({ id, title: id, version: { version: 1, routes: ['**'], js, css: '', anchors: [], checks: [], ...extra } }, { settle: 300, checkTimeout: 300 }), { id, js, extra });
const discard = (page, id) => page.evaluate((id) => window.Liquid.core.runtime.discard(id), id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = (page, id) => page.evaluate((id) => { const c = window.Liquid.core.runtime.list().find((x) => x.id === id); return c && { state: c.state, errors: c.errors.map((e) => e.message) }; }, id);

let n = 0;
const t = async (name, fn) => { try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

await t('the change\'s timers are the guarded ones the browser and the server agree on; Liquid\'s own ids never make selectors', async () => {
  assert.deepEqual(PARAMS, CHANGE_PARAMS);
  assert.equal(isUnstableId('lq-rv1x2y3-1a'), true);
});

for (const mode of ['morphdom', 'idiomorph']) {
  await t(`${mode}: a node injected before an app node of the same tag is never taken for the app's (or the app's for Liquid's)`, async () => {
    const page = await open('/live');
    await apply(page, 'exp', "ctx.watch('.save', (el) => { ctx.inject(el, 'before', ctx.create('button', { class: 'lq-export', text: 'Export', on: { click: () => { window.__exported = (window.__exported || 0) + 1; } } })); });");
    const toolbar = () => page.evaluate(() => Array.from(document.querySelectorAll('.toolbar button')).map((b) => b.textContent + (b.hasAttribute('data-liquid') ? '*' : '')).join('|'));
    assert.match(await page.evaluate(() => document.querySelector('.lq-export').id), /^lq-/, 'injected elements get an id of their own');
    for (let i = 0; i < 3; i++) { await page.evaluate((m) => window.patch(m), mode); await sleep(150); }
    await page.waitForFunction(() => document.querySelectorAll('.lq-export').length === 1);
    assert.equal(await toolbar(), 'Export*|Save|Refresh');
    await page.evaluate(() => document.querySelector('.save').click());
    assert.deepEqual(await page.evaluate(() => [window.appState.saves, window.__exported || 0]), [1, 0], 'the app\'s button does the app\'s thing only');
    await discard(page, 'exp');
    assert.equal(await toolbar(), 'Save|Refresh', 'turning the change off removes only its own node');
    await page.close();
  });
  await t(`${mode}: an added table column comes back after each morph, and turning it off leaves the app's columns`, async () => {
    const page = await open('/live');
    await apply(page, 'col', "ctx.table('table.orders').addColumn('Due', (r) => 'D-' + r.text('Name'), { after: 'Name' });");
    const rows = () => page.evaluate(() => Array.from(document.querySelectorAll('table.orders tr')).map((tr) => Array.from(tr.children).map((c) => c.textContent + (c.hasAttribute('data-liquid') ? '*' : '')).join(',')));
    await page.evaluate((m) => { window.appState.rows[1].status = 'Paid'; window.patch(m); }, mode);
    await page.waitForFunction(() => document.querySelectorAll('table.orders td[data-liquid]').length === 3, null, { timeout: 5000 });
    assert.deepEqual(await rows(), ['Name,Due*,Total,Status', 'Ada,D-Ada*,120.00,Paid', 'Bob,D-Bob*,75.50,Paid', 'Cy,D-Cy*,9.99,Paid']);
    await discard(page, 'col');
    assert.deepEqual(await rows(), ['Name,Total,Status', 'Ada,120.00,Paid', 'Bob,75.50,Paid', 'Cy,9.99,Paid']);
    // an item injected into a list: the app's items survive the morphs and turning the change off
    await apply(page, 'li', "ctx.watch('ul.items', (ul) => { ctx.inject(ul.firstElementChild, 'after', '<li class=\"lq-note\">Note</li>'); });");
    for (let i = 0; i < 2; i++) { await page.evaluate((m) => window.patch(m), mode); await sleep(150); }
    await page.waitForFunction(() => document.querySelectorAll('ul.items li').length === 4);
    await discard(page, 'li');
    assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll('ul.items li')).map((x) => x.textContent).join(',')), 'Ada,Bob,Cy');
    await page.close();
  });
}

await t('content put back from a history snapshot: copies of Liquid\'s output are dropped and hides undone, running or not', async () => {
  const page = await open('/plain');
  await apply(page, 'other', "ctx.watch('#title', () => {});"); // (Liquid is watching the page: some change ran on it)
  const snapshot = '<p class="copy" data-liquid="gone">Liquid banner</p><aside class="side" data-liquid-hidden="gone" style="display: none !important;">Sidebar</aside><nav class="nav">Nav</nav>';
  await page.evaluate((html) => { document.getElementById('restore').innerHTML = html; }, snapshot);
  await page.waitForTimeout(100);
  assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('[data-liquid]').length, getComputedStyle(document.querySelector('.side')).display, document.querySelector('.side').hasAttribute('data-liquid-hidden')]), [0, 'block', false]);
  // a change that is running: one copy of its output, never two
  await apply(page, 'run', "ctx.watch('.nav', (el) => { ctx.inject(el, 'after', ctx.create('p', { class: 'banner', text: 'Banner' })); });");
  const saved = await page.evaluate(() => document.getElementById('restore').innerHTML);
  await page.evaluate((html) => { document.dispatchEvent(new Event('htmx:historyRestore')); document.getElementById('restore').innerHTML = html; }, saved);
  await page.waitForFunction(() => document.querySelectorAll('.banner').length === 1 && document.querySelector('.banner').hasAttribute('data-liquid'));
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.banner').length), 1);
  await discard(page, 'run');
  await page.close();
});

await t('apps updating many times a second: derived text, LiveView pushes and recycled rows stay right, nothing is stopped', async () => {
  const page = await open('/ticker');
  await apply(page, 'tk', "ctx.watch('.price', (el) => { const b = ctx.create('b', { class: 'lq-x2', text: ' (x2 ' + (ctx.parseNumber(el.textContent) * 2).toFixed(2) + ')' }); el.after(b); return () => b.remove(); }, { track: 'text' });");
  await apply(page, 'hl', "ctx.watch('.row[data-sym=\"MSFT\"]', (el) => ctx.patch(el, { classes: { add: 'lq-hl' } }));");
  await page.evaluate(() => { window.tick(30, false); window.tick(15, true); });
  await sleep(3000);
  const on = await page.evaluate(async () => { let k = 0; for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 50)); if (document.querySelector('.row[data-sym="MSFT"]').classList.contains('lq-hl')) k++; } return k; });
  // (a stopped watcher holds it in ~0 of 20 samples; slow CI machines re-apply a little later after each morph: 13/20 seen)
  assert.ok(on >= 10, `highlight held through 15 morphs a second: ${on}/20`);
  await page.evaluate(() => { window.stopTicker = true; });
  await sleep(500);
  assert.equal(await page.evaluate(() => document.querySelector('.lq-x2').textContent), await page.evaluate(() => ` (x2 ${(Number(document.querySelector('.price').textContent) * 2).toFixed(2)})`));
  for (const id of ['tk', 'hl']) assert.deepEqual(await state(page, id), { state: 'active', errors: [] });
  await page.close();
  const grid = await open('/grid');
  await apply(grid, 'od', "ctx.watch('.vrow', (el) => { if (el.querySelector('.c-status').textContent === 'Overdue') ctx.patch(el, { classes: { add: 'lq-overdue' } }); }, { track: 'text' });");
  await grid.evaluate(async () => { const vp = document.getElementById('vp'); const t0 = performance.now(); while (performance.now() - t0 < 2000) { vp.scrollTop += 140; await new Promise((r) => requestAnimationFrame(r)); } });
  await sleep(700);
  assert.equal(await grid.evaluate(() => Array.from(document.querySelectorAll('.vrow')).filter((r) => (r.querySelector('.c-status').textContent === 'Overdue') !== r.classList.contains('lq-overdue')).length), 0, 'every recycled row highlighted right');
  assert.deepEqual(await state(grid, 'od'), { state: 'active', errors: [] });
  await grid.close();
});

await t('something outside rewriting a change\'s text again and again is reported as overriding it; what the change removes itself stays removed', async () => {
  const page = await open('/plain');
  // an A/B testing script that puts its own headline back whenever it changes
  await page.evaluate(() => { const h = document.getElementById('title'); new MutationObserver(() => { if (h.textContent !== 'Variant B') h.textContent = 'Variant B'; }).observe(h, { childList: true, characterData: true, subtree: true }); h.textContent = 'Variant B'; });
  await page.evaluate(() => window.Liquid.core.runtime.setChanges([{ id: 'ab', title: 'ab', enabled: true, status: 'active', version: { version: 1, routes: ['**'], css: '', js: "ctx.watch('#title', (el) => ctx.patch(el, { text: 'Hello from Liquid' }));", anchors: [], checks: [] } }]));
  await page.waitForFunction(() => window.__health.some((h) => h.id === 'ab'), null, { timeout: 10000 });
  await sleep(1500);
  assert.deepEqual(await state(page, 'ab'), { state: 'active', errors: [] }, 'not blamed, not stopped');
  // the next health check of the change says it is overridden
  await page.evaluate(() => { window.__health.length = 0; history.pushState({}, '', '/plain-2'); });
  await page.waitForFunction(() => window.__health.some((h) => h.id === 'ab'), null, { timeout: 10000 });
  const h = await page.evaluate(() => window.__health.find((x) => x.id === 'ab'));
  assert.equal(h.overridden, true, JSON.stringify(h)); assert.deepEqual(h.overriddenSelectors, ['#title']); assert.equal(h.status, 'ok');
  await page.evaluate(() => window.Liquid.core.runtime.setChanges([]));
  // a banner the change's own close button removes stays removed (no re-run brings it back)
  await apply(page, 'ban', "ctx.watch('#title', (el) => { const b = ctx.create('div', { class: 'lq-banner', text: 'Promo ' }); b.append(ctx.create('button', { class: 'lq-x', text: 'x', on: { click: () => b.remove() } })); ctx.inject(el, 'after', b); });");
  await page.click('.lq-x'); await sleep(500);
  assert.equal(await page.evaluate(() => document.querySelectorAll('.lq-banner').length), 0);
  await discard(page, 'ban');
  assert.equal(await page.evaluate(() => window.Liquid.core.runtime.stats().watchers), 0);
  await page.close();
});

await t('frameworks keep their nodes: text and HTML patches hide them instead of detaching (production Vue, comment anchors)', async () => {
  const page = await open('/fw');
  await apply(page, 'fk', "ctx.watch('#fake .box', (el) => ctx.patch(el, { html: '<strong>Your box</strong>' }));");
  await page.evaluate(() => { window.fakeSet(1); window.fakeSet(2); });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#fake .more')).display === 'none');
  assert.deepEqual(await page.evaluate(() => [window.__errs, document.querySelector('#fake .box').innerText.trim()]), [[], 'Your box']);
  await discard(page, 'fk');
  assert.equal(await page.evaluate(() => document.querySelector('#fake .box').innerText.replace(/\s+/g, ' ').trim()), '2More');
  if (vue) {
    await apply(page, 'vs', "ctx.watch('.summary', (el) => ctx.patch(el, { html: '<strong>Your cart</strong>' }));");
    for (let i = 0; i < 3; i++) await page.click('.inc');
    await page.waitForFunction(() => window.vm.n === 3 && getComputedStyle(document.querySelector('.many')).display === 'none');
    assert.deepEqual(await page.evaluate(() => [window.__errs, document.querySelector('.summary').innerText.trim()]), [[], 'Your cart']);
    await discard(page, 'vs');
    await page.click('.inc');
    await page.waitForFunction(() => window.vm.n === 4);
    assert.deepEqual(await page.evaluate(() => [window.__errs, document.querySelector('.summary').innerText.replace(/\s+/g, ' ').trim()]), [[], 'Items: 4Many items!']);
  } else console.log('  (production Vue not installed under demos/vue: that half is skipped)');
  assert.deepEqual(page.__errors, []);
  await page.close();
});

await t('hydration: nothing changes inside an Astro island before it hydrates, or under a React root before React reaches it', async () => {
  const island = await open('/island');
  await apply(island, 'isl', "ctx.watch('.price', (el) => ctx.patch(el, { text: 'Now $32' }));");
  await sleep(700);
  assert.equal(await island.evaluate(() => document.querySelector('.price').textContent), '$40', 'waits while the island is server-rendered');
  await island.evaluate(() => document.querySelector('astro-island').removeAttribute('ssr'));
  await island.waitForFunction(() => document.querySelector('.price').textContent === 'Now $32', null, { timeout: 3000 });
  await island.close();
  if (!client) { console.log('  (React hydration part skipped)'); return; }
  const page = await open('/react');
  await page.evaluate(() => window.Liquid.core.runtime.preview({ id: 'rx', title: 'rx', version: { version: 1, routes: ['**'], css: '', js: "ctx.watch('.eta', (el) => ctx.patch(el, { text: 'Arrives Friday' })); ctx.watch('.details-title', (el) => ctx.inject(el, 'after', ctx.create('span', { class: 'lq-free', text: 'Free shipping' }))); ctx.watch('.title', (el) => ctx.patch(el, { classes: { add: ['lq-t'] } }));", anchors: [], checks: [] } }, { settle: 100, checkTimeout: 100 }));
  await page.waitForFunction(() => document.querySelector('.title').classList.contains('lq-t'), null, { timeout: 3000 }); // the hydrated part: at once
  await sleep(800);
  assert.deepEqual(await page.evaluate(() => [document.querySelector('.eta').textContent, document.querySelectorAll('.lq-free').length]), ['Arrives in 3 days', 0], 'the lazy part waits for its code');
  await page.evaluate(() => window.__release());
  await page.waitForFunction(() => document.querySelector('.eta').textContent === 'Arrives Friday' && document.querySelector('.lq-free'), null, { timeout: 5000 });
  await page.click('.add');
  assert.deepEqual(await page.evaluate(() => [window.__recoverable, document.querySelector('.count').textContent]), [[], '1']);
  await page.close();
});

await t('declarative shadow DOM swapped in with setHTMLUnsafe is reached by ">>>" watchers', async () => {
  const page = await open('/dsd');
  if (!(await page.evaluate(() => typeof Element.prototype.setHTMLUnsafe === 'function'))) { console.log('  (no setHTMLUnsafe in this browser: skipped)'); await page.close(); return; }
  await apply(page, 'dsd', "ctx.watch('>>> .price', (el) => ctx.patch(el, { classes: { add: 'lq-seen' } }));");
  await page.evaluate(() => { document.getElementById('slot').setHTMLUnsafe('<section><product-card><template shadowrootmode="open"><p class="price">$40</p></template></product-card></section>'); });
  await page.waitForFunction(() => { const c = document.querySelector('product-card'); return c && c.shadowRoot && c.shadowRoot.querySelector('.price.lq-seen'); }, null, { timeout: 3000 });
  await page.close();
});

await t('timers and promises in change code: their errors are the change\'s (never the app\'s), and they stop when the change is off', async () => {
  const page = await open('/plain');
  await page.evaluate(() => { window.__appErrors = []; window.addEventListener('error', (e) => window.__appErrors.push(e.message)); });
  const r = await apply(page, 'tm', "window.__ticks = 0; setInterval(() => { window.__ticks++; }, 30); setTimeout(() => { throw new Error('boom in a timer'); }, 20); requestAnimationFrame(() => { window.__raf = true; }); queueMicrotask(() => { window.__micro = true; }); ctx.api.get('/api/missing');");
  await page.waitForFunction(() => { const c = window.Liquid.core.runtime.list().find((x) => x.id === 'tm'); return c && c.errors.length >= 2; }, null, { timeout: 5000 });
  const st = await state(page, 'tm');
  assert.ok(st.errors.some((e) => /boom in a timer/.test(e)), JSON.stringify(st));
  assert.ok(st.errors.some((e) => /404|nope|not found/i.test(e)), JSON.stringify(st));
  assert.deepEqual(await page.evaluate(() => [window.__appErrors, window.__unhandled, !!window.__raf, !!window.__micro]), [[], [], true, true]);
  assert.ok(r.errors.some((e) => /boom in a timer/.test(e.message)), 'the preview shows the timer\'s error');
  await discard(page, 'tm');
  const ticks = await page.evaluate(() => window.__ticks);
  await sleep(200);
  assert.equal(await page.evaluate(() => window.__ticks), ticks, 'the interval stopped with the change');
  assert.deepEqual(page.__errors, []);
  await page.close();
});

await t('promises from ctx calls: a rejection nobody handles is the change\'s error, even through then() or finally()', async () => {
  for (const [name, js] of [['then', "ctx.api.get('/api/missing').then((r) => { window.__got = r; });"], ['finally', "ctx.api.get('/api/missing').finally(() => { window.__fin = true; });"], ['timer', "setTimeout(() => { ctx.api.get('/api/missing').then(() => {}); }, 10);"], ['await', "ctx.watch('#title', async (el) => { const r = await ctx.api.get('/api/missing'); el.dataset.x = r; });"], ['caught', "ctx.api.get('/api/missing').then(() => {}).catch(() => { window.__caught = true; });"]]) {
    const page = await open('/plain');
    await apply(page, name, js);
    await sleep(800);
    const st = await state(page, name);
    assert.deepEqual(await page.evaluate(() => window.__unhandled), [], `${name}: nothing reaches the page's unhandledrejection`);
    if (name === 'caught') assert.deepEqual([st.errors, await page.evaluate(() => window.__caught)], [[], true]);
    else assert.ok(st.errors.some((e) => /404/.test(e)), `${name}: ${JSON.stringify(st)}`);
    await page.close();
  }
});

await t('a page that replaced the global Promise (zone.js style): ctx promises still work, errors stay the change\'s', async () => {
  const page = await open('/zone');
  assert.equal(await page.evaluate(() => Promise.name), 'ZoneLikePromise');
  for (const [name, js, expect] of [
    ['awaited', "const r = await ctx.api.get('/api/ok'); ctx.inject('#out', 'append', ctx.create('p', { class: 'awaited', text: 'n=' + r.n }));", 'n=3'],
    ['chained', "ctx.api.get('/api/ok').then((r) => r.n * 2).then((n) => { ctx.inject('#out', 'append', ctx.create('p', { class: 'chained', text: 'n=' + n })); }).finally(() => { window.__fin = true; });", 'n=6'],
    ['all', "const [a, b] = await Promise.all([ctx.api.get('/api/ok'), ctx.api.get('/api/ok')]); ctx.inject('#out', 'append', ctx.create('p', { class: 'all', text: 'n=' + (a.n + b.n) }));", 'n=6'],
  ]) {
    const r = await apply(page, name, js);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r.errors)}`);
    await page.waitForFunction((c) => document.querySelector('.' + c), name, { timeout: 3000 });
    assert.equal(await page.evaluate((c) => document.querySelector('.' + c).textContent, name), expect);
  }
  await apply(page, 'missing', "ctx.api.get('/api/missing').then(() => {});");
  await sleep(600);
  assert.ok((await state(page, 'missing')).errors.some((e) => /404/.test(e)));
  assert.deepEqual([await page.evaluate(() => window.__unhandled), await page.evaluate(() => window.__fin)], [[], true]);
  assert.deepEqual(page.__errors, []);
  await page.close();
});

await t('no hydration wait where nothing is hydrating: React client apps, React 16 markup, Next-looking and Preact pages', async () => {
  const timeTo = async (page, sel, id) => { const t0 = Date.now(); await page.evaluate(({ sel, id }) => { window.Liquid.core.runtime.preview({ id, title: id, version: { version: 1, routes: ['**'], css: '', js: `ctx.watch(${JSON.stringify(sel)}, (el) => ctx.patch(el, { classes: { add: ['lq-${id}'] } }));`, anchors: [], checks: [] } }, { settle: 100, checkTimeout: 100 }); }, { sel, id }); await page.waitForFunction(({ sel, id }) => { const e = document.querySelector(sel); return e && e.classList.contains('lq-' + id); }, { sel, id }, { timeout: 15000 }); return Date.now() - t0; };
  if (clientApp) {
  const app = await open('/r18');
  await app.waitForSelector('.legend');
  for (const [sel, id] of [['.title', 'a'], ['.cms', 'b'], ['.legend', 'c']]) assert.ok(await timeTo(app, sel, id) < 2000, `${sel} in a React client app`);
  await app.close();
  }
  for (const p of ['/react16', '/nextfake', '/preact']) { const page = await open(p); assert.ok(await timeTo(page, '#title', 'h') < 2000, p); await page.close(); }
});

await t('replacing content: a plain page gets the content replaced (one form control, exact undo); a framework page keeps its nodes, hidden, out of forms and lookups', async () => {
  for (const p of ['/form', '/vform']) {
    const page = await open(p);
    await apply(page, 'qty', "ctx.watch('#qty-box', (el) => ctx.patch(el, { html: '<input name=\"qty\" id=\"qty\" type=\"number\" value=\"5\">' }));");
    await page.fill('#qty-box input[type=number]', '7');
    assert.deepEqual(await page.evaluate(() => [new FormData(document.getElementById('f')).getAll('qty'), document.getElementById('qty').value, document.querySelector('label[for=qty]').control && document.querySelector('label[for=qty]').control.value]), [['7'], '7', '7'], p);
    await discard(page, 'qty');
    assert.deepEqual(await page.evaluate(() => [new FormData(document.getElementById('f')).getAll('qty'), document.getElementById('qty').value, document.querySelectorAll('#qty-box input').length, document.getElementById('qty').disabled]), [['1'], '1', 1, false], `${p}: put back exactly`);
    await page.close();
  }
});

await t('a change\'s own clones and a library\'s clones of its nodes stay; copies of a change that is not running go', async () => {
  const page = await open('/plain');
  await apply(page, 'cl', "const tpl = ctx.create('div', { class: 'chip', text: 'chip' }); const host = document.getElementById('restore'); ctx.inject(host, 'append', tpl); for (let i = 0; i < 3; i++) host.appendChild(tpl.cloneNode(true)); ctx.on('#title', 'click', () => host.appendChild(tpl.cloneNode(true)));");
  await page.click('#title'); await sleep(200);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#restore .chip').length), 5);
  // a drag library cloning the change's node as a mirror
  await page.evaluate(() => { const m = document.querySelector('#restore .chip').cloneNode(true); m.className = 'mirror'; document.body.appendChild(m); });
  await sleep(200);
  assert.equal(await page.evaluate(() => !!document.querySelector('.mirror')), true);
  await discard(page, 'cl');
  assert.equal(await page.evaluate(() => document.querySelectorAll('#restore .chip').length), 0, 'turned off, its clones go too');
  await page.close();
});

await t('timers given to change code: callbacks see this = window; a string handler is refused (it would run as code) and never runs', async () => {
  const page = await open('/plain');
  const r = await apply(page, 'tmr', "setTimeout(function () { window.__self = this === window; }, 10); requestAnimationFrame(function () { window.__raf = this === window; });");
  const s = await apply(page, 'tmr2', "setTimeout('window.__str = 1', 10);");
  await sleep(300);
  assert.deepEqual(await page.evaluate(() => [window.__str, window.__self, window.__raf]), [undefined, true, true]);
  assert.deepEqual(r.errors, []);
  assert.ok(s.errors.some((e) => /Refused: setTimeout needs a function/.test(e.message)), JSON.stringify(s.errors));
  await page.close();
});

await t('destroy(): Liquid stops looking at the page and puts back what it wrapped', async () => {
  const page = await open('/plain');
  await apply(page, 'd', "ctx.watch('#title', () => {});");
  await page.evaluate(() => window.Liquid.destroy());
  await page.evaluate(() => { const d = document.createElement('div'); d.id = 'later'; d.setAttribute('data-liquid', 'x'); document.body.appendChild(d); });
  await sleep(300);
  assert.equal(await page.evaluate(() => !!document.getElementById('later')), true, 'nothing removes marked nodes after destroy');
  assert.equal(await page.evaluate(() => typeof Element.prototype.setHTMLUnsafe !== 'function' || /\[native code\]/.test(Function.prototype.toString.call(Element.prototype.setHTMLUnsafe))), true);
  await page.close();
});

await t('ctx.store is created on first use: changes that never touch it make no store request at page load', async () => {
  const ctx2 = await browser.newContext();
  const asked = [];
  await ctx2.route('http://app.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: pages['/plain'] }));
  await ctx2.route('http://srv.test/**', (r) => { const u = new URL(r.request().url()); if (u.pathname.startsWith('/v1/store')) asked.push(u.pathname); r.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: u.pathname === '/v1/session' ? '{"token":"t","user":{"id":"u"},"session":"s"}' : '{"data":{},"changes":[]}' }); });
  const page = await ctx2.newPage(); await page.goto('http://app.test/plain');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => window.Liquid.init({ server: 'http://srv.test', project: 'p', user: { id: 'u' }, widget: false }));
  const ch = (i, js) => ({ id: 'c' + i, title: 'c' + i, enabled: true, status: 'active', version: { version: 1, routes: ['**'], css: '', js, anchors: [], checks: [] } });
  await page.evaluate((list) => window.Liquid.core.runtime.setChanges(list), Array.from({ length: 10 }, (_, i) => ch(i, "ctx.watch('h1', () => {});")));
  await page.waitForTimeout(1200);
  assert.deepEqual(asked, []);
  await page.evaluate((list) => window.Liquid.core.runtime.setChanges(list), [...Array.from({ length: 10 }, (_, i) => ch(i, "ctx.watch('h1', () => {});")), ch(99, "ctx.store.get('x');")]);
  await page.waitForFunction(() => true); await page.waitForTimeout(1200);
  assert.deepEqual(asked, ['/v1/store/c99']);
  await ctx2.close();
});

await browser.close();
console.log(`morph (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
