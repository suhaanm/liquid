// Liquid living inside other people's pages, in a real browser: tabs that go to the background or into the
// back/forward cache while holding the shared stream, a leader that goes silent, sandboxed frames, micro-frontends
// that unmount Liquid while it starts, second script tags, older copies, portals, pages that replace <html>, repair
// tests answered by the right tab, full localStorage, prerendering, the version handshake (and old servers' CORS),
// and the snapshot fitted to the agent's budget on a big page. BROWSER=firefox|webkit runs it there.
// HOSTS_PORT=<n> uses ports n (Liquid), n+1 (proxy) and n+2 (app) instead of free ones.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { chromium } from 'playwright';
import { launchBrowser, BROWSER, withLiquidDebug } from './helpers.mjs';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
const BASE = Number(process.env.HOSTS_PORT || 0);
const port = (i) => (BASE ? BASE + i : 0);
let n = 0;
// ONLY=<words> runs the groups whose name contains them.
const t = async (name, fn) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The scripted agent: a change that tints the heading and marks it; a repair (prompt with <repair>) that follows the
// orders table's new class name.
const mock = async ({ prompt, call }) => {
  if (/<repair /.test(prompt)) {
    const out = await call('submit_change', { title: 'Mark orders table', summary: 'Marks the table.', routes: ['/orders'], css: '', js: "ctx.watch('table', (el) => ctx.patch(el, { classes: { add: ['lq-v2'] } }));", anchors: [{ selector: 'table' }], checks: [{ type: 'exists', selector: 'table.lq-v2' }] });
    return /PASSED/.test(out) ? 'Repaired.' : 'Could not repair.';
  }
  if (/orders table/.test(prompt)) {
    const out = await call('submit_change', { title: 'Mark orders table', summary: 'Marks the table.', routes: ['/orders'], css: '', js: "ctx.watch('.v1-table', (el) => ctx.patch(el, { classes: { add: ['lq-v1'] } }));", anchors: [{ selector: '.v1-table', description: 'orders table' }], checks: [{ type: 'exists', selector: '.lq-v1' }] });
    return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
  }
  const out = await call('submit_change', { title: 'Tint heading', summary: 'Tints the heading.', routes: ['**'], css: 'h1 { color: rgb(9, 8, 7); }', js: "ctx.watch('h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-mark', text: 'marked' })));", anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: '.lq-mark' }] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-hosts-'));
const cfg = resolveConfig({ project: 'p', projects: { p: {}, billing: {}, crm: {}, portal: {}, hr: {} }, origins: ['http://127.0.0.1:*', 'http://localhost:*', 'null'], ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(port(0), '127.0.0.1');
const lu = new URL(LIQ);

// A proxy in front of Liquid that can act like an older server (CORS lets through only the headers it knows) or a
// newer one that refuses this client (426), and records which requests carried X-Liquid-Client.
const proxy = { mode: 'pass', seen: [] };
const px = http.createServer((req, res) => {
  proxy.seen.push({ method: req.method, url: req.url, client: req.headers['x-liquid-client'] || null, asked: req.headers['access-control-request-headers'] || '' });
  const origin = req.headers.origin;
  if (proxy.mode === 'old' && req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': origin || '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Last-Event-ID' });
    res.end(); return;
  }
  // a server with a minimum client version: a request that doesn't say which Liquid it is counts as too old
  if (proxy.mode === 'min' && req.method !== 'OPTIONS' && req.url.startsWith('/v1/') && !req.headers['x-liquid-client']) {
    res.writeHead(426, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': origin || '*' });
    res.end(JSON.stringify({ error: 'Reload the page.', code: 'client-outdated', minClient: '0.0.1' })); return;
  }
  if (proxy.mode === 'outdated' && req.method !== 'OPTIONS' && req.url.startsWith('/v1/') && req.url !== '/v1/session') {
    res.writeHead(426, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': origin || '*' });
    res.end(JSON.stringify({ error: 'This server needs Liquid 9.0.0 or newer: reload the page.', code: 'client-outdated', minClient: '9.0.0' })); return;
  }
  const up = http.request({ host: lu.hostname, port: lu.port, method: req.method, path: req.url, headers: { ...req.headers, host: lu.host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => { try { res.writeHead(502); res.end(); } catch (_) {} });
  req.pipe(up);
});
const PROXY = await new Promise((r) => px.listen(port(1), '127.0.0.1', () => r(`http://127.0.0.1:${px.address().port}`)));

const tag = (attrs = '', server = LIQ) => `<script src="${server}/liquid.js" data-project="p" ${attrs}></script>`;
const page = (title, head = '', body = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body><h1>${title}</h1>${body}</body></html>`;
let ordersVersion = 1;
const routes = {
  '/app': (u) => page('App', tag(`data-user-id="${u.searchParams.get('as') || 'host-user'}" data-user-name="H"`)),
  '/other': () => page('Other'),
  '/sandbox-host': () => page('Host', '', '<iframe sandbox="allow-scripts" src="/sandboxed?as=sbx" style="width:600px;height:300px"></iframe>'),
  '/sandboxed': (u) => page('Inner', tag(`data-user-id="${u.searchParams.get('as')}" data-user-name="S"`)),
  '/mfe': () => page('MFE', tag('data-user-id="mfe-user" data-user-name="M"')),
  '/two': () => page('Two', tag('data-user-id="u1" data-user-name="Una"').replace('data-project="p"', 'data-project="billing"'), `<script src="${LIQ}/liquid.js" data-project="crm"></script>`),
  '/dup': () => page('Dup', tag('data-user-id="u2" data-user-name="Dee"'), tag('')),
  '/old': () => page('Old', `<script>window.Liquid = { version: '0.3.0', init() { return this; }, identify() { return this; }, expose() { return () => {}; }, open() {}, close() {}, pause() {}, resume() {}, destroy: async () => {}, get changes() { return []; }, get core() { return { settings: {} }; } };</script>`, `<script type="module">import { Liquid } from '/liquid.mjs'; const out = {}; for (const [k, f] of Object.entries({ on: () => Liquid.on('kept', () => {}), configure: () => Liquid.configure({ theme: 'auto' }), init: () => Liquid.init({ project: 'p' }) })) { try { f(); out[k] = 'ok'; } catch (e) { out[k] = e.message; } } window.__out = out;</script>`),
  '/portal': () => page('Portal', tag('data-user-id="emp" data-user-name="E"').replace('data-project="p"', 'data-project="portal"'), '<iframe src="/embedded-hr" style="width:600px;height:300px"></iframe><iframe src="/embedded-portal" style="width:600px;height:300px"></iframe>'),
  '/embedded-hr': () => page('HR', tag('data-user-id="emp" data-user-name="E"').replace('data-project="p"', 'data-project="hr"')),
  '/embedded-portal': () => page('Portal page', tag('data-user-id="emp" data-user-name="E"').replace('data-project="p"', 'data-project="portal"')),
  '/orders': () => page('Orders', tag('data-user-id="race-user" data-user-name="R"'), ordersVersion === 1 ? '<table class="v1-table"><tr><td>1</td></tr></table>' : '<table class="orders-v2"><tr><td>1</td></tr></table>'),
  '/settings': () => page('Settings', tag('data-user-id="race-user" data-user-name="R"')),
  '/fill': () => page('Fill', '<script>try { localStorage.clear(); const chunk = "x".repeat(256 * 1024); for (let i = 0; ; i++) localStorage.setItem("app-cache-" + i, chunk); } catch (e) { try { for (let j = 0; ; j++) localStorage.setItem("app-small-" + j, "y".repeat(1024)); } catch (_) {} try { for (let k = 0; ; k++) localStorage.setItem("t" + k, "z"); } catch (_) {} document.title = "full"; }</script>'),
  '/guest': () => page('Guest', tag('')),
  '/proxied': (u) => page('Proxied', tag(`data-user-id="${u.searchParams.get('as')}" data-user-name="P"`, PROXY)),
  // a controlled field the way React 19 keeps it: defaultValue follows the value on every update
  '/proxied-form': (u) => page('Form', tag(`data-user-id="${u.searchParams.get('as')}" data-user-name="P"`, PROXY), '<textarea id="msg"></textarea><script>document.getElementById("msg").addEventListener("input", (e) => { e.target.defaultValue = e.target.value; });</script>'),
  '/deep': () => page('Deep', tag('data-user-id="deep-user" data-user-name="D" data-widget="false"'), `${'<div class="lvl">'.repeat(70)}<button id="deep-target">Deep target</button>${'</div>'.repeat(70)}<div data-liquid-ignore><button id="private-target">secret</button></div>`),
  '/big': () => page('Big', `<style>body{margin:0;display:grid;grid-template-columns:240px 1fr;grid-template-rows:56px auto auto} body>h1{display:none} header{grid-column:1/3;height:56px;overflow:hidden} header ul{display:flex;gap:8px;list-style:none;margin:0} header li{white-space:nowrap} aside{grid-row:2/3;height:calc(100vh - 56px);overflow:auto;position:sticky;top:56px} main{grid-row:2/3} footer{grid-column:1/3}</style>${tag('data-user-id="big-user" data-user-name="B" data-widget="false"')}`, BIG),
  '/huge': () => page('Huge', tag('data-user-id="huge-user" data-user-name="H" data-widget="false"'), `<main style="font-size:2px;line-height:2px">${Array.from({ length: 6000 }, (_, i) => `<span class="cell-${i}" data-n="${i}">c${i} 😀</span>`).join('')}</main>`),
  // Cloudflare Rocket Loader and other script re-inserters: the page's tag is neutralised (its type changed) and a bare
  // copy, <script src> without its data-* attributes, is what runs
  '/rocket': () => page('Rocket', `<script type="4a5b-text/javascript" src="${LIQ}/liquid.js" data-project="p" data-user-id="rocket-user" data-user-name="R" data-widget="false"></script><script>addEventListener('DOMContentLoaded', () => { for (const old of document.querySelectorAll('script[type$="-text/javascript"]')) { const s = document.createElement('script'); s.src = old.src; document.head.appendChild(s); } });</script>`),
  // another library already called Liquid (not this one): it keeps the name, Liquid runs anyway
  '/host-global': () => page('Host global', `<script>window.Liquid = { version: '2.1.0', render: () => 'theirs' }; window.liquidQueue = [(L) => { window.__liquid0 = L; }];</script>${tag('data-user-id="hg-user" data-user-name="G" data-widget="false"')}`),
  // an app under a sub-path with <base href="/"> (Angular's way): relative URLs resolve against the base, not the address
  '/base/orders/42': () => page('Base', `<base href="/">${tag('data-user-id="base-user" data-user-name="B" data-widget="false"')}`, '<a id="rel" href="orders/7">Order 7</a><script>addEventListener("load", () => fetch("api/orders").then((r) => r.json()).then((d) => { window.__orders = d.count; }));</script>'),
  '/plain-ui': () => page('Plain', tag('data-user-id="ui-user" data-user-name="U" data-api-origins="capacitor://localhost"'), '<p>No buttons here, only <a href="/x">a link</a>.</p>'),
};
const links = (k, p) => Array.from({ length: k }, (_, i) => `<li><a href="/${p}/${i}" class="nav-link item-${i}">${p} link number ${i} with a longer label</a></li>`).join('');
const BIG = `<header class="top"><nav class="mainnav"><ul>${links(150, 'top')}</ul></nav></header><aside class="side"><ul>${links(120, 'side')}</ul></aside>
<main><h2>Orders</h2><table id="orders"><thead><tr><th>ID</th><th>Customer</th><th>Total</th><th>Status</th></tr></thead><tbody>${Array.from({ length: 12 }, (_, i) => `<tr><td>${i}</td><td>Customer ${i}</td><td>$${i}</td><td>open</td></tr>`).join('')}</tbody></table>
${Array.from({ length: 60 }, (_, i) => `<section class="s${i}"><h2>Section ${i}</h2>${Array.from({ length: 12 }, (_, j) => `<p class="para p${j}">Paragraph ${j} of section ${i}: orders, invoices and customers, long enough to take room.</p>`).join('')}<button class="act-${i}">Act ${i}</button></section>`).join('')}
<div id="far"><button id="target" class="deep-target">Pick me</button></div></main>
<footer class="foot">${Array.from({ length: 40 }, (_, i) => `<div class="col"><h4>Col ${i}</h4><ul>${links(10, 'f' + i)}</ul></div>`).join('')}</footer>`;
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/orders') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ count: 3, orders: [{ id: 1 }] })); return; }
  if (u.pathname === '/liquid.mjs') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(fs.readFileSync(new URL('../dist/liquid.mjs', import.meta.url))); return; }
  const r = routes[u.pathname];
  if (!r) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(r(u));
});
const APP = await new Promise((r) => app.listen(port(2), '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const chromiumLike = BROWSER === 'chromium' || BROWSER === 'chrome' || BROWSER === 'msedge';
const browser = await launchBrowser();
// The back/forward cache needs a full browser (Playwright's default headless shell has none, and turns it off).
const bfBrowser = chromiumLike ? await (BROWSER === 'chromium' ? chromium.launch({ channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] }).then(withLiquidDebug) : launchBrowser({ ignoreDefaultArgs: ['--disable-back-forward-cache'] })) : browser;
const ready = (p, timeout = 20000) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout });
// Liquid's stream requests as the server sees them (GET only), per person.
const streams = [];
liquid.server.on('request', (req) => { if (req.method === 'GET' && req.url.startsWith('/v1/stream')) streams.push({ at: Date.now(), auth: req.headers.authorization }); });
const toasts = (p) => p.evaluate(() => window.__toasts || []);
const listenToasts = (p) => p.evaluate(() => { window.__toasts = []; window.Liquid.core.on('toast', (x) => window.__toasts.push(x.message)); });
// Visibility the test controls (headless pages are always "visible").
const fakeVisibility = () => {
  let vis = 'visible';
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => vis });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => vis === 'hidden' });
  window.__setVis = (v) => { vis = v; document.dispatchEvent(new Event('visibilitychange')); };
};
const keepChange = (p, prompt = 'tint the heading') => p.evaluate(async (prompt) => {
  const run = await window.Liquid.core.startRun({ prompt });
  await new Promise((res, rej) => { const tm = setTimeout(() => rej(new Error(`run timeout ${run.status}`)), 20000); run.on((type) => { if (type === 'verified' || type === 'error' || type === 'cannot') { clearTimeout(tm); setTimeout(res, 300); } }); });
  return run.keep();
}, prompt);

await t('shared stream: a leader that leaves for the back/forward cache hands the stream over at once (and can still be restored)', async () => {
  const ctx = await bfBrowser.newContext();
  const a = await ctx.newPage();
  await a.addInitScript(() => addEventListener('pageshow', (e) => { (window.__shows ||= []).push(e.persisted); }));
  if (process.env.DEBUG_BF && chromiumLike) { const cdp = await ctx.newCDPSession(a); await cdp.send('Page.enable'); cdp.on('Page.backForwardCacheNotUsed', (e) => console.log('bfcache not used:', JSON.stringify(e.notRestoredExplanations))); }
  await a.goto(`${APP}/app?as=bf-user`); await ready(a); await a.waitForTimeout(800);
  const b = await ctx.newPage();
  await b.goto(`${APP}/app?as=bf-user`); await ready(b); await b.waitForTimeout(800);
  await listenToasts(b);
  await a.goto(`${APP}/other`);
  await b.waitForTimeout(2000);
  liquid.pushUser('p', 'bf-user', 'toast', { message: 'after-leader-left' });
  await b.waitForFunction(() => (window.__toasts || []).includes('after-leader-left'), null, { timeout: 8000 });
  await a.goBack({ waitUntil: 'commit' }); await a.waitForTimeout(1500);
  if (chromiumLike) assert.deepEqual(await a.evaluate(() => window.__shows), [false, true], 'the old leader is restored from the back/forward cache (messages to it would have evicted it)');
  await ctx.close();
});

await t('shared stream: a leader in the background hands over to a visible tab, and a silent leader is worked around', async () => {
  const ctx = await browser.newContext();
  await ctx.addInitScript(fakeVisibility);
  const a = await ctx.newPage();
  await a.goto(`${APP}/app?as=bg-user`); await ready(a); await a.waitForTimeout(800);
  await a.evaluate(() => window.__setVis('hidden'));
  await a.waitForTimeout(10500); // in the background for more than ten seconds
  const before = streams.length;
  const b = await ctx.newPage();
  await b.goto(`${APP}/app?as=bg-user`); await ready(b); await listenToasts(b);
  await b.waitForTimeout(2500);
  assert.ok(streams.length > before, 'the visible tab took the stream over');
  liquid.pushUser('p', 'bg-user', 'toast', { message: 'to-visible' });
  await b.waitForFunction(() => (window.__toasts || []).includes('to-visible'), null, { timeout: 8000 });
  // A leader that keeps the lock but goes silent (a stuck tab): the visible follower opens a stream of its own.
  const c = await ctx.newPage();
  await c.goto(`${APP}/app?as=bg-user`); await ready(c); await listenToasts(c);
  await b.evaluate(() => { BroadcastChannel.prototype.postMessage = function () {}; });
  liquid.pushUser('p', 'bg-user', 'toast', { message: 'unheard' });
  await c.waitForTimeout(1000);
  assert.deepEqual(await toasts(c), [], 'the silent leader passes nothing on');
  const s0 = streams.length;
  await c.waitForTimeout(52000);
  assert.ok(streams.length > s0, 'the follower opened a stream of its own after 45 s of silence');
  liquid.pushUser('p', 'bg-user', 'toast', { message: 'heard-again' });
  await c.waitForFunction(() => (window.__toasts || []).includes('heard-again'), null, { timeout: 8000 });
  await ctx.close();
});

await t('shared stream: no repeating timer of Liquid\'s own in a tab that follows (the silent-leader check is one timer, due when 45 s would be up)', async () => {
  const ctx = await browser.newContext();
  // (every setInterval the page makes, with its period, recorded before Liquid loads)
  await ctx.addInitScript(() => { const si = window.setInterval; window.__intervals = []; window.setInterval = function (fn, ms) { window.__intervals.push(Number(ms) || 0); return si.apply(this, arguments); }; });
  const a = await ctx.newPage(); await a.goto(`${APP}/app?as=idle-user`); await ready(a); await a.waitForTimeout(800);
  const b = await ctx.newPage(); await b.goto(`${APP}/app?as=idle-user`); await ready(b); await b.waitForTimeout(6000);
  for (const pg of [a, b]) assert.ok(!(await pg.evaluate(() => window.__intervals)).includes(5000), 'no 5 s watchdog interval');
  await ctx.close();
});

await t('a sandboxed iframe (origin "null", no Web Locks): session, live stream and changes', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/sandbox-host`);
  const frame = () => p.frames().find((f) => f.url().includes('/sandboxed'));
  await p.waitForFunction(() => document.querySelector('iframe'));
  await sleep(500);
  await frame().waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 20000 });
  await frame().evaluate(() => { window.__toasts = []; window.Liquid.core.on('toast', (x) => window.__toasts.push(x.message)); });
  await sleep(1500);
  liquid.pushUser('p', 'sbx', 'toast', { message: 'into-the-frame' });
  await frame().waitForFunction(() => window.__toasts.includes('into-the-frame'), null, { timeout: 8000 });
  await ctx.close();
});

await t('destroy() while Liquid is still starting (a micro-frontend unmounting) leaves nothing behind; init() again works', async () => {
  const c0 = await browser.newContext(); const p0 = await c0.newPage(); await p0.goto(`${APP}/mfe`); await ready(p0); await keepChange(p0); await c0.close();
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.route('**/v1/session', async (route) => { await sleep(1500); route.continue().catch(() => {}); });
  const before = streams.length;
  await p.goto(`${APP}/mfe`); await p.waitForTimeout(300);
  await p.evaluate(() => window.Liquid.destroy());
  await p.waitForTimeout(4000);
  assert.deepEqual(await p.evaluate(() => ({ core: !!window.Liquid.core, marks: document.querySelectorAll('.lq-mark').length, widget: !!document.querySelector('liquid-widget') })), { core: false, marks: 0, widget: false });
  assert.equal(streams.length, before, 'no stream opened after destroy()');
  await p.unroute('**/v1/session');
  await p.evaluate(() => window.Liquid.init());
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1 && document.querySelectorAll('liquid-widget').length === 1, null, { timeout: 10000 });
  await ctx.close();
});

await t('second script tags: another project is ignored with a warning; a duplicate never signs the person out', async () => {
  const ctx = await browser.newContext();
  for (const [route, project, user] of [['/two', 'billing', 'u1'], ['/dup', 'p', 'u2']]) {
    const p = await ctx.newPage(); const warns = [];
    p.on('console', (m) => { if (m.type() === 'warning' && /liquid/i.test(m.text())) warns.push(m.text()); });
    await p.goto(`${APP}${route}`); await ready(p); await p.waitForTimeout(2500);
    assert.deepEqual(await p.evaluate(() => ({ project: window.Liquid.core.settings.project, user: window.Liquid.core.state.user.id })), { project, user });
    if (route === '/two') assert.ok(warns.some((w) => /"crm".*ignored/.test(w)), warns.join('\n'));
    await p.close();
  }
  await ctx.close();
});

await t('an older Liquid already on the page: newer calls from a bundled copy warn instead of throwing', async () => {
  const p = await browser.newPage();
  await p.goto(`${APP}/old`); await p.waitForFunction(() => window.__out);
  assert.deepEqual(await p.evaluate(() => window.__out), { on: 'ok', configure: 'ok', init: 'ok' });
  await p.close();
});

await t('a same-origin portal running another project leaves the embedded app its widget; the same project shows one', async () => {
  const p = await browser.newPage();
  await p.goto(`${APP}/portal`); await p.waitForTimeout(4000);
  const hr = p.frames().find((f) => f.url().endsWith('/embedded-hr')); const own = p.frames().find((f) => f.url().endsWith('/embedded-portal'));
  await hr.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session);
  assert.equal(await hr.evaluate(() => !!document.querySelector('liquid-widget')), true, 'another project keeps its widget');
  assert.equal(await own.evaluate(() => !!document.querySelector('liquid-widget')), false, 'the same project shows no second widget');
  await p.close();
});

await t('an app that replaces <html> keeps its changes', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/app?as=swap-user`); await ready(p); await keepChange(p);
  await p.evaluate(() => { const h = document.createElement('html'); h.innerHTML = '<head><title>x</title></head><body><h1>New html</h1></body>'; document.replaceChild(h, document.documentElement); });
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1 && getComputedStyle(document.querySelector('h1')).color === 'rgb(9, 8, 7)', null, { timeout: 6000 });
  await ctx.close();
});

await t('a repair is tested by the tab on the right page that the person is looking at, not by whichever answers first', async () => {
  const ctx = await browser.newContext();
  const t1 = await ctx.newPage();
  await t1.goto(`${APP}/orders`); await ready(t1);
  await keepChange(t1, 'mark the orders table');
  const verifies = new Map();
  const count = (p, name) => p.on('request', (r) => { if (r.method() === 'POST' && /\/verify$/.test(r.url())) verifies.set(name, (verifies.get(name) || 0) + 1); });
  const t2 = await ctx.newPage(); count(t2, 'settings');
  await t2.goto(`${APP}/settings`); await ready(t2);
  const t3 = await ctx.newPage(); await t3.addInitScript(fakeVisibility); count(t3, 'hidden');
  await t3.goto(`${APP}/orders`); await ready(t3); await t3.evaluate(() => window.__setVis('hidden'));
  await t2.waitForTimeout(1000);
  ordersVersion = 2; // the app ships an update that renames the table's class
  count(t1, 'orders');
  await t1.reload(); await ready(t1);
  await t1.waitForFunction(() => !!document.querySelector('table.lq-v2'), null, { timeout: 45000 });
  let runs = [];
  for (let i = 0; i < 20 && !runs.some((r) => r.status === 'repaired'); i++) { await sleep(500); runs = await liquid.db.all("SELECT status FROM runs WHERE kind = 'repair'"); }
  assert.ok(runs.some((r) => r.status === 'repaired'), JSON.stringify(runs));
  assert.equal(verifies.get('settings') || 0, 0, 'the tab on another page did not answer');
  assert.equal(verifies.get('hidden') || 0, 0, 'the tab in the background did not answer');
  ordersVersion = 1;
  await ctx.close();
});

await t('a full localStorage: a signed-out visitor stays one person across page loads; stale markers are swept', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/fill`); await p.waitForFunction(() => document.title === 'full', null, { timeout: 60000 });
  const ids = [];
  for (let i = 0; i < 3; i++) { await p.goto(`${APP}/guest`); await ready(p); ids.push(await p.evaluate(() => window.Liquid.core.state.user.id)); }
  assert.equal(new Set(ids).size, 1, ids.join(' '));
  await p.evaluate(() => {
    localStorage.clear(); for (let i = 0; i < 50; i++) localStorage.setItem(`liquid:ok:chg_${i}:1`, String(Date.now() - 3600e3));
    // what the runtime remembers about changes' pages: 30 used lately, 230 not for a month
    for (let i = 0; i < 260; i++) localStorage.setItem(`liquid:seen:chg_s${i}`, JSON.stringify({ v: '1', p: { '/': { at: Date.now() - (i < 30 ? 60e3 : 30 * 86400e3), s: {}, c: {} } } }));
  });
  await p.goto(`${APP}/guest`); await ready(p);
  await p.evaluate(() => window.Liquid.core.runtime.emit('health', { id: 'chg_x', version: 1, status: 'ok' }));
  assert.deepEqual(await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('liquid:ok:'))), []);
  await p.waitForTimeout(3800);
  const seen = await p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('liquid:seen:')).map((k) => Number(k.split('chg_s')[1])).sort((a, b) => a - b));
  assert.deepEqual(seen, Array.from({ length: 30 }, (_, i) => i), 'stale page memories are pruned, recent ones kept');
  await ctx.close();
});

