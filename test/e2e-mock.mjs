// End-to-end test of the whole loop with the scripted agent: widget → server → agent → in-browser
// preview + checks → keep/undo → persistence → store → server functions → isolation → safe mode.
// Usage: node test/e2e-mock.mjs [appUrl] [liquidServer]
import { launchBrowser } from './helpers.mjs';
import assert from 'node:assert/strict';
import { W, ready, openBar, ask, waitResult, waitQuestion, waitCannot, keep, undo, tested, openChanges, closeBar, routeBundle } from './helpers.mjs';

const APP = process.argv[2] || 'http://localhost:5101';
const SERVER = process.argv[3] || 'http://127.0.0.1:4410';
const ADMIN = process.env.ADMIN_TOKEN;
let passed = 0; let failed = 0;
// SKIP=<words> skips the steps whose name contains them (e.g. "server function" without the demo API on :5100).
async function step(name, fn) {
  if (process.env.SKIP && name.includes(process.env.SKIP)) { console.log(`  - ${name} (skipped)`); return; }
  const t0 = Date.now();
  try { await fn(); passed++; console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); }
  catch (e) { failed++; console.log(`  ✕ ${name}\n      ${String(e.message).split('\n').slice(0, 6).join('\n      ')}`); }
}
const browser = await launchBrowser({ headless: !process.env.HEADED });
async function newUser(id, name, extra = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.addInitScript(({ server, id, name, extra }) => { window.liquidSettings = { server, user: { id, name, email: `${id}@example.test` }, ...extra }; }, { server: SERVER, id, name, extra });
  await routeBundle(ctx, SERVER);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  // (the offline step aborts Liquid's requests on purpose: each browser reports a network failure in its own words)
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|ERR_CONNECTION_REFUSED|4400\/liquid|Failed to load resource|CORS request did not succeed|Fetch API cannot load|Load failed/.test(m.text())) page.errors.push(m.text()); });
  return { ctx, page };
}
const admin = (path, opts = {}) => fetch(`${SERVER}${path}${path.includes('?') ? '&' : '?'}project=vanilla`, { ...opts, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json', ...(opts.headers || {}) } }).then((r) => r.json());
// Fresh people every run, so state left by earlier runs (kept changes, store values) never leaks in.
const RUN = process.env.RUN_ID || Date.now().toString(36);
const { page, ctx } = await newUser(`u_tess_${RUN}`, 'Tess');
console.log(`\nLiquid e2e (scripted agent) · app ${APP} · server ${SERVER}\n`);

await step('widget boots, gets a session and mounts', async () => {
  await page.goto(`${APP}/orders`); await ready(page);
  assert.equal(await page.locator('liquid-widget').count(), 1);
  await W(page, '[data-el=launcher]').waitFor();
});
await step('opens with Alt+L and offers contextual suggestions', async () => {
  await page.keyboard.press('Alt+KeyL');
  await W(page, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
  await W(page, '[data-el=input]').focus();
  const sugg = await W(page, '[data-el=suggestion]').allTextContents();
  assert.ok(sugg.some((s) => /column|CSV|Highlight/.test(s)), `suggestions: ${sugg}`);
});
await step('a request becomes a live, tested preview', async () => {
  await ask(page, 'highlight big orders');
  await waitResult(page, 'Highlight big orders');
  assert.ok(await page.locator('tr.lq-big').count() > 0, 'rows highlighted in preview');
  assert.match(await tested(page), /Tested on this page/);
});
await step('keep persists it; it re-applies after a reload', async () => {
  await keep(page);
  await page.reload(); await ready(page);
  await page.locator('tr.lq-big').first().waitFor({ timeout: 8000 });
});
await step('turning it off removes every trace; on brings it back', async () => {
  await openChanges(page);
  await W(page, '[data-el=toggle]').first().click();
  await page.waitForFunction(() => !document.querySelector('tr.lq-big'));
  assert.equal(await page.evaluate(() => (document.adoptedStyleSheets || []).filter((x) => x.liquidMarker && x.liquidMarker.startsWith('chg_')).length + document.querySelectorAll('style[data-liquid]').length), 0, 'styles removed');
  await W(page, '[data-el=toggle]').first().click();
  await page.locator('tr.lq-big').first().waitFor();
  await closeBar(page);
});
await step('re-renders: filtering the table keeps the highlight on new rows', async () => {
  const search = page.locator('input[placeholder="Search orders"]');
  await search.fill('a'); await page.waitForTimeout(600); await search.fill(''); await page.waitForTimeout(800);
  assert.ok(await page.locator('tr.lq-big').count() > 0);
});
await step('a failed check is retried and the second attempt passes', async () => {
  await ask(page, 'fail first please');
  await waitResult(page, 'Retry test');
  assert.equal(await page.locator('.lq-retry').count(), 1);
  if (ADMIN) { const runs = (await admin('/v1/admin/runs')).runs; const r = await admin(`/v1/admin/runs/${runs[0].id}`); assert.equal(r.events.filter((e) => e.type === 'proposal').length, 2, 'two attempts'); }
});
await step('undo removes the preview and the draft', async () => {
  await undo(page);
  await page.waitForFunction(() => !document.querySelector('.lq-retry'));
  assert.ok(!(await page.evaluate(() => window.Liquid.core.changes().map((c) => c.title))).includes('Retry test'));
});
await step('unsafe code is rejected before it reaches the browser', async () => {
  await ask(page, 'invalid code test'); await waitResult(page, 'Good'); await undo(page);
});
await step('a crashing change is contained; the agent fixes it', async () => {
  const before = await page.locator('tbody tr').count();
  await ask(page, 'crash test'); await waitResult(page, 'Fixed after crash');
  assert.equal(await page.locator('tbody tr').count(), before, 'host page untouched');
  assert.equal(await page.locator('.lq-fixed').count(), 1);
  await undo(page);
});
await step('clarifying question → answer → change', async () => {
  await ask(page, 'ask me about colours');
  await waitQuestion(page, 'Which colour');
  await W(page, '[data-el=option]:has-text("Amber")').click();
  await waitResult(page, 'Tint big orders');
  await W(page, '[data-el=proposal]').click();
  assert.match(await W(page, '[data-el=details] p').first().textContent(), /amber/);
  await undo(page);
});
await step('a typed answer works too', async () => {
  await ask(page, 'ask me about colours');
  await waitQuestion(page, 'Which colour');
  await W(page, '[data-el=input]').fill('amber please'); await W(page, '[data-el=input]').press('Enter');
  await waitResult(page, 'Tint big orders');
  await undo(page);
});
await step('impossible request → developer request', async () => {
  await ask(page, 'cannot do this: change the database');
  await waitCannot(page);
  await W(page, '[data-el=send-request]').click();
  await W(page, '[data-el=toast]:has-text("Sent")').first().waitFor();
  if (ADMIN) { const r = await admin('/v1/admin/requests'); assert.ok(r.requests.some((q) => /priority/.test(q.text))); }
});
await step('stop cancels a request in flight', async () => {
  await ask(page, 'highlight big orders slowly');
  await W(page, '[data-el=status]').waitFor();
  await W(page, '[data-el=stop]').click();
  await W(page, '[data-el=input]').waitFor();
  await page.waitForTimeout(4500);
  assert.equal(await W(page, '[data-el=keep]').count(), 0, 'no result after stopping');
});
await step('server function + outside data: a GBP column that survives sorting', async () => {
  await ask(page, 'show amounts in gbp'); await waitResult(page, 'Amounts in GBP'); await keep(page);
  assert.match(await page.locator('td.lq-gbp').first().textContent(), /£/);
  await page.locator('th', { hasText: 'Amount' }).first().click(); await page.waitForTimeout(500);
  assert.equal(await page.locator('td.lq-gbp').count(), await page.locator('tbody tr').count(), 'every row has a GBP cell');
});
await step('per-person store: stars persist across reloads', async () => {
  await ask(page, 'let me star orders'); await waitResult(page, 'Star orders'); await keep(page);
  await closeBar(page);
  await page.locator('button.lq-star').first().click(); await page.waitForTimeout(600);
  await page.reload(); await ready(page);
  await page.locator('button.lq-star').first().waitFor();
  assert.equal(await page.locator('button.lq-star', { hasText: '★' }).count(), 1);
});
await step('scheduled server function: email lands in outbox and inbox', async () => {
  await ask(page, 'email me a summary every morning'); await waitResult(page, 'Morning summary'); await keep(page);
  if (!ADMIN) return;
  const fns = await admin('/v1/admin/functions');
  assert.ok(fns.schedules.find((x) => x.name === 'dailySummary')?.next, 'scheduled');
  const def = fns.functions.find((x) => x.name === 'dailySummary');
  const r = await admin('/v1/admin/functions/run', { method: 'POST', body: JSON.stringify({ changeId: def.changeId, name: 'dailySummary' }) });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok((await admin('/v1/admin/outbox')).emails.some((e) => /Pending orders/.test(e.subject)));
  await W(page, '[data-el=inbox]').waitFor({ timeout: 5000 });
});
await step('history: versions are listed', async () => {
  await openChanges(page);
  const row = W(page, '[data-el=change-row]').first();
  await row.hover(); await row.locator('[data-el=act-history]').click();
  await W(page, '[data-el=version]').first().waitFor();
  await closeBar(page);
});
await step('rename and delete from the list', async () => {
  await openChanges(page);
  const n = await W(page, '[data-el=change-row]').count();
  await W(page, '[data-el=change-row]').last().locator('.lbl').dblclick();
  await W(page, '[data-el=changes-list] input.edit').fill('Renamed change'); await W(page, '[data-el=changes-list] input.edit').press('Enter');
  const r2 = W(page, '[data-el=change-row]:has-text("Renamed change")');
  await r2.waitFor();
  await r2.hover(); await r2.locator('[data-el=act-delete]').click();
  await W(page, '[data-el=confirm-delete]').click();
  await page.waitForFunction((n) => document.querySelector('liquid-widget').shadowRoot.querySelectorAll('[data-el=change-row]').length === n - 1, n);
  await closeBar(page);
});
await step('another person sees none of these changes', async () => {
  const other = await newUser(`u_jo_${RUN}`, 'Jo');
  await other.page.goto(`${APP}/orders`); await ready(other.page); await other.page.waitForTimeout(800);
  assert.equal(await other.page.locator('tr.lq-big, td.lq-gbp, button.lq-star').count(), 0);
  await other.ctx.close();
});
await step('two tabs: keeping in one updates the other', async () => {
  const tab2 = await ctx.newPage();
  await tab2.goto(`${APP}/orders`); await ready(tab2);
  const before = await tab2.evaluate(() => window.Liquid.core.changes().length);
  await ask(page, 'highlight big orders'); await waitResult(page, 'Highlight big orders'); await keep(page);
  await tab2.waitForFunction((b) => window.Liquid.core.changes().length > b, before, { timeout: 8000 });
  await tab2.close();
});
await step('safe mode applies nothing and says so', async () => {
  await page.goto(`${APP}/orders?liquid=off`); await ready(page); await page.waitForTimeout(800);
  assert.equal(await page.locator('tr.lq-big, td.lq-gbp').count(), 0);
  await openBar(page);
  await W(page, '[data-el=safe-banner]').waitFor();
  await page.goto(`${APP}/orders?liquid=on`); await ready(page);
  await page.locator('tr.lq-big').first().waitFor({ timeout: 8000 });
});
await step('a plain reply is shown as an answer with light formatting, not as an error', async () => {
  await page.goto(`${APP}/orders`); await ready(page);
  await ask(page, 'just answer');
  await W(page, '[data-el=answer]').waitFor({ timeout: 15000 });
  assert.equal(await W(page, '[data-el=error]').count(), 0);
  assert.equal((await W(page, '[data-el=answer] .ttl').textContent()).trim(), 'You already have this.');
  const sheet = W(page, '.detail.answer');
  await sheet.waitFor();
  assert.equal(await sheet.locator('strong').first().textContent(), 'Highlight big orders');
  assert.equal(await sheet.locator('li').count(), 2);
  assert.equal(await sheet.locator('code').first().textContent(), '$500');
  assert.ok(!(await sheet.textContent()).includes('**'), 'no raw markdown');
  await W(page, '[data-el=dismiss]').click(); await closeBar(page);
});
await step('data connector: the change reads data in the browser and a server function; read-only blocks writes', async () => {
  await page.goto(`${APP}/orders`); await ready(page);
  await ask(page, 'data probe');
  await waitResult(page, 'Order stats from data');
  assert.match(await tested(page), /Tested on this page/);
  await keep(page); await closeBar(page);
  await page.reload(); await ready(page);
  await page.locator('.lq-data').first().waitFor({ timeout: 10000 });
  assert.equal((await page.locator('.lq-data').first().textContent()).trim(), 'paid:15 pending:16 refunded:5 shipped:12 | total 28251 | ro');
});
await step('offline: changes still apply from cache when the server is unreachable', async () => {
  await page.route(`${SERVER}/v1/**`, (route) => route.abort());
  await page.reload();
  try { await page.locator('td.lq-gbp, tr.lq-big').first().waitFor({ timeout: 8000 }); }
  catch (e) { throw new Error(`${e.message.split('\n')[0]}\n      runtime: ${await page.evaluate(() => JSON.stringify(window.Liquid && window.Liquid.core ? { changes: window.Liquid.core.changes().map((c) => [c.title, c.status, c.enabled]), runtime: window.Liquid.core.runtime.list().map((x) => [x.title, x.state, (x.errors || []).map((er) => er.message).join('|').slice(0, 200)]), exec: window.Liquid.core.execUsed, url: location.href, big: document.querySelectorAll('tr.lq-big').length, bigVisible: Array.from(document.querySelectorAll('tr.lq-big')).filter((r) => r.getClientRects().length).length, gbp: document.querySelectorAll('td.lq-gbp').length, rows: document.querySelectorAll('tr').length, sample: Array.from(document.querySelectorAll('table tbody tr')).slice(0, 3).map((tr) => [tr.className, Array.from(tr.children).map((c) => (c.hasAttribute('data-liquid') ? '*' : '') + c.textContent.trim().slice(0, 14))]), tables: document.querySelectorAll('table').length } : 'no Liquid'))}`); }
  await page.unroute(`${SERVER}/v1/**`);
});
await step('no unexpected console errors in the host page', async () => {
  // (requests the offline step blocks on purpose: Chromium says net::ERR_FAILED, WebKit "due to access control checks")
  assert.deepEqual(page.errors.filter((e) => !/boom from a test change|net::ERR_FAILED|Failed to fetch|due to access control checks/.test(e)), []);
});
await ctx.close(); await browser.close();
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
