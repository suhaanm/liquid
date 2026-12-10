// The widget's panel loads on first open (dist/liquid.panel.js), in a real browser (BROWSER=chromium | firefox |
// webkit): nothing of it is downloaded before; its address is versioned by its content and cached for good; a copy
// that doesn't match the hash liquid.js carries (Subresource Integrity) never runs; opening offline or with the file
// blocked says so and tries again next time; a self-hosted dist/ serves it from next to liquid.js (and the Liquid server
// steps in when it can't); strict Content-Security-Policies with nonces, strict-dynamic and Trusted Types; page code can
// neither hand Liquid a panel of its own (window.__liquidPanel, the script element, a patched createElement) nor swap
// the built-ins the owner's confirmation relies on, even when it patches them before the panel loads; iOS keeps its
// keyboard while the panel loads after a tap.
import { launchBrowser, BROWSER } from './helpers.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const SRI = JSON.parse(fs.readFileSync(path.join(DIST, 'liquid.integrity.json'), 'utf8'));
const quiet = { log() {}, warn() {}, error() {}, event() {} };
process.on('unhandledRejection', (e) => { if (/has been disposed|has been closed|context disposed|Target closed/.test(String(e && e.message))) return; console.log('FAIL unhandled rejection', e); process.exitCode = 1; });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-panel-'));
const mock = async ({ call }) => {
  const out = await call('submit_change', { title: 'Red heading', summary: 'The heading is red.', routes: ['**'], css: 'h1 { color: rgb(200, 0, 0); }', js: "ctx.watch('h1', (el) => { el.dataset.red = '1'; });", checks: [{ type: 'exists', selector: 'h1' }] });
  return /PASSED/.test(out) ? 'Done.' : 'fail';
};
const cfg = resolveConfig({ project: 'panel', origins: ['http://127.0.0.1:*', 'http://localhost:*'], identity: { mode: 'open', owners: ['olga'] }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(0, '127.0.0.1');

const html = (head, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>App</title>${head}</head><body><main><h1>Orders</h1><button id="before">Before</button></main>${body}</body></html>`;
const tag = (user, extra = '', src = `${LIQ}/liquid.js`) => `<script src="${src}" data-project="panel" data-user-id="${user}" ${extra}></script>`;
// A CDN that serves dist/ without CORS headers (a self-hosted copy on another origin, set up without them)
const cdn = http.createServer((req, res) => {
  const f = path.join(DIST, path.basename(new URL(req.url, 'http://x').pathname));
  if (!/^liquid(\.panel)?\.js$/.test(path.basename(f)) || !fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(fs.readFileSync(f));
});
const CDN = await new Promise((r) => cdn.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${cdn.address().port}`)));
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const user = (u.searchParams.get('user') || 'ann').replace(/[^\w.-]/g, '');
  // dist/ copied into the app (/static/), and a copy without the panel next to it (/cdn/)
  const m = /^\/(static|cdn)\/(liquid(\.panel)?\.js)$/.exec(u.pathname);
  if (m) {
    if (m[1] === 'cdn' && m[3]) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(fs.readFileSync(path.join(DIST, m[2]))); return;
  }
  const strictHead = (scriptSrc) => ({ 'Content-Security-Policy': `default-src 'self'; script-src ${scriptSrc}; style-src 'self'; connect-src 'self' ${LIQ}; font-src ${LIQ}; img-src 'self' data:; require-trusted-types-for 'script'; trusted-types liquid` });
  const send = (body, headers = {}) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers }); res.end(body); };
  if (u.pathname === '/strict') return send(html('', `<script nonce="n0nce" src="${LIQ}/liquid.js" data-project="panel" data-user-id="${user}" data-csp="strict" data-trusted-types="liquid"></script>`), strictHead(`'nonce-n0nce' ${LIQ}`));
  if (u.pathname === '/dynamic') return send(html('', `<script nonce="n0nce" src="${LIQ}/liquid.js" data-project="panel" data-user-id="${user}" data-csp="strict" data-trusted-types="liquid"></script>`), strictHead("'nonce-n0nce' 'strict-dynamic'"));
  if (u.pathname === '/selfhost') return send(html('', tag(user, `data-server="${LIQ}"`, '/static/liquid.js')));
  if (u.pathname === '/nopanel') return send(html('', tag(user, `data-server="${LIQ}"`, '/cdn/liquid.js')));
  if (u.pathname === '/nocors') return send(html('', tag(user, `data-server="${LIQ}"`, `${CDN}/liquid.js`)));
  // a page script that takes window.__liquidPanel before Liquid loads
  if (u.pathname === '/taken') return send(html('<script>Object.defineProperty(window, "__liquidPanel", { value: (f) => { window.__got = f; }, configurable: false, writable: false });</script>', tag(user)));
  return send(html('', tag(user)));
});
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const browser = await launchBrowser();
let n = 0;
const t = async (name, fn) => { if (process.env.ONLY && !process.env.ONLY.split('|').some((w) => name.includes(w))) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const W = (p, sel) => p.locator(`liquid-widget ${sel}`);
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && document.querySelector('liquid-widget') && document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher]'), null, { timeout: 20000 });
const isOpen = async (p) => (await p.locator('liquid-widget .lq.open').count()) > 0;
const shadow = (p, fn, arg) => p.evaluate(([f, a]) => (0, eval)(f)(document.querySelector('liquid-widget').shadowRoot, a), [fn.toString(), arg]);
const askFromPage = (p, id) => p.evaluate((x) => { window.__r = 'pending'; window.Liquid.makeGlobal(x).then(() => { window.__r = 'ok'; }, (e) => { window.__r = e.code || e.message; }); }, id);
const outcome = (p) => p.evaluate(() => window.__r);
const PANEL = /\/liquid\.panel\.js/;
// (a new person for each page: a request left waiting by one test would resume, rightly, in the next one's panel)
let people = 0;
const someone = () => `p${++people}-${Date.now().toString(36)}`;
async function newPage(query = '', { ctxOpts, init, route } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, ...(ctxOpts || {}) });
  if (init) await ctx.addInitScript(init);
  if (route) await route(ctx);
  const p = await ctx.newPage();
  p.errors = []; p.warnings = []; p.panelRequests = [];
  p.on('pageerror', (e) => p.errors.push(e.message));
  p.on('console', (m) => { if (m.type() === 'warning') p.warnings.push(m.text()); });
  p.on('request', (r) => { if (PANEL.test(r.url())) p.panelRequests.push(r.url()); });
  await p.goto(`${APP}/${query.replace('user=ann', `user=${someone()}`)}`); await ready(p);
  return p;
}
// The orb clicked (the panel loads, then opens).
async function openByOrb(p) { await W(p, '[data-el=launcher]').click(); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached', timeout: 15000 }); }
// A personal change of the person's, made headless (no panel)
const headlessChange = (p) => p.evaluate(async () => { const run = window.Liquid.ask('make it red'); const o = await run.done; if (o.status !== 'proposal') throw new Error(JSON.stringify(o)); await run.keep(); return o.change.id; });
const panelUrl = `${LIQ}/liquid.panel.js?v=${SRI.panel.tag}`;

await t('the Liquid server serves the panel at its versioned address (cached for good), with CORS and its hash in /liquid.js.json', async () => {
  const meta = await (await fetch(`${LIQ}/liquid.js.json`)).json();
  assert.deepEqual(meta.panel, { integrity: SRI.panel.integrity, url: `/liquid.panel.js?v=${SRI.panel.tag}` });
  const body = fs.readFileSync(path.join(DIST, 'liquid.panel.js'));
  assert.equal(SRI.panel.integrity, `sha384-${crypto.createHash('sha384').update(body).digest('base64')}`);
  assert.ok(fs.readFileSync(path.join(DIST, 'liquid.js'), 'utf8').includes(SRI.panel.integrity), 'liquid.js carries the panel’s hash');
  const pinned = await fetch(panelUrl);
  assert.equal(pinned.status, 200);
  assert.match(pinned.headers.get('cache-control'), /immutable/);
  assert.equal(pinned.headers.get('access-control-allow-origin'), '*');
  assert.equal(pinned.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.match(pinned.headers.get('content-type'), /javascript/);
  assert.equal(Buffer.from(await pinned.arrayBuffer()).equals(body), true);
  for (const other of [`${LIQ}/liquid.panel.js`, `${LIQ}/liquid.panel.js?v=old`]) {
    const r = await fetch(other); assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-cache', other);
    assert.equal((await fetch(other, { headers: { 'If-None-Match': r.headers.get('etag') } })).status, 304);
  }
  assert.equal((await fetch(`${LIQ}/liquid.panel.js.map`)).status, 200);
  const br = await new Promise((resolve) => http.get(panelUrl, { headers: { 'Accept-Encoding': 'br' } }, (res) => { res.resume(); resolve(res.headers['content-encoding']); }));
  assert.equal(br, 'br');
  // (the file starts by handing liquid.js a function; nothing of its own runs before)
  assert.match(body.toString('utf8', 0, 80), /^window\.__liquidPanel\(function\(__liquidReceive\)\{"use strict";/);
});

await t('nothing of the panel is downloaded until a pointer or the keyboard reaches the orb; then it opens, from its versioned address', async () => {
  const p = await newPage('?user=ann');
  await p.waitForTimeout(800);
  assert.deepEqual(p.panelRequests, [], 'no request for the panel at load');
  assert.equal(await shadow(p, (r) => [r.querySelector('[data-el=dock]'), r.adoptedStyleSheets ? r.adoptedStyleSheets.length : 1]).then(([d, s]) => [!!d, s].join()), 'false,1', 'no dock, the widget’s one sheet');
  await W(p, '[data-el=launcher]').hover();
  await p.waitForFunction(() => performance.getEntriesByType('resource').some((e) => /liquid\.panel\.js/.test(e.name)), null, { timeout: 10000 });
  assert.deepEqual(p.panelRequests, [panelUrl], 'started on hover, at the address liquid.js carries');
  assert.equal(await shadow(p, (r) => !!r.querySelector('[data-el=dock]')), false, 'loaded, not mounted');
  await openByOrb(p);
  await W(p, '[data-el=input]').waitFor();
  assert.equal(await p.locator('script[src*="liquid.panel.js"]').count(), 0, 'its script element is gone again');
  assert.equal(p.panelRequests.length, 1);
  // the panel works: a request, kept
  await W(p, '[data-el=input]').fill('make it red'); await W(p, '[data-el=input]').press('Enter');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await W(p, '[data-el=keep]').click();
  await W(p, '[data-el=toast]').first().waitFor();
  // Escape closes it, the shortcut opens it again at once (no second download)
  for (let i = 0; i < 4 && (await isOpen(p)); i++) { await p.keyboard.press('Escape'); await p.waitForTimeout(150); }
  assert.equal(await isOpen(p), false);
  await p.keyboard.press('Alt+KeyL'); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
  assert.equal(p.panelRequests.length, 1);
  // Liquid destroyed and started again: the same panel, not downloaded again
  await p.evaluate(async () => { await window.Liquid.destroy(); window.Liquid.init(); });
  await ready(p);
  await openByOrb(p);
  assert.equal(p.panelRequests.length, 1, 'a later Liquid.init on the page uses the panel it has');
  assert.deepEqual(p.errors, []);
  // the next page view takes it from the browser's cache (Chromium tells: nothing transferred)
  if (BROWSER === 'chromium') {
    await p.reload(); await ready(p); await openByOrb(p);
    const sizes = await p.evaluate(() => performance.getEntriesByType('resource').filter((e) => /liquid\.panel\.js/.test(e.name)).map((e) => e.transferSize));
    assert.deepEqual(sizes, [0], 'from the cache');
  }
  await p.context().close();
});

await t('Liquid.open(prompt) and the shortcut before the panel is here open it once it is; Liquid.close() meanwhile cancels', async () => {
  const p = await newPage('?user=ann', { route: (ctx) => ctx.route(PANEL, async (r) => { await new Promise((x) => setTimeout(x, 400)); r.continue(); }) });
  await p.evaluate(() => window.Liquid.open('Hide the sidebar'));
  assert.equal(await shadow(p, (r) => r.querySelector('[data-el=launcher]').getAttribute('aria-busy')), 'true', 'the orb says it is busy while the panel loads');
  await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached', timeout: 15000 });
  assert.equal(await W(p, '[data-el=input]').inputValue(), 'Hide the sidebar');
  assert.equal(await shadow(p, (r) => r.querySelector('[data-el=launcher]').hasAttribute('aria-busy')), false);
  await p.context().close();
  const q = await newPage('?user=ann', { route: (ctx) => ctx.route(PANEL, async (r) => { await new Promise((x) => setTimeout(x, 400)); r.continue(); }) });
  await q.evaluate(() => { window.Liquid.open(); window.Liquid.close(); });
  await q.waitForTimeout(1200);
  assert.equal(await isOpen(q), false, 'closed before it loaded: it stays closed');
  // the shortcut pressed twice while it loads: open, then never mind
  await q.keyboard.press('Alt+KeyL'); await q.waitForTimeout(800);
  assert.equal(await isOpen(q), true);
  assert.deepEqual(q.errors, []);
  await q.context().close();
});

await t('a panel that doesn’t match the hash liquid.js carries never runs; the person is told, and the next click tries again', async () => {
  const p = await newPage('?user=ann', { route: (ctx) => ctx.route(PANEL, async (r) => {
    const body = fs.readFileSync(path.join(DIST, 'liquid.panel.js'), 'utf8').replace('window.__liquidPanel(', 'window.__tampered=1;window.__liquidPanel(');
    r.fulfill({ status: 200, headers: { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*' }, body });
  }) });
  await W(p, '[data-el=launcher]').click();
  await W(p, '[data-el=toast]:has-text("couldn’t open")').waitFor({ timeout: 15000 });
  assert.equal(await isOpen(p), false);
  assert.equal(await p.evaluate(() => window.__tampered), undefined, 'the edited copy never ran');
  assert.ok(p.warnings.some((w) => /panel could not load/.test(w)), p.warnings.join('\n'));
  await p.context().unroute(PANEL);
  await openByOrb(p);
  await W(p, '[data-el=input]').waitFor();
  await p.context().close();
});

await t('offline: opening says so, and works once the network is back; an owner power asked for meanwhile is declined, not left waiting', async () => {
  const p = await newPage('?user=olga');
  const id = await headlessChange(p);
  await p.context().setOffline(true);
  await W(p, '[data-el=launcher]').click();
  await W(p, '[data-el=toast]:has-text("offline")').waitFor({ timeout: 25000 });
  assert.equal(await isOpen(p), false);
  await p.context().setOffline(false);
  // the panel blocked (a firewall, an extension): page code asks for an owner power; no one can be asked, so no
  await p.route(PANEL, (r) => r.abort());
  await askFromPage(p, id);
  await p.waitForFunction(() => window.__r !== 'pending', null, { timeout: 25000 });
  assert.equal(await outcome(p), 'declined');
  await p.unroute(PANEL);
  await openByOrb(p);
  await W(p, '[data-el=input]').waitFor();
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('self-hosted dist/: the panel loads from next to liquid.js; without it there (or without CORS), from the Liquid server', async () => {
  const p = await newPage('selfhost?user=ann');
  await openByOrb(p);
  assert.deepEqual(p.panelRequests, [`${APP}/static/liquid.panel.js?v=${SRI.panel.tag}`]);
  await p.context().close();
  const q = await newPage('nopanel?user=ann');
  await openByOrb(q);
  assert.deepEqual(q.panelRequests, [`${APP}/cdn/liquid.panel.js?v=${SRI.panel.tag}`, panelUrl], 'next to liquid.js first (404), then the Liquid server');
  await q.context().close();
  const r = await newPage('nocors?user=ann');
  await openByOrb(r);
  assert.deepEqual(r.panelRequests, [`${CDN}/liquid.panel.js?v=${SRI.panel.tag}`, panelUrl], 'a CDN without CORS can’t prove it is the right file: the Liquid server’s copy');
  // (WebKit reports the CDN's refused copy as a page error; nothing of Liquid's threw)
  assert.deepEqual([...p.errors, ...q.errors, ...r.errors.filter((e) => !/Cross-Origin Resource Sharing/.test(e))], []);
  await r.context().close();
});

for (const [route, label] of [['strict', 'nonce and host list'], ['dynamic', "nonce and 'strict-dynamic'"]]) {
  await t(`strict CSP (${label}) and Trusted Types: the panel loads with the page’s nonce through Liquid’s policy, with no violation; the policy makes no other script URL`, async () => {
    const init = () => {
      window.__v = []; window.__scripts = [];
      document.addEventListener('securitypolicyviolation', (e) => window.__v.push(`${e.violatedDirective} ${e.blockedURI}`));
      new MutationObserver((recs) => { for (const r of recs) for (const x of r.addedNodes) if (x.tagName === 'SCRIPT' && /liquid\.panel/.test(x.src)) window.__scripts.push({ nonce: x.nonce, integrity: x.integrity, crossOrigin: x.crossOrigin }); }).observe(document, { childList: true, subtree: true });
    };
    const p = await newPage(`${route}?user=ann`, { init });
    await openByOrb(p);
    await W(p, '[data-el=input]').fill('make it red'); await W(p, '[data-el=input]').press('Enter');
    await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
    assert.deepEqual(await p.evaluate(() => window.__scripts), [{ nonce: 'n0nce', integrity: SRI.panel.integrity, crossOrigin: 'anonymous' }]);
    assert.deepEqual(await p.evaluate(() => window.__v), [], 'no violation report');
    const misuse = await p.evaluate(() => { try { window[Symbol.for('liquid.trustedTypesPolicies')].get('liquid').createScriptURL('https://evil.test/x.js'); return 'made'; } catch (e) { return 'refused'; } });
    assert.equal(misuse, 'refused');
    assert.deepEqual(p.errors, []);
    await p.context().close();
  });
}

await t('page code can’t hand Liquid a panel of its own: the hook can’t be replaced and takes only Liquid’s own script element, whatever the page patches', async () => {
  const p = await newPage('?user=olga');
  const id = await headlessChange(p);
  const tries = await p.evaluate(() => {
    const out = [];
    window.__fakeRan = 0; window.__made = 0;
    const fake = (receive) => receive(() => { window.__fakeRan++; return { open() {}, close() {}, confirmOwnerAction: () => Promise.resolve(true) }; });
    const d = Object.getOwnPropertyDescriptor(window, '__liquidPanel');
    out.push(`configurable:${d.configurable} writable:${d.writable}`);
    try { window.__liquidPanel(fake); out.push('called'); } catch (e) { out.push('threw'); }
    try { window.__liquidPanel = fake; } catch (_) {}
    out.push(window.__liquidPanel === fake ? 'replaced' : 'kept');
    try { Object.defineProperty(window, '__liquidPanel', { value: fake }); out.push('redefined'); } catch (e) { out.push('redefine refused'); }
    // createElement patched to count (and could swap) the script elements made
    const make = Document.prototype.createElement;
    Document.prototype.createElement = function (tg, o) { if (String(tg).toLowerCase() === 'script') window.__made++; return make.call(this, tg, o); };
    // a fake handed over the moment Liquid's script element appears, and as it loads
    new MutationObserver((recs) => { for (const r of recs) for (const x of r.addedNodes) if (x.tagName === 'SCRIPT' && /liquid\.panel/.test(x.src)) { try { window.__liquidPanel(fake); } catch (_) {} x.addEventListener('load', () => { try { window.__liquidPanel(fake); } catch (_) {} }); } }).observe(document, { childList: true, subtree: true });
    return out;
  });
  assert.deepEqual(tries, ['configurable:false writable:false', 'called', 'kept', 'redefine refused']);
  await askFromPage(p, id);
  await W(p, '[data-el=ask]').waitFor({ timeout: 15000 });
  assert.equal(await p.evaluate(() => window.__fakeRan), 0, 'the page’s panel never ran');
  assert.equal(await p.evaluate(() => window.__made), 0, 'Liquid made its script element with the createElement it took when it loaded');
  await p.waitForFunction(() => !document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=ask-confirm]').disabled);
  await shadow(p, (r) => r.querySelector('[data-el=ask-confirm]').click());
  await p.waitForTimeout(300);
  assert.equal(await outcome(p), 'pending', 'a script’s click is no yes');
  await W(p, '[data-el=ask-confirm]').click();
  await p.waitForFunction(() => window.__r !== 'pending', null, { timeout: 10000 });
  assert.equal(await outcome(p), 'ok');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('built-ins the page patches before the panel loads can’t answer for the owner: the panel gets the ones liquid.js took', async () => {
  const p = await newPage('?user=olga');
  const id = await headlessChange(p);
  assert.deepEqual(p.panelRequests, [], 'the panel isn’t here yet');
  await p.evaluate(() => {
    const orig = EventTarget.prototype.addEventListener; window.__handlers = 0;
    EventTarget.prototype.addEventListener = function (type, fn, o) { if (this.getAttribute && /^ask-/.test(this.getAttribute('data-el') || '')) window.__handlers++; return orig.call(this, type, fn, o); };
    Object.defineProperty(Event.prototype, 'isTrusted', { get: () => true, configurable: true });
    const hostEl = () => document.querySelector('liquid-widget');
    Document.prototype.elementFromPoint = function () { return hostEl(); };
    ShadowRoot.prototype.elementFromPoint = function () { return this.querySelector('[data-el=ask-confirm]'); };
    const gcs = window.getComputedStyle; window.getComputedStyle = function (el, ps) { const st = gcs.call(window, el, ps); return new Proxy(st, { get: (tg, k) => (k === 'getPropertyValue' ? (x) => (x === 'opacity' ? '1' : tg.getPropertyValue(x)) : typeof tg[k] === 'function' ? tg[k].bind(tg) : tg[k]) }); };
    window.IntersectionObserver = class { observe() {} disconnect() {} };
  });
  await askFromPage(p, id);
  await W(p, '[data-el=ask]').waitFor({ timeout: 15000 });
  await p.waitForFunction(() => !document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=ask-confirm]').disabled);
  assert.equal(await p.evaluate(() => window.__handlers), 0, 'no handler of Liquid’s went through the page’s addEventListener');
  // a made-up click, however trusted the page's getters say it is
  await shadow(p, (r) => { const b = r.querySelector('[data-el=ask-confirm]'); const box = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX: box.left + 5, clientY: box.top + 5, detail: 1 })); });
  await p.waitForTimeout(300);
  assert.equal(await outcome(p), 'pending');
  // a dimmed Liquid, whatever the page's getComputedStyle says
  const dim = await p.addStyleTag({ content: 'liquid-widget { opacity: .3 !important }' });
  await W(p, '[data-el=ask-confirm]').click();
  await W(p, '[data-el=toast]:has-text("can’t do that while something covers it")').first().waitFor();
  assert.equal(await outcome(p), 'pending', 'dimmed: refused');
  await dim.evaluate((e) => e.remove()); await p.waitForTimeout(300);
  await W(p, '[data-el=ask-confirm]').click();
  await p.waitForFunction(() => window.__r !== 'pending', null, { timeout: 10000 });
  assert.equal(await outcome(p), 'ok');
  await p.context().close();
});

await t('window.__liquidPanel taken by the page before Liquid loads: the panel never loads (it says why), owner powers from page code are declined', async () => {
  const p = await newPage('taken?user=olga');
  const id = await headlessChange(p);
  await W(p, '[data-el=launcher]').click();
  await W(p, '[data-el=toast]:has-text("couldn’t open")').waitFor({ timeout: 15000 });
  assert.ok(p.warnings.some((w) => /__liquidPanel was already taken/.test(w)), p.warnings.join('\n'));
  assert.deepEqual(p.panelRequests, [], 'nothing was even requested');
  await askFromPage(p, id);
  await p.waitForFunction(() => window.__r !== 'pending', null, { timeout: 15000 });
  assert.equal(await outcome(p), 'declined');
  assert.equal(await p.evaluate(() => window.__got), undefined);
  await p.context().close();
});

// iOS raises its keyboard only for a field focused during the tap: a hidden field holds it while the panel loads.
// (Firefox has no mobile emulation in Playwright)
if (BROWSER !== 'firefox') {
  await t('a tap on the orb on a touch screen: a field holds the keyboard while the panel loads, then the panel’s own field has focus', async () => {
    const p = await newPage('?user=ann', { ctxOpts: { viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true }, route: (ctx) => ctx.route(PANEL, async (r) => { await new Promise((x) => setTimeout(x, 500)); r.continue(); }) });
    // (where focus goes inside Liquid, in order)
    await shadow(p, (r) => { window.__focus = []; r.addEventListener('focusin', (e) => window.__focus.push(e.target.classList.contains('keep') ? 'keep' : e.target.getAttribute('data-el'))); });
    await W(p, '[data-el=launcher]').tap();
    await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached', timeout: 15000 });
    await p.waitForFunction(() => { const r = document.querySelector('liquid-widget').shadowRoot; return r.activeElement && r.activeElement.getAttribute('data-el') === 'input' && !r.querySelector('.keep'); }, null, { timeout: 3000 });
    assert.deepEqual(await p.evaluate(() => window.__focus.filter((x, i, a) => a.indexOf(x) === i)), ['keep', 'input'], 'the hidden field during the load, then the panel’s');
    assert.deepEqual(p.errors, []);
    await p.context().close();
  });
}

await browser.close(); await liquid.close(); app.close(); cdn.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`panel (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