await t('a prerendered page says nothing to the Liquid server until it is shown', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.addInitScript(() => { let pre = true; Object.defineProperty(Document.prototype, 'prerendering', { configurable: true, get: () => pre }); window.__activate = () => { pre = false; document.dispatchEvent(new Event('prerenderingchange')); }; });
  const calls = []; p.on('request', (r) => { if (r.url().startsWith(LIQ) && !/liquid\.js|fonts/.test(r.url()) && r.method() !== 'OPTIONS') calls.push(r.url()); });
  await p.goto(`${APP}/app?as=pre-user`); await p.waitForTimeout(2500);
  assert.deepEqual(calls, []);
  await p.evaluate(() => window.__activate());
  await ready(p);
  assert.ok(calls.some((u) => u.endsWith('/v1/session')));
  await ctx.close();
});

await t('version handshake: every request says which Liquid it is; an old server\'s CORS is worked around; "please reload" is handled gracefully', async () => {
  const ctx = await browser.newContext(); await ctx.addInitScript(fakeVisibility);
  proxy.seen.length = 0; proxy.mode = 'pass';
  const p = await ctx.newPage();
  await p.goto(`${APP}/proxied?as=ver-user`); await ready(p); await p.waitForTimeout(1500);
  const version = await p.evaluate(() => window.Liquid.version);
  const api = proxy.seen.filter((r) => r.method !== 'OPTIONS' && r.url.startsWith('/v1/'));
  assert.ok(api.length >= 3 && api.some((r) => r.url.startsWith('/v1/stream')) && api.every((r) => r.client === version), JSON.stringify(api.slice(0, 6)));
  // a Liquid server older than 0.4 (CORS with a fixed header list): one retry without the header, then none
  // (a context of its own: browsers remember preflight answers)
  proxy.seen.length = 0; proxy.mode = 'old';
  const oldCtx = await browser.newContext(); const old = await oldCtx.newPage();
  await old.goto(`${APP}/proxied?as=old-user`); await ready(old, 30000);
  assert.equal(await old.evaluate(() => window.Liquid.core.api.clientHeader), false);
  assert.ok(proxy.seen.some((r) => r.method === 'POST' && r.url === '/v1/session' && !r.client));
  // the next page reuses the session (no /v1/session): its first requests drop the header the same way
  proxy.seen.length = 0;
  await old.reload(); await ready(old, 30000);
  await old.waitForFunction(() => window.Liquid.core.api.clientHeader === false, null, { timeout: 15000 });
  await old.waitForTimeout(1500);
  assert.ok(!proxy.seen.some((r) => r.url === '/v1/session' && r.method === 'POST'), 'the session was reused');
  assert.ok(proxy.seen.some((r) => r.method === 'GET' && r.url.startsWith('/v1/stream') && !r.client), 'the live stream opened without the header');
  await oldCtx.close();
  // a server that needs a newer Liquid: the person is told, nothing more is asked, and the page reloads only once it
  // is in the background with nothing in progress
  proxy.mode = 'outdated';
  // never over something the person typed, even where the field's value looks untouched (React 19 keeps
  // defaultValue equal to value), and never while they are in a field
  // (a marker on the window survives only if the page was not reloaded; Firefox reports two loads for one navigation)
  const q = await ctx.newPage(); const same = () => q.evaluate(() => window.__mark === 1);
  await q.goto(`${APP}/proxied-form?as=ver-user`);
  await q.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.outdated, null, { timeout: 15000 });
  await q.evaluate(() => { window.__mark = 1; });
  await q.click('#msg'); await q.evaluate(() => window.__setVis('hidden')); await q.waitForTimeout(1500);
  assert.equal(await same(), true, 'no reload while a field has the focus');
  await q.evaluate(() => window.__setVis('visible'));
  await q.keyboard.type('A long reply not sent yet');
  assert.equal(await q.evaluate(() => { const t = document.getElementById('msg'); return t.value === t.defaultValue; }), true);
  await q.click('h1'); await q.evaluate(() => window.__setVis('hidden')); await q.waitForTimeout(2500);
  assert.equal(await same(), true, 'no reload over typed text');
  assert.equal(await q.evaluate(() => document.getElementById('msg').value), 'A long reply not sent yet');
  await q.close();
  await p.evaluate(() => { window.__outdated = null; window.Liquid.on('outdated', (i) => { window.__outdated = i; }); });
  await p.evaluate(() => window.Liquid.core.refresh().catch(() => {}));
  await p.waitForFunction(() => window.__outdated, null, { timeout: 5000 });
  assert.equal(await p.evaluate(() => window.__outdated.minClient), '9.0.0');
  assert.match(await p.evaluate(() => window.Liquid.core.startRun({ prompt: 'x' }).then(() => 'started', (e) => e.message)), /Reload the page/);
  const nav = p.waitForEvent('load', { timeout: 8000 });
  await p.evaluate(() => window.__setVis('hidden'));
  await nav; // reloaded
  proxy.mode = 'pass';
  await ready(p);
  assert.ok(await p.evaluate(() => Number(sessionStorage.getItem('liquid:reloaded')) > 0));
  await ctx.close();
});

