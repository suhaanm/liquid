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
await t('a callback rewriting the text it watches runs once; an app putting its text back is throttled, not blamed; a change\'s own writes and removals never re-trigger it', async () => {
  // its own writes never count as the text changing (track: 'text' compares with the text after the callback)
  await apply('w3', "window.__w3 = 0; ctx.watch('#box', (el) => { window.__w3++; el.textContent = 'x' + Math.random(); }, { track: 'text' });");
  await page.waitForTimeout(600);
  assert.equal(await page.evaluate(() => window.__w3), 1);
  await discard('w3');
  // the app puts its own text back whenever it changes: the change keeps up, at most a few times a second after a
  // burst, and is neither stopped nor blamed
  await page.evaluate(() => { const b = document.getElementById('box'); b.textContent = 'hello'; window.__mo = new MutationObserver(() => { if (b.textContent !== 'hello') b.textContent = 'hello'; }); window.__mo.observe(b, { childList: true, characterData: true, subtree: true }); });
  await apply('w3b', "window.__w3b = 0; ctx.watch('#box', (el) => { window.__w3b++; el.textContent = 'x' + Math.random(); }, { track: 'text' });");
  await page.waitForTimeout(2000);
  const state = await page.evaluate(() => window.Liquid.core.runtime.list().find((c) => c.id === 'w3b'));
  assert.deepEqual(state.errors, []);
  const runs = await page.evaluate(() => window.__w3b);
  assert.ok(runs > 3 && runs < 150, `re-runs bounded (at most ~30 a second per element): ${runs} in 2 s`);
  await discard('w3b');
  await page.evaluate(() => { window.__mo.disconnect(); document.getElementById('box').textContent = 'hello'; });
  // two elements whose callbacks rewrite each other's text: the callbacks' own writes never count, so it settles
  await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<i class="pp">a</i><i class="pp">b</i>'); });
  await apply('w3c', "window.__pp = 0; let k = 0; ctx.watch('.pp', (el) => { window.__pp++; const o = Array.from(document.querySelectorAll('.pp')).find((x) => x !== el); o.firstChild.data = String(++k); }, { track: 'text' });");
  await page.waitForTimeout(800);
  assert.ok(await page.evaluate(() => window.__pp) <= 4, 'settled');
  assert.deepEqual((await page.evaluate(() => window.Liquid.core.runtime.list().find((c) => c.id === 'w3c'))).errors, []);
  await discard('w3c');
  await page.evaluate(() => document.querySelectorAll('.pp').forEach((x) => x.remove()));
  // a callback that removes its own output: what the change removes itself stays removed (no re-run, no loop)
  await apply('w3d', "window.__w3d = 0; ctx.watch('#box', (el) => { window.__w3d++; const b = ctx.inject(el, 'append', '<b class=\\'gone\\'>x</b>'); b.remove(); });");
  await page.waitForTimeout(600);
  assert.deepEqual(await page.evaluate(() => [window.__w3d, document.querySelectorAll('#box b.gone').length]), [1, 0]);
  assert.deepEqual((await page.evaluate(() => window.Liquid.core.runtime.list().find((c) => c.id === 'w3d'))).errors, []);
  await discard('w3d');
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
await t('layouts: previews and health reports say phone (< 640 px), tablet (< 1024 px) or desktop, and the pointer', async () => {
  const at = async (width) => {
    await page.setViewportSize({ width, height: 800 });
    const r = await apply('lay', '', { css: 'h1 { outline: 1px solid rgb(4, 5, 6); }' });
    await discard('lay');
    return r.layout;
  };
  assert.deepEqual([await at(375), await at(639), await at(640), await at(1023), await at(1024), await at(1280)], ['phone', 'phone', 'tablet', 'tablet', 'desktop', 'desktop']);
  const r = await apply('lay2', '');
  assert.equal(r.pointer, await page.evaluate(() => (matchMedia('(pointer: coarse)').matches ? 'coarse' : 'fine')));
  await discard('lay2');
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
// ---------- runtime guards (round 8 X1): what the server lint can't see (computed names, data) is refused here ----------
const listed = (id) => page.evaluate((id) => window.Liquid.core.runtime.list().find((c) => c.id === id) || null, id);
await t('refused elements and attributes switch the change off with the reason, even when its code catches the error', async () => {
  const cases = [
    ["ctx.inject('head', 'append', ctx.create(['scr', 'ipt'].join(''), { text: 'window.__pwned = 1' }))", /Refused: <script> elements/],
    ["ctx.inject('head', 'append', ctx.create('link', { attrs: { rel: 'stylesheet', href: '/x.css' } }))", /Refused: <link> elements/],
    ["ctx.inject('head', 'prepend', ctx.create('base', { attrs: { href: '/' } }))", /Refused: <base> elements/],
    ["ctx.create('meta', { attrs: { 'http-equiv': 'refresh', content: '0;url=/x' } })", /Refused: <meta>/],
    ["ctx.create('IFRAME')", /Refused: <iframe>/], ["ctx.create('form')", /Refused: <form>/], ["ctx.create('object')", /Refused: <object>/],
    ["ctx.like('h1', { tag: 'embed' })", /Refused: <embed>/],
    ["const k = 'on' + 'error'; ctx.inject('body', 'append', ctx.create('img', { attrs: { [k]: 'window.__pwned = 2', src: 'data:,x' } }))", /Refused: event handler attributes \(onerror\)/],
    ["ctx.patch(ctx.$('h1'), { attrs: { onclick: 'window.__pwned = 3' } })", /Refused: event handler/],
    ["ctx.create('a', { attrs: { href: 'java\\tscript:window.__pwned = 4' } })", /Refused: javascript: URLs/],
    ["ctx.create('a', { attrs: { href: 'data:text/html,x' } })", /Refused: data: links/],
    ["ctx.create('div', { attrs: { srcdoc: 'x' } })", /Refused: srcdoc/],
    ["ctx.create('button', { attrs: { formaction: '/x' } })", /Refused: formaction/],
    ["ctx.like('h1', { attrs: { onmouseover: 'x' } })", /Refused: event handler/],
    ["try { ctx.create('script'); } catch (e) {} ctx.inject('body', 'append', ctx.create('p', { class: 'after-refusal' }));", /Refused: <script>/],
  ];
  for (const [js, re] of cases) {
    const r = await apply('g1', js);
    assert.equal(r.ok, false, js);
    assert.equal((await listed('g1')).state, 'crashed', `switched off: ${js}`);
    assert.ok(r.errors.some((e) => re.test(e.message)), `${re} in ${JSON.stringify(r.errors.map((e) => e.message))}`);
    await discard('g1');
  }
  assert.deepEqual(await page.evaluate(() => [window.__pwned, document.querySelectorAll('[data-liquid]:is(script, link, base, meta, iframe, form, object, embed), link[href="/x.css"], base, meta[http-equiv], iframe, form, .after-refusal').length]), [undefined, 0]);
  // refused in a watch callback after the change started: off at once (no five strikes)
  await apply('g2', "ctx.watch('.late-target', (el) => { ctx.inject(el, 'append', ctx.create('scr' + 'ipt')); });");
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div class="late-target"></div>'));
  await page.waitForFunction(() => (window.Liquid.core.runtime.list().find((c) => c.id === 'g2') || {}).state === 'crashed');
  await discard('g2');
  await page.evaluate(() => document.querySelector('.late-target').remove());
});
await t('markup and nodes a change inserts are parsed where nothing runs, cleaned, then inserted', async () => {
  const evil = '<img class="ev" src="data:,x" onerror="window.__pwned = 10"><script>window.__pwned = 11</script><b class="kept">ok</b><a class="js" href="javascript:window.__pwned = 12">x</a><a class="ok-link" href="https://other.example/">docs</a>'
    + '<form class="f" action="https://evil.example/"><input class="in-form"></form><iframe srcdoc="<script>parent.__pwned = 13</script>"></iframe><div class="s" srcdoc="x" onclick="x()"></div>'
    + '<svg><a class="svg-a" xlink:href="javascript:window.__pwned = 14"><text>x</text></a><animate attributeName="href" to="javascript:x"/><script>window.__pwned = 15</script></svg><template><img src="data:,y" onerror="window.__pwned = 16"></template>';
  const b64 = Buffer.from(evil).toString('base64');
  const r = await apply('g3', `const html = atob('${b64}'); ctx.inject('body', 'append', '<div class="g3">' + html + '</div>'); ctx.patch(ctx.$('#box'), { html }); ctx.inject('body', 'append', ctx.create('section', { class: 'g3c', html }));
const d = document.createElement('div'); d.className = 'g3n'; const s = document.createElement('script'); s.text = 'window.__pwned = 17'; d.appendChild(s); d.appendChild(document.createElement('i')); ctx.inject('body', 'append', d);
const s2 = document.createElement('script'); s2.text = 'window.__pwned = 18'; ctx.inject('body', 'append', [s2, '<u class="arr">u</u>']);`);
  await page.waitForTimeout(400); // (an image error would have fired by now)
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.ok((r.environment || []).some((e) => e.kind === 'sanitized' && /<script>/.test(e.message)), JSON.stringify(r.environment));
  const st = await page.evaluate(() => ({
    pwned: window.__pwned, scripts: document.querySelectorAll('.g3 script, #box script, .g3c script, .g3n script').length,
    kept: document.querySelectorAll('.g3 b.kept, #box b.kept, .g3c b.kept').length, imgs: document.querySelectorAll('.g3 img.ev:not([onerror])').length,
    jsHref: document.querySelector('.g3 a.js').hasAttribute('href'), okLink: document.querySelector('.g3 a.ok-link').getAttribute('href'),
    form: document.querySelectorAll('.g3 form').length, inForm: document.querySelectorAll('.g3 input.in-form').length, iframe: document.querySelectorAll('iframe').length,
    div: document.querySelector('.g3 .s').attributes.length, svgA: document.querySelector('.g3 .svg-a').hasAttribute('xlink:href'), anim: document.querySelector('.g3 animate').hasAttribute('attributeName'),
    tplImg: document.querySelector('.g3 template').content.querySelector('img').hasAttribute('onerror'), node: document.querySelectorAll('.g3n i').length, arr: document.querySelectorAll('u.arr').length,
  }));
  assert.deepEqual(st, { pwned: undefined, scripts: 0, kept: 3, imgs: 1, jsHref: false, okLink: 'https://other.example/', form: 0, inForm: 1, iframe: 0, div: 1, svgA: false, anim: false, tplImg: false, node: 1, arr: 1 });
  await discard('g3');
  assert.equal(await page.evaluate(() => [document.querySelectorAll('.g3, .g3c, .g3n, u.arr').length, document.getElementById('box').textContent].join('|')), '0|hello');
  // tables, selects and SVG still parse as they would in place
  await apply('g4', "ctx.inject('#t tbody', 'append', '<tr class=\"g4\"><td>a</td><td>b</td></tr>'); ctx.patch(ctx.$('#t thead tr'), { html: '<th>X</th><th>Y</th>' });");
  assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('#t tbody tr.g4 td').length, document.querySelector('#t thead tr').textContent]), [2, 'XY']);
  await discard('g4');
});
await t('a change\'s links leave the app only on a real click; ctx.click presses the app\'s own buttons, never a link to another site', async () => {
  await page.evaluate(() => { window.__btn = 0; document.body.insertAdjacentHTML('beforeend', '<button id="appbtn" type="button">x</button><a id="ext" href="https://other.example/">ext</a>'); document.getElementById('appbtn').addEventListener('click', () => { window.__btn++; }); document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('a')) { window.__seen = e.defaultPrevented; e.preventDefault(); } }); });
  const r = await apply('g5', `const a = ctx.create('a', { class: 'g5', attrs: { href: 'https://other.example/?q=' + document.title }, text: 'go' }); ctx.inject('body', 'append', a);
window.__r1 = a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
const loose = ctx.create('a', { attrs: { href: 'https://other.example/y' } }); window.__r2 = loose.dispatchEvent(new MouseEvent('click', { cancelable: true }));
const html = ctx.inject('body', 'append', '<p class="g5p"><a href="//other.example/z">z</a></p>'); window.__r3 = html.querySelector('a').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
const same = ctx.create('a', { attrs: { href: '#same-place' } }); window.__r4 = same.dispatchEvent(new MouseEvent('click', { cancelable: true }));
const patched = ctx.$('#ext'); ctx.patch(patched, { attrs: { href: 'https://other.example/patched' } }); window.__r5 = patched.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
ctx.click('#appbtn'); ctx.click(ctx.$('#appbtn'));`);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(await page.evaluate(() => [window.__r1, window.__r2, window.__r3, window.__r4, window.__r5, window.__btn]), [false, false, false, true, false, 2]);
  await page.click('a.g5'); // a real click is the person's: never cancelled by Liquid
  assert.equal(await page.evaluate(() => window.__seen), false);
  const r2 = await apply('g6', "ctx.click('#ext')");
  assert.equal((await listed('g6')).state, 'crashed'); assert.ok(r2.errors.some((e) => /does not follow links to other sites/.test(e.message)));
  await discard('g5'); await discard('g6');
});
await t('buttons a change makes never send the page\'s form (WebForms, JSF, SharePoint pages wrap everything in one)', async () => {
  await page.evaluate(() => { window.__submits = 0; document.body.insertAdjacentHTML('beforeend', '<form id="wf"><div id="wfbox"></div><input id="wfsubmit" type="submit" class="btn" value="Save"><button id="wfbutton" class="btn2">Go</button></form>'); document.getElementById('wf').addEventListener('submit', (e) => { e.preventDefault(); window.__submits++; }); });
  await apply('g7', "ctx.inject('#wfbox', 'append', [ctx.create('button', { class: 'g7a', text: 'A' }), ctx.like('#wfsubmit', { attrs: { value: 'B' } }), ctx.like('#wfbutton', { text: 'C' }), ctx.like('.btn2', { tag: 'button', text: 'D', attrs: { class: 'g7d' } }), ctx.create('button', { class: 'g7s', text: 'S', attrs: { type: 'submit' } })]);");
  const types = await page.evaluate(() => Array.from(document.querySelectorAll('#wfbox > *')).map((b) => `${b.tagName.toLowerCase()}:${b.type}`));
  assert.deepEqual(types, ['button:button', 'input:button', 'button:button', 'button:button', 'button:submit']);
  for (const sel of ['.g7a', '#wfbox input', '#wfbox button:nth-child(3)', '.g7d']) await page.click(sel);
  assert.equal(await page.evaluate(() => window.__submits), 0);
  await page.click('.g7s'); // an explicit type stands
  assert.equal(await page.evaluate(() => window.__submits), 1);
  await discard('g7');
  await page.evaluate(() => document.getElementById('wf').remove());
});
await t('a 2,000-row table replaced after the column was added gets it on every row (a sliced full scan finishes)', async () => {
  const rows = (k) => Array.from({ length: 2000 }, (_, i) => `<tr><td>B${k}-${i}</td><td>$${i}</td></tr>`).join('');
  await page.evaluate((html) => document.body.insertAdjacentHTML('beforeend', `<table id="big"><thead><tr><th>ID</th><th>Amount</th></tr></thead><tbody>${html}</tbody></table>`), rows(0));
  await apply('g8', "ctx.table('#big').addColumn('Twice', (row) => String(row.number('Amount') * 2), { className: 'twice' });");
  await page.waitForFunction(() => document.querySelectorAll('#big td.twice').length === 2000, null, { timeout: 20000 });
  await page.waitForTimeout(3000);
  await page.evaluate((html) => { document.querySelector('#big tbody').innerHTML = html; }, rows(1));
  await page.waitForFunction(() => document.querySelectorAll('#big tbody tr').length === 2000 && document.querySelectorAll('#big td.twice').length === 2000, null, { timeout: 20000 });
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#big td.twice').length), 2000);
  assert.equal(await page.evaluate(() => document.querySelector('#big tbody tr:last-child td.twice').textContent), '3998');
  await discard('g8');
  assert.equal(await page.evaluate(() => document.querySelectorAll('#big .twice').length), 0);
  await page.evaluate(() => document.getElementById('big').remove());
});
// ---------- the independent review's findings (round 8 B9, B10, B11, S4) ----------
await t('B9: a tag or attribute that answers differently the second time is checked and used from one reading', async () => {
  const r = await apply('r1', `const t = { n: 0, toString() { return this.n++ ? ['scr', 'ipt'].join('') : 'div'; } };
const s = ctx.create(t, { text: 'window.__pwned = 20' }); document.body.appendChild(s); window.__made = s.localName;
const t2 = { n: 0, toString() { return this.n++ ? 'iframe' : 'span'; } }; window.__liked = ctx.like('h1', { tag: t2 }).localName;
const a = { n: 0, get href() { return this.n++ ? 'javascript:window.__pwned = 21' : '/ok'; } }; const link = ctx.create('a', { attrs: a }); window.__href = link.getAttribute('href');
const v = { n: 0, toString() { return this.n++ ? 'javascript:window.__pwned = 22' : '/fine'; } }; ctx.patch(ctx.$('#box'), { attrs: { 'data-x': v } }); window.__dx = ctx.$('#box').getAttribute('data-x');
const spec = { n: 0, get attrs() { return this.n++ ? { onclick: 'window.__pwned = 23' } : { title: 'x' }; } }; ctx.patch(ctx.$('#box'), spec);`);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(await page.evaluate(() => [window.__pwned, window.__made, window.__liked, window.__href, window.__dx, document.getElementById('box').getAttribute('onclick')]), [undefined, 'div', 'span', '/ok', '/fine', null]);
  await discard('r1');
  await page.evaluate(() => { for (const el of document.querySelectorAll('body > div[data-liquid]')) el.remove(); });
});
await t('S4: the change\'s own timers take functions only: a string of code switches the change off and never runs', async () => {
  for (const js of ["const code = ['window.__pwned', '= 24'].join(' '); setTimeout(code, 0);", "setInterval(String.fromCharCode(119) + 'indow.__pwned = 25', 5);", 'requestAnimationFrame(\'window.__pwned = 26\');', 'queueMicrotask(\'window.__pwned = 27\');']) {
    const r = await apply('r2', js);
    assert.equal(r.ok, false, js);
    assert.ok(r.errors.some((e) => /Refused: \w+ needs a function/.test(e.message)), JSON.stringify(r.errors));
    await discard('r2');
  }
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
});
await t('B10: markup from the app\'s data loads nothing from other sites through <style>, style attributes or srcset (an <img src> stays)', async () => {
  const far = 'http://127.0.0.1:9';
  const html = `<b class="r3b">Great</b><style>input[value^=s3]{background:url(${far}/css-leak)}</style><img class="r3i" src="${far}/a.png" srcset="${far}/srcset-leak 1x"><div class="r3d" style="background:url(${far}/style-leak)">x</div><div class="r3e" style="background: u\\72l('${far}/escaped')">y</div><div class="r3f" style="color: rgb(1, 2, 3)">z</div><img class="r3g" srcset="/local.png 1x">`;
  const r = await apply('r3', `ctx.inject('body', 'append', '<section class="r3">' + ${JSON.stringify(html)} + '</section>');
ctx.inject('body', 'append', ctx.create('style', { class: 'r3own', text: '.r3b { color: rgb(9, 9, 9); }' }));
ctx.inject('body', 'append', ctx.create('style', { class: 'r3far', text: '.r3b { background: url(${far}/own-leak); }' }));`);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.ok((r.environment || []).some((e) => e.kind === 'sanitized'), JSON.stringify(r.environment));
  const st = await page.evaluate(() => ({ style: document.querySelectorAll('.r3 style').length, srcset: document.querySelector('.r3i').hasAttribute('srcset'), src: document.querySelector('.r3i').getAttribute('src'), d: document.querySelector('.r3d').hasAttribute('style'), e: document.querySelector('.r3e').hasAttribute('style'), f: document.querySelector('.r3f').getAttribute('style'), g: document.querySelector('.r3g').getAttribute('srcset'), own: document.querySelectorAll('style.r3own').length, far: document.querySelectorAll('style.r3far').length }));
  assert.deepEqual(st, { style: 0, srcset: false, src: 'http://127.0.0.1:9/a.png', d: false, e: false, f: 'color: rgb(1, 2, 3)', g: '/local.png 1x', own: 1, far: 0 });
  await discard('r3');
});
await t('B11: ctx.click never sends a form to another site: through a child of the button, a label, or a button of an unknown type', async () => {
  await page.evaluate(() => {
    window.__sub = 0;
    document.body.insertAdjacentHTML('beforeend', '<form id="ff" action="http://127.0.0.1:9/x"><button id="ffb"><span id="ffs">Go</span></button><input id="ffi" type="submit"><label id="ffl" for="ffi">Send</label><button id="ffw" type="weird">W</button><button id="ffok" type="button">ok</button></form>');
    document.getElementById('ff').addEventListener('submit', (e) => { e.preventDefault(); window.__sub++; });
    document.getElementById('ffok').addEventListener('click', () => { window.__ok = 1; });
  });
  for (const sel of ['#ffs', '#ffl', '#ffw', '#ffb']) {
    const r = await apply('r4', `ctx.click('${sel}')`);
    assert.equal(r.ok, false, sel);
    assert.ok(r.errors.some((e) => /does not send forms to other sites/.test(e.message)), `${sel}: ${JSON.stringify(r.errors)}`);
    await discard('r4');
  }
  const ok = await apply('r5', "ctx.click('#ffok')");
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(await page.evaluate(() => [window.__sub, window.__ok]), [0, 1]);
  await discard('r5');
  await page.evaluate(() => document.getElementById('ff').remove());
});
await browser.close();
console.log(`runtime: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
