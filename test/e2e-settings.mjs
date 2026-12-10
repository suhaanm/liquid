// Script-tag settings and the public browser API, in a real browser: window.liquidQueue (before Liquid loads, or when it
// never does), liquidSettings (auto: false), turning Liquid off entirely (data-disabled, liquidSettings.disabled,
// liquid=disabled, crawlers), leftovers of Liquid baked into a saved copy of the page, the network observer on routes
// Liquid stays out of, destroy({ forget: true }) and what destroy() hands back to the page, Trusted Types policies
// created once per name, changes taken off before htmx / Livewire / pjax keep a copy of the page, and the typed
// Liquid.* calls (rename, versions, useVersion, suggest, sendRequest, notifications, markRead, makeGlobal).
// BROWSER=firefox|webkit runs it there. SETTINGS_PORT=<n> uses ports n (Liquid) and n+1 (app).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { launchBrowser, BROWSER } from './helpers.mjs';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
const BASE = Number(process.env.SETTINGS_PORT || 0);
let n = 0;
const t = async (name, fn) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

const request = (prompt) => ((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '').toLowerCase();
const mock = async ({ prompt, call }) => {
  const r = request(prompt);
  const colour = r.includes('blue') ? 'rgb(0, 0, 255)' : 'rgb(9, 8, 7)';
  const mark = r.includes('html') ? "ctx.create('div', { class: 'lq-mark', html: '<b>marked</b>' })" : "ctx.create('div', { class: 'lq-mark', text: 'marked' })";
  const out = await call('submit_change', { title: 'Tint the heading', summary: 'Tints the heading.', routes: ['**'], css: `h1 { color: ${colour}; }`, js: `ctx.watch('h1', (el) => ctx.inject(el, 'after', ${mark}));`, anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: '.lq-mark' }] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-settings-'));
const cfg = resolveConfig({ project: 'st', origins: ['http://127.0.0.1:*', 'http://localhost:*'], identity: { mode: 'open', owners: ['boss'] }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(BASE || 0, '127.0.0.1');

const tag = (attrs = '', extra = '') => `<script src="${LIQ}/liquid.js" data-project="st" ${attrs} ${extra}></script>`;
const doc = (title, head, body = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body><h1>${title}</h1>${body}</body></html>`;
const user = (as) => `data-user-id="${as}" data-user-name="N"`;
const PAYMENT = { paymentIntent: { id: 'pi_3Q', amount: 12900, cardholder: 'Jane Q. Doe', last4: '4242', exp: '04/29', billing: { name: 'Jane Q. Doe', city: 'Springfield' }, customerNote: 'Gate code 1234' } };
const PROFILE = { profile: { name: 'Jane Q. Doe', firstName: 'Jane', plan: 'pro', items: [{ productName: 'Blue shirt', capacity: 3 }] } };
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const as = u.searchParams.get('as') || 'st-user';
  const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/api/payment.json') return json(PAYMENT);
  if (u.pathname === '/api/profile.json') return json(PROFILE);
  const headers = { 'Content-Type': 'text/html; charset=utf-8' };
  let html = null;
  const p = u.pathname;
  if (p === '/plain') html = doc('Plain', tag(`${user(as)} data-widget="false"`));
  if (p === '/plain-trusted') html = doc('Plain', tag(`${user(as)} data-widget="false" data-owner-api="trusted"`));
  if (p === '/widget') html = doc('Widget', tag(user(as)));
  if (p === '/guest') html = doc('Guest', tag());
  // the documented stub, an async tag after it, and calls of every kind
  if (p === '/queue') html = doc('Queue', `<script>
    window.liquidQueue = window.liquidQueue || [];
    window.liquidQueue.push(['expose', 'cart', { description: 'Items in the cart', get: () => ['sku-1'] }]);
    window.liquidQueue.push(['identify', { id: '${as}', name: 'Queued' }]);
    window.liquidQueue.push(function (L) { window.__fnRan = !!L.core; });
    window.liquidQueue.push('not an array');
    window.liquidQueue.push(['nope']);
    window.appReady = true;
  </script><script async src="${LIQ}/liquid.js" data-project="st" data-widget="false"></script>`, '<button id="buy" onclick="window.liquidQueue.push([\'expose\', \'bought\', 1]); document.getElementById(\'cart\').textContent = \'1 item\'">Buy</button><p id="cart">empty</p>');
  // Liquid's tag in the head, not async: it starts while the page is still loading (a saved banner further down)
  if (p === '/early') html = doc('Early', `<script src="${LIQ}/liquid.js" data-project="st" ${user(as)} data-widget="false"></script>`, `${'<p>filler paragraph</p>'.repeat(3000)}<div data-liquid="chg_old" class="baked-late">Baked</div>`);
  if (p === '/queue-destroy') html = doc('Withdrawn', `<script>window.liquidQueue = window.liquidQueue || []; window.liquidQueue.push(['destroy', { forget: true }]);</script><script async src="${LIQ}/liquid.js" data-project="st" ${user(as)} data-widget="false"></script>`);
  if (p === '/auto-off') html = doc('Auto off', `<script>window.liquidSettings = { auto: false };</script>${tag(`${user(as)} data-widget="false"`)}`);
  if (p === '/disabled-attr') html = doc('Off', tag(`${user(as)} data-disabled`));
  if (p === '/disabled-settings') html = doc('Off', `<script>window.liquidSettings = { disabled: true };</script>${tag(user(as))}`);
  if (p === '/bots-run') html = doc('Bots', `<script>window.liquidSettings = { bots: 'run' };</script>${tag(`${user(as)} data-widget="false"`)}`);
  // a copy of a page saved while Liquid ran (a crawler's render, a cached HTML page)
  if (p === '/leftovers') html = doc('Leftovers', tag(user(as)), '<div data-liquid="chg_old" class="baked-banner">Baked banner</div><p id="hid" data-liquid-hidden="chg_old" style="display: none !important;">App paragraph</p><section id="patched" data-liquid-patched="chg_old">x</section><liquid-widget data-liquid-ui=""></liquid-widget><style data-liquid="chg_old">h1 { color: rgb(1, 1, 1); }</style>');
  if (p === '/spa' || p === '/checkout') html = doc('Shop', `${tag(`${user(as)} data-widget="false" data-exclude="/checkout/**,/checkout"`)}<script>
    window.goCheckout = async () => { history.pushState({}, '', '/checkout'); await fetch('/api/payment.json').then((r) => r.json()); };
    window.goBack = () => history.pushState({}, '', '/spa');
    window.loadProfile = () => fetch('/api/profile.json').then((r) => r.json());
    window.slowPayment = () => { const p = fetch('/api/payment.json?slow=1'); history.pushState({}, '', '/checkout'); return p.then((r) => r.json()); };
  </script>`);
  if (p === '/tt') {
    headers['Content-Security-Policy'] = "require-trusted-types-for 'script'; trusted-types lq-custom";
    html = doc('TT', tag(`${user(as)} data-widget="false" data-trusted-types="lq-custom" data-csp="strict"`));
  }
  if (!html) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, headers); res.end(html);
});
const APP = await new Promise((r) => app.listen(BASE ? BASE + 1 : 0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const browser = await launchBrowser();
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 20000 });
const RUN = Date.now().toString(36);
const liquidRequests = (p) => { const seen = []; p.on('request', (r) => { if (r.url().startsWith(LIQ) && !/\/liquid\.m?js/.test(r.url())) seen.push(new URL(r.url()).pathname); }); return seen; };
const liquidKeys = (p) => p.evaluate(() => { const out = []; for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) if (s.key(i).startsWith('liquid:')) out.push(s.key(i)); return out; });
// what the page's own functions are, before Liquid could touch them
const natives = () => { window.__natives = { fetch: window.fetch, open: XMLHttpRequest.prototype.open, send: XMLHttpRequest.prototype.send, push: history.pushState, replace: history.replaceState, attach: Element.prototype.attachShadow }; };
const untouched = (p) => p.evaluate(() => { const n = window.__natives; return { fetch: window.fetch === n.fetch, open: XMLHttpRequest.prototype.open === n.open, send: XMLHttpRequest.prototype.send === n.send, push: history.pushState === n.push, replace: history.replaceState === n.replace, attach: Element.prototype.attachShadow === n.attach }; });
const ALL_TRUE = { fetch: true, open: true, send: true, push: true, replace: true, attach: true };

await t('window.liquidQueue: calls made before an async tag loads run once it has; pushes afterwards run at once; nothing throws when Liquid never loads', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  const sessions = []; p.on('request', (r) => { if (r.url().endsWith('/v1/session')) sessions.push(r.postData()); });
  const warns = []; p.on('console', (m) => { if (m.type() === 'warning') warns.push(m.text()); });
  await p.goto(`${APP}/queue?as=queue_${RUN}`); await ready(p);
  const s = await p.evaluate(() => ({ caps: window.Liquid.core.runtime._app.list(), user: window.Liquid.core.state.user.id, fnRan: window.__fnRan }));
  assert.deepEqual(s.caps, ['cart']);
  assert.equal(s.user, `queue_${RUN}`, 'the queued identify is who Liquid starts with');
  assert.equal(s.fnRan, true, 'a queued function runs once Liquid started');
  assert.equal(sessions.length, 1, 'one session: no second one for a queued identify');
  await p.click('#buy');
  assert.deepEqual(await p.evaluate(() => window.Liquid.core.runtime._app.list()), ['cart', 'bought']);
  // an app that sets the queue again later still has its calls run
  await p.evaluate(() => { window.liquidQueue = [['expose', 'later', 2]]; });
  assert.ok((await p.evaluate(() => window.Liquid.core.runtime._app.list())).includes('later'));
  assert.ok(warns.some((w) => /liquidQueue takes/.test(w)) && warns.some((w) => /no nope\(\)/.test(w)), warns.join(' | '));
  assert.deepEqual(errs, []);
  await ctx.close();
  // liquid.js blocked (an ad blocker, a consent manager): the app's own code still runs
  const ctx2 = await browser.newContext(); const q = await ctx2.newPage(); const errs2 = []; q.on('pageerror', (e) => errs2.push(e.message));
  await q.route('**/liquid.js', (r) => r.abort('blockedbyclient'));
  await q.goto(`${APP}/queue?as=blocked_${RUN}`); await q.waitForTimeout(500);
  await q.click('#buy');
  assert.deepEqual({ ready: await q.evaluate(() => window.appReady), cart: await q.textContent('#cart'), errs: errs2 }, { ready: true, cart: '1 item', errs: [] });
  await ctx2.close();
});

await t('a page still loading: its own early styles (no adoptedStyleSheets: Safari before 16.4) are never taken for leftovers; leftovers further down are', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/plain?as=early_${RUN}`); await ready(p);
  await p.evaluate(async () => { const r = window.Liquid.ask('tint the heading'); await r.done; await r.keep(); });
  await p.close();
  const q = await ctx.newPage();
  await q.addInitScript(() => {
    delete Document.prototype.adoptedStyleSheets; delete ShadowRoot.prototype.adoptedStyleSheets;
    window.__removed = []; window.__atDcl = -1;
    new MutationObserver((recs) => { for (const r of recs) for (const n of r.removedNodes) if (n.nodeType === 1 && n.matches('style[data-liquid^="chg_"]')) window.__removed.push(n.getAttribute('data-liquid')); }).observe(document, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', () => { window.__atDcl = document.querySelectorAll('style[data-liquid^="chg_"]').length; });
  });
  await q.goto(`${APP}/early?as=early_${RUN}`); await ready(q);
  await q.waitForFunction(() => getComputedStyle(document.querySelector('h1')).color === 'rgb(9, 8, 7)', null, { timeout: 8000 });
  const s = await q.evaluate(() => ({ atDcl: window.__atDcl, removed: window.__removed, baked: !!document.querySelector('.baked-late'), createElementNative: !Object.prototype.hasOwnProperty.call(document, 'createElement') }));
  assert.ok(s.atDcl >= 1, `its early style was in the page before DOMContentLoaded (${s.atDcl})`);
  assert.deepEqual({ removed: s.removed, baked: s.baked, createElementNative: s.createElementNative }, { removed: [], baked: false, createElementNative: true });
  await ctx.close();
});

await t('a destroy queued before Liquid starts (consent withdrawn) keeps the tag from starting it, until init()', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage(); const seen = liquidRequests(p);
  await p.goto(`${APP}/queue-destroy?as=held_${RUN}`); await p.waitForTimeout(1500);
  assert.deepEqual({ core: await p.evaluate(() => !!window.Liquid.core), requests: seen }, { core: false, requests: [] });
  await p.evaluate(() => window.liquidQueue.push(['init'])); await ready(p);
  await ctx.close();
});

await t('liquidSettings.auto = false: nothing starts (no requests, no storage) until Liquid.init(), after consent', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage(); const seen = liquidRequests(p);
  await p.goto(`${APP}/auto-off?as=consent_${RUN}`); await p.waitForTimeout(1500);
  assert.deepEqual({ core: await p.evaluate(() => !!window.Liquid.core), requests: seen, keys: await liquidKeys(p) }, { core: false, requests: [], keys: [] });
  await p.evaluate(() => window.Liquid.init()); await ready(p);
  assert.ok(seen.includes('/v1/session'));
  await ctx.close();
});

await t('turned off entirely (data-disabled, liquidSettings.disabled, liquid=disabled in the query or hash): no widget, session, stream, storage or hooks; Liquid.* are harmless no-ops', async () => {
  for (const pathq of [`/disabled-attr?as=off1_${RUN}`, `/disabled-settings?as=off2_${RUN}`, `/widget?as=off3_${RUN}&liquid=disabled`, `/widget?as=off4_${RUN}#liquid=disabled`, `/widget?as=off5_${RUN}#/orders?liquid=disabled`]) {
    const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.addInitScript(natives); const seen = liquidRequests(p); const errs = []; p.on('pageerror', (e) => errs.push(e.message));
    const t0 = Date.now();
    await p.goto(`${APP}${pathq}`, { waitUntil: 'networkidle', timeout: 15000 });
    assert.ok(Date.now() - t0 < 10000, 'network idle (no stream held open)');
    await p.waitForTimeout(800);
    const s = await p.evaluate(async () => {
      const L = window.Liquid; const run = L.ask('anything');
      return {
        disabled: L.disabled, core: !!L.core, widget: !!document.querySelector('liquid-widget'), changes: L.changes,
        ask: (await run.done).code, enabled: await L.setEnabled('chg_x', true), versions: await L.versions('chg_x'), notifications: await L.notifications(),
        on: typeof L.on('changes', () => {}), expose: typeof L.expose('x', 1), identify: L.identify({ id: 'x' }) === L, init: L.init() === L, open: L.open(),
      };
    });
    assert.deepEqual(s, { disabled: true, core: false, widget: false, changes: [], ask: 'disabled', enabled: undefined, versions: [], notifications: [], on: 'function', expose: 'function', identify: true, init: true, open: undefined }, pathq);
    assert.deepEqual(seen, [], `${pathq}: no requests to Liquid`);
    assert.deepEqual(await liquidKeys(p), [], `${pathq}: nothing stored`);
    assert.deepEqual(await untouched(p), ALL_TRUE, `${pathq}: fetch, XHR, history and attachShadow untouched`);
    assert.deepEqual(errs, []);
    await ctx.close();
  }
});

await t('crawlers (Googlebot, link previews, prerender services) get no Liquid unless bots: "run"; plain HeadlessChrome does; liquid check always does', async () => {
  for (const [ua, on] of [['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', false], ['Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Prerender (+https://github.com/prerender/prerender)', false], ['facebookexternalhit/1.1', false], ['Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)', false], ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36', true], ['Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/83.0.4103.106 Mobile Safari/537.36 SogouMobileBrowser/5.32.0', true], ['Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36 SE 2.X MetaSr 1.0', true]]) {
    const ctx = await browser.newContext({ userAgent: ua }); const p = await ctx.newPage(); const seen = liquidRequests(p);
    await p.goto(`${APP}/widget?as=bot_${RUN}`); await p.waitForTimeout(on ? 0 : 1500);
    if (on) await ready(p);
    assert.equal(await p.evaluate(() => window.Liquid.disabled), !on, ua);
    if (!on) assert.deepEqual(seen, [], ua);
    await ctx.close();
  }
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)' }); const p = await ctx.newPage();
  await p.goto(`${APP}/bots-run?as=botrun_${RUN}`); await ready(p);
  await ctx.close();
  // liquid check (liquidSettings.check, which wins over the tag) is never turned off: not by data-disabled, the address or the user agent
  const ctx2 = await browser.newContext({ userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)' }); const q = await ctx2.newPage();
  await q.addInitScript(() => { window.liquidSettings = { check: true, widget: false }; });
  await q.goto(`${APP}/disabled-attr?as=check_${RUN}&liquid=disabled`); await ready(q);
  assert.equal(await q.evaluate(() => window.Liquid.disabled), false);
  await ctx2.close();
});

await t('what Liquid left in a saved copy of the page goes before anything applies: its nodes and styles, a second widget host, elements it hid', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/leftovers?as=left_${RUN}`); await ready(p);
  await p.waitForFunction(() => document.querySelectorAll('liquid-widget').length === 1, null, { timeout: 8000 });
  const s = await p.evaluate(() => ({
    banner: !!document.querySelector('.baked-banner'), hidden: getComputedStyle(document.getElementById('hid')).display, hidAttr: document.getElementById('hid').hasAttribute('data-liquid-hidden'),
    patched: document.getElementById('patched').hasAttribute('data-liquid-patched'), style: !!document.querySelector('style[data-liquid="chg_old"]'), h1: getComputedStyle(document.querySelector('h1')).color,
    hosts: document.querySelectorAll('liquid-widget').length, ownTag: !!document.querySelector('script[data-project]'),
  }));
  assert.deepEqual(s, { banner: false, hidden: 'block', hidAttr: false, patched: false, style: false, h1: 'rgb(0, 0, 0)', hosts: 1, ownTag: true });
  await ctx.close();
});

await t('routes Liquid stays out of: the network observer records nothing there (not even an answer that comes in after leaving); people\'s names are only a shape', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/spa?as=net_${RUN}`); await ready(p);
  await p.evaluate(() => window.goCheckout()); await p.waitForTimeout(300);
  assert.equal(await p.evaluate(() => window.Liquid.core.excluded), true);
  await p.evaluate(() => window.goBack()); await p.waitForTimeout(300);
  await p.evaluate(() => window.slowPayment()); await p.evaluate(() => window.goBack()); await p.waitForTimeout(300);
  await p.evaluate(() => window.loadProfile()); await p.waitForTimeout(300);
  const eps = await p.evaluate(() => window.Liquid.core.buildPageContext({}).endpoints);
  assert.equal(eps.filter((e) => /payment/.test(e.path)).length, 0, JSON.stringify(eps));
  const prof = eps.find((e) => /profile/.test(e.path));
  assert.deepEqual(prof && prof.sample, { profile: { name: '[string]', firstName: '[string]', plan: 'pro', items: [{ productName: 'Blue shirt', capacity: 3 }] } });
  await ctx.close();
});

