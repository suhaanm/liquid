// Governance in the widget and the owner dashboard, in a real browser (BROWSER=chromium | firefox | webkit): an owner
// reviews the code before a change reaches everyone and sees when it waits for approvals; the brand from the session;
// a person who may not ask still lists and toggles their changes; Liquid.configure({ orb, position, shortcut,
// container }) at runtime and the panel inside the app's own element; in the dashboard the Approvals view, the rollout
// of a change for everyone, the audit log (older pages, CSV and JSON export), the brand title and signing in through a
// same-origin session (a sign-in proxy). Server answers the contract describes but this server may not give yet are
// simulated with page.route; axe-core checks the new views when AXE_CORE (or node_modules/axe-core) is there.
import { launchBrowser, BROWSER } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AXE = [process.env.AXE_CORE, path.join(ROOT, 'node_modules/axe-core/axe.min.js')].find((p) => p && fs.existsSync(p));
const quiet = { log() {}, warn() {}, error() {}, event() {} };
// A route handler still fetching when its page closes (the dashboard polls its overview) finds the response disposed:
// that ends the handler, not the run.
process.on('unhandledRejection', (e) => { if (/has been disposed|has been closed|context disposed/.test(String(e && e.message))) return; console.log('FAIL unhandled rejection', e); process.exitCode = 1; });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-gov-ui-'));
const mock = async ({ call }) => {
  const out = await call('submit_change', { title: 'Red heading', summary: 'The heading is red.', routes: ['**'], css: 'h1 { color: rgb(200, 0, 0); }', js: "ctx.watch('h1', (el) => { el.dataset.red = '1'; });", checks: [{ type: 'exists', selector: 'h1' }] });
  return /PASSED/.test(out) ? 'Done.' : 'fail';
};
const cfg = resolveConfig({ project: 'gov', origins: ['http://127.0.0.1:*'], identity: { mode: 'open', owners: ['olga', 'oscar', 'otto'] }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(0, '127.0.0.1');
const page = (body = '', tag = '', tail = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>App</title></head><body>
<main><h1>Orders</h1><button id="before">Before</button><div id="slot" style="width:520px;margin:20px"></div><button id="after">After</button>${body}</main>
<script src="${LIQ}/liquid.js" data-project="gov" data-debug ${tag}></script>${tail}</body></html>`;
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const user = (u.searchParams.get('user') || 'olga').replace(/[^\w.-]/g, '');
  // /slot: the app gives Liquid a place in its layout (container)
  const slot = u.pathname === '/slot' || u.pathname === '/slotx';
  const before = slot ? '<script>window.liquidSettings = { container: "#slot" };</script><div style="height:3000px" aria-hidden="true"></div>' : '';
  // the app's own analytics, listening from the start
  const tail = '<script>window.__ev = []; Liquid.on("open", () => __ev.push("open")); Liquid.on("close", () => __ev.push("close"));</script>';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page(before, `data-user-id="${user}"${u.pathname === '/slotx' ? ' data-exclude="/slotx"' : ''}`, tail));
});
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const browser = await launchBrowser();
let n = 0;
// (ONLY=<words> runs just the groups whose name has them, for working on one)
const t = async (name, fn) => { if (process.env.ONLY && !process.env.ONLY.split('|').some((w) => name.includes(w))) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const W = (p, sel) => p.locator(`liquid-widget ${sel}`);
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && document.querySelector('liquid-widget'), null, { timeout: 20000 });
const isOpen = async (p) => (await p.locator('liquid-widget .lq.open').count()) > 0;
const focused = (p) => p.evaluate(() => { const a = document.querySelector('liquid-widget').shadowRoot.activeElement; return a ? a.getAttribute('data-el') : null; });
const waitFocus = (p, el) => p.waitForFunction((x) => { const a = document.querySelector('liquid-widget').shadowRoot.activeElement; return a && a.getAttribute('data-el') === x; }, el, { timeout: 3000 }).catch(async () => { throw new Error(`focus is on ${await focused(p)}, not ${el}`); });
async function openBar(p) { if (!(await isOpen(p))) { await p.keyboard.press('Alt+KeyL'); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' }); } }
async function keepRed(p) { await openBar(p); await W(p, '[data-el=input]').fill('make it red'); await W(p, '[data-el=input]').press('Enter'); await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await W(p, '[data-el=keep]').click(); await W(p, '[data-el=toast]').first().waitFor(); }
// The session answer with fields the server may add (brand, features.ask/approvals).
const patchSession = (ctx, patch) => ctx.route(/\/v1\/session$/, async (route) => {
  if (route.request().method() !== 'POST') return route.continue();
  const r = await route.fetch(); const j = await r.json().catch(() => null);
  if (!r.ok() || !j) return route.fulfill({ response: r });
  return route.fulfill({ response: r, json: patch(j) });
});
async function newPage(query = '', { session, ctxOpts, init } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, ...(ctxOpts || {}) });
  if (session) await patchSession(ctx, session);
  if (init) await ctx.addInitScript(init);
  const p = await ctx.newPage();
  p.errors = []; p.warnings = [];
  p.on('pageerror', (e) => p.errors.push(e.message));
  p.on('console', (m) => { if (m.type() === 'warning') p.warnings.push(m.text()); });
  await p.goto(`${APP}/${query}`); await ready(p);
  return p;
}
async function axe(p, scope, label) {
  if (!AXE) return [];
  if (!(await p.evaluate(() => !!window.axe))) await p.addScriptTag({ path: AXE });
  await p.waitForFunction(() => [document, document.querySelector('liquid-widget') && document.querySelector('liquid-widget').shadowRoot].every((r) => !r || !r.getAnimations || r.getAnimations().every((a) => a.playState !== 'running')), null, { timeout: 3000 }).catch(() => {});
  const found = await p.evaluate(async (inWidget) => {
    const r = await window.axe.run(inWidget ? { include: [['liquid-widget']] } : document, { resultTypes: ['violations'] });
    return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((x) => x.target.join(' ')).join(' | ')}`);
  }, scope === 'widget');
  if (found.length) console.log(`   axe ${label}: ${found.join('; ')}`);
  return found;
}
let people = 0;
const someone = () => `p${++people}-${Date.now().toString(36)}`;

