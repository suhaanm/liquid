// Browser hardening, in real Chromium: a strict Content-Security-Policy with Trusted Types, Liquid under a path on
// the app's own domain, a network that holds back event streams (polling takes over), session renewal, privacy
// markers, edits that leave framework-owned DOM in place, and the owner's script-tag options.
import { launchBrowser, sessionToken } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-hard-'));
const mock = async ({ call }) => {
  const out = await call('submit_change', { title: 'Polled change', summary: 'Tints the heading.', routes: ['**'], css: 'h1 { color: rgb(9, 8, 7); }', js: '', anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: 'h1' }] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const cfg = resolveConfig({ project: 'hard', basePath: '/liquid', origins: ['http://127.0.0.1:*', 'http://localhost:*'], ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = (await liquid.listen(0, '127.0.0.1')).replace(/\/liquid$/, '');
const lu = new URL(LIQ);

// The app: pages, an API, and its own reverse proxy in front of Liquid (/liquid kept, /blocked holds streams back).
const page = (title, head, body = '') => `<!doctype html><html><head><title>${title}</title>${head}</head><body><h1>${title}</h1>${body}</body></html>`;
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const proxied = u.pathname.startsWith('/liquid/') ? u.pathname : u.pathname.startsWith('/blocked/') ? u.pathname.slice('/blocked'.length) : null;
  if (proxied) {
    const up = http.request({ host: lu.hostname, port: lu.port, method: req.method, path: proxied + u.search, headers: { ...req.headers, host: `${lu.host}` } }, (r) => {
      // a corporate proxy that buffers event streams: nothing arrives until the stream ends (it never does)
      if (u.pathname.startsWith('/blocked/') && String(r.headers['content-type'] || '').includes('event-stream')) { r.resume(); res.on('close', () => r.destroy()); return; }
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    req.pipe(up);
    return;
  }
  if (u.pathname === '/api/orders') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify([{ id: 1, email: 'jane@example.test', total: 12 }])); return; }
  const user = 'data-user-id="pat" data-user-name="Pat"';
  if (u.pathname === '/strict') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'self'; script-src 'nonce-n0nce' ${LIQ}; style-src 'self'; connect-src 'self' ${LIQ}; require-trusted-types-for 'script'; trusted-types liquid` });
    res.end(page('Strict', `<script nonce="n0nce" src="${LIQ}/liquid/liquid.js" data-project="hard" ${user} data-widget="false"></script>`));
    return;
  }
  // Trusted Types the page sets up without Liquid's policy, a custom policy name, and a page that declares its strict CSP
  const ttPage = (title, tt, attrs) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'self'; script-src 'nonce-n0nce' ${LIQ}; style-src 'self'; connect-src 'self' ${LIQ}; require-trusted-types-for 'script'; trusted-types ${tt}` }); res.end(page(title, `<script nonce="n0nce" src="${LIQ}/liquid/liquid.js" data-project="hard" ${user} data-widget="false" ${attrs}></script>`)); };
  if (u.pathname === '/tt-refused') return ttPage('Refused', 'app-policy', '');
  if (u.pathname === '/tt-custom') return ttPage('Custom', 'lq-custom', 'data-trusted-types="lq-custom"');
  if (u.pathname === '/strict-declared') return ttPage('Declared', 'liquid', 'data-csp="strict" data-trusted-types="liquid"');
  if (u.pathname === '/same-origin') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Same origin', `<script src="/liquid/liquid.js" data-project="hard" ${user}></script>`, '<div data-liquid-ignore>secret ignored text</div><div class="fs-mask">Jane Doe</div><p id="fw">old <b>bold</b></p>')); return; }
  if (u.pathname === '/blocked-streams') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Blocked', `<script src="/blocked/liquid.js" data-project="hard" ${user} data-widget="false"></script>`)); return; }
  if (u.pathname.startsWith('/options')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Options', `<script src="/liquid/liquid.js" data-project="hard" ${user} data-exclude="/options/private/**" data-accent="#4f46e5" data-labels='{"Change this app":"Ändern"}'></script>`)); return; }
  if (u.pathname === '/manual') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('Manual', `<script src="/liquid/liquid.js" data-auto="false"></script>`)); return; }
  res.writeHead(404); res.end();
});
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const browser = await launchBrowser();
const ctx = await browser.newContext();
const errors = [];
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 20000 });
// Run from a page task (setTimeout): code called synchronously from page.evaluate is exempt from the page's
// eval rules, which would hide exactly what this suite checks.
const preview = (p, id, js, checks = []) => p.evaluate(({ id, js, checks }) => new Promise((resolve, reject) => setTimeout(() => window.Liquid.core.runtime.preview({ id, title: id, version: { version: 1, routes: ['**'], js, css: '', anchors: [], checks } }).then(resolve, reject), 0)), { id, js, checks });

