// The widget over the app's own overlays, in real Chromium: a modal <dialog> (everything outside it inert), focus
// traps that pull focus back the way Radix, MUI, Bootstrap and the focus-trap library do, layers that close on an
// outside click or Escape, inert siblings, scroll locks on the body, fullscreen, the app's single-key shortcuts,
// and right-to-left. Each scenario uses real clicks and key presses, then makes a change to the open dialog.
import { launchBrowser } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-overlays-'));
const prompts = [];
const mock = async ({ prompt, call }) => {
  prompts.push((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '');
  const out = await call('submit_change', { title: 'Red dialog title', summary: 'Colours the dialog title.', routes: ['**'], css: '.title { color: rgb(200, 0, 0); }', js: '', anchors: [{ selector: '.title' }], checks: [{ type: 'exists', selector: '.title' }] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const cfg = resolveConfig({ project: 'ov', origins: ['http://127.0.0.1:*'], ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(0, '127.0.0.1');

// Overlay behaviours, written the way the libraries implement them.
const behaviours = {
  // Radix (shadcn/ui) FocusScope + DismissableLayer: focusin/focusout on the document send focus back inside;
  // a pointerdown outside or Escape (document, capture) closes the layer; the body stops taking pointer events.
  radix: `
    let last = box.querySelector('input');
    document.addEventListener('focusin', (e) => { if (!open()) return; if (box.contains(e.target)) last = e.target; else last.focus(); });
    document.addEventListener('focusout', (e) => { if (!open() || e.relatedTarget === null) return; if (!box.contains(e.relatedTarget)) last.focus(); });
    document.addEventListener('pointerdown', (e) => { if (open() && !box.contains(e.target)) close('outside-click'); });
    document.addEventListener('keydown', (e) => { if (open() && e.key === 'Escape') close('escape'); }, true);
    onOpen.push(() => { document.body.style.pointerEvents = 'none'; box.style.pointerEvents = 'auto'; });
    document.addEventListener('wheel', (e) => { if (open() && !box.contains(e.target)) e.preventDefault(); }, { passive: false });`,
  // The focus-trap library (Headless UI v1, many design systems): capture-phase listeners on the document that
  // stop the event and refocus, and that cancel mousedowns outside so nothing else can take focus.
  focustrap: `
    let last = box.querySelector('input');
    document.addEventListener('focusin', (e) => { if (!open()) return; const t = e.composedPath()[0]; if (e.composedPath().includes(box)) { last = t; return; } e.stopImmediatePropagation(); last.focus(); }, true);
    for (const type of ['mousedown', 'touchstart']) document.addEventListener(type, (e) => { if (open() && !e.composedPath().includes(box)) e.preventDefault(); }, { capture: true, passive: false });
    document.addEventListener('click', (e) => { if (open() && !e.composedPath().includes(box)) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);`,
  // MUI Modal's TrapFocus: refocuses the dialog on focusin outside it, and polls the active element.
  mui: `
    const contain = () => { if (open() && !box.contains(document.activeElement)) box.querySelector('input').focus(); };
    document.addEventListener('focusin', contain); setInterval(() => { if (document.activeElement === document.body) contain(); }, 50);`,
  // Headless UI v2: everything but the dialog becomes inert.
  inert: `
    onOpen.push(() => { for (const el of document.body.children) if (el.id !== 'box') el.inert = true; });
    document.addEventListener('focusin', (e) => { if (open() && !box.contains(e.target)) box.querySelector('input').focus(); });`,
};
const pageHtml = (kind, attrs = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${kind}</title>
<style>#box{position:fixed;inset:20% 25%;background:#fff;border:1px solid #888;padding:16px;transform:translateZ(0);overflow:hidden}</style></head><body>
<main><h1>App</h1><button id="opener">Open</button><p id="log"></p></main>
${kind === 'native' ? '<dialog id="box"><h2 class="title">Edit invoice</h2><input id="field" value="42"><button id="closer">Close</button></dialog>' : kind === 'fullscreen' ? '<div id="box" style="background:#fff"><h2 class="title">Dashboard</h2><input id="field"></div>' : '<div id="box" role="dialog" hidden><h2 class="title">Edit invoice</h2><input id="field" value="42"><button id="closer">Close</button></div>'}
<script>
  const onOpen = [];
  const log = (m) => { document.getElementById('log').textContent += m + ';'; };
  const box = document.getElementById('box');
  const open = () => ${kind === 'native' ? 'box.open' : kind === 'fullscreen' ? '!!document.fullscreenElement' : '!box.hidden'};
  const close = (why) => { log('closed:' + why); ${kind === 'native' ? 'box.close()' : 'box.hidden = true'}; };
  document.getElementById('opener').onclick = () => { onOpen.forEach((f) => f()); ${kind === 'native' ? 'box.showModal()' : kind === 'fullscreen' ? 'box.requestFullscreen()' : 'box.hidden = false; box.querySelector("input").focus()'}; log('opened'); };
  if (document.getElementById('closer')) document.getElementById('closer').onclick = () => close('button');
  // a single-key shortcut, like GitHub's "s" or Gmail's "c"
  document.addEventListener('keydown', (e) => { if (e.key === 's' && !/INPUT|TEXTAREA/.test(e.target.tagName)) log('shortcut'); });
  ${behaviours[kind] || ''}
</script>
<script src="${LIQ}/liquid.js" data-project="ov" data-debug data-user-id="pat" data-user-name="Pat" ${attrs}></script></body></html>`;
// Pages for the layers Liquid has to stay above (round 8: L7, L8, L10).
const tag = (attrs = '', user = 'pat') => `<script src="${LIQ}/liquid.js" data-project="ov" data-debug data-user-id="${user}" data-user-name="Pat" ${attrs}></script>`;
const layerPages = {
  // two app popovers in the top layer: a full-viewport manual overlay, and one opened later
  popover: () => `<main><h1>App</h1><button id="opener">Open</button></main>
<div id="pop" popover="manual" style="position:fixed;inset:0;width:100vw;height:100vh;max-width:none;max-height:none;margin:0;border:0;background:rgba(0,0,0,.45)"><h2 class="title">Overlay</h2></div>
<div id="pop2" popover="manual" style="position:fixed;inset:auto 0 0 0;width:100vw;height:50vh;max-width:none;margin:0;border:0;background:#fff">Another layer</div>
<script>document.getElementById('opener').onclick = () => document.getElementById('pop').showPopover();</script>${tag()}`,
  // a cookie banner on the highest layer, across the bottom where the panel opens
  banner: (q) => `<main><h1>App</h1></main><div id="banner" style="position:fixed;left:0;right:0;bottom:0;height:160px;z-index:2147483647;background:#eee">We use cookies</div>${tag(q.get('z') ? `data-z-index="${Number(q.get('z'))}"` : '')}`,
  // a modal mounted later, hidden for a moment before it shows (no attribute changes when it does)
  late: () => `<main><h1>App</h1><button id="opener">Open</button></main>
<script>document.getElementById('opener').onclick = () => { const d = document.createElement('div'); d.id = 'late'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.style.cssText = 'position:fixed;inset:20%;background:#fff;visibility:hidden'; d.innerHTML = '<h2 class="title">Late</h2><input>'; document.body.append(d); setTimeout(() => { d.style.visibility = 'visible'; }, 300); };</script>${tag()}`,
  // (someone with no changes of their own: what runs is Liquid's idle state, nothing a change waits for)
  // a modal that is always aria-modal and shown by a class (no element added, no attribute Liquid watches page-wide)
  classmodal: () => `<style>.m{display:none;position:fixed;inset:20%;background:#fff}.m.show{display:block}</style><main><h1>App</h1><button id="opener">Open</button></main>
<div id="cm" class="m" role="dialog" aria-modal="true"><h2 class="title">Modal</h2><input></div>
<script>document.getElementById('opener').onclick = () => document.getElementById('cm').classList.toggle('show');</script>${tag()}`,
  // a page that keeps adding elements (a feed, a log) ten times a second
  busy: (q) => `<main><h1>App</h1><div id="feed"></div></main><script>setInterval(() => { const f = document.getElementById('feed'); f.append(document.createElement('p')); if (f.children.length > 50) f.firstChild.remove(); }, 100);</script>${tag(q.get('widget') === 'off' ? 'data-widget="false"' : '', `busy-${Date.now().toString(36)}`)}`,
  idle: (q) => `<main><h1>App</h1><p>Nothing happens here.</p></main>${tag(q.get('widget') === 'off' ? 'data-widget="false"' : '', `idle-${Date.now().toString(36)}`)}`,
};
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const kind = u.pathname.slice(1);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (layerPages[kind]) { res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${kind}</title></head><body>${layerPages[kind](u.searchParams)}</body></html>`); return; }
  res.end(pageHtml(kind, u.searchParams.get('rtl') ? `data-dir="rtl" data-labels='{"Change anything…":"غيّر أي شيء…"}'` : ''));
});
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const browser = await launchBrowser();
const ctx = await browser.newContext();
let n = 0;
// (ONLY=<words>|<words> runs just the groups whose name has them, for working on one)
const t = async (name, fn) => { if (process.env.ONLY && !process.env.ONLY.split('|').some((w) => name.includes(w))) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
// the session and the widget (built when the browser is idle, which can come after the session)
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && document.querySelector('liquid-widget'), null, { timeout: 20000 });
const W = (p, sel) => p.locator(`liquid-widget ${sel}`);
const log = (p) => p.locator('#log').textContent();
const focusedInLiquid = (p) => p.evaluate(() => { const h = document.querySelector('liquid-widget'); return !!(h && h.shadowRoot.activeElement && h.shadowRoot.activeElement.dataset.el === 'input'); });

// Open the app's overlay, open Liquid with the shortcut, type with real key presses, send, keep the change.
async function scenario(kind, { escape = true } = {}) {
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`${APP}/${kind}`); await ready(p);
  await p.click('#opener');
  await p.waitForFunction(() => document.getElementById('log').textContent.includes('opened'));
  await p.keyboard.press('Alt+L');
  await W(p, '.lq.open [data-el=dock]').waitFor();
  await p.waitForFunction(() => { const h = document.querySelector('liquid-widget'); return h.shadowRoot.activeElement && h.shadowRoot.activeElement.dataset.el === 'input'; }, null, { timeout: 3000 }).catch(() => {});
  assert.ok(await focusedInLiquid(p), `${kind}: Liquid's input keeps focus while the app's overlay is open ${await p.evaluate(() => { const h = document.querySelector('liquid-widget'); return JSON.stringify({ parent: h.parentElement.id || h.parentElement.tagName, active: document.activeElement && (document.activeElement.id || document.activeElement.tagName), fs: document.fullscreenElement && document.fullscreenElement.id, open: !!h.shadowRoot.querySelector('.lq.open') }); })}`);
  // a real click into the input (inert or pointer-events: none would make this fail), then real typing
  await W(p, '[data-el=input]').click();
  await p.keyboard.type('make the title red, s');
  assert.equal(await W(p, '[data-el=input]').inputValue(), 'make the title red, s', `${kind}: every key reached Liquid`);
  assert.doesNotMatch(await log(p), /shortcut/, `${kind}: typing in Liquid never triggers the app's shortcuts`);
  assert.doesNotMatch(await log(p), /closed/, `${kind}: the overlay stays open`);
  await p.keyboard.press('Enter');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
  // focus followed the bar from the field to the result, and the app's focus trap didn't take it
  const inLiquid = () => p.evaluate(() => { const a = document.querySelector('liquid-widget').shadowRoot.activeElement; return a ? a.dataset.el : null; });
  await p.waitForFunction(() => { const a = document.querySelector('liquid-widget').shadowRoot.activeElement; return a && a.dataset.el === 'proposal'; }, null, { timeout: 3000 }).catch(() => {});
  assert.equal(await inLiquid(), 'proposal', `${kind}: focus is on the result`);
  assert.equal(await p.locator('#box .title').evaluate((e) => getComputedStyle(e).color), 'rgb(200, 0, 0)', `${kind}: the preview applies inside the overlay`);
  await W(p, '[data-el=keep]').click();
  await W(p, '[data-el=toast]:has-text("Kept")').first().waitFor();
  assert.doesNotMatch(await log(p), /closed/, `${kind}: keeping the change leaves the overlay open`);
  // Escape in Liquid closes Liquid (a sheet first, then the bar), never the overlay. (Escape always leaves
  // fullscreen in the browser itself, so that case stops here.)
  if (escape) {
    if (!(await p.locator('liquid-widget .lq.open').count())) { await p.keyboard.press('Alt+L'); await W(p, '.lq.open [data-el=dock]').waitFor(); }
    await W(p, '[data-el=input]').click();
    for (let i = 0; i < 3 && (await p.locator('liquid-widget .lq.open').count()); i++) { await p.keyboard.press('Escape'); await p.waitForTimeout(120); }
    assert.equal(await p.locator('liquid-widget .lq.open').count(), 0, `${kind}: Escape closes Liquid`);
    assert.doesNotMatch(await log(p), /closed/, `${kind}: Escape closed Liquid only`);
  }
  assert.deepEqual(errors, []);
  return p;
}

await t('a modal <dialog>: Liquid moves inside it and into the top layer, takes clicks and keys, and moves back when it closes', async () => {
  const p = await scenario('native');
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').parentElement.id), 'box');
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').matches(':popover-open')), true, 'shown in the top layer, above the dialog');
  await p.evaluate(() => document.getElementById('box').close());
  await p.waitForFunction(() => document.querySelector('liquid-widget').parentElement === document.documentElement, null, { timeout: 3000 });
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').hasAttribute('popover')), false);
  await W(p, '[data-el=launcher]').click();
  await W(p, '.lq.open [data-el=dock]').waitFor();
  await p.close();
});

await t('a Radix-style focus scope and dismissable layer (shadcn/ui): focus stays in Liquid, outside clicks and Escape leave the dialog open', async () => {
  const p = await scenario('radix');
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').parentElement.id), 'box', 'followed the focus trap into its container');
  // the app closes it with the hidden attribute (no event, no element removed): Liquid comes back out at once
  await p.evaluate(() => { document.getElementById('box').hidden = true; });
  await p.waitForFunction(() => document.querySelector('liquid-widget').parentElement === document.documentElement, null, { timeout: 1500 });
  await p.close();
});

await t('the focus-trap library (capture-phase listeners that cancel outside mousedowns)', async () => { await (await scenario('focustrap')).close(); });
await t('an MUI-style trap that polls the active element', async () => { await (await scenario('mui')).close(); });
await t('inert siblings (Headless UI v2)', async () => { await (await scenario('inert')).close(); });

await t('fullscreen: Liquid shows inside the fullscreen element and works there', async () => {
  const p = await scenario('fullscreen', { escape: false });
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').parentElement.id), 'box');
  await p.evaluate(() => document.exitFullscreen());
  await p.waitForFunction(() => document.querySelector('liquid-widget').parentElement === document.documentElement, null, { timeout: 3000 });
  await p.close();
});

await t('without any overlay, Liquid stays on <html>, outside the app, and the app keeps its shortcuts', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/plain`); await ready(p);
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').parentElement === document.documentElement), true);
  await p.keyboard.press('s');
  assert.match(await log(p), /shortcut/);
  await p.keyboard.press('Alt+L'); await W(p, '.lq.open [data-el=dock]').waitFor();
  await p.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.activeElement, null, { timeout: 3000 });
  await p.keyboard.type('sss');
  assert.equal((await log(p)).match(/shortcut/g).length, 1, 'keys typed into Liquid stay in Liquid');
  await p.close();
});

await t('right-to-left: data-dir="rtl" with translated labels', async () => {
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
  await p.goto(`${APP}/plain?rtl=1`); await ready(p).catch((e) => { throw new Error(`${e.message}\n${errors.join('\n')}`); });
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').getAttribute('dir')), 'rtl');
  await p.keyboard.press('Alt+L'); await W(p, '.lq.open [data-el=dock]').waitFor();
  assert.equal(await W(p, '[data-el=input]').getAttribute('placeholder'), 'غيّر أي شيء…');
  await p.close();
});

// ---------- round 8: layers (L8, L10) and no polling (L7) ----------
const hitsHost = (p, sel) => p.evaluate((s) => { const h = document.querySelector('liquid-widget'); const r = h.shadowRoot.querySelector(s).getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === h; }, sel);

await t('an app popover in the top layer (a full-viewport popover="manual" overlay) never hides the orb or the panel', async () => {
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`${APP}/popover`); await ready(p);
  if (!(await p.evaluate(() => typeof HTMLElement.prototype.showPopover === 'function'))) { console.log('   (no popovers in this browser)'); await p.close(); return; }
  await p.click('#opener');
  await p.waitForFunction(() => document.querySelector('liquid-widget').matches(':popover-open'), null, { timeout: 3000 });
  assert.equal(await hitsHost(p, '[data-el=launcher]'), true, 'the orb is above the overlay');
  await W(p, '[data-el=launcher]').click(); await W(p, '.lq.open [data-el=dock]').waitFor();
  // another popover opened after Liquid went up: Liquid goes above it again
  await p.evaluate(() => document.getElementById('pop2').showPopover());
  await p.waitForFunction(() => { const h = document.querySelector('liquid-widget'); const r = h.shadowRoot.querySelector('[data-el=input]').getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === h; }, null, { timeout: 3000 });
  await W(p, '[data-el=input]').click(); await p.keyboard.type('abc');
  assert.equal(await W(p, '[data-el=input]').inputValue(), 'abc');
  await p.evaluate(() => { document.getElementById('pop').hidePopover(); document.getElementById('pop2').hidePopover(); });
  await p.waitForFunction(() => !document.querySelector('liquid-widget').hasAttribute('popover'), null, { timeout: 3000 });
  assert.deepEqual(errors, []);
  await p.close();
});

await t('z-index: the highest by default, and a banner on that layer too stays under the panel; data-z-index still sets it', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/banner`); await ready(p);
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('liquid-widget')).zIndex), '2147483647');
  await p.keyboard.press('Alt+L'); await W(p, '.lq.open [data-el=dock]').waitFor();
  await p.waitForTimeout(400);
  assert.equal(await hitsHost(p, '[data-el=input]'), true, 'the panel is above the banner');
  await p.goto(`${APP}/banner?z=10`); await ready(p);
  assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('liquid-widget')).zIndex), '10');
  await p.close();
});

