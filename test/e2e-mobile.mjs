// Liquid on phones, in a real browser (BROWSER=chromium | firefox | webkit) with a phone's screen and touch: pointing at
// something by tapping (the app's own touch handlers never fire, Cancel is tappable, scrolling still scrolls), the orb
// under a finger (a wobbly tap opens it, a cancelled drag snaps back and it keeps clear of bars again), the field
// focused inside the tap that opens the panel (iOS raises the keyboard only then), the safe areas of a notched screen,
// sheets that don't scroll the page, and the owner dashboard at 390 px wide (nothing wider than the screen, the drawer
// as a full-screen sheet, 16 px fields). Chromium alone can fake a finger's exact moves and a notch (DevTools
// protocol): those checks run there. axe-core checks the phone views when AXE_CORE (or node_modules/axe-core) is there.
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
const CHROMIUM = BROWSER === 'chromium' || BROWSER === 'chrome' || BROWSER === 'msedge';
const quiet = { log() {}, warn() {}, error() {}, event() {} };
const mock = async ({ call }) => {
  const out = await call('submit_change', { title: 'Bigger heading', summary: 'The heading is bigger.', routes: ['**'], css: 'h1 { font-size: 40px; }', js: "ctx.watch('h1', (el) => { el.dataset.big = '1'; });", checks: [{ type: 'exists', selector: 'h1' }] });
  return /PASSED/.test(out) ? 'Done.' : 'fail';
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-mobile-'));
const cfg = resolveConfig({ project: 'mob', origins: ['http://127.0.0.1:*'], identity: { mode: 'open', owners: ['olga'] }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(0, '127.0.0.1');
const page = (user) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Orders</title></head>
<body style="margin:0;font:16px system-ui">
<header style="padding:12px;background:#eee"><button id="menu" style="padding:12px">☰ Menu</button></header>
<main style="padding:16px"><h1>Orders</h1><a id="link" href="#elsewhere">Go elsewhere</a>
<div id="swipe" style="margin-top:20px;height:120px;background:#def">carousel</div><div style="height:2400px"></div></main>
<script>
window.__log = [];
document.getElementById('menu').addEventListener('touchend', () => __log.push('menu touchend'));
document.getElementById('menu').addEventListener('click', () => __log.push('menu click'));
document.getElementById('swipe').addEventListener('touchstart', () => __log.push('carousel touchstart'));
document.getElementById('swipe').addEventListener('pointerup', () => __log.push('carousel pointerup'));
</script>
<script src="${LIQ}/liquid.js" data-project="mob" data-debug data-user-id="${user}"></script></body></html>`;
const app = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(page((u.searchParams.get('user') || 'pat').replace(/[^\w.-]/g, ''))); });
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const browser = await launchBrowser();
// A phone: 390×844 with touch (Firefox can't emulate a mobile browser, only touch).
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, ...(BROWSER === 'firefox' ? {} : { isMobile: true }) };
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const W = (p, sel) => p.locator(`liquid-widget ${sel}`);
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && document.querySelector('liquid-widget'), null, { timeout: 20000 });
const isOpen = (p) => p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').classList.contains('open'));
const orbBox = (p) => p.evaluate(() => { const r = document.querySelector('liquid-widget').shadowRoot.querySelector('.orb').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, right: innerWidth - r.right, bottom: innerHeight - r.bottom }; });
let people = 0;
async function phonePage(opts = {}) {
  const ctx = await browser.newContext({ ...PHONE, ...(opts.ctx || {}) });
  if (opts.init) await ctx.addInitScript(opts.init);
  const p = await ctx.newPage();
  p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
  const cdp = CHROMIUM ? await ctx.newCDPSession(p) : null;
  if (cdp && opts.insets) await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: opts.insets });
  await p.goto(`${APP}/?user=${opts.user || `m${++people}-${Date.now().toString(36)}`}`); await ready(p);
  await W(p, '[data-el=launcher]').waitFor({ state: 'attached' }); await p.waitForTimeout(900); // (the orb settles after its first look around)
  return { p, ctx, cdp };
}
const tap = async (p, locator) => { const b = await locator.boundingBox(); await p.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2); };
const finger = (cdp, type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y]) => ({ x, y, radiusX: 6, radiusY: 6, force: 1 })) });
async function axe(p, scope, label) {
  if (!AXE) return [];
  if (!(await p.evaluate(() => !!window.axe))) await p.addScriptTag({ path: AXE });
  await p.waitForFunction(() => [document, document.querySelector('liquid-widget') && document.querySelector('liquid-widget').shadowRoot].every((r) => !r || !r.getAnimations || r.getAnimations().every((a) => a.playState !== 'running')), null, { timeout: 3000 }).catch(() => {});
  const found = await p.evaluate(async (inWidget) => (await window.axe.run(inWidget ? { include: [['liquid-widget']] } : document, { resultTypes: ['violations'] })).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((x) => x.target.join(' ')).join(' | ')}`), scope === 'widget');
  if (found.length) console.log(`   axe ${label}: ${found.join('; ')}`);
  return found;
}

