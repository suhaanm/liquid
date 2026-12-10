// Layouts (phone / tablet / desktop) in a real browser, no Liquid server needed: health reports say which layout and
// pointer they come from; what held on a desktop never counts as gone on a phone; a resize or rotation into another
// layout is checked once it settles (and a check it interrupts concludes nothing); resizes within a layout cost
// nothing. BROWSER=firefox|webkit runs it there.
import { launchBrowser, BROWSER } from './helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = fs.readFileSync(path.join(root, 'dist/liquid.js'), 'utf8');
const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
// The app renders a sidebar on wide screens and a bottom bar on narrow ones (useMediaQuery / Hidden in UI kits).
const state = { bottomnav: true };
const app = () => `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0">
  <div id="root"></div>
  <script>
    const mq = matchMedia('(min-width: 900px)');
    const render = () => { document.getElementById('root').innerHTML = mq.matches
      ? '<div style="display:flex"><nav id="sidebar" style="width:220px"><a href="/a">A</a></nav><main><h1>Orders</h1></main></div>'
      : '<main><h1>Orders</h1></main>${state.bottomnav ? '<nav id="bottomnav"><a href="/a">A</a></nav>' : ''}'; };
    render(); mq.addEventListener('change', render);
  </script></body></html>`;
await context.route('http://app.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: app() }));
const page = await context.newPage();
const boot = async () => {
  await page.goto('http://app.test/app');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => {
    window.Liquid.init({ server: 'http://127.0.0.1:9', project: 'layouts', widget: false });
    const rt = window.Liquid.core.runtime;
    window.__health = [];
    const emit = rt.emit; rt.emit = (type, data) => { if (type === 'health') window.__health.push(data); return emit(type, data); };
  });
};
const rt = (fn, arg) => page.evaluate(fn, arg);
const health = (id) => rt((id) => window.__health.filter((h) => h.id === id), id);
const waitHealth = (id, n, timeout = 15000) => page.waitForFunction(({ id, n }) => window.__health.filter((h) => h.id === id).length >= n, { id, n }, { timeout });
// A change made on a desktop: tints the sidebar, watches its links.
const sidebar = { id: 'side', title: 'side', enabled: true, status: 'active', version: { version: 1, routes: ['/app'], css: '#sidebar { background: rgb(1, 2, 3); }',
  js: "ctx.watch('#sidebar a', (a) => ctx.patch(a, { attrs: { title: 'go' } }));",
  anchors: [{ selector: '#sidebar' }], checks: [{ type: 'style', selector: '#sidebar', property: 'background-color', equals: 'rgb(1, 2, 3)' }] } };
const bottom = { id: 'bottom', title: 'bottom', enabled: true, status: 'active', version: { version: 1, routes: ['/app'], css: '#bottomnav { background: rgb(3, 2, 1); }', js: '', anchors: [{ selector: '#bottomnav' }], checks: [] } };
const setChanges = (list) => rt((list) => window.Liquid.core.runtime.setChanges(list), list);

