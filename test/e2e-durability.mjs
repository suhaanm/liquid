// Changes over time, in a real browser (no Liquid server or model needed): memory stays bounded while an app
// re-renders under a change, turning changes off restores exactly what each wrote, live text stays replaced, the
// health check notices a change that silently stopped fitting (and only then), client-side navigations are checked,
// and the change runtime survives apps that reset adopted stylesheets or replace <html>.
// BROWSER=firefox|webkit runs it there.
import { launchBrowser, BROWSER } from './helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = fs.readFileSync(path.join(root, 'dist/liquid.js'), 'utf8');
const browser = await launchBrowser();
const context = await browser.newContext();
// The "app": pages under http://app.test/ (served by the test). state.build switches what it renders, like a redeploy.
const state = { build: 1, big: true, overdue: true };
const appPage = (p) => {
  const b = state.build;
  const cls = b === 1 ? 'kGZsdx' : 'bZkfAO';                       // a styled-components class, renamed by the redeploy
  const purged = b === 1 ? '.bg-hot { background-color: rgb(239, 68, 68); }' : ''; // a utility class the build dropped
  const th = p.endsWith('/customers') ? 'Worth' : 'Value';
  return `<!doctype html><html lang="en"><head><title>app</title><style>${purged}</style></head><body>
    <nav class="${cls}"><a href="/orders">Orders</a></nav><h1 id="title">Orders</h1><p id="status">Pending</p><p id="price">$100.00</p>
    <div id="box">Box</div><div class="promo">Promo</div>
    <table id="t"><thead><tr><th>ID</th><th>${th}</th></tr></thead><tbody>${[1, 2, 3].map((i) => `<tr><td>R${i}</td><td>${i * 100}</td></tr>`).join('')}</tbody></table>
    <table id="orders"><tbody>${[120, 80, state.big ? 900 : 300].map((a, i) => `<tr class="${state.overdue && i === 2 ? 'overdue' : ''}"><td>#${i}</td><td>$${a}</td></tr>`).join('')}</tbody></table>
  </body></html>`;
};
await context.route('http://app.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: appPage(new URL(r.request().url()).pathname) }));
const page = await context.newPage();
const boot = async (url = 'http://app.test/orders') => {
  await page.goto(url);
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    window.Liquid.init({ server: 'http://127.0.0.1:9', project: 'durability', widget: false });
    const rt = window.Liquid.core.runtime;
    window.__health = [];
    const emit = rt.emit; rt.emit = (type, data) => { if (type === 'health') window.__health.push(data); return emit(type, data); };
  });
};
const rt = (fn, arg) => page.evaluate(fn, arg);
const apply = (id, js, extra = {}) => rt(({ id, js, extra }) => window.Liquid.core.runtime.preview({ id, title: id, version: { version: 1, routes: ['**'], js, css: extra.css || '', anchors: extra.anchors || [], checks: extra.checks || [] } }), { id, js, extra });
const discard = (id) => rt((id) => window.Liquid.core.runtime.discard(id), id);
// a kept change, the way the server sends it
const setChanges = (list) => rt((list) => window.Liquid.core.runtime.setChanges(list), list);

let n = 0;
const t = async (name, fn) => { try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

await boot();

await t('memory stays bounded while a table re-renders under patch/inject/hide/nested watch', async () => {
  await rt(() => { const tb = document.querySelector('#t tbody'); window.__render = (k) => { tb.innerHTML = Array.from({ length: 50 }, (_, i) => `<tr><td>R${k}-${i}</td><td>${i}</td></tr>`).join(''); }; window.__render(0); });
  await apply('leak', `ctx.watch('#t tbody tr', (tr) => {
    ctx.patch(tr, { classes: { add: ['hot'] }, attrs: { 'data-hot': '1' } });
    ctx.inject(tr.cells[0], 'append', '<b class="tag">!</b>');
    ctx.hide(tr.cells[1]);
    ctx.watch('#never-there', () => {});
    ctx.on(tr, 'click', () => {});
  });`);
  const cdp = BROWSER === 'chromium' ? await context.newCDPSession(page) : null;
  const nodes = async () => { if (!cdp) return 0; await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('Performance.enable'); return (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'Nodes').value; };
  const stats = () => rt(() => { const s = window.Liquid.core.runtime.stats(); return { disposers: s.changes.leak.disposers, watchers: s.watchers, elements: s.elements, tags: document.querySelectorAll('b.tag').length, hot: document.querySelectorAll('tr.hot').length }; });
  for (let k = 1; k <= 20; k++) { await rt((k) => window.__render(k), k); await page.waitForTimeout(20); }
  await page.waitForTimeout(300);
  const early = await stats(); const nodesEarly = await nodes();
  for (let k = 21; k <= 220; k++) { await rt((k) => window.__render(k), k); await page.waitForTimeout(15); }
  await page.waitForTimeout(400);
  const late = await stats(); const nodesLate = await nodes();
  assert.equal(late.tags, 50, 'every current row has its tag'); assert.equal(late.hot, 50);
  assert.ok(late.disposers <= 2, `undo functions pile up: ${JSON.stringify(late)}`);
  assert.ok(late.watchers <= early.watchers + 2 && late.elements <= early.elements + 10, `watchers grow: ${JSON.stringify({ early, late })}`);
  if (cdp) assert.ok(nodesLate < nodesEarly * 1.5 + 500, `DOM nodes retained: ${nodesEarly} -> ${nodesLate}`);
  await discard('leak');
  assert.deepEqual(await rt(() => [document.querySelectorAll('b.tag, tr.hot, [data-hot], [data-liquid-hidden]').length, window.Liquid.core.runtime.stats().watchers]), [0, 0]);
});

await t('two changes on one element: turning one off hands the value back to the other', async () => {
  const color = () => rt(() => document.getElementById('title').style.color || '(none)');
  await apply('A', "ctx.patch(ctx.$('#title'), { style: { color: 'red' }, classes: { add: ['x'] }, attrs: { title: 'a' } });");
  await apply('B', "ctx.patch(ctx.$('#title'), { style: { color: 'blue' }, classes: { add: ['x'] }, attrs: { title: 'b' } });");
  assert.equal(await color(), 'blue');
  await discard('B');
  assert.deepEqual(await rt(() => { const h = document.getElementById('title'); return [h.style.color, h.classList.contains('x'), h.getAttribute('title')]; }), ['red', true, 'a']);
  await apply('B', "ctx.patch(ctx.$('#title'), { style: { color: 'blue' }, classes: { add: ['x'] } });");
  await discard('A');
  assert.deepEqual(await rt(() => { const h = document.getElementById('title'); return [h.style.color, h.classList.contains('x'), h.getAttribute('title')]; }), ['blue', true, null]);
  await discard('B');
  assert.deepEqual(await rt(() => { const h = document.getElementById('title'); return [h.getAttribute('style'), h.classList.contains('x'), h.hasAttribute('data-liquid-patched')]; }), [null, false, false]);
  // inside watch callbacks (the path morph recovery takes)
  await apply('A2', "ctx.watch('#box', (el) => ctx.patch(el, { style: { color: 'red' } }));");
  await apply('B2', "ctx.watch('#box', (el) => ctx.patch(el, { style: { color: 'blue' } }));");
  await discard('A2');
  assert.equal(await rt(() => document.getElementById('box').style.color), 'blue');
  await discard('B2');
  assert.equal(await rt(() => document.getElementById('box').getAttribute('style')), null);
});

await t('hides are counted: an element two changes hide stays hidden until both are off', async () => {
  const display = () => rt(() => getComputedStyle(document.getElementById('box')).display);
  await apply('H1', "ctx.hide(ctx.$('#box'));");
  await apply('H2', "ctx.hide('#box');");
  await discard('H2');
  assert.equal(await display(), 'none');
  await discard('H1');
  assert.equal(await display(), 'block');
  assert.equal(await rt(() => document.getElementById('box').hasAttribute('data-liquid-hidden')), false);
});

await t('text the app rewrote after a patch is not put back to the stale original when the change is turned off', async () => {
  await apply('T', "ctx.patch(ctx.$('#status'), { text: 'Pending (needs review)' });");
  await rt(() => { document.getElementById('status').firstChild.nodeValue = 'Delivered'; });
  await discard('T');
  assert.equal(await rt(() => document.getElementById('status').textContent), 'Delivered');
  await apply('T2', "ctx.patch(ctx.$('#status'), { text: 'Shown by Liquid' });");
  await discard('T2');
  assert.equal(await rt(() => document.getElementById('status').textContent), 'Delivered');
});

await t('live text: a watch keeps replaced text replaced when the app rewrites it, and derived text never loops', async () => {
  await apply('L1', "ctx.watch('#status', (el) => ctx.patch(el, { text: 'Liquid says hi' }));");
  for (const v of ['Shipped', 'Out for delivery', 'Delivered']) {
    await rt((v) => { document.getElementById('status').firstChild.nodeValue = v; }, v); // in place, as frameworks do
    await page.waitForFunction(() => document.getElementById('status').textContent === 'Liquid says hi');
  }
  await rt(() => { document.getElementById('status').textContent = 'Returned'; }); // the node replaced
  await page.waitForFunction(() => document.getElementById('status').textContent === 'Liquid says hi');
  await discard('L1');
  assert.equal(await rt(() => document.getElementById('status').textContent), 'Returned');
  await apply('L2', "ctx.watch('#price', (el) => ctx.patch(el, { text: el.textContent.replace('$', 'USD ') }), { track: 'text' });");
  await page.waitForTimeout(800);
  assert.equal(await rt(() => document.getElementById('price').textContent), 'USD 100.00');
  await rt(() => { document.getElementById('price').firstChild.nodeValue = '$120.00'; });
  await page.waitForFunction(() => document.getElementById('price').textContent === 'USD 120.00');
  const st = await rt(() => window.Liquid.core.runtime.list().find((c) => c.id === 'L2'));
  assert.equal(st.errors.length, 0, JSON.stringify(st.errors));
  await discard('L2');
  assert.equal(await rt(() => document.getElementById('price').textContent), '$120.00');
});

await t('an app that reassigns document.adoptedStyleSheets keeps the changes\' CSS', async () => {
  await apply('S', '', { css: '#box { outline: 3px solid rgb(200, 0, 0); }' });
  const kept = await rt(() => {
    if (!('adoptedStyleSheets' in Document.prototype)) return 'n/a';
    const s = new CSSStyleSheet(); s.replaceSync('body { margin: 8px; }');
    document.adoptedStyleSheets = [s];
    return [getComputedStyle(document.getElementById('box')).outlineColor, document.adoptedStyleSheets.length];
  });
  if (kept !== 'n/a') assert.deepEqual(kept, ['rgb(200, 0, 0)', 2]);
  await discard('S');
  if (kept !== 'n/a') assert.equal(await rt(() => document.adoptedStyleSheets.length), 1);
  await rt(() => { if (document.adoptedStyleSheets) document.adoptedStyleSheets = []; });
});

await t('ctx.parseNumber reads numbers as the page writes them; ctx.format follows the page language', async () => {
  const r = await apply('N', `window.__n = [ctx.parseNumber('Rp 1.500.000'), ctx.parseNumber('1.234 €'), ctx.parseNumber('1’234.50'), ctx.parseNumber('١٬٢٣٤٫٥'), ctx.parseNumber('1.234', { locale: 'de' }), ctx.parseNumber('$1,234.56')];
    document.documentElement.lang = 'de'; window.__n.push(ctx.parseNumber('1.234'), ctx.format.number(1234.5)); document.documentElement.lang = 'en';`);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(await rt(() => window.__n), [1500000, 1234, 1234.5, 1234.5, 1234, 1234.56, 1234, '1.234,5']);
  await discard('N');
});

await t('a change whose code picks by position waits while the server says it is broken and its anchors are missing here', async () => {
  const base = { id: 'pos', title: 'pos', enabled: true, version: { version: 1, routes: ['**'], css: '#box { letter-spacing: 3px; }', js: "ctx.watch('#t tbody td:nth-child(2)', (td) => ctx.patch(td, { classes: { add: ['pos-hit'] } }));", anchors: [{ selector: 'th', text: 'Amount' }], checks: [] } };
  await setChanges([{ ...base, status: 'broken' }]);
  await page.waitForFunction(() => window.Liquid.core.runtime.list().some((c) => c.id === 'pos' && c.state === 'held'), null, { timeout: 8000 });
  assert.deepEqual(await rt(() => [document.querySelectorAll('.pos-hit').length, getComputedStyle(document.getElementById('box')).letterSpacing]), [0, '3px']);
  await setChanges([{ ...base, status: 'active' }]);
  await page.waitForFunction(() => document.querySelectorAll('.pos-hit').length > 0);
  await setChanges([]);
  assert.equal(await rt(() => document.querySelectorAll('.pos-hit').length), 0);
});

await t('stable selectors skip generated names, words a person reads and positions where something steadier exists', async () => {
  const sels = await rt(() => {
    const host = document.createElement('div');
    host.innerHTML = `<section class="Home_card__nLjiQ"><button class="css-1hw9j7s MuiButton-root" aria-label="Export">Export</button><button class="css-1hw9j7s" aria-label="Close">x</button></section>
      <form><input id="mat-input-3" name="q" aria-label="Search orders"><input id="«r1»" placeholder="Name"></form>
      <ul class="menu"><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul><div class="panel"><span>one</span><span>two</span></div>`;
    document.body.appendChild(host);
    const pick = (s) => window.Liquid.core.runtime.entries && window.Liquid.core.buildPageContext({ picked: host.querySelector(s) }).picked.selector;
    const out = { exportBtn: pick('button.MuiButton-root'), search: pick('input[name=q]'), name: pick('input[placeholder]'), link: pick('a[href="/b"]'), card: pick('section'), second: pick('.panel span:last-child') };
    host.remove();
    return out;
  });
  assert.equal(sels.exportBtn, 'button.MuiButton-root');
  assert.equal(sels.search, 'input[name="q"]');
  assert.doesNotMatch(sels.name, /«r1»|r1/);
  assert.equal(sels.link, 'a[href="/b"]');
  assert.equal(sels.card, 'section[class*="Home_card__"]');
  assert.match(sels.second, /div\.panel > span:nth-of-type\(2\)/);
  for (const s of Object.values(sels)) assert.doesNotMatch(s, /css-1hw9j7s|mat-input-3|aria-label/, s);
});

await t('health: a change that silently stopped fitting is reported broken; selectors that only show up sometimes are not', async () => {
  const change = (status = 'active') => ({ id: 'fit', title: 'fit', enabled: true, status, version: {
    version: 7, routes: ['/orders', '/customers'],
    css: '.kGZsdx { border-bottom: 2px solid rgb(1, 2, 3); } .kGZsdx a:hover { color: red; }',
    js: "ctx.watch('#t tbody tr', (tr) => ctx.patch(tr, { classes: { add: ['bg-hot'] } })); ctx.on('.dialog-ok', 'click', () => {}); if (ctx.$('.only-sometimes')) ctx.toast('x');",
    anchors: [{ selector: '#t' }],
    checks: [{ type: 'style', selector: '#t tbody tr', property: 'background-color', equals: 'rgb(239, 68, 68)' }, { type: 'count', selector: '#t tbody tr', equals: 3 }],
  } });
  const view = async (url = 'http://app.test/orders') => {
    await boot(url);
    await rt((c) => { window.Liquid.core.runtime.setChanges([c]); }, change());
    await page.waitForFunction(() => window.__health.length > 0, null, { timeout: 12000 });
    return rt(() => window.__health[0]);
  };
  state.build = 1;
  await rt(() => { try { for (const k of Object.keys(localStorage)) if (k.startsWith('liquid:seen:')) localStorage.removeItem(k); } catch (_) {} });
  let h = await view(); assert.equal(h.status, 'ok', JSON.stringify(h));
  // the element that only shows up sometimes is there on this view, and not on the next ones
  await boot(); await rt(() => { const d = document.createElement('div'); d.className = 'only-sometimes'; document.body.appendChild(d); });
  await rt((c) => window.Liquid.core.runtime.setChanges([c]), change());
  await page.waitForFunction(() => window.__health.length > 0, null, { timeout: 12000 });
  h = await view(); assert.equal(h.status, 'ok', `a selector seen once must not count: ${JSON.stringify(h)}`);
  h = await view(); assert.equal(h.status, 'ok', JSON.stringify(h));
  // the app is redeployed: the styled-components class is renamed and the utility class purged
  state.build = 2;
  h = await view();
  assert.equal(h.status, 'broken', JSON.stringify(h));
  // the CSS rules on the renamed class (":hover" dropped: it only matches under the mouse); nothing else
  assert.deepEqual(h.missing.map((m) => [m.selector, !!m.implicit, m.kind]), [['.kGZsdx', true, 'css'], ['.kGZsdx a', true, 'css']]);
  assert.deepEqual((h.failedChecks || []).map((k) => k.type), ['style']);
  assert.equal(h.language, 'en');
  assert.ok(!JSON.stringify(h).includes('dialog-ok') && !JSON.stringify(h).includes('only-sometimes'));
  state.build = 1;
});

await t('health runs again after a client-side navigation to another page', async () => {
  await boot();
  await rt(() => window.Liquid.core.runtime.setChanges([{ id: 'spa', title: 'spa', enabled: true, status: 'active', version: { version: 1, routes: ['**'], css: '', js: "ctx.table('#t').addColumn('Flag', () => '');", anchors: [{ selector: 'th', text: 'Value' }], checks: [] } }]));
  await page.waitForFunction(() => window.__health.some((x) => x.id === 'spa'), null, { timeout: 12000 });
  assert.equal(await rt(() => window.__health.find((x) => x.id === 'spa').status), 'ok');
  // the "router" renders /customers, where the anchor's text is gone
  await rt(() => { history.pushState({}, '', '/customers'); document.querySelector('#t thead th:nth-child(2)').textContent = 'Worth'; });
  await page.waitForFunction(() => window.__health.filter((x) => x.id === 'spa').length > 1, null, { timeout: 15000 });
  const last = await rt(() => window.__health.filter((x) => x.id === 'spa').pop());
  assert.equal(last.status, 'broken'); assert.equal(last.route, '/customers');
  await rt(() => window.Liquid.core.runtime.setChanges([]));
});

await t('health: the change\'s own output and the app\'s data-dependent states never count as missing', async () => {
  // "Highlight big orders": a class the change adds, styled by its CSS, checked by an exists check; and a CSS-only
  // change for the app's own state class. On the third view no order is big and none is overdue.
  const big = { id: 'big', title: 'big', enabled: true, status: 'active', version: { version: 2, routes: ['**'], css: 'tr.overdue td { color: rgb(200, 0, 0); }',
    js: "ctx.watch('#orders tbody tr', (tr) => { if (ctx.parseNumber(tr.cells[1].textContent) > 500) return ctx.patch(tr, { classes: { add: ['lq-big'] } }); }, { track: 'text' }); ctx.css('tr.lq-big td { background: rgb(255, 241, 242); }');",
    anchors: [{ selector: '#orders tbody' }], checks: [{ type: 'exists', selector: 'tr.lq-big' }, { type: 'style', selector: 'tr.lq-big td', property: 'background-color', equals: 'rgb(255, 241, 242)' }] } };
  await rt(() => { try { for (const k of Object.keys(localStorage)) if (k.startsWith('liquid:seen:')) localStorage.removeItem(k); } catch (_) {} });
  const reports = [];
  for (let view = 1; view <= 3; view++) {
    state.big = state.overdue = view < 3;
    await boot();
    await rt((c) => window.Liquid.core.runtime.setChanges([c]), big);
    await page.waitForFunction(() => window.__health.length > 0, null, { timeout: 12000 });
    reports.push(await rt(() => window.__health[0]));
  }
  state.big = state.overdue = true;
  for (const h of reports) { assert.equal(h.status, 'ok', JSON.stringify(h)); assert.ok(!h.dead); }
  await rt(() => window.Liquid.core.runtime.setChanges([]));
});

await t('a text patch on an element the framework writes as several text nodes hands every node back', async () => {
  await boot();
  // React renders <span>Total: {n}</span> as two text nodes and updates the second in place
  await rt(() => { const s = document.createElement('span'); s.id = 'count'; s.append('Total: ', '4'); document.body.append(s); window.__type = (n) => { s.lastChild.data = String(n); }; });
  await apply('RT', "ctx.watch('#count', (el) => ctx.patch(el, { text: 'Characters typed' }));");
  await rt(() => window.__type(5));
  await page.waitForFunction(() => document.getElementById('count').textContent === 'Characters typed');
  await discard('RT');
  assert.equal(await rt(() => document.getElementById('count').textContent), 'Total: 5');
  await rt(() => window.__type(6));
  assert.equal(await rt(() => document.getElementById('count').textContent), 'Total: 6');
  // outside a watch: the app's update shows, and turning off restores only what is still Liquid's
  await apply('RT2', "ctx.patch(ctx.$('#count'), { text: 'Typed' });");
  await rt(() => window.__type(7));
  await discard('RT2');
  assert.equal(await rt(() => document.getElementById('count').textContent), 'Total: 7');
});

await t('a held change runs once its anchors show up, and after a client-side navigation to a page that has them', async () => {
  await boot();
  const js = "ctx.watch('.late-orders tr:nth-child(2)', (tr) => ctx.patch(tr, { classes: { add: ['lq-second'] } }));";
  await rt((js) => {
    window.Liquid.core.runtime.setChanges([{ id: 'held', title: 'held', enabled: true, status: 'broken', version: { version: 3, routes: ['**'], css: '', js, anchors: [{ selector: '.late-orders' }], checks: [] } }]);
    setTimeout(() => { const t = document.createElement('table'); t.className = 'late-orders'; t.innerHTML = '<tbody><tr><td>a</td></tr><tr><td>b</td></tr></tbody>'; document.body.append(t); }, 3500);
  }, js);
  await page.waitForFunction(() => window.Liquid.core.runtime.list().some((c) => c.id === 'held' && c.state === 'held'), null, { timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll('.lq-second').length === 1, null, { timeout: 10000 });
  // the anchors go away (another page), and come back with a client-side navigation
  await rt(() => window.Liquid.core.runtime.setChanges([]));
  await rt(() => { document.querySelector('.late-orders').remove(); history.pushState({}, '', '/held-two'); window.__health.length = 0; });
  await rt((js) => window.Liquid.core.runtime.setChanges([{ id: 'held', title: 'held', enabled: true, status: 'broken', version: { version: 3, routes: ['**'], css: '', js, anchors: [{ selector: '.late-orders' }], checks: [] } }]), js);
  await page.waitForFunction(() => window.Liquid.core.runtime.list().some((c) => c.id === 'held' && c.state === 'held'), null, { timeout: 6000 });
  // a held change reports too: the server learns it still doesn't fit here
  await page.waitForFunction(() => window.__health.some((h) => h.id === 'held' && h.status === 'broken'), null, { timeout: 12000 });
  await rt(() => { history.pushState({}, '', '/elsewhere'); const t = document.createElement('table'); t.className = 'late-orders'; t.innerHTML = '<tbody><tr><td>c</td></tr><tr><td>d</td></tr></tbody>'; document.body.append(t); });
  await page.waitForFunction(() => document.querySelectorAll('.lq-second').length === 1, null, { timeout: 8000 });
  await rt(() => window.Liquid.core.runtime.setChanges([]));
});

await t('a stylesheet removed through its own remove() stays removed when the app assigns adoptedStyleSheets', async () => {
  const r = await rt(async () => {
    if (!('adoptedStyleSheets' in Document.prototype)) return 'n/a';
    const R = window.Liquid.core.runtime;
    // a change's CSS (kept) and a sheet taken away the official way (a turned-off change: its remove())
    await R.preview({ id: 'K1', title: 'K1', version: { version: 1, routes: ['**'], css: '#box { outline: 2px solid rgb(0, 0, 200); }', js: '', anchors: [], checks: [] } });
    await R.preview({ id: 'K2', title: 'K2', version: { version: 1, routes: ['**'], css: '#box { text-decoration: underline; }', js: '', anchors: [], checks: [] } });
    await R.discard('K2');
    const app = new CSSStyleSheet(); app.replaceSync('body { margin: 3px; }');
    document.adoptedStyleSheets = [app];
    const out = [getComputedStyle(document.getElementById('box')).outlineColor, getComputedStyle(document.getElementById('box')).textDecorationLine, document.adoptedStyleSheets.length];
    await R.discard('K1');
    document.adoptedStyleSheets = [app];
    out.push(document.adoptedStyleSheets.length);
    document.adoptedStyleSheets = [];
    return out;
  });
  if (r !== 'n/a') assert.deepEqual(r, ['rgb(0, 0, 200)', 'none', 2, 1]);
});

await t('changes keep working after the app replaces the whole <html> element', async () => {
  await boot();
  await apply('H', "ctx.watch('.late', (el) => ctx.patch(el, { classes: { add: ['seen'] } }));");
  await rt(() => {
    const html = document.createElement('html'); html.innerHTML = '<head></head><body><div class="late">late</div></body>';
    document.replaceChild(html, document.documentElement);
  });
  await page.waitForFunction(() => document.querySelector('.late.seen'), null, { timeout: 5000 });
  await discard('H');
});

await browser.close();
console.log(`durability (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