await t('destroy() hands fetch, XHR, history and attachShadow back; destroy({ forget: true }) clears storage and the device cookie; Liquid starts again after', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage(); await p.addInitScript(natives);
  await p.addInitScript(() => Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('off', 'SecurityError'); } })); // (a guest kept in the cookie)
  await p.goto(`${APP}/guest`); await ready(p);
  assert.ok((await ctx.cookies()).some((c) => c.name === 'liquid_device'));
  const wrapped = await untouched(p);
  assert.equal(wrapped.fetch || wrapped.push || wrapped.attach, false, 'wrapped while Liquid runs');
  await p.evaluate(() => window.Liquid.destroy({ forget: true }));
  assert.deepEqual(await untouched(p), ALL_TRUE);
  assert.ok(!(await ctx.cookies()).some((c) => c.name === 'liquid_device'), 'the device cookie is gone');
  assert.deepEqual(await p.evaluate(() => { const out = []; for (let i = 0; i < sessionStorage.length; i++) if (sessionStorage.key(i).startsWith('liquid:')) out.push(sessionStorage.key(i)); return out; }), []);
  assert.equal(await p.evaluate(() => document.querySelectorAll('liquid-widget').length), 0);
  await ctx.close();
  // with localStorage, signed in: everything under liquid: goes; started again, Liquid works and records again
  const ctx2 = await browser.newContext(); const q = await ctx2.newPage(); await q.addInitScript(natives);
  await q.goto(`${APP}/spa?as=forget_${RUN}`); await ready(q);
  assert.ok((await liquidKeys(q)).length > 0);
  await q.evaluate(() => window.Liquid.destroy({ forget: true }));
  assert.deepEqual(await liquidKeys(q), []);
  assert.deepEqual(await untouched(q), ALL_TRUE);
  await q.evaluate(() => window.Liquid.init({ widget: false })); await ready(q);
  await q.evaluate(() => window.loadProfile()); await q.waitForTimeout(300);
  assert.ok((await q.evaluate(() => window.Liquid.core.buildPageContext({}).endpoints)).some((e) => /profile/.test(e.path)), 'the observer records again');
  await q.evaluate(() => history.pushState({}, '', '/spa?moved=1')); await q.waitForTimeout(200);
  assert.equal((await untouched(q)).push, false, 'history is followed again');
  await ctx2.close();
});