await t('strict CSP with Trusted Types: code loads as a module, HTML goes through the "liquid" policy, js checks are skipped not failed', async () => {
  const p = await ctx.newPage();
  const violations = [];
  p.on('console', (m) => { if (m.type() === 'error' && !/Refused to evaluate|unsafe-eval|blob:|EvalError/.test(m.text())) violations.push(m.text()); });
  await p.goto(`${APP}/strict`); await ready(p);
  const report = await preview(p, 'tt', "ctx.inject('h1', 'after', ctx.create('div', { class: 'tt-ok', html: '<b>safe</b>' }));", [{ type: 'exists', selector: '.tt-ok b' }, { type: 'js', code: '1 + 1 === 2' }]);
  assert.equal(await p.locator('.tt-ok b').count(), 1, JSON.stringify(report));
  assert.equal(report.checks.find((c) => c.type === 'js').status, 'skipped');
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.ok(['blob', 'server'].includes(await p.evaluate(() => window.Liquid.core.execUsed.last)), 'eval is blocked, so the change loaded as a module');
  // The first visit learns what the page allows (and may log that once); later visits stay quiet.
  // (Chromium: "requires 'TrustedHTML' assignment"; Safari: "requires a TrustedHTML value"; Firefox: "Sink type mismatch")
  assert.deepEqual(violations.filter((v) => !/requires 'Trusted(Script|HTML)' assignment|requires a Trusted(Script|HTML) value|sink type mismatch|trusted-types/i.test(v)), []);
  violations.length = 0;
  await p.reload(); await ready(p);
  await preview(p, 'tt2', "ctx.inject('h1', 'after', ctx.create('div', { class: 'tt-two', html: '<i>again</i>' }));", [{ type: 'js', code: 'true' }]);
  assert.equal(await p.locator('.tt-two i').count(), 1);
  assert.deepEqual(violations, [], 'no console messages once Liquid knows the page');
  await p.close();
});

await t('Liquid under /liquid on the app\'s own domain: the server comes from the script\'s folder; the app\'s API is observed, Liquid\'s own calls are not', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/same-origin`); await ready(p);
  assert.equal(await p.evaluate(() => window.Liquid.core.settings.server), `${APP}/liquid`);
  await p.evaluate(() => fetch('/api/orders?email=jane@example.test').then((r) => r.json()));
  await p.waitForFunction(() => window.Liquid.core.buildPageContext().endpoints.length > 0);
  const eps = await p.evaluate(() => window.Liquid.core.buildPageContext().endpoints);
  assert.ok(eps.every((e) => !e.path.includes('/v1/')), JSON.stringify(eps.map((e) => e.path)));
  const orders = eps.find((e) => e.path === '/api/orders');
  assert.ok(orders); assert.equal(orders.example, '/api/orders?email=…', 'query values are not kept');
  assert.equal(JSON.stringify(orders.sample).includes('jane@example.test'), false, 'personal details are not sampled');
  await p.close();
});

await t('privacy markers: ignored content is left out, masked text becomes dots (Liquid\'s own and session-replay classes)', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/same-origin`); await ready(p);
  const snap = await p.evaluate(() => window.Liquid.core.buildPageContext().snapshot);
  assert.ok(!snap.includes('secret ignored text')); assert.ok(snap.includes('private content left out'));
  assert.ok(!snap.includes('Jane Doe')); assert.ok(snap.includes('••••'));
  await p.close();
});