await t('network blips never make a current Liquid look outdated or stop saying which Liquid it is', async () => {
  proxy.mode = 'min'; proxy.seen.length = 0;
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  // the first two change-list requests are lost (a Wi-Fi hiccup): the retry without the header gets "too old"
  let lost = 0; await p.route(/\/v1\/changes$/, (route) => (lost++ < 2 ? route.abort('connectionreset') : route.continue()));
  await p.goto(`${APP}/proxied?as=blip-user`); await ready(p);
  await p.waitForFunction(() => window.Liquid.core.state.changes && window.Liquid.core.api.online, null, { timeout: 15000 });
  await p.waitForTimeout(3000);
  const st = await p.evaluate(() => ({ outdated: window.Liquid.core.state.outdated, header: window.Liquid.core.api.clientHeader }));
  assert.deepEqual(st, { outdated: null, header: true });
  assert.ok(proxy.seen.some((r) => r.method === 'GET' && r.url.startsWith('/v1/stream') && r.client), 'the live stream opened, with the header');
  // one more blip: the retry with the header passes, and the header stays
  lost = 1; await p.evaluate(() => window.Liquid.core.refresh());
  assert.equal(await p.evaluate(() => window.Liquid.core.api.clientHeader), true);
  proxy.mode = 'pass';
  await ctx.close();
});