await t('Trusted Types: the policy named by data-trusted-types is created once per page, across destroy() and init(); data-csp="strict" reaches the core', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.addInitScript(() => { window.__policies = []; if (window.trustedTypes && trustedTypes.createPolicy) { const c = trustedTypes.createPolicy.bind(trustedTypes); trustedTypes.createPolicy = (name, rules) => { window.__policies.push(name); return c(name, rules); }; } });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.goto(`${APP}/tt?as=tt_${RUN}`); await ready(p);
  assert.equal(await p.evaluate(() => window.Liquid.core.settings.csp), 'strict');
  if (!(await p.evaluate(() => !!window.trustedTypes))) { await ctx.close(); return; } // (no Trusted Types in this browser)
  const html = (q) => q.evaluate(() => window.Liquid.ask('tint the heading with html').done.then((o) => o.status));
  assert.equal(await html(p), 'proposal');
  await p.evaluate(async () => { await window.Liquid.destroy(); window.Liquid.init({ widget: false }); });
  await ready(p);
  assert.equal(await html(p), 'proposal');
  const names = await p.evaluate(() => window.__policies);
  assert.equal(names.filter((x) => x === 'lq-custom').length, 1, JSON.stringify(names));
  assert.deepEqual(errs.filter((e) => /already exists/.test(e)), []);
  await ctx.close();
});