await t('editing an element a framework renders keeps its nodes (hidden), so the framework never loses them', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/same-origin`); await ready(p);
  await p.evaluate(() => { const el = document.getElementById('fw'); el['__reactFiber$test'] = {}; window.__bold = el.querySelector('b'); });
  await preview(p, 'fw', "ctx.patch(document.getElementById('fw'), { text: 'new text' });");
  assert.equal(await p.evaluate(() => window.__bold.isConnected), true, 'the framework\'s node is still in the page');
  assert.equal(await p.evaluate(() => document.getElementById('fw').innerText.trim()), 'new text');
  await p.evaluate(() => window.Liquid.core.runtime.discard('fw'));
  assert.equal(await p.evaluate(() => document.getElementById('fw').innerText.trim()), 'old bold');
  await p.close();
});

await t('an expired or revoked session is renewed by itself; requests carry on', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/same-origin`); await ready(p);
  const before = await sessionToken(p);
  await p.waitForTimeout(1100); // a new session token differs from the old one only once a second has passed
  const ok = await p.evaluate(async () => { window.Liquid.core.api.useToken('not-a-valid-session'); await window.Liquid.core.refresh(); return true; });
  assert.ok(ok);
  const after = await sessionToken(p);
  assert.notEqual(after, 'not-a-valid-session'); assert.ok(after && after !== before);
  await p.close();
});

await t('a multi-page app: navigations in a tab reuse one session instead of signing in on every page', async () => {
  const p = await ctx.newPage();
  let sessions = 0; p.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/v1/session')) sessions++; });
  await p.goto(`${APP}/same-origin`); await ready(p);
  for (let i = 0; i < 3; i++) { await p.reload(); await ready(p); }
  assert.equal(sessions, 1, `one sign-in for four page loads (saw ${sessions})`);
  // reused for ten minutes at most, so changes of role or tenant arrive soon
  await p.evaluate(() => { const k = Object.keys(sessionStorage).find((x) => x.startsWith('liquid:session:')); const v = JSON.parse(sessionStorage.getItem(k)); v.at -= 11 * 60000; sessionStorage.setItem(k, JSON.stringify(v)); });
  await p.reload(); await ready(p);
  assert.equal(sessions, 2, 'a session older than ten minutes is not reused');
  // another person in the same tab gets a session of their own
  await p.evaluate(() => window.Liquid.identify({ id: 'quinn', name: 'Quinn' }));
  await p.waitForFunction(() => window.Liquid.core.state.user && window.Liquid.core.state.user.id === 'quinn', null, { timeout: 10000 });
  assert.equal(sessions, 3);
  await p.close();
});

await t('a network that holds back event streams: Liquid notices and polls; a request still completes', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/blocked-streams`); await ready(p);
  const status = await p.evaluate(async () => {
    const run = await window.Liquid.core.startRun({ prompt: 'tint the heading' });
    return new Promise((resolve) => { const end = setTimeout(() => resolve(`timeout: ${run.status}`), 60000); run.on((type) => { if (type === 'done') { clearTimeout(end); resolve('done'); } }); });
  });
  assert.equal(status, 'done');
  await p.close();
});

await t('owner options: excluded routes hide Liquid; labels and the accent colour apply', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/options/public`); await ready(p);
  // (the widget is built when the browser is idle, which can come after a reused session is ready)
  await p.waitForFunction(() => document.querySelector('liquid-widget') && document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher]'));
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher]').getAttribute('aria-label')), 'Ändern');
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').style.getPropertyValue('--accent')), '#4f46e5');
  assert.equal(await p.evaluate(() => window.Liquid.core.excluded), false);
  await p.goto(`${APP}/options/private/billing`); await ready(p);
  await p.waitForFunction(() => window.Liquid.core.excluded === true);
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').style.display), 'none');
  await p.close();
});