await t('a big page fits the agent\'s budget: chrome and far-off regions shrink first; the table in view and the picked element stay', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } }); const p = await ctx.newPage();
  await p.goto(`${APP}/big`); await ready(p);
  const r = await p.evaluate(() => { const c = window.Liquid.core.buildPageContext(); const k = window.Liquid.core.buildPageContext({ picked: document.getElementById('target') }); return { len: c.snapshot.length, trunc: c.snapshotTruncated, snap: c.snapshot, plen: k.snapshot.length, psnap: k.snapshot, languages: c.languages, language: c.language }; });
  assert.ok(r.len <= 45000 && r.plen <= 45000, `${r.len} / ${r.plen}`);
  assert.equal(r.trunc, false, 'shortened, not cut');
  for (const th of ['ID', 'Customer', 'Total', 'Status']) assert.ok(r.snap.includes(`<th>${th}</th>`), `the table in view lost ${th}`);
  assert.match(r.snap, /<header[^>]*>\s*<!-- shortened to fit/, 'the header and its navigation are shortened');
  assert.match(r.snap, /<aside[^>]*>\s*<!-- shortened to fit/, 'the sidebar is shortened');
  assert.match(r.snap, /<footer[^]*shortened to fit[^]*<\/footer>\s*<\/body>/, 'the footer is there, shortened (the end of the page is not cut off)');
  assert.ok(r.psnap.includes('data-l-picked') && r.psnap.includes('Pick me'));
  assert.ok(Array.isArray(r.languages) && r.languages.length >= 1 && r.language === 'en');
  // a page too big for every pass is cut around the picked element, never inside an emoji
  await p.goto(`${APP}/huge`); await ready(p);
  const h = await p.evaluate(() => { const k = window.Liquid.core.buildPageContext({ picked: document.querySelector('.cell-4500') }); return { len: k.snapshot.length, trunc: k.snapshotTruncated, snap: k.snapshot }; });
  assert.ok(h.len <= 45000, String(h.len)); assert.equal(h.trunc, true);
  assert.ok(h.snap.includes('data-l-picked') && h.snap.includes('cell-4500'), 'the picked element survives the cut');
  assert.match(h.snap, /left out here to fit/);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(h.snap), 'no half emoji');
  // a picked element in the private part of a huge page: the last pass still stops (the walk never reaches it)
  const pr = await p.evaluate(() => { const el = document.createElement('div'); el.setAttribute('data-liquid-ignore', ''); el.innerHTML = '<b id="hidden-pick">x</b>'; document.querySelector('main').appendChild(el); const t0 = performance.now(); const k = window.Liquid.core.buildPageContext({ picked: document.getElementById('hidden-pick') }); return { len: k.snapshot.length, ms: performance.now() - t0, leaked: k.snapshot.includes('hidden-pick') }; });
  assert.ok(pr.len <= 45000 && !pr.leaked, JSON.stringify(pr));
  // a picked element nested deeper than every pass's depth limit is still there, with the way down to it
  await p.goto(`${APP}/deep`); await ready(p);
  const d = await p.evaluate(() => window.Liquid.core.buildPageContext({ picked: document.getElementById('deep-target') }).snapshot);
  assert.match(d, /<button id="deep-target" data-l-picked>Deep target<\/button>/);
  assert.ok(!d.includes('secret'));
  await ctx.close();
});