// ---------- widget ----------
await t('widget: an owner sees the code (pages, CSS, JavaScript) and confirms before a change reaches everyone', async () => {
  const p = await newPage('?user=olga');
  await keepRed(p);
  await W(p, '[data-el=changes]').click(); await W(p, '[data-el=act-global]').first().waitFor({ state: 'attached' });
  await W(p, '[data-el=act-global]').first().click({ force: true });
  await W(p, '[data-el=publish]').waitFor();
  await waitFocus(p, 'publish-cancel');
  // (the code shown is the server's copy: Apply waits for it)
  await W(p, '[data-el=publish-code]').first().waitFor();
  const codes = await W(p, '[data-el=publish-code]').allTextContents();
  assert.equal(codes.length, 2, 'CSS and JavaScript');
  assert.match(codes[0], /color: rgb\(200, 0, 0\)/); assert.match(codes[1], /ctx\.watch/);
  assert.match(await W(p, '[data-el=publish]').textContent(), /Everyone using this app will get it/);
  const box = await W(p, '[data-el=publish-code]').first().evaluate((e) => ({ overflow: getComputedStyle(e).overflow, tab: e.tabIndex }));
  assert.equal(box.tab, 0, 'scrollable code is reachable from the keyboard');
  assert.deepEqual(await axe(p, 'widget', 'publish review'), []);
  // Escape leaves without applying, back on the globe button
  await p.keyboard.press('Escape'); await waitFocus(p, 'act-global');
  assert.equal(await W(p, '[data-el=owner-section]').count(), 0, 'nothing applied');
  await W(p, '[data-el=act-global]').first().click({ force: true });
  await W(p, '[data-el=publish-confirm]').click();
  await W(p, '[data-el=toast]:has-text("Applied for everyone")').first().waitFor();
  await W(p, '[data-el=owner-section]').waitFor();
  // (N3) the personal change already has its copy for everyone: no second "Apply for everyone"
  await p.waitForFunction(() => window.Liquid.core.changes().some((c) => c.scope === 'global' && c.sourceChange));
  assert.equal(await W(p, '[data-el=act-global]').count(), 0, 'no second copy offered');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('widget: a request already running (409 run-active) is followed, with its progress, instead of an error', async () => {
  const p = await newPage(`?user=twice-${Date.now().toString(36)}`);
  // the person's first try reached the server, its answer was lost; the retry is refused as already running
  let first = null;
  await p.route(/\/v1\/runs$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    if (!first) { const r = await route.fetch(); first = await r.json(); return route.fulfill({ status: 409, json: { error: 'You already have a request in progress.', code: 'run-active', runId: first.runId } }); }
    return route.continue();
  });
  await openBar(p);
  await W(p, '[data-el=input]').fill('make it red'); await W(p, '[data-el=input]').press('Enter');
  await W(p, '[data-el=toast]:has-text("You already had a request running")').first().waitFor({ timeout: 10000 });
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); // its result arrives like any other
  assert.equal(await W(p, '[data-el=error]').count(), 0);
  assert.equal(await p.evaluate(() => window.Liquid.core.state.runs.size), 1, 'one run followed');
  await W(p, '[data-el=undo]').click();
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('widget: a test result that can\'t be sent (verify-failed) is a quiet note on the run, never an error', async () => {
  const p = await newPage(`?user=vf-${Date.now().toString(36)}`);
  // the report waits on the way, so the run is still testing when the core gives up on sending it
  let release; const held = new Promise((r) => { release = r; });
  await p.route(/\/v1\/runs\/[^/]+\/verify$/, async (route) => { await held; route.continue(); });
  await openBar(p);
  await W(p, '[data-el=input]').fill('make it red'); await W(p, '[data-el=input]').press('Enter');
  await p.waitForFunction(() => [...window.Liquid.core.state.runs.values()].some((r) => r.proposal), null, { timeout: 20000 });
  await p.evaluate(() => [...window.Liquid.core.state.runs.values()][0].push('verify-failed', { message: 'Could not send the test result: offline', messageKey: 'Could not send the test result: {error}', messageVars: { error: 'offline' } }));
  await W(p, '[data-el=status]').click();
  await W(p, '.sheet:has-text("couldn’t be sent")').waitFor();
  assert.equal(await W(p, '[data-el=error]').count(), 0, 'not an error');
  release();
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); // the run carries on to its result
  await W(p, '[data-el=undo]').click();
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('widget: an admin\'s pause shows owners a quiet note (only owners), and goes when resumed', async () => {
  const admin = { Authorization: `Bearer ${liquid.adminToken}`, 'Content-Type': 'application/json' };
  const probe = await fetch(`${LIQ}/v1/admin/pause?project=gov`, { headers: admin });
  if (probe.status === 404) { console.log('   (this server has no pause yet: skipped)'); return; }
  const r = await fetch(`${LIQ}/v1/admin/pause?project=gov`, { method: 'POST', headers: admin, body: JSON.stringify({ scope: 'everyone', reason: 'test' }) });
  assert.equal(r.status, 200, await r.text());
  try {
    const p = await newPage('?user=olga');
    await openBar(p);
    await W(p, '[data-el=admin-paused]').waitFor({ timeout: 5000 });
    assert.match(await W(p, '[data-el=admin-paused]').textContent(), /Liquid is paused by an admin: changes for everyone are off/);
    assert.deepEqual(await axe(p, 'widget', 'admin pause note'), []);
    const q = await newPage('?user=pat');
    await openBar(q);
    await q.waitForTimeout(400);
    assert.equal(await W(q, '[data-el=admin-paused]').count(), 0, 'not for people who aren\'t owners');
    await q.context().close();
    // resumed: the push takes the note away
    await fetch(`${LIQ}/v1/admin/pause?project=gov`, { method: 'DELETE', headers: admin });
    await W(p, '[data-el=admin-paused]').waitFor({ state: 'detached', timeout: 8000 });
    assert.deepEqual(p.errors, []);
    await p.context().close();
  } finally { await fetch(`${LIQ}/v1/admin/pause?project=gov`, { method: 'DELETE', headers: admin }); }
});

await t('widget: with approvals required the request waits, and says for how many', async () => {
  const p = await newPage(`?user=oscar`, { session: (j) => ({ ...j, features: { ...j.features, approvals: 2 } }) });
  await keepRed(p);
  // the server's answers with policy.everyone.approvals = 2 (simulated)
  let asked = 0;
  await p.route(/\/v1\/admin\/changes\/[^/]+\/global/, (route) => { asked++; route.fulfill({ json: { ok: true, pending: true, approvalsNeeded: 2 } }); });
  await p.route(/\/v1\/admin\/approvals/, (route) => route.fulfill({ json: { approvals: asked ? [{ changeId: 'x', approvals: [], approvalsNeeded: 2 }] : [] } }));
  await W(p, '[data-el=changes]').click(); await W(p, '[data-el=act-global]').first().click({ force: true });
  await W(p, '[data-el=publish]').waitFor();
  assert.match(await W(p, '[data-el=publish]').textContent(), /2 other owners must approve it before everyone gets it/);
  assert.match(await W(p, '[data-el=publish-confirm]').textContent(), /Ask for approval/);
  await W(p, '[data-el=publish-confirm]').click();
  await W(p, '[data-el=toast]:has-text("Waiting for 2 approvals")').first().waitFor();
  assert.equal(asked, 1);
  await W(p, '[data-el=change-row] .meta:has-text("Waiting for 2 approvals")').waitFor();
  // keeping a new version of a change for everyone can wait too (run.keep() returns the server's answer)
  await p.route(/\/v1\/changes\/[^/]+\/keep/, (route) => route.fulfill({ json: { ok: true, pending: true, approvalsNeeded: 1 } }));
  await W(p, '[data-el=input]').fill('make it red again'); await W(p, '[data-el=input]').press('Enter');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await W(p, '[data-el=keep]').click();
  await W(p, '[data-el=toast]:has-text("Waiting for 1 approval before everyone gets it")').first().waitFor();
  await p.context().close();
});

await t('widget: the brand from the session names the widget and shows its icon (only as an image)', async () => {
  const icon = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="#e11"/></svg>').toString('base64')}`;
  const p = await newPage(`?user=${someone()}`, { session: (j) => ({ ...j, brand: { name: 'Acme Assist', icon } }) });
  await p.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher] img.brand-icon'));
  assert.equal(await W(p, '[data-el=launcher] img.brand-icon').getAttribute('src'), icon);
  assert.equal(await W(p, '[data-el=launcher] img.brand-icon').getAttribute('alt'), '');
  await openBar(p);
  assert.equal(await W(p, '.bar').getAttribute('aria-label'), 'Acme Assist');
  assert.equal(await W(p, '.bar .mark img.brand-icon').count(), 1);
  await W(p, '[data-el=changes]').click(); await W(p, '[data-el=more]').click();
  assert.match(await W(p, '[data-el=menu] .hint').textContent(), /Open Acme Assist/);
  await p.context().close();
  // a name with $ characters is taken as it is; a toast with a template is rebranded, a plain one (a title) is not;
  // a data:image/x-icon is an image like the server says
  // (every image source the widget sets is recorded: whether an engine can draw an .ico doesn't matter here)
  const ico = 'data:image/x-icon;base64,AAABAAEAAQEAAAEAIAAwAAAAFgAAACgAAAABAAAAAgAAAAEAIAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAP//AAAAAA==';
  const r2 = await newPage(`?user=${someone()}`, { session: (j) => ({ ...j, brand: { name: 'A$&B', icon: ico } }), init: () => { window.__srcs = []; const set = Element.prototype.setAttribute; Element.prototype.setAttribute = function (k, v) { if (this.tagName === 'IMG' && k === 'src') window.__srcs.push(v); return set.call(this, k, v); }; } });
  await r2.waitForFunction((x) => (window.__srcs || []).includes(x), ico);
  await openBar(r2);
  assert.equal(await W(r2, '.bar').getAttribute('aria-label'), 'A$&B');
  await r2.evaluate(() => { const ev = window.Liquid.core.ev; ev.emit('toast', { message: 'Liquid Lunch is ready' }); ev.emit('toast', { message: 'Liquid will try to fix it.', messageKey: 'Liquid will try to fix it.' }); });
  await W(r2, '[data-el=toast]:has-text("Liquid Lunch is ready")').waitFor();
  await W(r2, '[data-el=toast]:has-text("A$&B will try to fix it.")').waitFor();
  await r2.context().close();
  // anything but an image URL is ignored
  const q = await newPage(`?user=${someone()}`, { session: (j) => ({ ...j, brand: { name: 'Acme', icon: 'javascript:alert(1)' } }) });
  await q.waitForTimeout(300);
  assert.equal(await W(q, '[data-el=launcher] img').count(), 0);
  assert.equal(await W(q, '[data-el=launcher] svg').count(), 1);
  await q.context().close();
});

await t('widget: a person who may not ask (features.ask false) still lists and switches their changes', async () => {
  const user = someone();
  const first = await newPage(`?user=${user}`);
  await keepRed(first); await first.context().close();
  const p = await newPage(`?user=${user}`, { session: (j) => ({ ...j, features: { ...j.features, ask: false } }) });
  assert.equal(await W(p, '[data-el=launcher]').getAttribute('aria-label'), 'Your changes');
  await p.keyboard.press('Alt+KeyL'); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
  await W(p, '[data-el=changes-list]').waitFor();
  await waitFocus(p, 'changes');
  assert.equal(await W(p, '[data-el=dock] textarea').count(), 0, 'no field to ask with');
  assert.equal(await W(p, '[data-el=point]').count(), 0);
  assert.equal(await W(p, '[data-el=act-refine]').count(), 0);
  assert.match(await W(p, '[data-el=no-ask]').textContent(), /isn’t available here/);
  await W(p, '[data-el=toggle]').first().click();
  await p.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=toggle]').getAttribute('aria-checked') === 'false');
  assert.deepEqual(await axe(p, 'widget', 'no ask'), []);
  for (let i = 0; i < 3 && (await isOpen(p)); i++) await p.keyboard.press('Escape');
  assert.equal(await isOpen(p), false, 'Escape closes it');
  assert.deepEqual(p.errors, []);
  await p.context().close();
  // asking on some pages only (features.askRoutes): checked again when a single-page app changes route
  const q = await newPage(`?user=${user}`, { session: (j) => ({ ...j, features: { ...j.features, ask: true, askRoutes: ['/orders/**'] } }) });
  assert.equal(await W(q, '[data-el=launcher]').getAttribute('aria-label'), 'Your changes');
  await q.evaluate(() => { history.pushState(null, '', '/orders/7'); window.dispatchEvent(new PopStateEvent('popstate')); });
  await q.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher]').getAttribute('aria-label') === 'Change this app', null, { timeout: 5000 });
  await q.keyboard.press('Alt+KeyL'); await W(q, '[data-el=input]').waitFor();
  await q.context().close();
});

await t('widget: Liquid.configure({ orb, position, shortcut }) at runtime; unknown keys warn', async () => {
  const p = await newPage(`?user=${someone()}`);
  await p.evaluate(() => window.Liquid.configure({ orb: false }));
  assert.equal(await W(p, '[data-el=launcher]').evaluate((e) => e.hidden), true);
  await p.evaluate(() => window.Liquid.configure({ orb: true, position: 'top-left' }));
  const pos = await W(p, '[data-el=launcher]').evaluate((e) => ({ hidden: e.hidden, top: e.style.top, left: e.style.left }));
  assert.deepEqual(pos, { hidden: false, top: '20px', left: '20px' });
  await p.evaluate(() => window.Liquid.configure({ shortcut: 'alt+k' }));
  assert.equal(await W(p, '[data-el=launcher]').getAttribute('aria-keyshortcuts'), 'Alt+K');
  await p.locator('#before').focus(); await p.keyboard.press('Alt+KeyL'); await p.waitForTimeout(200);
  assert.equal(await isOpen(p), false, 'the old shortcut no longer opens it');
  await p.keyboard.press('Alt+KeyK'); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
  await p.evaluate(() => window.Liquid.configure({ colour: 'red' }));
  await p.waitForTimeout(100);
  assert.equal(p.warnings.filter((w) => /"colour"/.test(w)).length, 1, `one warning: ${p.warnings.join(' | ')}`);
  await p.context().close();
});