let n = 0;
const t = async (name, fn) => { try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

await boot();
await rt(() => { try { localStorage.clear(); } catch (_) {} });

await t('health reports carry the layout and pointer they were seen at', async () => {
  await setChanges([sidebar]);
  await waitHealth('side', 1);
  const [h] = await health('side');
  const coarse = await rt(() => matchMedia('(pointer: coarse)').matches);
  assert.equal(h.status, 'ok', JSON.stringify(h));
  assert.equal(h.layout, 'desktop'); assert.equal(h.pointer, coarse ? 'coarse' : 'fine');
});

await t('what held on a desktop is never reported gone on a phone; the phone counts on its own', async () => {
  // a second desktop view: the sidebar's link (watched by the change) is now established on the desktop
  await boot(); await setChanges([sidebar]); await waitHealth('side', 1);
  assert.equal((await health('side'))[0].status, 'ok');
  // the same person on a phone-sized window (a new page view)
  await page.setViewportSize({ width: 390, height: 844 });
  await boot(); await setChanges([sidebar]); await waitHealth('side', 1);
  const [h] = await health('side');
  assert.equal(h.layout, 'phone');
  // the explicit anchor is missing here, but was never seen at this layout: reported, marked not established (a
  // layout variant for the server to sort out), and no implicit selector or check from the desktop counts as gone
  assert.equal(h.status, 'broken');
  assert.deepEqual(h.missing.map((m) => [m.selector, !!m.implicit, m.established]), [['#sidebar', false, false]]);
  assert.ok(!h.failedChecks && !h.dead, JSON.stringify(h));
});

await t('rotating into another layout is checked once it settles; resizes within a layout cost nothing', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(); await setChanges([sidebar, bottom]); await waitHealth('side', 1); await waitHealth('bottom', 1);
  // within the desktop layout: no new checks
  for (const w of [1250, 1200, 1100, 1300]) { await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(80); }
  await page.waitForTimeout(1200);
  assert.equal((await health('side')).length, 1, 'no re-check while the layout stays the same');
  // into a phone layout (a rotation, a narrowed window): one check per change, at the new layout, after it settles
  for (const w of [900, 700, 500, 390]) { await page.setViewportSize({ width: w, height: 844 }); await page.waitForTimeout(60); }
  await waitHealth('bottom', 2);
  const b = (await health('bottom')).pop();
  assert.equal(b.layout, 'phone'); assert.equal(b.status, 'ok', JSON.stringify(b));
  await waitHealth('side', 2);
  assert.equal((await health('side')).pop().layout, 'phone');
  await page.waitForTimeout(800);
  assert.equal((await health('bottom')).length, 2, 'one check for the new layout, not one per resize event');
});

await t('a check a layout change interrupts concludes nothing for the old layout', async () => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot();
  // an anchor that never shows up keeps the desktop check waiting; the window turns into a phone meanwhile
  await setChanges([{ ...bottom, id: 'late', version: { ...bottom.version, anchors: [{ selector: '.never' }] } }]);
  await page.waitForTimeout(1500);
  await page.setViewportSize({ width: 390, height: 844 });
  await waitHealth('late', 1, 20000);
  const all = await health('late');
  assert.ok(all.every((h) => h.layout === 'phone'), JSON.stringify(all.map((h) => h.layout)));
});

await t('an anchor that held on the phone and is gone is marked established', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (let view = 0; view < 2; view++) { await boot(); await setChanges([bottom]); await waitHealth('bottom', 1); assert.equal((await health('bottom'))[0].status, 'ok'); }
  state.bottomnav = false;
  await boot(); await setChanges([bottom]); await waitHealth('bottom', 1, 20000);
  state.bottomnav = true;
  const [h] = await health('bottom');
  assert.equal(h.status, 'broken'); assert.equal(h.layout, 'phone');
  assert.deepEqual(h.missing.map((m) => [m.selector, m.established]), [['#bottomnav', true]]);
});

await t('a preview report says which layout it was tested at', async () => {
  await page.setViewportSize({ width: 800, height: 900 });
  await boot();
  const r = await rt(() => window.Liquid.core.runtime.preview({ id: 'pv', title: 'pv', version: { version: 1, routes: ['**'], css: 'h1 { color: rgb(9, 9, 9); }', js: '', anchors: [{ selector: 'h1' }], checks: [] } }, { settle: 500, checkTimeout: 500 }));
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.layout, 'tablet'); assert.ok(['fine', 'coarse'].includes(r.pointer));
  assert.ok(!r.layoutChanged);
});

await t('the health memory stays bounded however many pages and layouts are visited', async () => {
  const size = await rt(() => {
    let max = 0;
    try { for (const k of Object.keys(localStorage)) if (k.startsWith('liquid:seen:')) max = Math.max(max, Object.keys(JSON.parse(localStorage.getItem(k)).p).length); } catch (_) { return 0; }
    return max;
  });
  assert.ok(size <= 12, `entries: ${size}`);
});

await browser.close();
console.log(`layouts (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