await t('the field takes focus inside the tap that opens the panel (iOS raises the keyboard only then)', async () => {
  const { p, ctx } = await phonePage({ init: () => {
    // what is focused right after the tap's pointerup, before any timer runs (the hidden field that holds the keyboard
    // while the panel's code loads, on the first open, is "keep")
    window.addEventListener('pointerup', () => setTimeout(() => { const h = document.querySelector('liquid-widget'); const a = h && h.shadowRoot.activeElement; window.__afterTap = a ? (a.classList.contains('keep') ? 'keep' : a.getAttribute('data-el')) : null; }, 0), true);
  } });
  const inInput = () => p.waitForFunction(() => { const a = document.querySelector('liquid-widget').shadowRoot.activeElement; return a && a.getAttribute('data-el') === 'input'; }, null, { timeout: 10000 });
  await tap(p, W(p, '[data-el=launcher]'));
  await p.waitForFunction(() => window.__afterTap !== undefined);
  assert.ok(['keep', 'input'].includes(await p.evaluate(() => window.__afterTap)), 'a field has focus inside the tap');
  await inInput();
  // once the panel is here, its own field takes focus inside the tap
  await p.evaluate(() => { window.__afterTap = undefined; window.Liquid.close(); });
  await p.waitForFunction(() => !document.querySelector('liquid-widget').shadowRoot.querySelector('.lq.open'));
  await tap(p, W(p, '[data-el=launcher]'));
  await p.waitForFunction(() => window.__afterTap !== undefined);
  assert.equal(await p.evaluate(() => window.__afterTap), 'input');
  assert.deepEqual(p.errors, []);
  await ctx.close();
});