await t('the app\'s look is read from the app: Liquid\'s own launcher is never its primary button; ctx.api accepts custom-scheme origins', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/plain-ui`); await ready(p);
  await p.waitForFunction(() => document.querySelector('liquid-widget') && document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher]'));
  assert.equal(await p.evaluate(() => window.Liquid.core.buildPageContext().style.exemplars.primaryButton), null);
  // (an app served from capacitor://localhost has the origin "null": origins compare by protocol and host)
  const api = (url) => p.evaluate((url) => new Promise((resolve) => setTimeout(() => window.Liquid.core.runtime.preview({ id: `cap${Math.random()}`, title: 'cap', version: { version: 1, routes: ['**'], css: '', anchors: [], checks: [], js: `ctx.api.get(${JSON.stringify(url)}).then(() => { document.body.dataset.cap = 'ok'; }, (e) => { document.body.dataset.cap = e.message; });` } }).then(() => setTimeout(() => resolve(document.body.dataset.cap || ''), 800)), 0)), url);
  assert.doesNotMatch(await api('capacitor://localhost/api/x'), /not allowed/);
  assert.match(await api('capacitor://elsewhere/api/x'), /not allowed/);
  await ctx.close();
});

await t('script re-inserters (Rocket Loader) that run a bare copy of the tag: the settings come from the page\'s own tag with the same src', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const bodies = []; p.on('request', (r) => { if (/\/v1\/session$/.test(r.url())) bodies.push(JSON.parse(r.postData() || '{}')); });
  await p.goto(`${APP}/rocket`); await ready(p);
  assert.deepEqual(await p.evaluate(() => ({ project: window.Liquid.core.settings.project, user: window.Liquid.session.user.id, widget: !!document.querySelector('liquid-widget') })), { project: 'p', user: 'rocket-user', widget: false });
  assert.equal(bodies[0] && bodies[0].project, 'p');
  await ctx.close();
});

await t('a global Liquid of another library: Liquid still starts (it leaves the name alone, says so, and is reached through liquidQueue)', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const warns = []; p.on('console', (m) => { if (m.type() === 'warning') warns.push(m.text()); });
  await p.goto(`${APP}/host-global`);
  await p.waitForFunction(() => window.__liquid0 && window.__liquid0.session, null, { timeout: 20000 });
  assert.deepEqual(await p.evaluate(() => ({ theirs: window.Liquid.render(), user: window.__liquid0.session.user.id, version: typeof window.__liquid0.version })), { theirs: 'theirs', user: 'hg-user', version: 'string' });
  assert.ok(warns.some((w) => /window\.Liquid is already something else/.test(w)), warns.join('\n'));
  await ctx.close();
});

await t('<base href> on a sub-path: the agent is told the URLs the app really uses; ctx.api and ctx.navigate resolve relative URLs like the page does', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/base/orders/42`); await ready(p);
  await p.waitForFunction(() => window.__orders === 3);
  const c = await p.evaluate(() => { const x = window.Liquid.core.buildPageContext(); return { endpoints: x.endpoints.map((e) => `${e.method} ${e.path}`), link: (x.snapshot.match(/id="rel"[^>]*|href="[^"]*"[^>]*id="rel"/) || [''])[0] }; });
  assert.ok(c.endpoints.includes('GET /api/orders'), c.endpoints.join(', '));
  assert.match(c.link, /href="\/orders\/7"/);
  const got = await p.evaluate(() => new Promise((resolve) => window.Liquid.core.runtime.preview({ id: 'base_api', title: 'api', version: { version: 1, routes: ['**'], css: '', anchors: [], checks: [], js: "ctx.api.get('api/orders').then((d) => { document.body.dataset.got = String(d.count); }, (e) => { document.body.dataset.got = e.message; });" } }).then(() => { const iv = setInterval(() => { if (document.body.dataset.got) { clearInterval(iv); resolve(document.body.dataset.got); } }, 50); })));
  assert.equal(got, '3');
  await p.evaluate(() => { window.Liquid.core.runtime.preview({ id: 'base_nav', title: 'nav', version: { version: 1, routes: ['**'], css: '', anchors: [], checks: [], js: "ctx.timeout(() => ctx.navigate('orders/7'), 300);" } }); });
  await p.waitForURL(/\/orders\/7$/);
  assert.equal(new URL(p.url()).pathname, '/orders/7');
  await ctx.close();
});

await browser.close(); if (bfBrowser !== browser) await bfBrowser.close();
px.close(); app.close(); await liquid.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`hosts (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
