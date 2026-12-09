// The widget over the app's own overlays, in real Chromium: a modal <dialog> (everything outside it inert), focus
// traps that pull focus back the way Radix, MUI, Bootstrap and the focus-trap library do, layers that close on an
// outside click or Escape, inert siblings, scroll locks on the body, fullscreen, the app's single-key shortcuts,
// and right-to-left. Each scenario uses real clicks and key presses, then makes a change to the open dialog.
import { chromium, firefox, webkit } from 'playwright';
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
<script src="${LIQ}/liquid.js" data-project="ov" data-user-id="pat" data-user-name="Pat" ${attrs}></script></body></html>`;
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const kind = u.pathname.slice(1);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pageHtml(kind, u.searchParams.get('rtl') ? `data-dir="rtl" data-labels='{"Change anything…":"غيّر أي شيء…"}'` : ''));
});
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

// BROWSER=firefox or webkit (Safari's engine) runs the same checks there (npx playwright install firefox webkit).
const browser = await ({ chromium, firefox, webkit }[process.env.BROWSER || 'chromium']).launch();
const ctx = await browser.newContext();
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 20000 });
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

await browser.close(); app.close(); await liquid.close();
console.log(`overlays: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