await t('an adapter that passes server: undefined keeps the script tag\'s server (the React <LiquidProvider> case)', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/manual`);
  await p.evaluate(() => window.Liquid.init({ server: undefined, project: 'hard', user: { id: 'rex', name: 'Rex' } }));
  await ready(p);
  assert.equal(await p.evaluate(() => window.Liquid.core.settings.server), `${APP}/liquid`);
  await p.evaluate(() => window.Liquid.destroy());
  assert.equal(await p.evaluate(() => !!document.querySelector('liquid-widget')), false, 'destroy() removes everything');
  // and nothing brings it back: dialog, details and fullscreen events, the shortcut, the placement timer
  await p.evaluate(() => { for (const type of ['close', 'toggle', 'fullscreenchange']) document.dispatchEvent(new Event(type)); });
  await p.keyboard.press('Alt+L'); await p.waitForTimeout(1300);
  assert.equal(await p.evaluate(() => !!document.querySelector('liquid-widget')), false, 'it stays gone');
  await p.close();
});

await t('a page whose Trusted Types policy leaves Liquid out: an environment problem, reported as such, never a crash', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/tt-refused`); await ready(p);
  const tt = await p.evaluate(() => !!window.trustedTypes);
  const report = await preview(p, 'ttr', "ctx.patch(ctx.$('h1'), { html: '<b>Bold</b>' });");
  assert.equal(report.crashed, false, JSON.stringify(report));
  if (tt) {
    assert.equal(report.environment && report.environment[0].kind, 'trusted-types', JSON.stringify(report));
    assert.match(report.errors[0].message, /Trusted Types/, 'the preview says why (the agent can use text instead)');
  }
  await p.evaluate(() => window.Liquid.core.runtime.discard('ttr'));
  // the same change kept: it stays on (nothing to repair), and its health says what the page refused
  await p.evaluate(() => { const rt = window.Liquid.core.runtime; window.__health = []; const emit = rt.emit; rt.emit = (type, data) => { if (type === 'health') window.__health.push(data); return emit(type, data); }; setTimeout(() => rt.setChanges([{ id: 'ttk', title: 'ttk', enabled: true, status: 'active', version: { version: 1, routes: ['**'], css: '', js: "ctx.patch(ctx.$('h1'), { html: '<b>Bold</b>' });", anchors: [{ selector: 'h1' }], checks: [] } }]), 0); });
  await p.waitForFunction(() => window.__health.some((h) => h.id === 'ttk'), null, { timeout: 15000 });
  const h = await p.evaluate(() => window.__health.find((x) => x.id === 'ttk'));
  assert.equal(h.status, 'ok', JSON.stringify(h));
  if (tt) assert.equal(h.environment[0].kind, 'trusted-types', JSON.stringify(h));
  assert.notEqual(await p.evaluate(() => window.Liquid.core.runtime.list().find((c) => c.id === 'ttk').state), 'crashed');
  await p.close();
});

await t('a custom Trusted Types policy survives destroy() and init() (created once per page, never twice)', async () => {
  const p = await ctx.newPage();
  const errs = []; p.on('console', (m) => { if (m.type() === 'error' && /already exists|policy/i.test(m.text())) errs.push(m.text()); });
  await p.goto(`${APP}/tt-custom`); await ready(p);
  const r1 = await preview(p, 'c1', "ctx.inject('h1', 'after', ctx.create('div', { class: 'c1', html: '<b>one</b>' }));");
  assert.equal(r1.ok, true, JSON.stringify(r1));
  await p.evaluate(() => window.Liquid.destroy());
  await p.evaluate(() => window.Liquid.init({ project: 'hard', user: { id: 'pat', name: 'Pat' }, widget: false, trustedTypesPolicy: 'lq-custom' }));
  await ready(p);
  const r2 = await preview(p, 'c2', "ctx.inject('h1', 'after', ctx.create('div', { class: 'c2', html: '<b>two</b>' }));");
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(await p.locator('.c2 b').count(), 1);
  assert.deepEqual(errs, []);
  await p.close();
});

await t('a page that declares its strict CSP (data-csp="strict", data-trusted-types) gets no eval or Trusted Types probe (no violation reports for them)', async () => {
  const fresh = await browser.newContext();
  const p = await fresh.newPage();
  const violations = [];
  p.on('console', (m) => { if (m.type() === 'error') violations.push(m.text()); });
  await p.addInitScript(() => { window.__spv = []; document.addEventListener('securitypolicyviolation', (e) => window.__spv.push(`${e.violatedDirective} ${e.blockedURI}`)); });
  await p.goto(`${APP}/strict-declared`); await ready(p);
  const report = await preview(p, 'sd', "ctx.inject('h1', 'after', ctx.create('div', { class: 'sd', html: '<b>quiet</b>' }));");
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.ok(['blob', 'server'].includes(await p.evaluate(() => window.Liquid.core.execUsed.last)));
  assert.deepEqual(await p.evaluate(() => window.__spv.filter((v) => !/^script-src(-elem)? blob/.test(v))), [], 'no eval or Trusted Types probe');
  assert.deepEqual(violations.filter((v) => /evaluate|unsafe-eval|TrustedHTML|Trusted(Script|HTML)|sink type/i.test(v)), []);
  await fresh.close();
});

await browser.close();
await liquid.close();
app.close();
console.log(`hardening: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