await t('a modal mounted later that shows a moment after (no attribute change) is followed, and left when it goes', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/late`); await ready(p);
  await p.click('#opener');
  await p.waitForFunction(() => document.querySelector('liquid-widget').parentElement.id === 'late', null, { timeout: 2500 });
  await p.evaluate(() => document.getElementById('late').remove());
  await p.waitForFunction(() => { const h = document.querySelector('liquid-widget'); return h && h.parentElement === document.documentElement; }, null, { timeout: 2500 });
  await p.close();
});

await t('a modal that is always aria-modal and shown or hidden by a class is followed at once', async () => {
  const p = await ctx.newPage();
  await p.goto(`${APP}/classmodal`); await ready(p);
  await p.click('#opener');
  await p.waitForFunction(() => document.querySelector('liquid-widget').parentElement.id === 'cm', null, { timeout: 600 });
  await p.evaluate(() => document.getElementById('cm').classList.remove('show'));
  await p.waitForFunction(() => { const h = document.querySelector('liquid-widget'); return h && h.parentElement === document.documentElement; }, null, { timeout: 600 });
  await p.close();
});

await t('idle: the widget wakes no timers on a page where nothing happens (visible or hidden): it follows events, not a clock', async () => {
  // every setTimeout / setInterval callback scheduled from liquid.js is counted
  const count = () => {
    window.__wakes = 0; window.__by = {};
    for (const k of ['setTimeout', 'setInterval']) {
      const orig = window[k];
      window[k] = function (fn, ms, ...a) {
        const st = new Error().stack || '';
        if (typeof fn === 'function' && /liquid\.js/.test(st)) {
          const f = fn; const key = `${k} ${ms} ${st.split('\n').slice(2, 5).join(' | ')}`;
          fn = function () { window.__wakes++; window.__by[key] = (window.__by[key] || 0) + 1; return f.apply(this, arguments); };
        }
        return orig.call(this, fn, ms, ...a);
      };
    }
  };
  const c2 = await browser.newContext(); await c2.addInitScript(count);
  const measure = async (widget) => {
    const p = await c2.newPage();
    await p.goto(`${APP}/idle${widget ? '' : '?widget=off'}`);
    await p.waitForFunction((w) => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && (!w || document.querySelector('liquid-widget')), widget, { timeout: 20000 });
    await p.waitForTimeout(2500); // start-up done
    await p.evaluate(() => { window.__wakes = 0; });
    await p.waitForTimeout(10000);
    const visible = await p.evaluate(() => window.__wakes);
    if (process.env.WAKES) console.log(widget, await p.evaluate(() => JSON.stringify(window.__by, null, 1)));
    await p.evaluate(() => { for (const [k, v] of [['hidden', true], ['visibilityState', 'hidden']]) Object.defineProperty(document, k, { configurable: true, get: () => v }); document.dispatchEvent(new Event('visibilitychange')); window.__wakes = 0; });
    await p.waitForTimeout(10000);
    const hidden = await p.evaluate(() => window.__wakes);
    await p.close();
    return { visible, hidden };
  };
  // a busy page (an element added ten times a second): Liquid looks at most about once a second, not per change
  const busy = async (widget) => {
    const p = await c2.newPage();
    await p.goto(`${APP}/busy${widget ? '' : '?widget=off'}`);
    await p.waitForFunction((w) => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && (!w || document.querySelector('liquid-widget')), widget, { timeout: 20000 });
    await p.waitForTimeout(2500); await p.evaluate(() => { window.__wakes = 0; }); await p.waitForTimeout(6000);
    const n = await p.evaluate(() => window.__wakes); await p.close(); return n;
  };
  const [bOn, bOff] = [await busy(true), await busy(false)];
  assert.ok(bOn - bOff <= 12, `busy page, 6 s: ${bOn} wakeups with the widget, ${bOff} without`);
  const [on, off] = [await measure(true), await measure(false)];
  // (the rest of Liquid wakes the same with or without the widget, give or take a timer's phase: polling once a second
  // or every 2.5 s, as the widget did, would be 10 to 14 more)
  assert.ok(on.visible - off.visible <= 3, `visible, 10 s: ${on.visible} wakeups with the widget, ${off.visible} without`);
  assert.ok(on.hidden - off.hidden <= 3, `hidden, 10 s: ${on.hidden} wakeups with the widget, ${off.hidden} without`);
  await c2.close();
});

await browser.close(); app.close(); await liquid.close();
console.log(`overlays: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