await t('pointing at something by tapping: the app\'s touch handlers never fire, Cancel is tappable, a tap picks', async () => {
  const { p, ctx } = await phonePage();
  await tap(p, W(p, '[data-el=launcher]')); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
  await tap(p, W(p, '[data-el=point]')); await W(p, '.pick-hint').waitFor();
  const coarse = await p.evaluate(() => matchMedia('(pointer: coarse)').matches);
  assert.match(await W(p, '.pick-hint').textContent(), coarse ? /Tap what you mean/ : /Click what you mean/);
  // Cancel, without a keyboard
  await tap(p, W(p, '[data-el=pick-cancel]'));
  await W(p, '.pick-hint').waitFor({ state: 'detached' });
  assert.equal(await W(p, '.tag.mono').count(), 0, 'nothing picked');
  // a tap on the app's menu button picks it; its touchend and click handlers never run
  if (!(await isOpen(p))) { await tap(p, W(p, '[data-el=launcher]')); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' }); }
  await tap(p, W(p, '[data-el=point]')); await W(p, '.pick-hint').waitFor();
  await p.evaluate(() => { window.__log = []; });
  await tap(p, p.locator('#menu'));
  await W(p, '.tag.mono').waitFor();
  assert.match(await W(p, '.tag.mono').textContent(), /☰ Menu/);
  await p.waitForTimeout(300);
  assert.deepEqual(await p.evaluate(() => window.__log), [], 'the app never heard the tap');
  // a carousel (touchstart / pointerup handlers) stays still too
  await tap(p, W(p, '[data-el=unpick]'));
  await tap(p, W(p, '[data-el=point]')); await W(p, '.pick-hint').waitFor();
  await tap(p, p.locator('#swipe'));
  await W(p, '.tag.mono').waitFor();
  assert.deepEqual(await p.evaluate(() => window.__log), []);
  assert.deepEqual(p.errors, []);
  await ctx.close();
});

if (CHROMIUM) {
  await t('a finger that moves while pointing is scrolling: the page scrolls and nothing is picked', async () => {
    const { p, ctx, cdp } = await phonePage();
    const swipe = async () => { await finger(cdp, 'touchStart', [[200, 600]]); for (let y = 580; y >= 300; y -= 20) await finger(cdp, 'touchMove', [[200, y]]); await finger(cdp, 'touchEnd', []); await p.waitForTimeout(400); };
    // Whether a synthesized swipe scrolls at all depends on the browser build (it doesn't on some headless macOS
    // runners): a swipe without the picker first tells; what Liquid controls is never cancelling the finger's moves.
    await swipe(); const scrolls = await p.evaluate(() => scrollY) > 50; await p.evaluate(() => scrollTo(0, 0)); await p.waitForTimeout(200);
    await p.evaluate(() => { window.__blocked = 0; addEventListener('touchmove', (e) => { if (e.defaultPrevented) window.__blocked++; }, { passive: true }); });
    await tap(p, W(p, '[data-el=launcher]')); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
    await tap(p, W(p, '[data-el=point]')); await W(p, '.pick-hint').waitFor();
    await swipe();
    assert.equal(await p.evaluate(() => window.__blocked), 0, 'no touchmove was cancelled');
    if (scrolls) assert.ok(await p.evaluate(() => scrollY) > 50, 'the page scrolled');
    else console.log('  (this browser does not scroll on synthesized swipes: checked that nothing cancels them)');
    assert.equal(await W(p, '.pick-hint').count(), 1, 'still choosing');
    await tap(p, W(p, '[data-el=pick-cancel]'));
    await ctx.close();
  });

  await t('the orb under a finger: a wobbly tap opens it, a cancelled drag snaps back and it keeps clear of bars again', async () => {
    const { p, ctx, cdp } = await phonePage();
    let o = await orbBox(p);
    await finger(cdp, 'touchStart', [[o.x, o.y]]); await finger(cdp, 'touchMove', [[o.x + 5, o.y + 3]]); await finger(cdp, 'touchEnd', []);
    await p.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').classList.contains('open'), null, { timeout: 3000 });
    await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); await p.waitForTimeout(300);
    o = await orbBox(p);
    const home = { right: Math.round(o.right), bottom: Math.round(o.bottom) };
    await finger(cdp, 'touchStart', [[o.x, o.y]]); await finger(cdp, 'touchMove', [[o.x - 60, o.y - 200]]); await finger(cdp, 'touchMove', [[o.x - 120, o.y - 300]]); await finger(cdp, 'touchCancel', []);
    await p.waitForTimeout(300);
    const back = await orbBox(p);
    assert.deepEqual({ right: Math.round(back.right), bottom: Math.round(back.bottom) }, home, 'back in its corner');
    assert.equal(await isOpen(p), false);
    // a bar the app puts where the orb sits is avoided again
    await p.evaluate(() => { const b = document.createElement('div'); b.textContent = 'We use cookies'; b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;height:120px;background:#333;color:#fff'; document.body.appendChild(b); });
    await p.waitForFunction(() => { const r = document.querySelector('liquid-widget').shadowRoot.querySelector('.orb').getBoundingClientRect(); return innerHeight - r.bottom > 120; }, null, { timeout: 8000 });
    await ctx.close();
  });

  await t('a notched screen: the orb, the picker\'s hint and toasts stay inside the safe area', async () => {
    const { p, ctx } = await phonePage({ insets: { top: 47, bottom: 34, left: 0, right: 0 } });
    const o = await orbBox(p);
    assert.ok(o.bottom >= 34 + 20 - 1, `orb ${o.bottom}px from the bottom`);
    await p.evaluate(() => window.Liquid.core.ev.emit('toast', { message: 'Saved' }));
    await W(p, '[data-el=toast]').first().waitFor();
    await p.waitForTimeout(500); // (after its rise)
    const tb = await W(p, '[data-el=toast]').first().evaluate((e) => innerHeight - e.getBoundingClientRect().bottom);
    assert.ok(tb >= 34 + 24 - 1, `toast ${tb}px from the bottom`);
    await tap(p, W(p, '[data-el=launcher]')); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
    await tap(p, W(p, '[data-el=point]')); await W(p, '.pick-hint').waitFor();
    const top = await W(p, '.pick-hint').evaluate((e) => e.getBoundingClientRect().top);
    assert.ok(top >= 47 + 16 - 1, `hint at ${top}px`);
    await ctx.close();
  });
}

await t('sheets keep their scrolling to themselves, and keep a few rows in landscape with the keyboard up', async () => {
  const { p, ctx } = await phonePage();
  await tap(p, W(p, '[data-el=launcher]')); await W(p, '[data-el=suggestion]').first().waitFor();
  assert.equal(await W(p, '.sheet').evaluate((e) => getComputedStyle(e).overscrollBehaviorY || getComputedStyle(e).overscrollBehavior), 'contain');
  if (await p.evaluate(() => matchMedia('(pointer: coarse)').matches)) {
    // landscape with the on-screen keyboard: 180 px of visual viewport
    await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').style.setProperty('--vvh', '180px'));
    assert.ok(await W(p, '.sheet').evaluate((e) => parseFloat(getComputedStyle(e).maxHeight)) >= 112);
  }
  assert.deepEqual(await axe(p, 'widget', 'phone widget'), []);
  await ctx.close();
});

await t('the owner dashboard on a phone: nothing wider than the screen, the drawer as a full-screen sheet, 16 px fields', async () => {
  // a change for everyone to look at
  const { p: w, ctx: wc } = await phonePage({ user: 'olga' });
  await tap(w, W(w, '[data-el=launcher]')); await W(w, '[data-el=input]').fill('make the heading bigger'); await W(w, '[data-el=input]').press('Enter');
  await W(w, '[data-el=keep]').waitFor({ timeout: 20000 }); await W(w, '[data-el=keep]').click(); await W(w, '[data-el=toast]').first().waitFor();
  await wc.close();
  const ctx = await browser.newContext({ ...PHONE, bypassCSP: true });
  // an old dashboard kept the admin token in localStorage: it moves to this tab and leaves localStorage
  await ctx.addInitScript((tok) => { if (!sessionStorage.getItem('liquid:admin') && !window.__seeded) { localStorage.setItem('liquid:admin', tok); window.__seeded = true; } }, liquid.adminToken);
  const p = await ctx.newPage(); const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  // (approvals and the audit log as a server with them would answer)
  await p.route(/\/v1\/admin\/approvals/, (route) => route.fulfill({ json: { approvals: [{ changeId: 'x1', title: 'A long title for a change that someone asked to apply for everyone in the app', version: 2, kind: 'version', requestedBy: 'oscar', requestedAt: Date.now() - 3600e3, approvals: [], approvalsNeeded: 1, audience: null, code: { css: `.a-very-long-selector-name-that-goes-on-and-on > .and-on-and-on-and-on { background: linear-gradient(90deg, red, orange, yellow, green, blue, indigo, violet); }`, js: '', routes: ['/'] }, current: { css: '', js: '', routes: ['/'] } }] } }));
  await p.goto(`${LIQ}/dashboard`); await p.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  assert.equal(await p.evaluate(() => localStorage.getItem('liquid:admin')), null, 'gone from localStorage');
  assert.ok(await p.evaluate(() => sessionStorage.getItem('liquid:admin')), 'kept for this tab');
  // (a phone's layout viewport grows to fit what overflows, so the screen's own width is the measure)
  const fits = () => p.evaluate(() => document.documentElement.scrollWidth <= 391);
  const found = [];
  for (const route of ['overview', 'changes', 'approvals', 'runs', 'people', 'hooks', 'audit', 'settings']) {
    await p.goto(`${LIQ}/dashboard#/${route}`); await p.locator('.ph h1').waitFor(); await p.waitForTimeout(600);
    assert.ok(await fits(), `${route} fits the screen`);
    found.push(...(await axe(p, 'page', `phone ${route}`)).map((v) => `${route}: ${v}`));
  }
  // the approval's buttons are on the screen
  await p.goto(`${LIQ}/dashboard#/approvals`); await p.locator('.approval button', { hasText: 'Approve' }).waitFor();
  const ap = await p.locator('.approval button', { hasText: 'Approve' }).boundingBox();
  assert.ok(ap.x >= 0 && ap.x + ap.width <= 390, `Approve at ${ap.x}`);
  // the change's drawer covers the screen, its tools and Close are reachable
  await p.goto(`${LIQ}/dashboard#/changes`); await p.locator('tbody tr.click').first().waitFor();
  await p.locator('tbody tr.click').first().click(); await p.locator('.drawer.on [role=tab]').first().waitFor(); await p.waitForTimeout(500);
  const dr = await p.locator('.drawer').boundingBox();
  assert.ok(Math.round(dr.x) === 0 && Math.round(dr.width) === 390, `drawer ${dr.x} ${dr.width}`);
  for (const sel of ['.dh button[aria-label=Close]', '.dtools .icon-btn >> nth=-1']) {
    const b = await p.locator(`.drawer ${sel}`).boundingBox();
    assert.ok(b && b.x >= 0 && b.x + b.width <= 390, `${sel} on screen (${b && b.x})`);
  }
  found.push(...(await axe(p, 'page', 'phone drawer')).map((v) => `drawer: ${v}`));
  await p.keyboard.press('Escape');
  // fields big enough that iOS doesn't zoom in (on a touch screen)
  if (await p.evaluate(() => matchMedia('(pointer: coarse)').matches)) {
    await p.waitForFunction(() => !document.querySelector('.drawer.on'));
    await p.goto(`${LIQ}/dashboard#/settings`); await p.waitForFunction(() => document.querySelector('.card.ai .in'), null, { timeout: 15000 });
    assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('.card.ai .in')).fontSize), '16px');
  }
  assert.deepEqual(found, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

await t('an owner power asked for by the page waits on a sheet that fits the phone; a tap on its Confirm goes ahead', async () => {
  const { p, ctx } = await phonePage({ user: 'olga' });
  await tap(p, W(p, '[data-el=launcher]')); await W(p, '[data-el=input]').fill('bigger heading'); await W(p, '[data-el=input]').press('Enter');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await tap(p, W(p, '[data-el=keep]')); await W(p, '[data-el=toast]').first().waitFor();
  const id = await p.evaluate(() => window.Liquid.changes.filter((c) => c.scope !== 'global').pop().id);
  await p.evaluate((x) => { window.__r = 'pending'; window.Liquid.makeGlobal(x).then(() => { window.__r = 'ok'; }, (e) => { window.__r = e.code; }); }, id);
  await W(p, '[data-el=ask]').waitFor();
  const wide = await p.evaluate(() => { const r = document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=ask]').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; });
  assert.ok(wide, 'within the screen');
  // a toast while the question is open sits above the sheet, never on its header
  await p.waitForTimeout(600); await p.evaluate(() => window.Liquid.core.ev.emit('toast', { message: 'Saved' })); await W(p, '[data-el=toast]').first().waitFor(); await p.waitForTimeout(500);
  assert.ok(await p.evaluate(() => { const r = document.querySelector('liquid-widget').shadowRoot; const top = r.querySelector('[data-el=sheet]').getBoundingClientRect().top; return [...r.querySelectorAll('[data-el=toast]')].every((t) => t.getBoundingClientRect().bottom <= top + 0.5); }), 'toast above the sheet');
  assert.deepEqual(await axe(p, 'widget', 'owner confirmation on a phone'), []);
  await p.waitForFunction(() => !document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=ask-confirm]').disabled);
  await W(p, '[data-el=ask-confirm]').scrollIntoViewIfNeeded(); await p.waitForTimeout(200);
  await tap(p, W(p, '[data-el=ask-confirm]'));
  await p.waitForFunction(() => window.__r !== 'pending', null, { timeout: 10000 });
  assert.equal(await p.evaluate(() => window.__r), 'ok');
  assert.deepEqual(p.errors, []);
  await ctx.close();
});

await browser.close(); app.close(); await liquid.close();
if (!AXE) console.log('(axe-core not found: set AXE_CORE=<path to axe.min.js> to include the axe checks)');
console.log(`mobile (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