await t('htmx, Livewire and pjax copies of the page for Back never hold changes: taken off just before, back once the next page is in (or after 3 s)', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/plain?as=snap_${RUN}`); await ready(p);
  assert.equal(await p.evaluate(() => window.Liquid.ask('tint the heading').done.then(async (o) => { await window.Liquid.core.state.runs.size; return o.status; })), 'proposal');
  await p.evaluate(() => { const r = Array.from(window.Liquid.core.state.runs.values())[0]; return r && r.keep(); });
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 8000 });
  for (const [before, after] of [['htmx:beforeHistorySave', 'htmx:afterSettle'], ['htmx:beforeHistorySave', 'htmx:historyRestore'], ['livewire:navigating', 'livewire:navigated'], ['pjax:beforeReplace', 'pjax:end']]) {
    // (what the copy would hold: read in the same task as the event, as htmx does)
    const copy = await p.evaluate((ev) => { document.body.dispatchEvent(new CustomEvent(ev, { bubbles: true })); return document.body.innerHTML; }, before);
    assert.ok(!/lq-mark/.test(copy), `${before}: the copy has no change in it`);
    await p.evaluate((ev) => document.dispatchEvent(new CustomEvent(ev, { bubbles: true })), after);
    await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 5000 });
  }
  await p.evaluate(() => document.body.dispatchEvent(new CustomEvent('htmx:beforeHistorySave', { bubbles: true })));
  assert.equal(await p.evaluate(() => document.querySelectorAll('.lq-mark').length), 0);
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 6000 }); // (no swap came: back after 3 s)
  await ctx.close();
});

await t('typed Liquid.* for custom UIs: rename, versions, useVersion, suggest, sendRequest, notifications + markRead, makeGlobal (owners)', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/plain?as=boss`); await ready(p);
  const id = await p.evaluate(async () => { const r = window.Liquid.ask('tint the heading'); await r.done; await r.keep(); return r.proposal.id; });
  await p.evaluate((id) => window.Liquid.ask('make it blue', { changeId: id }).done.then((o) => window.Liquid.core.state.runs.size >= 0 && o), id);
  await p.evaluate(async () => { const r = Array.from(window.Liquid.core.state.runs.values()).pop(); if (r) await r.keep(); });
  await p.evaluate((id) => window.Liquid.rename(id, 'Coloured heading'), id);
  assert.equal(await p.evaluate((id) => window.Liquid.changes.find((c) => c.id === id).title, id), 'Coloured heading');
  const versions = await p.evaluate((id) => window.Liquid.versions(id), id);
  assert.ok(Array.isArray(versions) && versions.length >= 2, JSON.stringify(versions).slice(0, 200));
  const back = await p.evaluate((id) => window.Liquid.useVersion(id, 1), id);
  assert.ok(back && back.ok, JSON.stringify(back));
  await p.waitForFunction(() => getComputedStyle(document.querySelector('h1')).color === 'rgb(9, 8, 7)', null, { timeout: 8000 });
  assert.equal(await p.evaluate((id) => window.Liquid.suggest(id, 'Everyone would like this'), id), undefined);
  assert.equal(await p.evaluate(() => window.Liquid.sendRequest('Please add a priority field')), undefined);
  const reqs = await liquid.db.all('SELECT text FROM requests WHERE user_id = ? ORDER BY created_at', 'boss');
  assert.ok(reqs.some((r) => /Everyone would like this/.test(r.text)) && reqs.some((r) => r.text === 'Please add a priority field'), JSON.stringify(reqs));
  for (const nid of ['ntf_a', 'ntf_b']) await liquid.db.run('INSERT INTO notifications (id, project, user_id, title, body, source, change_id, read, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)', `${nid}_${RUN}`, 'st', 'boss', `Note ${nid}`, null, 'test', null, Date.now());
  const list = await p.evaluate(() => window.Liquid.notifications());
  assert.equal(list.filter((x) => x.id.endsWith(RUN) && !x.read).length, 2);
  await p.evaluate((ids) => window.Liquid.markRead(ids), [`ntf_a_${RUN}`, `ntf_b_${RUN}`]);
  assert.equal((await p.evaluate(() => window.Liquid.notifications())).filter((x) => x.id.endsWith(RUN) && !x.read).length, 0);
  // (an owner power from page code: without a widget to confirm it on, only where the app trusts its page scripts)
  assert.equal(await p.evaluate((id) => window.Liquid.makeGlobal(id).then(() => 'went through', (e) => e.code), id), 'needs-confirmation');
  await p.goto(`${APP}/plain-trusted?as=boss`); await ready(p);
  const g = await p.evaluate((id) => window.Liquid.makeGlobal(id), id);
  assert.ok(g && g.ok, JSON.stringify(g));
  assert.ok(await p.evaluate(() => window.Liquid.changes.some((c) => c.scope === 'global')));
  // before Liquid started: refused, never thrown synchronously
  await ctx.close();
  const ctx2 = await browser.newContext(); const q = await ctx2.newPage();
  await q.goto(`${APP}/auto-off?as=early_${RUN}`);
  assert.equal(await q.evaluate(() => window.Liquid.rename('x', 'y').then(() => 'resolved', (e) => e.message)), 'Liquid has not started on this page (call Liquid.init first)');
  // Liquid.on before start: unsubscribing works before and after it starts
  const fired = await q.evaluate(async () => { let a = 0; let b = 0; const offA = window.Liquid.on('session', () => { a++; }); window.Liquid.on('session', () => { b++; }); offA(); window.Liquid.init(); await new Promise((r) => { const w = () => (window.Liquid.core && window.Liquid.core.state.session ? r() : setTimeout(w, 50)); w(); }); return { a, b }; });
  assert.deepEqual(fired, { a: 0, b: 1 });
  await ctx2.close();
});

await browser.close();
app.closeAllConnections && app.closeAllConnections();
await new Promise((r) => app.close(r));
await liquid.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`settings (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
