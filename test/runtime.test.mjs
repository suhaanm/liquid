// Browser tests for the change runtime's primitives (no server or model needed).
import { launchBrowser } from './helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = fs.readFileSync(path.join(root, 'dist/liquid.js'), 'utf8');
const browser = await launchBrowser();
const page = await (await browser.newContext()).newPage();
await page.setContent(`<!doctype html><html><head></head><body>
  <h1>Runtime</h1>
  <table id="t"><thead><tr><th>ID</th><th>Amount</th></tr></thead><tbody>${Array.from({ length: 6 }, (_, i) => `<tr><td>R${i}</td><td>$${(i + 1) * 100}</td></tr>`).join('')}</tbody></table>
  <host-a></host-a><div id="box">hello</div><input id="field"></body></html>`);
await page.addScriptTag({ content: bundle });
await page.evaluate(() => {
  customElements.define('host-a', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<host-b></host-b><p class="in-a">a</p>'; } });
  customElements.define('host-b', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<span class="deep">deep</span>'; } });
  window.Liquid.init({ server: 'http://127.0.0.1:9', project: 'rt', widget: false });
});
let n = 0;
const t = async (name, fn) => { try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };
const apply = (id, js, extra = {}) => page.evaluate(({ id, js, extra }) => window.Liquid.core.runtime.preview({ id, title: id, version: { version: 1, routes: ['**'], js, css: extra.css || '', anchors: extra.anchors || [], checks: extra.checks || [] } }), { id, js, extra });
const discard = (id) => page.evaluate((id) => window.Liquid.core.runtime.discard(id), id);

await t('watch: once per element, future elements too, cleanup on removal', async () => {
  await apply('w1', "window.__calls = 0; window.__cleans = 0; ctx.watch('tbody tr', (tr) => { window.__calls++; return () => { window.__cleans++; }; });");
  assert.equal(await page.evaluate(() => window.__calls), 6);
  await page.evaluate(() => { const tr = document.createElement('tr'); tr.innerHTML = '<td>R6</td><td>$700</td>'; document.querySelector('tbody').appendChild(tr); });
  await page.waitForFunction(() => window.__calls === 7);
  await page.evaluate(() => document.querySelector('tbody tr').remove());
  await page.waitForFunction(() => window.__cleans === 1);
  await discard('w1');
  assert.equal(await page.evaluate(() => window.__cleans), 7, 'disposing cleans up every element');
});
await t('track: text re-runs only the rows whose text changed', async () => {
  await apply('w2', "window.__runs = 0; ctx.watch('tbody tr', () => { window.__runs++; }, { track: 'text' });");
  const before = await page.evaluate(() => window.__runs);
  await page.evaluate(() => { document.querySelector('tbody tr td:last-child').textContent = '$999'; });
  await page.waitForFunction((b) => window.__runs === b + 1, before);
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => window.__runs), before + 1, 'only one row re-ran');
  await discard('w2');
});
await t('loop guard stops a change that fights its own output, not big tables', async () => {
  const r = await apply('w3', "ctx.watch('#box', (el) => { el.textContent = 'x' + Math.random(); }, { track: 'text' });");
  await page.waitForTimeout(1500);
  const state = await page.evaluate(() => window.Liquid.core.runtime.list().find((c) => c.id === 'w3'));
  assert.ok(state.errors.some((e) => /re-triggering/.test(e.message)), JSON.stringify(state.errors));
  await discard('w3');
  await page.evaluate(() => { document.getElementById('box').textContent = 'hello'; });
});
await t('shadow piercing: chains, deep search and selector lists', async () => {
  const counts = await page.evaluate(() => { const c = window.Liquid.core.runtime; return null; });
  await apply('w4', "window.__q = [ctx.$$('host-a >>> host-b >>> .deep').length, ctx.$$('>>> .deep').length, ctx.$$('>>> .deep, >>> .in-a').length, ctx.$$('h1, #box').length];");
  assert.deepEqual(await page.evaluate(() => window.__q), [1, 1, 2, 2]);
  await discard('w4');
});
await t('hide, patch and css restore everything when turned off', async () => {
  await apply('w5', "ctx.hide('#box'); ctx.patch(ctx.$('h1'), { text: 'Changed', attrs: { 'data-x': '1' }, style: { color: 'rgb(1, 2, 3)' } });", { css: 'h1 { letter-spacing: 3px; }' });
  assert.deepEqual(await page.evaluate(() => [getComputedStyle(document.getElementById('box')).display, document.querySelector('h1').textContent, document.querySelector('h1').getAttribute('data-x'), getComputedStyle(document.querySelector('h1')).letterSpacing]), ['none', 'Changed', '1', '3px']);
  await discard('w5');
  assert.deepEqual(await page.evaluate(() => [getComputedStyle(document.getElementById('box')).display, document.querySelector('h1').textContent, document.querySelector('h1').hasAttribute('data-x'), getComputedStyle(document.querySelector('h1')).letterSpacing, document.querySelector('h1').getAttribute('style')]), ['block', 'Runtime', false, 'normal', null]);
});
await t('keys: sequences, modifiers, and ignored while typing', async () => {
  await apply('w6', "window.__keys = []; ctx.keys('g o', () => window.__keys.push('go')); ctx.keys('shift+/', () => window.__keys.push('help'));");
  await page.keyboard.press('g'); await page.keyboard.press('o'); await page.keyboard.press('Shift+Slash');
  await page.focus('#field'); await page.keyboard.press('g'); await page.keyboard.press('o');
  assert.deepEqual(await page.evaluate(() => window.__keys), ['go', 'help']);
  await discard('w6');
});
await t('table: a column survives re-sorting and new rows', async () => {
  await apply('w7', "ctx.table('#t').addColumn('Double', (row) => '$' + row.number('Amount') * 2, { after: 'Amount', className: 'dbl' });");
  await page.evaluate(() => { const tb = document.querySelector('tbody'); Array.from(tb.children).reverse().forEach((tr) => tb.appendChild(tr)); const tr = document.createElement('tr'); tr.innerHTML = '<td>R9</td><td>$50</td>'; tb.prepend(tr); });
  await page.waitForFunction(() => document.querySelectorAll('td.dbl').length === document.querySelectorAll('tbody tr').length);
  assert.equal(await page.evaluate(() => document.querySelector('tbody tr td.dbl').textContent), '$100');
  assert.equal(await page.evaluate(() => document.querySelectorAll('thead th.dbl').length), 1);
  await discard('w7');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.dbl').length), 0);
});
await t('table: a column added before the first one goes first, in the header and in rows added later', async () => {
  await apply('w7b', "ctx.table('#t').addColumn('Pick', () => 'x', { before: 0, className: 'pick' });");
  await page.evaluate(() => { const tr = document.createElement('tr'); tr.innerHTML = '<td>R10</td><td>$70</td>'; document.querySelector('tbody').appendChild(tr); });
  await page.waitForFunction(() => document.querySelectorAll('td.pick').length === document.querySelectorAll('tbody tr').length);
  assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll('tbody tr')).every((tr) => tr.firstElementChild.classList.contains('pick'))), true);
  assert.equal(await page.evaluate(() => document.querySelector('thead tr').firstElementChild.classList.contains('pick')), true);
  await discard('w7b');
});
await t('a change that throws while starting is switched off and the page is untouched', async () => {
  const r = await apply('w8', "ctx.inject('body', 'append', '<p class=\"tmp\">x</p>'); throw new Error('nope');");
  assert.equal(r.ok, false);
  assert.equal(await page.evaluate(() => document.querySelectorAll('p.tmp').length), 0, 'partial output removed');
  await discard('w8');
});
await t('checks: count, text, style and js', async () => {
  const r = await apply('w9', "ctx.css('h1 { color: rgb(10, 20, 30); }');", { checks: [{ type: 'count', selector: 'tbody tr', min: 3 }, { type: 'text', selector: 'h1', contains: 'runtime' }, { type: 'style', selector: 'h1', property: 'color', equals: 'rgb(10, 20, 30)' }, { type: 'js', code: "$$('td').length > 5" }] });
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  await discard('w9');
});
await t('snapshot: filled fields are marked but their values never leave the page', async () => {
  const snap = await page.evaluate(() => {
    const f = document.createElement('form');
    f.innerHTML = '<input name="email" type="email"><input name="pw" type="password"><input name="empty"><textarea name="note"></textarea><input type="checkbox" name="agree" checked>';
    document.body.appendChild(f);
    f.elements.email.value = 'private.person@example.test'; f.elements.pw.value = 'hunter2-secret'; f.elements.note.value = 'a private note';
    const s = window.Liquid.core.buildPageContext().snapshot;
    f.remove();
    return s;
  });
  assert.match(snap, /<input name="email" type="email"[^>]*data-l-filled/);
  assert.match(snap, /<input name="pw" type="password"[^>]*data-l-filled[^>]*data-l-secret/);
  assert.match(snap, /<textarea name="note"[^>]*data-l-filled/);
  assert.doesNotMatch(snap, /<input name="empty"[^>]*data-l-filled/);
  assert.doesNotMatch(snap, /name="agree"[^>]*data-l-filled/);
  for (const secret of ['private.person', 'hunter2', 'a private note']) assert.ok(!snap.includes(secret), `snapshot leaked ${secret}`);
});
await browser.close();
console.log(`runtime: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