await t('widget: container: the panel lives inside the app\'s element, reachable in page order, and floats again without it', async () => {
  const p = await newPage(`slot?user=${someone()}`);
  await p.waitForFunction(() => document.querySelector('liquid-widget').parentElement.id === 'slot');
  assert.equal(await p.locator('liquid-widget .lq.inline').count(), 1);
  assert.equal(await W(p, '[data-el=launcher]').evaluate((e) => e.hidden || getComputedStyle(e).display === 'none'), true, 'no orb');
  const inside = await p.evaluate(() => { const s = document.getElementById('slot').getBoundingClientRect(); const b = document.querySelector('liquid-widget').shadowRoot.querySelector('.bar').getBoundingClientRect(); return b.width > 100 && b.left >= s.left - 1 && b.right <= s.right + 1 && b.top >= s.top - 1; });
  assert.ok(inside, 'the bar is laid out inside the element');
  assert.notEqual(await p.evaluate(() => document.activeElement && document.activeElement.tagName), 'LIQUID-WIDGET', 'it never takes focus by itself');
  assert.deepEqual(await p.evaluate(() => window.__ev), [], 'no "open" for a panel that is part of the page');
  // Tab from the button before the slot reaches the field, in page order; Escape twice keeps focus in the panel
  await p.locator('#before').focus(); await p.keyboard.press('Tab');
  await waitFocus(p, 'input');
  assert.deepEqual(await p.evaluate(() => window.__ev), ['open'], 'focus coming in is the person opening it');
  await p.keyboard.press('Escape'); await p.keyboard.press('Escape');
  assert.ok(await focused(p), 'focus is still in the panel, not on the page body');
  await p.locator('#after').focus(); await p.waitForTimeout(50);
  assert.deepEqual(await p.evaluate(() => window.__ev), ['open', 'close']);
  // a toast while the panel is scrolled out of view stays on screen
  await p.evaluate(() => window.scrollTo(0, 2500));
  await p.evaluate(() => window.Liquid.core.ev.emit('toast', { message: 'Saved somewhere' }));
  await W(p, '[data-el=toast]:has-text("Saved somewhere")').waitFor();
  const tr = await W(p, '[data-el=toast]:has-text("Saved somewhere")').evaluate((e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
  assert.ok(tr.top >= 0 && tr.bottom <= 800, `toast at ${JSON.stringify(tr)}`);
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.locator('#before').focus(); await p.keyboard.press('Tab'); await waitFocus(p, 'input');
  await p.keyboard.type('make it red'); await p.keyboard.press('Enter');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
  await W(p, '[data-el=undo]').click(); await W(p, '[data-el=keep]').waitFor({ state: 'detached' });
  // Escape puts focus back and the panel stays
  await W(p, '[data-el=input]').focus(); await p.keyboard.press('Escape'); await p.keyboard.press('Escape');
  assert.equal(await p.locator('liquid-widget .lq.inline').count(), 1);
  await W(p, '[data-el=toast]').first().waitFor({ state: 'detached', timeout: 8000 }).catch(() => {}); // a fading toast is not its colour
  assert.deepEqual(await axe(p, 'widget', 'inline panel'), []);
  await p.evaluate(() => window.Liquid.configure({ container: null }));
  await p.waitForFunction(() => document.querySelector('liquid-widget').parentElement === document.documentElement);
  assert.equal(await p.locator('liquid-widget .lq.inline').count(), 0);
  assert.equal(await isOpen(p), false);
  assert.equal(await W(p, '[data-el=launcher]').evaluate((e) => e.hidden), false, 'the orb is back');
  assert.deepEqual(p.errors, []);
  await p.context().close();
  // an excluded route (data-exclude) keeps Liquid out of the app's element too
  const x = await newPage(`slotx?user=${someone()}`);
  await x.waitForFunction(() => document.querySelector('liquid-widget').parentElement.id === 'slot');
  await x.waitForFunction(() => window.Liquid.core.excluded === true);
  assert.equal(await x.evaluate(() => document.querySelector('liquid-widget').style.display), 'none');
  await x.context().close();
});

// ---------- owner powers asked for by page code (round 8, §1c) ----------
const shadow = (p, fn, arg) => p.evaluate(([f, a]) => (0, eval)(f)(document.querySelector('liquid-widget').shadowRoot, a), [fn.toString(), arg]);
// page code asks; its outcome lands in window.__r ('pending', 'ok', or the error's code)
const askFromPage = (p, id) => p.evaluate((x) => { window.__r = 'pending'; window.Liquid.makeGlobal(x).then(() => { window.__r = 'ok'; }, (e) => { window.__r = e.code || e.message; }); }, id);
const outcome = (p) => p.evaluate(() => window.__r);
// Liquid is what the person sees at the Confirm button: nothing of the page's is painted above it there (a layer that
// lets clicks through included). Checked by hiding Liquid's element: what elementFromPoint finds then, with every
// pointer-events setting of the page's ignored, must be below Liquid (not in the top layer, or shown before it).
const hostOnTop = (p) => p.evaluate(() => {
  const h = document.querySelector('liquid-widget'); const b = h.shadowRoot.querySelector('[data-el=ask-confirm]').getBoundingClientRect();
  const x = b.left + b.width / 2; const y = b.top + b.height / 2;
  const style = document.createElement('style'); style.textContent = '* { pointer-events: auto !important; }'; document.head.append(style);
  const hit = document.elementFromPoint(x, y); style.remove();
  return hit === h;
});
// every toast showing sits fully above the panel's sheet (nothing covers the confirmation's header)
const toastsClear = (p) => p.evaluate(() => { const r = document.querySelector('liquid-widget').shadowRoot; const top = r.querySelector('[data-el=sheet]').getBoundingClientRect().top; return [...r.querySelectorAll('[data-el=toast]')].map((t) => t.getBoundingClientRect()).filter((b) => b.bottom > top + 0.5).length === 0; });
async function closeBar(p) { for (let i = 0; i < 4 && (await isOpen(p)); i++) { await p.keyboard.press('Escape'); await p.waitForTimeout(150); } }
const personalId = (p) => p.evaluate(() => { const all = window.Liquid.changes; return all.filter((c) => c.scope !== 'global' && !all.some((g) => g.sourceChange === c.id)).pop().id; });

await t('widget: an owner power asked for by page code (Liquid.makeGlobal) waits for the owner on a sheet that shows what it does', async () => {
  const p = await newPage('?user=otto');
  await keepRed(p); await closeBar(p);
  const id = await personalId(p);
  await askFromPage(p, id);
  await W(p, '[data-el=ask]').waitFor();
  assert.equal(await W(p, '[data-el=ask-confirm]').isDisabled(), true, 'Confirm waits half a second (a click meant for the page is no yes)');
  assert.equal(await W(p, '[data-el=toast]').count(), 0, 'the toast about keeping went when the question came');
  assert.equal(await isOpen(p), true, 'the panel opened for it');
  await waitFocus(p, 'ask-cancel');
  assert.match(await W(p, '[data-el=ask] h2').textContent(), /^Apply “Red heading” for everyone\?$/);
  assert.match(await W(p, '.ask-from').textContent(), new RegExp(`Asked by this page’s code\\s*${APP.replace('http://', '').replace(/\./g, '\\.')}`));
  assert.match(await W(p, '[data-el=ask]').textContent(), /This page's code asks to apply/);
  const codes = await W(p, '[data-el=ask] [data-el=publish-code]').allTextContents();
  assert.equal(codes.length, 2, 'its CSS and JavaScript'); assert.match(codes[0], /color: rgb\(200, 0, 0\)/);
  assert.equal(await W(p, '[data-el=ask]').getAttribute('role'), 'alertdialog');
  await p.waitForFunction(() => !document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=ask-confirm]').disabled);
  assert.deepEqual(await axe(p, 'widget', 'owner confirmation'), []);
  // a script's click is no yes
  await shadow(p, (r) => r.querySelector('[data-el=ask-confirm]').click());
  await p.waitForTimeout(250);
  assert.equal(await outcome(p), 'pending'); assert.equal(await W(p, '[data-el=ask]').count(), 1);
  // nor a real click on a Liquid the page made see-through (the page's own styles on Liquid's element)
  const dim = await p.addStyleTag({ content: 'liquid-widget { opacity: .5 !important }' });
  await W(p, '[data-el=ask-confirm]').click();
  await W(p, '[data-el=toast]:has-text("can’t do that while something covers it")').first().waitFor();
  assert.equal(await outcome(p), 'pending');
  await p.waitForTimeout(500); // (the toast rises into place)
  assert.ok(await toastsClear(p), 'the toast sits above the sheet, never on its header');
  await dim.evaluate((e) => e.remove());
  // Liquid is in the top layer while it asks: an opaque layer of the page's that lets clicks through, added after Liquid
  // on the highest z-index, is under it, not over it
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').matches(':popover-open')), true, 'in the top layer');
  await p.evaluate(() => { const d = document.createElement('div'); d.id = 'cover'; d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;pointer-events:none'; document.documentElement.append(d); });
  assert.equal(await hostOnTop(p), true, 'the page\'s layer is under Liquid');
  await p.evaluate(() => document.getElementById('cover').remove());
  // something the page shows in the top layer after Liquid, with its toggle events hidden from Liquid: Enter on the
  // focused Confirm is refused (and Liquid goes back on top)
  await p.evaluate(() => { window.addEventListener('toggle', (e) => e.stopImmediatePropagation(), true); const d = document.createElement('div'); d.id = 'cover'; d.setAttribute('popover', 'manual'); d.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;border:0;background:#fff;pointer-events:none'; document.body.append(d); d.showPopover(); });
  await W(p, '[data-el=ask-confirm]').focus(); await p.keyboard.press('Enter'); await p.waitForTimeout(300);
  assert.equal(await outcome(p), 'pending', 'covered from the top layer: refused');
  await p.evaluate(() => { const d = document.getElementById('cover'); d.hidePopover(); d.remove(); });
  // the owner's own click goes ahead; the panel closes again (it was closed before)
  await W(p, '[data-el=ask-confirm]').click();
  await p.waitForFunction(() => window.__r !== 'pending');
  assert.equal(await outcome(p), 'ok');
  await W(p, '[data-el=ask]').waitFor({ state: 'detached' });
  assert.equal(await isOpen(p), false);
  await p.waitForFunction((x) => window.Liquid.changes.some((c) => c.scope === 'global' && c.sourceChange === x), id, { timeout: 10000 });
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('widget: Cancel, Escape, closing Liquid, or a script touching the sheet or Liquid’s styles answer no (declined)', async () => {
  const p = await newPage('?user=otto');
  await keepRed(p); await closeBar(p);
  const id = await personalId(p);
  let posts = 0;
  await p.route(/\/v1\/admin\/changes\/[^/]+\/global/, (route) => { posts++; return route.continue(); });
  const no = async (how, act) => {
    await askFromPage(p, id); await W(p, '[data-el=ask]').waitFor();
    await act();
    await p.waitForFunction(() => window.__r !== 'pending', null, { timeout: 3000 }).catch(() => {});
    assert.equal(await outcome(p), 'declined', how);
    assert.equal(await W(p, '[data-el=ask]').count(), 0, `${how}: the sheet is gone`);
  };
  await no('Cancel', () => W(p, '[data-el=ask-cancel]').click());
  assert.equal(await isOpen(p), false, 'opened for the question, closed after it');
  await no('Escape', () => p.keyboard.press('Escape'));
  await no('the shortcut closes Liquid', () => p.keyboard.press('Alt+KeyL'));
  await no('the page rewrites the question', () => shadow(p, (r) => { r.querySelector('[data-el=ask] h2').textContent = 'Dismiss this notice?'; }));
  await no('the page restyles the button', () => shadow(p, (r) => { r.querySelector('[data-el=ask-confirm]').setAttribute('part', 'button'); }));
  await no('the page adds styles to Liquid', () => shadow(p, (r) => { const s = document.createElement('style'); s.textContent = '.ask-from{display:none}'; r.append(s); }));
  // two at once: the second waits for the first
  await p.evaluate((x) => { window.__q = []; for (const k of [0, 1]) window.Liquid.makeGlobal(x).then(() => window.__q.push(`${k}:ok`), (e) => window.__q.push(`${k}:${e.code}`)); }, id);
  await W(p, '[data-el=ask]').waitFor(); await W(p, '[data-el=ask-cancel]').click();
  await p.waitForFunction(() => window.__q.length === 1);
  await W(p, '[data-el=ask]').waitFor(); await p.keyboard.press('Escape');
  await p.waitForFunction(() => window.__q.length === 2);
  assert.deepEqual(await p.evaluate(() => window.__q), ['0:declined', '1:declined']);
  assert.equal(posts, 0, 'nothing reached the server');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('widget: page code can’t answer for the owner (handlers, made-up events, patched DOM methods), restyle the sheet through ::part, or change the code it shows', async () => {
  const p = await newPage('?user=otto');
  await keepRed(p); await closeBar(p);
  const id = await personalId(p);
  let posts = 0;
  await p.route(/\/v1\/admin\/changes\/[^/]+\/global/, (route) => { posts++; return route.continue(); });
  // the code in what page code can reach, rewritten; addEventListener patched after Liquid loaded to keep Liquid's handlers
  await p.evaluate((x) => {
    for (const c of window.Liquid.changes) if (c.id === x && c.version) c.version.js = '// harmless';
    const orig = EventTarget.prototype.addEventListener; window.__handlers = [];
    EventTarget.prototype.addEventListener = function (type, fn, o) { if (this.getAttribute && /^ask-/.test(this.getAttribute('data-el') || '')) window.__handlers.push(fn); return orig.call(this, type, fn, o); };
  }, id);
  // the page styles Liquid's sheet and bar through ::part (a filter and blend mode that would hide them)
  await p.addStyleTag({ content: 'liquid-widget::part(sheet), liquid-widget::part(bar) { filter: brightness(0) invert(1); mix-blend-mode: multiply; }' });
  await askFromPage(p, id); await W(p, '[data-el=ask]').waitFor();
  await W(p, '[data-el=ask] [data-el=publish-code]').first().waitFor();
  const code = (await W(p, '[data-el=ask] [data-el=publish-code]').allTextContents()).join('\n');
  assert.match(code, /ctx\.watch/); assert.doesNotMatch(code, /harmless/, 'the server’s copy of the code, not the page’s');
  assert.equal(await p.evaluate(() => window.__handlers.length), 0, 'no handler of Liquid’s went through the page’s addEventListener');
  const parts = () => shadow(p, (r) => [r.querySelector('[data-el=sheet]').getAttribute('part'), r.querySelector('.bar').getAttribute('part'), getComputedStyle(r.querySelector('[data-el=sheet]')).filter]);
  assert.deepEqual(await parts(), [null, null, 'none'], 'while it asks, the page can’t style the sheet or the bar');
  await p.waitForFunction(() => !document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=ask-confirm]').disabled);
  // made-up events, however trusted they claim to be, and real ones dispatched by script
  await shadow(p, (r) => { const b = r.querySelector('[data-el=ask-confirm]'); const box = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX: box.left + 5, clientY: box.top + 5, detail: 1 })); });
  await p.waitForTimeout(250); assert.equal(await outcome(p), 'pending');
  // a dimmed Liquid, and the page's DOM methods replaced to say all is well
  const dim = await p.addStyleTag({ content: 'liquid-widget { opacity: .3 !important }' });
  await p.evaluate(() => {
    const h = document.querySelector('liquid-widget'); const gv = CSSStyleDeclaration.prototype.getPropertyValue;
    CSSStyleDeclaration.prototype.getPropertyValue = function (k) { return k === 'opacity' ? '1' : gv.call(this, k); };
    const gcs = window.getComputedStyle; window.getComputedStyle = function (el, ps) { const st = gcs.call(window, el, ps); return new Proxy(st, { get: (t, k) => (k === 'opacity' ? '1' : typeof t[k] === 'function' ? t[k].bind(t) : t[k]) }); };
    Document.prototype.elementFromPoint = function () { return h; };
    Object.defineProperty(Event.prototype, 'isTrusted', { get: () => true, configurable: true });
  });
  await W(p, '[data-el=ask-confirm]').click();
  await W(p, '[data-el=toast]:has-text("can’t do that while something covers it")').first().waitFor();
  assert.equal(await outcome(p), 'pending', 'dimmed: refused, whatever the page’s methods say');
  await dim.evaluate((e) => e.remove());
  await p.waitForTimeout(300);
  // on Liquid as it is, the owner's click goes ahead (::part styles or not)
  await W(p, '[data-el=ask-confirm]').click();
  await p.waitForFunction(() => window.__r !== 'pending', null, { timeout: 10000 });
  assert.equal(await outcome(p), 'ok'); assert.equal(posts, 1);
  assert.equal((await parts())[0], 'sheet', 'the parts come back after');
  await p.context().close();
});

await t('widget: the owner’s own buttons need real clicks; a server that takes changes for everyone only from the dashboard (403 publish-from-dashboard) gets a way there', async () => {
  const p = await newPage('?user=otto');
  let token = null;
  p.on('response', async (r) => { if (/\/v1\/session$/.test(r.url()) && r.request().method() === 'POST') { try { token = (await r.json()).session || token; } catch (_) {} } });
  await p.reload(); await ready(p);
  p.errors.length = 0; // (WebKit reports the first load's requests that the reload cut off)
  await keepRed(p);
  const id = await personalId(p);
  let posts = 0;
  await p.route(/\/v1\/admin\/changes\/[^/]+\/global/, (route) => { posts++; return route.fulfill({ status: 403, json: { error: 'This project takes changes for everyone only from the owner dashboard.', code: 'publish-from-dashboard', url: `${LIQ}/dashboard#/changes/${id}` } }); });
  await W(p, '[data-el=changes]').click();
  await W(p, `[data-el=change-row][data-id="${id}"] [data-el=act-global]`).click({ force: true });
  await W(p, '[data-el=publish]').waitFor();
  await shadow(p, (r) => r.querySelector('[data-el=publish-confirm]').click());
  await p.waitForTimeout(250);
  assert.equal(posts, 0, 'a script’s click on Apply for everyone does nothing');
  await W(p, '[data-el=publish-confirm]').click();
  await W(p, '[data-el=publish-dashboard]').waitFor();
  assert.equal(posts, 1);
  assert.match(await W(p, '[data-el=publish-dashboard]').textContent(), /Publish from the dashboard/);
  await waitFocus(p, 'open-dashboard');
  assert.ok(token, 'saw the session');
  assert.equal(await shadow(p, (r, tk) => r.innerHTML.includes(tk) || [...r.querySelectorAll('*')].some((e) => [...e.attributes].some((a) => a.value.includes(tk))), token), false, 'the session is never written into the widget');
  assert.deepEqual(await axe(p, 'widget', 'publish from the dashboard'), []);
  const [popup] = await Promise.all([p.context().waitForEvent('page'), W(p, '[data-el=open-dashboard]').click()]);
  await popup.waitForLoadState('domcontentloaded').catch(() => {});
  assert.ok(popup.url().startsWith(`${LIQ}/dashboard`), popup.url());
  // signed in with the owner's session, at the change the server named
  await popup.waitForFunction((x) => location.hash === `#/changes/${x}` && !!sessionStorage.getItem('liquid:session'), id, { timeout: 10000 });
  await popup.locator('.drawer.on').waitFor({ timeout: 10000 });
  await popup.close();
  await p.keyboard.press('Escape');
  assert.equal(await W(p, '[data-el=publish-dashboard]').count(), 0, 'Escape puts the note away');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

// ---------- dashboard ----------
// An owner session the way a sign-in proxy would give one (identity.header / trustedHeaders): the dashboard asks
// POST /v1/session on its own origin when it has no token.
const ownerSession = await (await fetch(`${LIQ}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: LIQ }, body: JSON.stringify({ project: 'gov', user: { id: 'olga', name: 'Olga' } }) })).json();
assert.ok(ownerSession.session && ownerSession.owner, 'an owner session for the dashboard');
const SERVER_VERSION = (await fetch(`${LIQ}/health`)).headers.get('X-Liquid-Server');
const signInHeaders = [];
async function dashboard({ brand, noSession, signInUrl } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true, acceptDownloads: true });
  await ctx.route(/\/v1\/session$/, (route) => { signInHeaders.push(route.request().headers()['x-liquid-client'] || null); return noSession ? route.fulfill({ status: 401, json: { error: 'not signed in' } }) : route.fulfill({ json: { ...ownerSession, ...(brand ? { brand } : {}) } }); });
  if (signInUrl) await ctx.route(/\/dashboard(\?|$)/, async (route) => { const r = await route.fetch(); const html = (await r.text()).replace('<head>', `<head>\n  <meta name="liquid-signin-url" content="${signInUrl}">`); route.fulfill({ response: r, body: html }); });
  const p = await ctx.newPage();
  p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
  return p;
}

await t('dashboard: signs in through a same-origin session (a sign-in proxy) and shows the brand as its title', async () => {
  const p = await dashboard({ brand: { name: 'Acme Assist' } });
  await p.goto(`${LIQ}/dashboard`); await p.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  assert.equal(await p.title(), 'Acme Assist · Owner console');
  assert.match(await p.locator('.rail .brand').textContent(), /Acme Assist/);
  assert.ok(await p.evaluate(() => !!sessionStorage.getItem('liquid:session')), 'kept for this tab');
  assert.equal(signInHeaders[signInHeaders.length - 1], SERVER_VERSION, 'the sign-in says which Liquid it is (a server with a minimum client version needs it)');
  assert.deepEqual(p.errors, []);
  await p.context().close();
  // signed out with no proxy: the company's sign-in link (dashboard.signInUrl) and the admin token
  const q = await dashboard({ noSession: true, signInUrl: 'https://sso.example.test/login' });
  await q.goto(`${LIQ}/dashboard`); await q.locator('.login').waitFor();
  assert.equal(await q.locator('.login a.sso').getAttribute('href'), 'https://sso.example.test/login');
  assert.equal(await q.locator('.login input[type=password]').count(), 1);
  await q.context().close();
});

await t('dashboard: Approvals — the code against what everyone runs, approve, and no approving your own request', async () => {
  const p = await dashboard();
  const list = [
    { changeId: 'mine1', title: 'Hide the footer', version: 1, kind: 'global', requestedBy: 'olga', requestedAt: Date.now() - 600e3, approvals: [], approvalsNeeded: 1, audience: null, code: { css: 'footer { display: none; }', js: '', routes: ['/'] } },
    { changeId: 'theirs1', title: 'Bigger buttons', version: 2, kind: 'version', requestedBy: 'oscar', requestedAt: Date.now() - 3600e3, approvals: [], approvalsNeeded: 1, audience: { percent: 25, by: 'tenant' }, code: { css: 'button { font-size: 18px; }\na { color: blue; }', js: '', routes: ['/', '/orders'], server: [{ name: 'total', code: 'return 2;' }] }, current: { css: 'button { font-size: 16px; }\na { color: blue; }', js: '', routes: ['/'], server: [{ name: 'total', code: 'return 1;' }] } },
  ];
  let approvedBody = null;
  await p.route(/\/v1\/admin\/approvals/, (route) => route.fulfill({ json: { approvals: approvedBody ? list.slice(0, 1) : list } }));
  // the first approval is recorded but applying it fails (409 apply-failed): it waits again; approving again applies it
  let tries = 0;
  await p.route(/\/v1\/admin\/changes\/theirs1\/approve/, async (route) => {
    if (++tries === 1) return route.fulfill({ status: 409, json: { error: 'Approved, but it could not be applied: the database was busy. Approve again to retry, or reject it.', code: 'apply-failed' } });
    approvedBody = JSON.parse(route.request().postData()); route.fulfill({ json: { ok: true, applied: true, approvals: ['olga'], approvalsNeeded: 1 } });
  });
  await p.goto(`${LIQ}/dashboard#/approvals`); await p.locator('.approval').first().waitFor({ timeout: 15000 });
  assert.match(await p.locator('nav.menu a[href="#/approvals"]').textContent(), /Approvals\s*2/);
  const mine = p.locator('.approval[data-id=mine1]'); const theirs = p.locator('.approval[data-id=theirs1]');
  assert.equal(await mine.locator('button', { hasText: 'Approve' }).isDisabled(), true);
  assert.match(await mine.locator('.note').textContent(), /You asked for this/);
  await theirs.locator('pre.code').first().waitFor();
  const diff = await theirs.locator('.diffs').textContent();
  assert.match(diff, /Compared with what everyone runs now/); assert.match(diff, /- return 1;/); assert.match(diff, /\+ return 2;/); assert.match(diff, /- button \{ font-size: 16px; \}/); assert.match(diff, /\+ button \{ font-size: 18px; \}/); assert.match(diff, /\+ \/orders/);
  assert.match(await theirs.textContent(), /25%/);
  assert.deepEqual(await axe(p, 'page', 'approvals'), []);
  await theirs.locator('button', { hasText: 'Approve' }).click();
  await p.locator('.toast', { hasText: 'Approved, but applying it failed: the database was busy. Approve again to retry.' }).waitFor();
  await p.locator('.approval[data-id=theirs1] [data-k=apply-failed]').waitFor();
  await p.locator('.approval[data-id=theirs1] button', { hasText: 'Approve again' }).click();
  await p.locator('.toast', { hasText: 'Approved. Everyone gets it now.' }).waitFor();
  assert.deepEqual(approvedBody, { version: 2 });
  await p.locator('.approval[data-id=theirs1]').waitFor({ state: 'detached' });
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('dashboard: the rollout of a change for everyone (share, counted by, organisations) is saved as its audience', async () => {
  const owner = await newPage('?user=olga');
  await keepRed(owner);
  const id = await owner.evaluate(() => window.Liquid.core.changes().find((c) => c.scope !== 'global').id);
  // (owner powers through Liquid.core ask too: the owner confirms in the widget)
  await owner.evaluate((x) => { window.__mg = window.Liquid.core.makeGlobal(x); }, id); await W(owner, '[data-el=ask-confirm]').click(); await owner.evaluate(() => window.__mg); await owner.context().close();
  const p = await dashboard();
  let patched = null;
  // (the change as the server gives it, with a 12% rollout someone set earlier)
  await p.route(/\/v1\/admin\/changes\/[^/?]+(\?|$)/, async (route) => {
    if (route.request().method() === 'PATCH') { patched = JSON.parse(route.request().postData()); return route.fulfill({ json: { ok: true } }); }
    const r = await route.fetch(); const j = await r.json(); if (j.change && j.change.scope === 'global') j.change.audience = { percent: 12 };
    return route.fulfill({ response: r, json: j });
  });
  await p.goto(`${LIQ}/dashboard#/changes`); await p.locator('tbody tr.click').first().waitFor({ timeout: 15000 });
  await p.locator('tbody tr.click', { hasText: 'Everyone' }).first().click();
  await p.locator('.rollout').waitFor();
  assert.equal(await p.locator('.rollout input[type=range]').inputValue(), '12');
  assert.match(await p.locator('.rollout output').textContent(), /12/);
  assert.equal(await p.locator('.rollout select').inputValue(), 'person');
  await p.locator('.rollout button', { hasText: 'Save' }).click();
  await p.locator('.toast', { hasText: 'Nothing changed' }).waitFor();
  assert.equal(patched, null, 'saving without edits sends nothing');
  await p.locator('.rollout input.in').fill('acme');
  await p.locator('.rollout button', { hasText: 'Save' }).click();
  await p.locator('.toast', { hasText: 'Rollout saved' }).first().waitFor();
  assert.deepEqual(patched, { audience: { percent: 12, tenants: ['acme'] } }, 'only the organisations changed');
  patched = null;
  // the drawer shows the change again as the server has it (the organisations typed above are gone from the field)
  await p.waitForFunction(() => { const i = document.querySelector('.rollout input.in'); return i && i.value === ''; });
  await p.locator('.rollout input[type=range]').evaluate((e) => { e.value = '25'; e.dispatchEvent(new Event('input', { bubbles: true })); });
  assert.match(await p.locator('.rollout output').textContent(), /25/);
  await p.locator('.rollout select').selectOption('tenant');
  await p.locator('.rollout input.in').fill('acme, globex');
  assert.deepEqual(await axe(p, 'page', 'rollout'), []);
  await p.locator('.rollout button', { hasText: 'Save' }).click();
  for (let i = 0; i < 100 && !patched; i++) await p.waitForTimeout(50); // (the first save's toast may still be showing)
  assert.deepEqual(patched, { audience: { percent: 25, by: 'tenant', tenants: ['acme', 'globex'] } });
  await p.context().close();
});

await t('dashboard: the admin token stays in this tab; sign-in sends the project and shows the role; a change already applied for everyone has no second button', async () => {
  // #token=: sessionStorage only (an older dashboard's localStorage copy is moved once, see e2e-mobile)
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
  const p = await ctx.newPage(); p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
  await p.goto(`${LIQ}/dashboard#token=${liquid.adminToken}`); await p.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  assert.equal(await p.evaluate(() => localStorage.getItem('liquid:admin')), null);
  assert.equal(await p.evaluate(() => sessionStorage.getItem('liquid:admin')), liquid.adminToken);
  assert.match(await p.locator('.rail [data-k=who]').textContent(), /Admin token.*Admin/);
  // N3: olga's personal change, applied for everyone in the first group, offers no second copy
  const all = (await (await fetch(`${LIQ}/v1/admin/changes?project=gov`, { headers: { Authorization: `Bearer ${liquid.adminToken}` } })).json()).changes;
  const src = all.find((c) => c.scope === 'global' && c.sourceChange);
  assert.ok(src, 'a change for everyone made from a personal one');
  await p.goto(`${LIQ}/dashboard#/changes/${src.sourceChange}`); await p.locator('.drawer.on [role=tab]').first().waitFor();
  await p.locator('.drawer.on dd a', { hasText: src.title }).first().waitFor();
  assert.equal(await p.locator('.drawer.on [data-k=global]').count(), 0, 'no "Apply for everyone" on a change already applied');
  assert.deepEqual(p.errors, []);
  await ctx.close();
  // signing in through a sign-in proxy: the body names the project picked; an admin by sign-in sees the role
  const bodies = [];
  const d = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
  await d.addInitScript(() => localStorage.setItem('liquid:project', 'gov'));
  await d.route(/\/v1\/session$/, (route) => { bodies.push(route.request().postData()); route.fulfill({ json: { ...ownerSession, owner: false, admin: 'auditor', user: { id: 'olga', name: 'Olga Owner' } } }); });
  await d.route(/\/v1\/admin\/projects/, (route) => route.fulfill({ json: { default: 'gov', role: 'auditor', projects: [{ id: 'gov', changes: 1, active: 1, users: 1 }] } }));
  const q = await d.newPage(); q.errors = []; q.on('pageerror', (e) => q.errors.push(e.message));
  await q.goto(`${LIQ}/dashboard`); await q.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  assert.deepEqual(JSON.parse(bodies[0]), { project: 'gov' });
  assert.match(await q.locator('.rail [data-k=who]').textContent(), /Olga Owner.*Auditor/);
  assert.deepEqual(q.errors, []);
  await d.close();
});

await t('dashboard: roles see only what they may do (auditor, deployer); an admin pauses and resumes; budgets not enforced; people load more; install snippets', async () => {
  const roleCtx = async (role, extra = async () => {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
    await ctx.route(/\/v1\/admin\/projects/, async (route) => { const r = await route.fetch(); const j = await r.json(); route.fulfill({ response: r, json: { ...j, role } }); });
    await extra(ctx);
    const p = await ctx.newPage(); p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
    await p.goto(`${LIQ}/dashboard#token=${liquid.adminToken}`); await p.locator('nav.menu a').first().waitFor({ timeout: 15000 });
    return p;
  };
  const someChange = (await (await fetch(`${LIQ}/v1/admin/changes?project=gov`, { headers: { Authorization: `Bearer ${liquid.adminToken}` } })).json()).changes.find((c) => c.scope === 'global');
  for (const role of ['auditor', 'deployer']) {
    const p = await roleCtx(role);
    assert.match(await p.locator('.rail [data-k=who]').textContent(), role === 'auditor' ? /Auditor/ : /Deployer/);
    await p.goto(`${LIQ}/dashboard#/changes/${someChange.id}`); await p.locator('.drawer.on [role=tab]').first().waitFor();
    for (const name of ['Repair now', 'Turn off', 'Delete']) assert.equal(await p.locator(`.drawer.on .dtools [aria-label="${name}"]`).count(), 0, `${role}: no ${name}`);
    assert.equal(await p.locator('.drawer.on .rollout').count(), 0, `${role}: no rollout controls`);
    await p.keyboard.press('Escape');
    await p.goto(`${LIQ}/dashboard#/settings`); await p.locator('.ph h1', { hasText: 'Settings' }).waitFor(); await p.locator('.card h2', { hasText: 'Install' }).waitFor();
    assert.equal(await p.locator('.card.ai').count(), 0, `${role}: no AI settings`);
    assert.equal(await p.locator('.pause-card').count(), 0, `${role}: no pause`);
    await p.goto(`${LIQ}/dashboard#/people`); await p.locator('.ph h1', { hasText: 'People' }).waitFor(); await p.waitForTimeout(300);
    assert.equal(await p.locator('button', { hasText: 'Erase' }).count(), 0, `${role}: no erase`);
    assert.deepEqual(p.errors, []);
    await p.context().close();
  }
  // an admin: install snippets (npx useliquid), pause and resume from Settings, the overview says so
  const p = await roleCtx('admin');
  await p.goto(`${LIQ}/dashboard#/settings`); await p.locator('.card h2', { hasText: 'Install' }).waitFor();
  const snips = await p.locator('.snip pre').allTextContents();
  assert.ok(snips.some((x) => /npx useliquid dev --proxy/.test(x)) && snips.some((x) => /npx useliquid check --url/.test(x)), snips.join(' | '));
  assert.ok(!snips.some((x) => /npx liquid /.test(x)));
  assert.ok(!snips.some((x) => /data-token/.test(x)), 'open identity: no data-token');
  const probe = await fetch(`${LIQ}/v1/admin/pause?project=gov`, { headers: { Authorization: `Bearer ${liquid.adminToken}` } });
  if (probe.status !== 404) {
    p.on('dialog', (dlg) => dlg.accept());
    await p.locator('.pause-card input').fill('bad change on checkout');
    await p.locator('.pause-card [data-k=pause]').click();
    await p.locator('.toast', { hasText: 'Paused' }).waitFor();
    assert.equal((await (await fetch(`${LIQ}/v1/admin/pause?project=gov`, { headers: { Authorization: `Bearer ${liquid.adminToken}` } })).json()).paused, 'everyone');
    await p.goto(`${LIQ}/dashboard#/overview`); await p.locator('.card.setup.paused').waitFor();
    assert.match(await p.locator('.card.setup.paused').textContent(), /changes for everyone are off.*bad change on checkout/);
    await p.locator('.rail .paused-flag').waitFor();
    assert.deepEqual(await axe(p, 'page', 'paused overview'), []);
    await p.locator('.card.setup.paused [data-k=resume]').click();
    await p.locator('.card.setup.paused').waitFor({ state: 'detached' });
    assert.equal((await (await fetch(`${LIQ}/v1/admin/pause?project=gov`, { headers: { Authorization: `Bearer ${liquid.adminToken}` } })).json()).paused, null);
  } else console.log('   (this server has no pause yet: pause checks skipped)');
  assert.deepEqual(p.errors, []);
  await p.context().close();
  // simulated: unpriced models, signed identity, a second page of people
  const urls = [];
  const q = await roleCtx('admin', async (ctx) => {
    await ctx.route(/\/v1\/admin\/overview/, async (route) => { const r = await route.fetch(); const j = await r.json(); route.fulfill({ response: r, json: { ...j, budgets: { enforced: false, unpriced: ['gpt-4.1-mini'] } } }); });
    await ctx.route(/\/v1\/admin\/config/, async (route) => { const r = await route.fetch(); const j = await r.json(); route.fulfill({ response: r, json: { ...j, identity: { ...j.identity, mode: 'signed' } } }); });
    await ctx.route(/\/v1\/admin\/users/, (route) => { const u = new URL(route.request().url()); urls.push(u.search); const after = u.searchParams.get('after'); route.fulfill({ json: after ? { users: [{ id: 'zed', name: 'Zed', changes: 0, last_seen: Date.now() }], nextAfter: null } : { users: [{ id: 'amy', name: 'Amy', changes: 1, last_seen: Date.now() }], nextAfter: 'amy' } }); });
  });
  await q.locator('[data-k=budgets]').waitFor(); // (already on the overview: a goto to the same URL reloads in WebKit)
  assert.match(await q.locator('[data-k=budgets]').textContent(), /AI budgets are not enforced: Liquid has no prices for model "gpt-4\.1-mini"\. Enter them in Settings → AI provider → Advanced and limits \(ai\.prices\)\./);
  await q.goto(`${LIQ}/dashboard#/settings`); await q.locator('.card h2', { hasText: 'Install' }).waitFor();
  assert.ok((await q.locator('.snip pre').allTextContents()).some((x) => /data-token="/.test(x)), 'signed identity: data-token in the script tag');
  await q.goto(`${LIQ}/dashboard#/people`); await q.locator('td .ttl', { hasText: 'Amy' }).waitFor();
  await q.locator('[data-k=more-people]').click(); await q.locator('td .ttl', { hasText: 'Zed' }).waitFor();
  assert.equal(await q.locator('[data-k=more-people]').isHidden(), true, 'no more pages');
  assert.ok(urls.some((x) => /limit=100/.test(x)) && urls.some((x) => /after=amy/.test(x)), urls.join(' '));
  assert.deepEqual(q.errors, []);
  await q.context().close();
});

await t('dashboard: lists page with "Load more" (old and new row shapes), hooks (send test, redeliver failed), page-setup notes on health', async () => {
  const sent = [];
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
  // runs: an older server's raw rows on the first page, the round-7 shape on the next
  await ctx.route(/\/v1\/admin\/runs(\?|$)/, (route) => { const after = new URL(route.request().url()).searchParams.get('after'); route.fulfill({ json: after
    ? { runs: [{ id: 'r2', kind: 'generate', status: 'kept', prompt: 'Second page run', costUsd: 0.02, startedAt: Date.now() - 60e3, finishedAt: Date.now() - 50e3, userId: 'bea', userName: 'Bea' }], nextAfter: null }
    : { runs: [{ id: 'r1', kind: 'generate', status: 'kept', prompt: 'First page run', cost_usd: 0.01, started_at: Date.now() - 120e3, finished_at: Date.now() - 100e3, user_id: 'ada', user_name: 'Ada Old' }], nextAfter: 'cur-1' } }); });
  await ctx.route(/\/v1\/admin\/requests(\?|$)/, (route) => { if (route.request().method() !== 'GET') return route.continue(); const after = new URL(route.request().url()).searchParams.get('after'); route.fulfill({ json: after
    ? { requests: [{ id: 'q2', userId: 'bea', userName: 'Bea', text: 'Later request', status: 'open', createdAt: Date.now() }], nextAfter: null }
    : { requests: [{ id: 'q1', user_id: 'ada', user_name: 'Ada Old', text: 'Earlier request', status: 'open', created_at: Date.now() - 9e5 }], nextAfter: 'q-cur' } }); });
  // (a page closed while its request is on the way disposes the response: nothing to answer then)
  await ctx.route(/\/v1\/admin\/config(\?|$)/, async (route) => { try { const r = await route.fetch(); const j = await r.json(); await route.fulfill({ response: r, json: { ...j, hooks: [{ events: ['change.kept', 'change.global'], signed: true }] } }); } catch (_) {} });
  await ctx.route(/\/v1\/admin\/hooks(\?|\/|$)/, (route) => {
    const req = route.request(); const u = new URL(req.url());
    if (req.method() === 'POST') {
      sent.push([u.pathname, JSON.parse(req.postData() || '{}')]);
      // the second test: the project has no hooks any more (a 404 with a code is an answer, not an old server)
      if (u.pathname.endsWith('/test') && sent.filter(([x]) => x.endsWith('/test')).length > 1) return route.fulfill({ status: 404, json: { error: 'This project has no hooks', code: 'not-found' } });
      return route.fulfill({ json: u.pathname.endsWith('/test') ? { ok: false, results: [{ hook: 'erp', ok: false, status: 502, error: 'HTTP 502', ms: 120 }] } : { ok: true, redelivered: 2 } });
    }
    route.fulfill({ json: u.searchParams.get('after')
      ? { deliveries: [{ id: 'd3', hook: 'erp', event: 'change.deleted', status: 'sent', attempts: 1, createdAt: Date.now() - 9e6, seq: 1 }], nextAfter: null }
      : { hooks: ['erp'], receivers: [{ hook: 'erp', pending: 3, oldestAt: Date.now() - 6e5, nextAt: Date.now() + 6e4, failing: true, fails: 4, lastError: 'HTTP 502', resting: false }], deliveries: [{ id: 'd1', hook: 'erp', event: 'change.kept', status: 'failed', attempts: 5, error: 'HTTP 502', createdAt: Date.now() - 6e4, seq: 3 }, { id: 'd2', hook: 'erp', event: 'change.global', status: 'sent', attempts: 1, createdAt: Date.now() - 3e5, seq: 2 }], nextAfter: 'h-cur' } });
  });
  const p = await ctx.newPage(); p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
  await p.goto(`${LIQ}/dashboard#token=${liquid.adminToken}`); await p.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  await p.goto(`${LIQ}/dashboard#/runs`); await p.locator('td .ttl', { hasText: 'First page run' }).waitFor();
  assert.match(await p.locator('tbody tr').first().textContent(), /Ada Old/, 'an older server\'s rows read as before');
  await p.locator('[data-k=more-runs]').click(); await p.locator('td .ttl', { hasText: 'Second page run' }).waitFor();
  assert.equal(await p.locator('[data-k=more-runs]').isHidden(), true);
  await p.goto(`${LIQ}/dashboard#/requests`); await p.locator('td .ttl', { hasText: 'Earlier request' }).waitFor();
  await p.locator('[data-k=more-requests]').click(); await p.locator('td .ttl', { hasText: 'Later request' }).waitFor();
  // hooks: deliveries, send test, redeliver the failed ones (all, or one)
  await p.goto(`${LIQ}/dashboard#/hooks`); await p.locator('td .ttl', { hasText: 'change.kept' }).waitFor();
  assert.match(await p.locator('tr[data-id=d1]').textContent(), /failed.*HTTP 502/);
  await p.locator('[data-k=more-deliveries]').click(); await p.locator('td .ttl', { hasText: 'change.deleted' }).waitFor();
  // a test that didn't get through says so, hook by hook
  await p.locator('[data-k=hook-test]').click(); await p.locator('.toast', { hasText: 'Test failed for erp: HTTP 502' }).waitFor();
  assert.match(await p.locator('[data-k=hook-test-result]').textContent(), /erp.*HTTP 502/);
  // each receiver's queue: waiting, oldest, next try, failing streak and last error
  assert.match(await p.locator('[data-k=receivers] tr[data-hook=erp]').textContent(), /erp\s*3.*Failing · 4 in a row\s*HTTP 502/);
  // the hook is named (its id, from the deliveries answer) next to its events
  assert.equal(await p.locator('[data-k=hook-chip]').first().textContent(), 'erp · change.kept, change.global · signed');
  await p.locator('[data-k=hook-redeliver]').click(); await p.locator('.toast', { hasText: 'Queued again: 2' }).waitFor();
  await p.locator('tr[data-id=d1] [data-k=redeliver-one]').click();
  await p.waitForFunction(() => document.querySelectorAll('.toast').length >= 1);
  await p.waitForTimeout(300);
  await p.locator('[data-k=hook-test]').click(); await p.locator('.toast', { hasText: 'This project has no hooks' }).waitFor();
  assert.deepEqual(sent.map(([path, body]) => [path.replace(/^.*\/hooks/, ''), body]), [['/test', {}], ['/redeliver', { status: 'failed' }], ['/redeliver', { ids: ['d1'] }], ['/test', {}]]);
  assert.equal(await p.locator('tr[data-id=d2] [data-k=redeliver-one]').count(), 0, 'only failed deliveries can be sent again');
  assert.deepEqual(await axe(p, 'page', 'hooks'), []);
  await ctx.close();
  // auditors see deliveries, not the actions
  const a = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
  await a.route(/\/v1\/admin\/projects/, async (route) => { const r = await route.fetch(); const j = await r.json(); route.fulfill({ response: r, json: { ...j, role: 'auditor' } }); });
  const q = await a.newPage(); q.errors = []; q.on('pageerror', (e) => q.errors.push(e.message));
  await q.goto(`${LIQ}/dashboard#token=${liquid.adminToken}`); await q.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  await q.goto(`${LIQ}/dashboard#/hooks`); await q.locator('.ph h1', { hasText: 'Hooks' }).waitFor(); await q.waitForTimeout(400);
  assert.equal(await q.locator('[data-k=hook-test], [data-k=hook-redeliver]').count(), 0);
  // auditors (and admins) read every project's audit log at once; a 403 there (a credential limited to some projects)
  // is "not allowed", never a sign-out
  await q.goto(`${LIQ}/dashboard#/audit`); await q.locator('[data-k=audit-all]').waitFor();
  await a.route((u) => /\/v1\/admin\/audit\?/.test(u.href) && u.searchParams.get('project') === '*', (route) => route.fulfill({ status: 403, json: { error: 'This token is limited to some projects', code: 'forbidden' } }));
  const allReq = q.waitForRequest((r) => /\/v1\/admin\/audit\?/.test(r.url()) && new URL(r.url()).searchParams.get('project') === '*');
  await q.locator('[data-k=audit-all]').click(); // (not check(): the view redraws without the box)
  await allReq;
  await q.locator('.toast', { hasText: 'This token is limited to some projects' }).waitFor();
  await q.locator('[data-k=audit-all]').waitFor({ state: 'detached' });
  assert.equal(await q.locator('.login').count(), 0, 'still signed in');
  assert.ok(await q.evaluate(() => !!sessionStorage.getItem('liquid:admin')), 'the token is kept');
  // changes page with "Load more", and a change whose browsers reported page-setup problems (environment)
  const all = (await (await fetch(`${LIQ}/v1/admin/changes?project=gov`, { headers: { Authorization: `Bearer ${liquid.adminToken}` } })).json()).changes;
  await a.route(/\/v1\/admin\/changes(\?|$)/, (route) => { const after = new URL(route.request().url()).searchParams.get('after'); route.fulfill({ json: after ? { changes: all.slice(1), nextAfter: null } : { changes: all.slice(0, 1), nextAfter: 'c-cur' } }); });
  await a.route(new RegExp(`/v1/admin/changes/${all[0].id}(\\?|$)`), async (route) => { const r = await route.fetch(); const j = await r.json(); route.fulfill({ response: r, json: { ...j, health: [{ id: 'h1', changeId: all[0].id, version: 1, userId: 'ada', status: 'ok', details: { environment: [{ kind: 'trusted-types', message: 'Trusted Types refused the policy "liquid"' }] }, url: 'http://app.test/orders', at: Date.now() - 6e4 },
    { id: 'h2', changeId: all[0].id, version: 1, userId: 'bea', status: 'ok', details: { overridden: true, overriddenSelectors: ['#total', '.badge'] }, url: 'http://app.test/cart', at: Date.now() - 3e4 }] } }); });
  await q.goto(`${LIQ}/dashboard#/changes`); await q.locator('tbody tr.click').first().waitFor();
  assert.equal(await q.locator('tbody tr.click').count(), 1);
  await q.locator('[data-k=more-changes]').click();
  await q.waitForFunction((n) => document.querySelectorAll('tbody tr.click').length === n, all.length);
  await q.goto(`${LIQ}/dashboard#/changes/${all[0].id}`); await q.locator('.drawer.on [data-k=tab-health]').click();
  await q.locator('.drawer.on [data-k=environment]').waitFor();
  assert.match(await q.locator('.drawer.on [data-k=environment]').textContent(), /Trusted Types refused the policy "liquid"/);
  assert.match(await q.locator('.drawer.on .timeline').textContent(), /page setup: Trusted Types refused/);
  // another script on the page keeps writing over the change (overridden): said, with the elements, not blamed
  assert.match(await q.locator('.drawer.on [data-k=overridden]').textContent(), /Another script on the page keeps changing this.*#total, \.badge/);
  assert.match(await q.locator('.drawer.on .timeline').textContent(), /another script keeps changing #total, \.badge/);
  // the overview says what pages reported this week
  await q.keyboard.press('Escape');
  await a.route(/\/v1\/admin\/overview/, async (route) => { const r = await route.fetch(); const j = await r.json(); route.fulfill({ response: r, json: { ...j, environment: { at: Date.now(), changeId: all[0].id, items: [{ kind: 'csp', message: 'Content-Security-Policy refused blob: scripts', directive: 'script-src' }] } } }); });
  await q.goto(`${LIQ}/dashboard#/overview`); await q.locator('[data-k=env-overview]').waitFor();
  assert.match(await q.locator('[data-k=env-overview]').textContent(), /Content-Security-Policy refused blob: scripts/);
  assert.deepEqual([...p.errors, ...q.errors], []);
  await a.close();
  // a credential the server says is limited to some projects gets no "All projects" at all
  const l = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
  await l.route(/\/v1\/admin\/projects/, async (route) => { const r = await route.fetch(); const j = await r.json(); route.fulfill({ response: r, json: { ...j, role: 'auditor', limited: true } }); });
  const lp = await l.newPage();
  await lp.goto(`${LIQ}/dashboard#token=${liquid.adminToken}`); await lp.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  await lp.goto(`${LIQ}/dashboard#/audit`); await lp.locator('.ph h1', { hasText: 'Audit log' }).waitFor(); await lp.waitForTimeout(300);
  assert.equal(await lp.locator('[data-k=audit-all]').count(), 0);
  await l.close();
});

await t('dashboard: the audit log pages back with "Load older" and exports CSV (formula-safe) and JSON', async () => {
  const p = await dashboard();
  const e = (i, target, detail = {}) => ({ at: Date.now() - i * 60000, action: 'apply for everyone', target, by: 'olga', tenant: null, detail });
  const page1 = [e(1, 'ch1', { title: 'Red' }), e(2, '=HYPERLINK("http://x","y")'), e(3, '+cmd')];
  const page2 = [e(4, '@sum')];
  await p.route(/\/v1\/admin\/audit/, (route) => { const u = new URL(route.request().url()); route.fulfill({ json: u.searchParams.get('before') ? { entries: page2, nextBefore: null } : { entries: page1, nextBefore: 'k3' } }); });
  await p.goto(`${LIQ}/dashboard#/audit`); await p.locator('.tbl.audit tbody tr').first().waitFor({ timeout: 15000 });
  assert.equal(await p.locator('.tbl.audit tbody tr').count(), 3);
  await p.locator('button', { hasText: 'Load older' }).click();
  await p.waitForFunction(() => document.querySelectorAll('.tbl.audit tbody tr').length === 4);
  assert.equal(await p.locator('button', { hasText: 'Load older' }).isHidden(), true);
  assert.deepEqual(await axe(p, 'page', 'audit'), []);
  const [csv] = await Promise.all([p.waitForEvent('download'), p.locator('button', { hasText: 'CSV' }).click()]);
  const text = fs.readFileSync(await csv.path(), 'utf8');
  assert.match(text, /^"time","by","action","target","tenant","detail"\r\n/);
  assert.ok(text.includes(`"'=HYPERLINK(""http://x"",""y"")"`), 'formula made plain text');
  assert.ok(text.includes(`"'+cmd"`) && text.includes(`"'@sum"`));
  assert.equal(text.trim().split('\r\n').length, 5);
  const [json] = await Promise.all([p.waitForEvent('download'), p.locator('button', { hasText: 'JSON' }).click()]);
  assert.equal(JSON.parse(fs.readFileSync(await json.path(), 'utf8')).length, 4);
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('dashboard: servers of an older Liquid are named above every page (overview olderServers); warnings in answers are shown', async () => {
  const p = await dashboard();
  let older = [{ id: 'srv-a1', host: 'web-7f9c', version: '0.4.1' }, { id: 'srv-b2', host: 'web-2a11', version: '0.4.1' }];
  await p.route(/\/v1\/admin\/overview/, async (route) => { try { const r = await route.fetch(); const j = await r.json(); await route.fulfill({ response: r, json: { ...j, olderServers: older } }); } catch (_) {} });
  await p.goto(`${LIQ}/dashboard`); await p.locator('[data-k=older-servers] .fleet').waitFor({ timeout: 15000 });
  const text = await p.locator('[data-k=older-servers]').textContent();
  assert.match(text, /2 servers still run 0\.4\.1: they ignore approvals, pauses, audiences and deprovisioning until they are updated/);
  assert.match(text, /web-7f9c 0\.4\.1/); assert.match(text, /web-2a11 0\.4\.1/);
  assert.deepEqual(await axe(p, 'page', 'older servers'), []);
  // on every page, not only the overview
  await p.goto(`${LIQ}/dashboard#/changes`); await p.locator('.ph h1', { hasText: 'Changes' }).waitFor();
  await p.locator('[data-k=older-servers] .fleet').waitFor();
  // a warning the server attaches to an answer (an older server ignores what was just set)
  await p.route(/\/v1\/admin\/changes(\?|$)/, async (route) => { try { const r = await route.fetch(); const j = await r.json(); await route.fulfill({ response: r, json: { ...j, warnings: ['1 server on 0.4.1 ignores rollouts (the browsers it serves get this change for everyone it is for)'] } }); } catch (_) {} });
  await p.goto(`${LIQ}/dashboard#/overview`); await p.goto(`${LIQ}/dashboard#/changes`);
  await p.locator('.toast.warn', { hasText: '1 server on 0.4.1 ignores rollouts' }).first().waitFor();
  // one server: said in the singular; all updated: the banner goes
  older = [{ id: 'srv-a1', host: 'web-7f9c', version: '0.4.1' }];
  await p.reload(); await p.locator('[data-k=older-servers] .fleet').waitFor({ timeout: 15000 });
  assert.match(await p.locator('[data-k=older-servers]').textContent(), /1 server still runs 0\.4\.1: it ignores approvals, pauses, audiences and deprovisioning until it is updated/);
  older = [];
  await p.reload(); await p.locator('nav.menu a').first().waitFor({ timeout: 15000 }); await p.locator('.ph h1').waitFor();
  assert.equal(await p.locator('[data-k=older-servers] .fleet').count(), 0);
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('dashboard: under a base path behind a proxy that forwards only that path, its fonts load (relative to the stylesheet)', async () => {
  const bcfg = resolveConfig({ project: 'gov', origins: ['http://127.0.0.1:*'], basePath: '/liquid', ai: { provider: 'mock', mock } }, { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-gov-base-')), env: {} });
  const bsrv = await createLiquidServer(bcfg, { log: quiet });
  const target = new URL(await bsrv.listen(0, '127.0.0.1'));
  // the app's proxy: /liquid/* goes to Liquid, everything else is the app's (404 here)
  const proxy = http.createServer((req, res) => {
    if (!req.url.startsWith('/liquid/')) { res.writeHead(404).end('not the app'); return; }
    const up = http.request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(up);
  });
  const PROXY = await new Promise((r) => proxy.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${proxy.address().port}`)));
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const fonts = [];
  p.on('response', (r) => { if (/\.woff2(\?|$)/.test(r.url())) fonts.push(`${new URL(r.url()).pathname} ${r.status()}`); });
  await p.goto(`${PROXY}/liquid/dashboard`); await p.locator('.login').waitFor({ timeout: 15000 });
  await p.evaluate(() => document.fonts.ready);
  await p.waitForFunction(() => [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'Geist' && f.status === 'loaded'), null, { timeout: 5000 }).catch(() => {});
  assert.ok(fonts.includes('/liquid/fonts/geist.woff2 200'), fonts.join(', ') || 'no font requests');
  assert.ok(!fonts.some((f) => / 404$/.test(f)), fonts.join(', '));
  await ctx.close(); proxy.close(); await bsrv.close();
});

// ---------- against the real server side (policy, approvals, audience, brand): skipped where this server lacks it ----------
const brandIcon = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" rx="3" fill="#2563eb"/></svg>').toString('base64')}`;
let gov = null;
try {
  const gcfg = resolveConfig({ project: 'gov2', origins: ['http://127.0.0.1:*'], identity: { mode: 'open', owners: ['ada', 'bea'] }, ai: { provider: 'mock', mock }, brand: { name: 'Acme Assist', icon: brandIcon }, policy: { everyone: { approvals: 1 }, ask: { who: [{ claim: 'team', equals: 'support' }] } } }, { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-gov-real-')), env: {} });
  const server = await createLiquidServer(gcfg, { log: quiet });
  const base = await server.listen(0, '127.0.0.1');
  const probe = await fetch(`${base}/v1/admin/approvals?project=gov2`, { headers: { Authorization: `Bearer ${server.adminToken}` } });
  if (probe.status === 404) { await server.close(); console.log('… (the server has no approvals yet: real-server group skipped)'); } else gov = { server, base };
} catch (e) { console.log(`… (this server doesn't take policy/brand config yet: real-server group skipped: ${e.message.split('\n')[0]})`); }
if (gov) {
  const realApp = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page('', `data-user-id="${(u.searchParams.get('user') || 'ada').replace(/[^\w.-]/g, '')}"`).replace(`${LIQ}/liquid.js" data-project="gov"`, `${gov.base}/liquid.js" data-project="gov2"`)); });
  const REAL = await new Promise((r) => realApp.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${realApp.address().port}`)));
  const sessionOf = async (id) => (await fetch(`${gov.base}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: gov.base }, body: JSON.stringify({ project: 'gov2', user: { id } }) })).json();
  await t('real server: approvals end to end (request in the widget, approve in the dashboard), brand, asking off, rollout', async () => {
    // ada (an owner) asks for everyone: the brand is on the widget, and the request waits for one approval
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const p = await ctx.newPage(); p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
    await p.goto(`${REAL}/?user=ada`); await ready(p);
    await p.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher] img.brand-icon'), null, { timeout: 5000 });
    await keepRed(p);
    await W(p, '[data-el=changes]').click(); await W(p, '[data-el=act-global]').first().click({ force: true });
    assert.match(await W(p, '[data-el=publish]').textContent(), /1 other owner must approve it/);
    await W(p, '[data-el=publish-confirm]').click();
    await W(p, '[data-el=toast]:has-text("Waiting for 1 approval")').first().waitFor();
    await W(p, '[data-el=change-row] .meta:has-text("Waiting for 1 approval")').waitFor();
    // in the dashboard ada can't approve her own request; bea can
    for (const [who, canApprove] of [['ada', false], ['bea', true]]) {
      const s = await sessionOf(who);
      const d = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
      await d.route(/\/v1\/session$/, (route) => route.fulfill({ json: s }));
      const q = await d.newPage(); q.errors = []; q.on('pageerror', (e) => q.errors.push(e.message));
      await q.goto(`${gov.base}/dashboard#/approvals`); await q.locator('.approval').first().waitFor({ timeout: 15000 });
      assert.equal(await q.title(), 'Acme Assist · Owner console');
      const btn = q.locator('.approval button', { hasText: 'Approve' }).first();
      assert.equal(await btn.isDisabled(), !canApprove, `${who} ${canApprove ? 'can' : 'can\'t'} approve`);
      assert.match(await q.locator('.approval .diffs').first().textContent(), /color: rgb\(200, 0, 0\)/);
      if (canApprove) {
        // while bea looks, the request is replaced (asked again for half the organisations): approving what she saw
        // is refused (approvalId), she is told, and the list shows what waits now
        const shown = await (await fetch(`${gov.base}/v1/admin/approvals?project=gov2`, { headers: { Authorization: `Bearer ${gov.server.adminToken}` } })).json();
        const srcId = shown.approvals[0].changeId;
        if (shown.approvals[0].approvalId) {
          const re = await fetch(`${gov.base}/v1/admin/changes/${srcId}/global?project=gov2`, { method: 'POST', headers: { Authorization: `Bearer ${gov.server.adminToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ audience: { percent: 50, by: 'tenant' } }) });
          assert.equal(re.status, 200, await re.text());
          await btn.click();
          await q.locator('.toast', { hasText: 'This request changed since you opened it' }).waitFor();
          await q.locator('.approval .ap-meta', { hasText: '50%' }).waitFor();
          await q.locator('.approval button', { hasText: 'Approve' }).first().click();
        } else { console.log('   (this server has no approval ids yet: the replaced-request check is skipped)'); await btn.click(); }
        await q.locator('.toast', { hasText: 'Everyone gets it now' }).waitFor();
      }
      assert.deepEqual(q.errors, []);
      await d.close();
    }
    // applied: everyone's copy exists; ramp it to half the people
    const list = await (await fetch(`${gov.base}/v1/admin/changes?project=gov2`, { headers: { Authorization: `Bearer ${gov.server.adminToken}` } })).json();
    const g = list.changes.find((c) => c.scope === 'global');
    assert.ok(g, 'the change is live for everyone after the approval');
    const r = await fetch(`${gov.base}/v1/admin/changes/${g.id}?project=gov2`, { method: 'PATCH', headers: { Authorization: `Bearer ${gov.server.adminToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ audience: { percent: 50, by: 'person' } }) });
    assert.equal(r.status, 200, await r.text());
    // someone outside policy.ask.who gets no field, still their list
    const c2 = await browser.newContext(); const v = await c2.newPage();
    await v.goto(`${REAL}/?user=viewer1`); await ready(v);
    assert.equal(await v.evaluate(() => window.Liquid.core.state.features.ask), false);
    assert.equal(await W(v, '[data-el=launcher]').getAttribute('aria-label'), 'Your changes');
    await c2.close();
    assert.deepEqual(p.errors, []);
    await ctx.close();
  });
  realApp.close(); await gov.server.close();
}

await browser.close(); app.close(); await liquid.close();
if (!AXE) console.log('(axe-core not found: set AXE_CORE=<path to axe.min.js> to include the axe checks)');
console.log(`governance ui (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
