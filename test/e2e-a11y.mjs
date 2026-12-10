// The widget and the owner dashboard for everyone, in a real browser (BROWSER=chromium | firefox | webkit):
// axe-core finds nothing serious or critical in any state (when axe-core is available: AXE_CORE=<path to
// axe.min.js> or node_modules/axe-core), the whole loop works from the keyboard with focus following the bar,
// screen readers hear each state, input methods (Japanese, Chinese, Korean) never send or close by accident, the words
// are translatable (values, plurals, server steps, a runtime language switch), owner accents keep their contrast,
// high contrast and reduced motion are honoured, and people who never open the widget don't pay for it.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-a11y-'));
const req = (prompt) => ((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '').toLowerCase();
const mock = async ({ prompt, call }) => {
  const r = req(prompt);
  if (r.includes('slow')) await new Promise((res) => setTimeout(res, 2500));
  if (r.includes('boom')) throw new Error('The model went away');
  if (r.includes('cannot')) { await call('cannot_do', { reason: 'Storing a priority affects everyone, so the developer has to do it.', request_for_developer: 'Add a priority field.' }); return ''; }
  if (r.includes('answer')) return 'You already have this. Your **Red heading** change does it.\n\n- It colours the heading\n- It keeps working';
  if (r.includes('watcher')) {
    const out = await call('submit_change', { title: 'Keep', summary: 'Watches the heading.', routes: ['**'], css: '', js: "ctx.watch('h1', (el) => { el.dataset.watched = '1'; });", checks: [{ type: 'exists', selector: 'h1' }] });
    return /PASSED/.test(out) ? 'ok' : 'fail';
  }
  if (r.includes('ask')) {
    const a = await call('ask_user', { question: 'Which colour?', options: ['Red', 'Amber', 'Teal'] });
    const out = await call('submit_change', { title: `Tint ${a}`, summary: 's', routes: ['**'], css: 'h1 { outline: 0; }', js: '', checks: [{ type: 'exists', selector: 'h1' }] });
    return /PASSED/.test(out) ? 'ok' : 'fail';
  }
  const out = await call('submit_change', { title: 'Red heading', summary: 'The heading is red.', routes: ['**'], css: 'h1 { color: rgb(200, 0, 0); }', js: '', anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: 'h1' }] });
  return /PASSED/.test(out) ? 'Done.' : 'fail';
};
const cfg = resolveConfig({ project: 'a11y', origins: ['http://127.0.0.1:*'], identity: { mode: 'open', owners: ['olga', 'oscar'] }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(0, '127.0.0.1');

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/'/g, '&#39;').replace(/"/g, '&quot;');
const pageHtml = (q) => `<!doctype html><html lang="${esc(q.get('pagelang') || 'en')}"><head><meta charset="utf-8"><title>Orders</title>
<style>:root { --brand: #e67e22; } body { font: 15px system-ui; margin: 0; } main { padding: 20px; }</style></head><body>
<nav><a href="#a">Home</a> <a href="#b">Orders</a></nav>
<main><h1>Orders</h1><input type="search" placeholder="Search orders" aria-label="Search orders"> <button id="appbtn">New order</button>
<table><thead><tr><th>Order</th><th>Total</th></tr></thead><tbody><tr><td>A-1</td><td>$12</td></tr><tr><td>A-2</td><td>$800</td></tr></tbody></table></main>
<script src="${LIQ}/liquid.js" data-project="a11y" data-debug data-user-id="${esc(q.get('user') || 'olga')}" data-user-name="Olga"
 ${q.get('theme') ? `data-theme="${esc(q.get('theme'))}"` : ''} ${q.get('accent') ? `data-accent="${esc(q.get('accent'))}"` : ''}
 ${q.get('lang') ? `data-lang="${esc(q.get('lang'))}"` : ''} ${q.get('labels') ? `data-labels='${esc(q.get('labels'))}'` : ''}></script></body></html>`;
const app = http.createServer((rq, res) => { const u = new URL(rq.url, 'http://x'); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(pageHtml(u.searchParams)); });
const APP = await new Promise((r) => app.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

const browser = await launchBrowser();
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const W = (p, sel) => p.locator(`liquid-widget ${sel}`);
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && document.querySelector('liquid-widget'), null, { timeout: 20000 });
const focused = (p) => p.evaluate(() => { const h = document.querySelector('liquid-widget'); const a = h && h.shadowRoot.activeElement; return a ? a.getAttribute('data-el') || a.tagName.toLowerCase() : null; });
const waitFocus = (p, el, timeout = 3000) => p.waitForFunction((x) => { const a = document.querySelector('liquid-widget').shadowRoot.activeElement; return a && a.getAttribute('data-el') === x; }, el, { timeout }).catch(async () => { throw new Error(`focus is on ${await focused(p)}, not ${el}`); });
const isOpen = async (p) => (await p.locator('liquid-widget .lq.open').count()) > 0;
const mod = BROWSER === 'webkit' || process.platform === 'darwin' ? 'Meta' : 'Control';
// Each page is a new person (unless the query names one), so nothing carries over from an earlier test.
let people = 0;
async function newPage(query = '', opts = {}) {
  if (!/(^|&)user=/.test(query)) query = `${query}${query ? '&' : ''}user=p${++people}-${Date.now().toString(36)}`;
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, ...opts });
  const p = await ctx.newPage();
  p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
  await p.goto(`${APP}/?${query}`); await ready(p);
  await W(p, '[data-el=launcher]').waitFor({ state: 'attached' });
  return p;
}
async function openBar(p) { if (!(await isOpen(p))) { await p.keyboard.press('Alt+KeyL'); await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' }); await waitFocus(p, 'input'); } }
async function ask(p, text) { await openBar(p); await W(p, '[data-el=input]').fill(text); await W(p, '[data-el=input]').press('Enter'); }
// Simulated input-method key presses (keyCode is read-only in the constructor in some engines).
const imeKey = (p, sel, init) => W(p, sel).evaluate((el, i) => {
  if (i.before) el.dispatchEvent(new CompositionEvent(i.before, { bubbles: true, composed: true, data: 'にほんご' }));
  const e = new KeyboardEvent('keydown', { key: i.key, code: i.key, isComposing: !!i.isComposing, bubbles: true, composed: true, cancelable: true });
  if (i.keyCode) Object.defineProperty(e, 'keyCode', { get: () => i.keyCode });
  el.dispatchEvent(e);
}, init);

// axe-core on the widget's shadow root (or the whole page for the dashboard): serious and critical violations.
async function axe(p, scope, label) {
  if (!AXE) return [];
  if (!(await p.evaluate(() => !!window.axe))) await p.addScriptTag({ path: AXE });
  // let fade-ins finish: colours measured mid-animation are not the page's
  await p.waitForFunction(() => !document.getAnimations || document.getAnimations().every((a) => a.playState !== 'running'), null, { timeout: 3000 }).catch(() => {});
  const found = await p.evaluate(async (inWidget) => {
    const ctx = inWidget ? { include: [['liquid-widget']] } : document;
    const r = await window.axe.run(ctx, { resultTypes: ['violations'], rules: { 'color-contrast': { enabled: true } } });
    return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((x) => `${x.target.join(' ')}${x.any[0] && x.any[0].data && x.any[0].data.contrastRatio ? ` ${x.any[0].data.fgColor}/${x.any[0].data.bgColor}=${x.any[0].data.contrastRatio}` : ''}`).join(' | ')}`);
  }, scope === 'widget');
  if (found.length) console.log(`   axe ${label}:\n     ${found.join('\n     ')}`);
  return found;
}
// axe can't see through the widget's translucent glass, so text contrast is measured here too: every visible piece of
// text (and the field's placeholder) against its backgrounds composited over the theme's surface, WCAG AA (4.5:1).
const lowContrast = (p) => p.evaluate(() => {
  const shell = document.querySelector('liquid-widget').shadowRoot.querySelector('.lq');
  const base = shell.classList.contains('light') ? [252, 252, 252] : [17, 17, 17];
  const parse = (s) => { const m = String(s).match(/[\d.]+/g); if (!m || m.length < 3) return null; const k = /^color\(/.test(s) ? 255 : 1; return [m[0] * k, m[1] * k, m[2] * k, m[3] == null ? 1 : Number(m[3])]; };
  const over = (top, under) => under.map((v, i) => v * (1 - top[3]) + top[i] * top[3]);
  const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bgOf = (el) => { const layers = []; for (let n = el; n && n !== shell.parentNode; n = n.parentElement) { const c = parse(getComputedStyle(n).backgroundColor); if (c && c[3] > 0) { layers.push(c); if (c[3] >= 1) break; } } return layers.reverse().reduce((acc, l) => over(l, acc), base); };
  const out = [];
  const test = (el, color, what) => { const fg = parse(color); if (!fg || fg[3] === 0) return; const bg = bgOf(el); const r = ratio(fg[3] < 1 ? over(fg, bg) : fg, bg); if (r < 4.5) out.push(`${what} ${r.toFixed(2)}:1`); };
  for (const el of shell.querySelectorAll('*')) {
    if (!Array.from(el.childNodes).some((c) => c.nodeType === 3 && c.nodeValue.trim())) continue;
    if (!el.getClientRects().length || el.closest('[hidden], .sr, [inert], .tip:not(.on)') || el.closest('button[disabled]')) continue;
    const st = getComputedStyle(el); if (st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
    test(el, st.color, `${el.tagName.toLowerCase()}.${el.className || el.parentElement.className} “${el.textContent.trim().slice(0, 24)}”`);
  }
  const ta = shell.querySelector('textarea');
  if (ta && ta.getClientRects().length && !ta.closest('[inert]') && !ta.value) test(ta, getComputedStyle(ta, '::placeholder').color, 'placeholder');
  return out;
});
const axeAll = [];
const check = async (p, label) => {
  await p.waitForTimeout(450);
  axeAll.push(...(await axe(p, 'widget', label)).map((v) => `${label}: ${v}`));
  const low = await lowContrast(p);
  if (low.length) { console.log(`   contrast ${label}: ${low.join(' | ')}`); axeAll.push(...low.map((v) => `${label}: contrast ${v}`)); }
};

await t('people who never open Liquid get the orb only: no bar, no field, no layout read', async () => {
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    window.__reads = 0;
    const d = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
    Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get() { if (this.tagName === 'TEXTAREA') window.__reads++; return d.get.call(this); } });
  });
  const p = await ctx.newPage();
  await p.goto(`${APP}/`); await ready(p); await W(p, '[data-el=launcher]').waitFor({ state: 'attached' }); await p.waitForTimeout(1200);
  const before = await p.evaluate(() => { const r = document.querySelector('liquid-widget').shadowRoot; return { dock: !!r.querySelector('[data-el=dock]'), field: !!r.querySelector('textarea'), reads: window.__reads, nodes: r.querySelectorAll('*').length }; });
  assert.deepEqual([before.dock, before.field, before.reads], [false, false, 0], JSON.stringify(before));
  await openBar(p);
  assert.ok(await p.evaluate(() => window.__reads > 0), 'the field sizes itself once open');
  // closed again, the dock is inert: nothing in it can be tabbed to or read out
  await p.keyboard.press('Escape'); await p.keyboard.press('Escape');
  assert.equal(await isOpen(p), false);
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=dock]').hasAttribute('inert')), true);
  await ctx.close();
});

await t('closed, Liquid adds only the orb to the accessibility tree, loads no fonts and stays out of session recordings', async () => {
  const ctx = await browser.newContext();
  const fonts = [];
  const p = await ctx.newPage();
  p.on('request', (r) => { if (/\/fonts\/geist/.test(r.url())) fonts.push(r.url()); });
  await p.goto(`${APP}/?user=closed-${Date.now().toString(36)}`); await ready(p); await W(p, '[data-el=launcher]').waitFor({ state: 'attached' }); await p.waitForTimeout(1200);
  // the app's own role-based selectors and ARIA snapshots see one more button, nothing else
  assert.equal(await p.getByRole('status').count(), 0, 'no live region yet');
  const tree = await p.locator(':root').ariaSnapshot();
  assert.match(tree, /button "Change this app"/);
  assert.doesNotMatch(tree, /status|dialog|textbox|listbox/, tree);
  assert.deepEqual(fonts, [], 'no fonts for people who never open it');
  assert.equal(await W(p, '[data-el=announce]').count(), 0);
  // no viewport-fit=cover on this page: the safe areas (always 0 here) are never read, so start-up forces no style pass
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.probe').style.padding), '');
  // replay and analytics tools leave it out by default
  const host = await p.evaluate(() => { const h = document.querySelector('liquid-widget'); return { cls: h.className, attrs: ['data-private', 'data-hj-suppress', 'data-clarity-mask'].map((a) => h.getAttribute(a)) }; });
  assert.equal(host.cls, 'rr-block ph-no-capture fs-exclude sentry-block lr-hide');
  assert.deepEqual(host.attrs, ['', '', 'true']);
  assert.deepEqual(await axe(p, 'widget', 'closed'), []);
  // the first open brings the live region (announcements work as before) and the fonts
  await openBar(p);
  assert.equal(await W(p, '[data-el=announce]').count(), 1);
  assert.equal(await p.getByRole('status').count(), 1); // (announcements: see "screen readers hear…" below)
  assert.ok(fonts.length > 0 || await p.evaluate(() => (document.adoptedStyleSheets || []).some((x) => x.liquidMarker === 'liquid-fonts') || !!document.querySelector('style[data-liquid="liquid-fonts"]')), 'the fonts come with the first open');
  await ctx.close();
  // recordable: true lets the tools record it
  const c2 = await browser.newContext();
  await c2.addInitScript(() => { window.liquidSettings = { recordable: true }; });
  const q = await c2.newPage();
  await q.goto(`${APP}/?user=rec-${Date.now().toString(36)}`); await ready(q);
  assert.deepEqual(await q.evaluate(() => { const h = document.querySelector('liquid-widget'); return [h.className, h.hasAttribute('data-private'), h.hasAttribute('data-hj-suppress')]; }), ['', false, false]);
  await c2.close();
});

await t('the page themes it: --liquid-* custom properties and ::part(orb | bar | sheet | input | button)', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  await ctx.addInitScript(() => {
    const css = `:root { --liquid-font: Georgia, serif; --liquid-mono-font: "Courier New", monospace; --liquid-surface: rgb(20, 30, 60); --liquid-text: rgb(250, 250, 240); --liquid-radius: 4px; --liquid-accent: rgb(255, 120, 0); --liquid-z: 1234; --liquid-size: 1.5; }
      liquid-widget::part(input) { letter-spacing: 1px; } liquid-widget::part(button) { text-transform: uppercase; } liquid-widget::part(orb) { outline: 3px solid rgb(0, 200, 0); }
      liquid-widget::part(bar) { border: 2px solid rgb(0, 0, 255); } liquid-widget::part(sheet) { border-top: 3px solid rgb(255, 0, 255); }`;
    document.addEventListener('DOMContentLoaded', () => { const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st); });
  });
  const p = await ctx.newPage(); p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
  await p.goto(`${APP}/?user=theme-${Date.now().toString(36)}`); await ready(p); await W(p, '[data-el=launcher]').waitFor({ state: 'attached' });
  const orb = await p.evaluate(() => { const h = document.querySelector('liquid-widget'); const o = h.shadowRoot.querySelector('.orb'); const cs = getComputedStyle(o); return { w: o.getBoundingClientRect().width, bg: cs.backgroundColor, outline: cs.outlineColor, z: getComputedStyle(h).zIndex }; });
  assert.equal(Math.round(orb.w), 66, 'size 1.5 × 44 px');
  assert.equal(orb.bg, 'rgb(20, 30, 60)');
  assert.equal(orb.outline, 'rgb(0, 200, 0)');
  assert.equal(orb.z, '1234');
  await openBar(p); await p.waitForTimeout(400);
  const look = await p.evaluate(() => {
    const r = document.querySelector('liquid-widget').shadowRoot; const cs = (s, pseudo) => getComputedStyle(r.querySelector(s), pseudo);
    return { font: cs('.lq').fontFamily, text: cs('.lq').color, radius: cs('.bar').borderTopLeftRadius, barBorder: cs('.bar').borderTopColor, sheetBorder: cs('.sheet').borderTopColor,
      input: cs('textarea').letterSpacing, button: cs('[data-el=point]').textTransform, accent: getComputedStyle(r.querySelector('.lq')).getPropertyValue('--accent').trim() };
  });
  assert.match(look.font, /Georgia/);
  assert.equal(look.text, 'rgb(250, 250, 240)');
  assert.equal(look.radius, '4px');
  assert.equal(look.barBorder, 'rgb(0, 0, 255)');
  assert.equal(look.sheetBorder, 'rgb(255, 0, 255)');
  assert.equal(look.input, '1px');
  assert.equal(look.button, 'uppercase');
  assert.equal(look.accent, 'rgb(255, 120, 0)');
  assert.deepEqual(p.errors, []);
  await ctx.close();
});

await t('a custom surface keeps every text readable: a light --liquid-surface on the dark theme (and a dark one on light)', async () => {
  for (const [scheme, surface] of [['dark', '#f4f1ea'], ['light', 'rgb(22, 27, 45)']]) {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, colorScheme: scheme });
    await ctx.addInitScript(([sf, theme]) => { window.liquidSettings = { ...window.liquidSettings, theme }; document.addEventListener('DOMContentLoaded', () => { const st = document.createElement('style'); st.textContent = `:root { --liquid-surface: ${sf}; }`; document.head.appendChild(st); }); }, [surface, scheme]);
    const p = await ctx.newPage(); p.errors = []; p.on('pageerror', (e) => p.errors.push(e.message));
    await p.goto(`${APP}/?user=surf-${scheme}-${Date.now().toString(36)}`); await ready(p); await W(p, '[data-el=launcher]').waitFor({ state: 'attached' });
    // the secondary colours are worked out once the browser is idle
    await p.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').style.getPropertyValue('--muted'), null, { timeout: 5000 });
    assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').classList.contains('light')), scheme === 'light', 'the theme stays what it was');
    await openBar(p); await W(p, '[data-el=suggestion]').first().waitFor();
    await W(p, '[data-el=changes]').click(); await p.waitForTimeout(400);
    await W(p, '[data-el=input]').focus(); await p.waitForTimeout(450);
    const found = [...(await axe(p, 'widget', `custom surface on ${scheme}`)), ...(await lowContrast(p))];
    assert.deepEqual(found, [], `${scheme}: ${found.join(' | ')}`);
    // the orb's icon (the accent) keeps 3:1 on the custom surface
    const orb = await p.evaluate(() => { const o = document.querySelector('liquid-widget').shadowRoot.querySelector('.orb'); const cs = getComputedStyle(o); return [cs.color, cs.backgroundColor]; });
    const rgbOf = (x) => x.match(/[\d.]+/g).slice(0, 3).map(Number);
    const L = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const [a1, b1] = [L(rgbOf(orb[0])), L(rgbOf(orb[1]))];
    assert.ok((Math.max(a1, b1) + 0.05) / (Math.min(a1, b1) + 0.05) >= 3, `orb icon ${orb[0]} on ${orb[1]}`);
    assert.deepEqual(p.errors, []);
    await ctx.close();
  }
});

await t('axe: no serious or critical problems in any widget state (dark)', async () => {
  const p = await newPage('user=olga');
  await openBar(p); await W(p, '[data-el=suggestion]').first().waitFor(); await check(p, 'open + suggestions');
  await p.keyboard.press('ArrowDown'); await check(p, 'suggestion highlighted');
  await ask(p, 'slow red please'); await W(p, '[data-el=status]').waitFor(); await W(p, '[data-el=status]').click(); await W(p, '[data-el=step]').first().waitFor(); await check(p, 'working + steps');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await check(p, 'result');
  await W(p, '[data-el=proposal]').click(); await W(p, '[data-el=show-code]').click(); await check(p, 'result + details + code');
  await W(p, '[data-el=keep]').click(); await W(p, '[data-el=toast]:has-text("Kept")').first().waitFor();
  await W(p, '[data-el=changes]').click(); await W(p, '[data-el=change-row]').first().waitFor(); await check(p, 'changes');
  await W(p, '[data-el=act-history]').first().click({ force: true }); await W(p, '[data-el=version]').first().waitFor(); await check(p, 'changes + history');
  await W(p, '[data-el=more]').click(); await W(p, '[data-el=menu]').waitFor(); await check(p, 'menu');
  await p.keyboard.press('Escape');
  await W(p, '[data-el=act-delete]').first().click({ force: true }); await W(p, '[data-el=confirm-delete]').waitFor(); await check(p, 'confirm delete');
  await p.keyboard.press('Escape');
  await W(p, '[data-el=name]').first().dblclick(); await W(p, '[data-el=edit]').waitFor(); await check(p, 'rename');
  await p.keyboard.press('Escape'); await p.keyboard.press('Escape');
  // (a notification from the server: Liquid.core hands page code copies, so it comes the way real ones do)
  await p.route(/\/v1\/notifications(\?|$)/, (route) => route.fulfill({ json: { notifications: [{ id: 'n-test', title: 'Your morning summary', body: '3 orders are pending.', read: false, createdAt: Date.now() - 7200e3 }] } }));
  await p.route(/\/v1\/notifications\/n-test\/read/, (route) => route.fulfill({ json: { ok: true } }));
  await p.evaluate(() => window.Liquid.core.notifications());
  await openBar(p); await W(p, '[data-el=inbox]').click(); await W(p, '[data-el=notification]').first().waitFor(); await check(p, 'notifications');
  await W(p, '[data-el=notification]').first().click(); await check(p, 'notification open');
  await p.keyboard.press('Escape');
  await ask(p, 'ask me'); await W(p, '[data-el=option]').first().waitFor({ timeout: 15000 }); await check(p, 'question');
  await W(p, '[data-el=option]').first().click(); await W(p, '[data-el=keep]').waitFor({ timeout: 15000 }); await W(p, '[data-el=undo]').click();
  await ask(p, 'cannot do it'); await W(p, '[data-el=cannot]').waitFor({ timeout: 15000 }); await check(p, 'cannot');
  await W(p, '[data-el=cannot]').click(); await check(p, 'cannot + reason'); await W(p, '[data-el=dismiss]').click();
  await ask(p, 'just answer'); await W(p, '[data-el=answer]').waitFor({ timeout: 15000 }); await check(p, 'answer');
  await W(p, '[data-el=dismiss]').click();
  await ask(p, 'boom'); await W(p, '[data-el=error]').waitFor({ timeout: 15000 }); await check(p, 'error');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('axe: light theme and owner accents (hex, rgb(), hsl(), var(--brand)) keep their contrast', async () => {
  for (const [q, label] of [['theme=light', 'light'], ['theme=light&accent=%23e67e22', 'light orange'], ['accent=rgb(30,58,138)', 'dark navy'], ['accent=hsl(48%2096%25%2053%25)', 'dark yellow'], ['accent=var(--brand)', 'var(--brand)'], ['theme=light&accent=%23bdee63', 'light lime']]) {
    const p = await newPage(q);
    await openBar(p); await W(p, '[data-el=suggestion]').first().waitFor(); await check(p, `${label}: open`);
    await ask(p, 'red'); await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await check(p, `${label}: result`);
    const c = await p.evaluate(() => {
      const shell = document.querySelector('liquid-widget').shadowRoot.querySelector('.lq'); const keep = shell.querySelector('[data-el=keep]'); const orb = shell.querySelector('[data-el=launcher]');
      const rgb = (s) => s.match(/[\d.]+/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      const ratio = (a, b) => { const x = lum(rgb(a)); const y = lum(rgb(b)); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const ks = getComputedStyle(keep); const os = getComputedStyle(orb);
      return { keep: ratio(ks.color, ks.backgroundColor), orb: ratio(os.color, os.backgroundColor) };
    });
    assert.ok(c.keep >= 4.5, `${label}: Keep text ${c.keep.toFixed(2)}:1`);
    assert.ok(c.orb >= 3, `${label}: the orb's mark ${c.orb.toFixed(2)}:1`);
    await p.context().close();
  }
  assert.deepEqual(axeAll, [], `axe found ${axeAll.length} serious or critical problems`);
});

await t('keyboard: focus follows the bar from typing to working to the result; Keep is reachable and ⌘/Ctrl+Enter keeps', async () => {
  const p = await newPage();
  // the orb opens with Enter
  await W(p, '[data-el=launcher]').focus(); await p.keyboard.press('Enter');
  await W(p, '.lq.open [data-el=dock]').waitFor({ state: 'attached' }); await waitFocus(p, 'input');
  await p.keyboard.type('slow red'); await p.keyboard.press('Enter');
  await waitFocus(p, 'status');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
  await waitFocus(p, 'proposal');
  const seen = [];
  for (let i = 0; i < 4 && seen[seen.length - 1] !== 'keep'; i++) { await p.keyboard.press('Tab'); seen.push(await focused(p)); }
  assert.equal(seen[seen.length - 1], 'keep', `Tab from the result: ${seen.join(' → ')}`);
  await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Shift+Tab'); await p.keyboard.press('Shift+Tab');
  await waitFocus(p, 'proposal');
  await p.keyboard.press(`${mod}+Enter`);
  await W(p, '[data-el=toast]:has-text("Kept")').first().waitFor();
  await waitFocus(p, 'input');
  // Escape closes, and focus goes back to the orb that opened it
  await p.keyboard.press('Escape'); await p.keyboard.press('Escape');
  assert.equal(await isOpen(p), false);
  assert.equal(await focused(p), 'launcher');
  await p.context().close();
});

await t('keyboard: the changes list (rename with Enter, switch with Space, delete with a confirmation) and its menu', async () => {
  const p = await newPage('user=oscar');
  await ask(p, 'red'); await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await p.keyboard.press(`${mod}+Enter`); await W(p, '[data-el=toast]:has-text("Kept")').first().waitFor();
  await W(p, '[data-el=changes]').focus(); await p.keyboard.press('Enter');
  await W(p, '[data-el=change-row]').first().waitFor(); await waitFocus(p, 'changes');
  // rename: Enter on the name, type, Enter; focus returns to the name
  await W(p, '[data-el=name]').first().focus(); await p.keyboard.press('Enter');
  await waitFocus(p, 'edit');
  await p.keyboard.press(`${mod}+A`); await p.keyboard.type('Crimson heading'); await p.keyboard.press('Enter');
  await p.waitForFunction(() => window.Liquid.core.changes().some((c) => c.title === 'Crimson heading'));
  await waitFocus(p, 'name');
  // Escape while renaming cancels (and doesn't save what was typed)
  await p.keyboard.press('Enter'); await waitFocus(p, 'edit'); await p.keyboard.type(' NOT SAVED'); await p.keyboard.press('Escape');
  await waitFocus(p, 'name'); await p.waitForTimeout(300);
  assert.equal(await p.evaluate(() => window.Liquid.core.changes()[0].title), 'Crimson heading');
  // the switch: named by the change, toggled with Space, keeps focus
  assert.equal(await W(p, '[data-el=toggle]').first().getAttribute('aria-label'), 'Crimson heading');
  await W(p, '[data-el=toggle]').first().focus(); await p.keyboard.press('Space');
  await p.waitForFunction(() => document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=toggle]').getAttribute('aria-checked') === 'false');
  await waitFocus(p, 'toggle');
  const box = await W(p, '[data-el=toggle]').first().boundingBox();
  assert.ok(box.height >= 24 && box.width >= 24, `switch target ${box.width}×${box.height}`);
  // delete asks first, with focus on Cancel; Escape goes back to the delete button
  await W(p, '[data-el=act-delete]').first().focus(); await p.keyboard.press('Enter');
  await waitFocus(p, 'confirm-cancel');
  await p.keyboard.press('Escape'); await waitFocus(p, 'act-delete');
  // the menu: Enter on More opens it on its first item, arrows move, Escape returns to More
  await W(p, '[data-el=more]').focus(); await p.keyboard.press('Enter');
  await waitFocus(p, 'menu-pause');
  assert.equal(await W(p, '[data-el=more]').getAttribute('aria-expanded'), 'true');
  await p.keyboard.press('ArrowDown'); await waitFocus(p, 'menu-safe');
  await p.keyboard.press('ArrowUp'); await waitFocus(p, 'menu-pause');
  await p.keyboard.press('Escape'); await waitFocus(p, 'more');
  assert.equal(await W(p, '[data-el=menu]').count(), 0);
  // Escape closes the sheet and returns to its button
  await p.keyboard.press('Escape'); await waitFocus(p, 'changes');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('keyboard: question options are buttons; their number picks one, and so does typing it', async () => {
  const p = await newPage();
  await ask(p, 'ask me'); await W(p, '[data-el=option]').first().waitFor({ timeout: 15000 });
  assert.equal(await W(p, '[data-el=option]').first().evaluate((e) => e.tagName), 'BUTTON');
  await waitFocus(p, 'input');
  await p.keyboard.press('ArrowUp'); await waitFocus(p, 'option');
  await p.keyboard.press('2');
  await W(p, '[data-el=title]').waitFor({ timeout: 15000 });
  assert.match(await W(p, '[data-el=title]').textContent(), /Amber/);
  await W(p, '[data-el=undo]').click();
  await ask(p, 'ask again'); await W(p, '[data-el=option]').first().waitFor({ timeout: 15000 });
  await waitFocus(p, 'input');
  await p.keyboard.type('3'); await p.keyboard.press('Enter');
  await W(p, '[data-el=title]').waitFor({ timeout: 15000 });
  assert.match(await W(p, '[data-el=title]').textContent(), /Teal/);
  await p.context().close();
});

await t('keyboard: pointing at something with the arrow keys and Enter', async () => {
  const p = await newPage();
  await openBar(p);
  await W(p, '[data-el=point]').focus(); await p.keyboard.press('Enter');
  await W(p, '.pick-hint').waitFor({ state: 'attached' });
  await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowDown');
  const boxed = await p.evaluate(() => !document.querySelector('liquid-widget').shadowRoot.querySelector('.pick-box').hidden);
  assert.ok(boxed, 'an element is highlighted');
  await p.keyboard.press('Enter');
  await W(p, '.tag.mono').waitFor();
  await waitFocus(p, 'input');
  assert.equal(await W(p, '.pick-hint').count(), 0);
  await p.context().close();
});

await t('screen readers hear the result, a question and an error when focus is elsewhere', async () => {
  const p = await newPage();
  const said = () => W(p, '[data-el=announce]').textContent();
  await ask(p, 'slow red'); await W(p, '[data-el=status]').waitFor();
  await p.locator('#appbtn').focus(); // the person went back to the app while it works
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
  await p.waitForFunction(() => /Red heading/.test(document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=announce]').textContent));
  assert.match(await said(), /Tested on this page/);
  assert.equal(await p.evaluate(() => document.activeElement.id), 'appbtn', 'focus stays in the app');
  await W(p, '[data-el=undo]').click();
  await ask(p, 'ask me'); await W(p, '[data-el=option]').first().waitFor({ timeout: 15000 });
  await p.waitForFunction(() => /Which colour\?.*Amber/.test(document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=announce]').textContent));
  await W(p, '[data-el=option]').first().click(); await W(p, '[data-el=keep]').waitFor({ timeout: 15000 }); await W(p, '[data-el=undo]').click();
  await ask(p, 'boom'); await W(p, '[data-el=error]').waitFor({ timeout: 15000 });
  await p.waitForFunction(() => /didn’t work/.test(document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=announce]').textContent));
  await p.context().close();
});

await t('input methods: Enter and Escape that belong to a composition never send, save or close', async () => {
  const p = await newPage();
  await openBar(p);
  await W(p, '[data-el=input]').fill('にほんご');
  // Safari: compositionend, then keydown Enter with isComposing false and keyCode 229
  await imeKey(p, '[data-el=input]', { before: 'compositionend', key: 'Enter', keyCode: 229 });
  // Chromium / Firefox: keydown Enter while composing
  await imeKey(p, '[data-el=input]', { before: 'compositionstart', key: 'Enter', isComposing: true });
  await p.waitForTimeout(300);
  assert.equal(await W(p, '[data-el=status]').count(), 0, 'nothing was sent');
  assert.equal(await W(p, '[data-el=input]').inputValue(), 'にほんご');
  // Escape cancels the candidate, not Liquid
  await imeKey(p, '[data-el=input]', { before: 'compositionstart', key: 'Escape', isComposing: true });
  await p.waitForTimeout(200);
  assert.equal(await isOpen(p), true, 'Escape while composing leaves Liquid open');
  // renaming: Enter that commits a candidate doesn't save
  await W(p, '[data-el=input]').fill('red'); await W(p, '[data-el=input]').press('Enter');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await W(p, '[data-el=keep]').click(); await W(p, '[data-el=toast]:has-text("Kept")').first().waitFor();
  await W(p, '[data-el=changes]').click(); await W(p, '[data-el=name]').first().dblclick();
  await W(p, '[data-el=edit]').fill('赤い見出し');
  await imeKey(p, '[data-el=edit]', { before: 'compositionstart', key: 'Enter', isComposing: true, keyCode: 229 });
  await p.waitForTimeout(400);
  assert.equal(await W(p, '[data-el=edit]').count(), 1, 'still renaming');
  assert.equal(await p.evaluate(() => window.Liquid.core.changes()[0].title), 'Red heading');
  await W(p, '[data-el=edit]').press('Enter');
  await p.waitForFunction(() => window.Liquid.core.changes()[0].title === '赤い見出し');
  await p.context().close();
});

await t('translation: labels with values and plural forms, Intl times, server step templates, and a runtime language switch', async () => {
  const labels = {
    'Change anything…': 'Ändere irgendetwas…',
    'Tested on this page · {n} checks passed': { one: 'Auf dieser Seite getestet · {n} Prüfung bestanden', other: 'Auf dieser Seite getestet · {n} Prüfungen bestanden' },
    'Finding “{text}”': 'Suche „{text}“',
    'Rename “{title}”': '„{title}“ umbenennen',
  };
  const p = await newPage(`lang=de&labels=${encodeURIComponent(JSON.stringify(labels))}`);
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').getAttribute('lang')), 'de');
  await openBar(p);
  assert.equal(await W(p, '[data-el=input]').getAttribute('placeholder'), 'Ändere irgendetwas…');
  await ask(p, 'slow red'); await W(p, '[data-el=status]').waitFor();
  await p.waitForFunction(() => window.Liquid.core.state.runs.size > 0);
  // the server sends a template and values beside its English text; the app's translation of the template wins
  await p.evaluate(() => { const run = Array.from(window.Liquid.core.state.runs.values()).pop(); run.push('step', { key: 'find', label: 'Finding “Bestellungen”', labelKey: 'Finding “{text}”', labelVars: { text: 'Bestellungen' }, state: 'now' }); });
  // (in the list of steps: the server's own next step may already be the current one)
  await W(p, '[data-el=status]').click();
  await W(p, '[data-el=step]:has-text("Suche „Bestellungen“")').waitFor();
  await p.evaluate(() => { const run = Array.from(window.Liquid.core.state.runs.values()).pop(); run.push('step', { key: 'other', label: 'Looking closer at the page', labelKey: 'Looking closer at {thing}', labelVars: { thing: 'x' }, state: 'now' }); });
  await W(p, '[data-el=step]:has-text("Looking closer at the page")').waitFor(); // no translation: the server's English
  await W(p, '[data-el=tested]').waitFor({ timeout: 20000 });
  assert.equal((await W(p, '[data-el=tested]').textContent()).trim(), 'Auf dieser Seite getestet · 1 Prüfung bestanden');
  await W(p, '[data-el=keep]').click(); await W(p, '[data-el=toast]').first().waitFor();
  await W(p, '[data-el=changes]').click(); await W(p, '[data-el=act-history]').first().click({ force: true });
  await W(p, '[data-el=version]').first().waitFor();
  assert.match(await W(p, '[data-el=version] .meta').first().textContent(), /jetzt|vor/, 'relative time in German');
  assert.equal(await W(p, '[data-el=name]').first().getAttribute('aria-label'), '„Red heading“ umbenennen');
  // switching language at runtime re-renders everything, right-to-left included
  await p.evaluate(() => window.Liquid.configure({ labels: { 'Change anything…': 'غيّر أي شيء…', 'Change this app': 'غيّر هذا التطبيق', 'Your changes': 'تغييراتك' }, lang: 'ar' }));
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').getAttribute('dir')), 'rtl');
  assert.equal(await W(p, '[data-el=launcher]').getAttribute('aria-label'), 'غيّر هذا التطبيق');
  assert.match(await W(p, '.head .h').first().textContent(), /تغييراتك/);
  await p.keyboard.press('Escape');
  assert.equal(await W(p, '[data-el=input]').getAttribute('placeholder'), 'غيّر أي شيء…');
  // and back to English
  await p.evaluate(() => window.Liquid.configure({ labels: {}, lang: null }));
  assert.equal(await p.evaluate(() => document.querySelector('liquid-widget').shadowRoot.querySelector('.lq').hasAttribute('dir')), false);
  assert.equal(await W(p, '[data-el=input]').getAttribute('placeholder'), 'Change anything…');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

await t('destroy and init again: one font sheet while mounted (from the first open), none once destroyed', async () => {
  const p = await newPage();
  const count = () => p.evaluate(() => (document.adoptedStyleSheets || []).filter((x) => x.liquidMarker === 'liquid-fonts').length + document.querySelectorAll('style[data-liquid="liquid-fonts"]').length);
  assert.equal(await count(), 0, 'no fonts before the panel opens');
  await openBar(p);
  assert.equal(await count(), 1);
  const settings = await p.evaluate(() => ({ server: window.Liquid.core.settings.server, project: window.Liquid.core.settings.project, user: window.Liquid.core.settings.user }));
  for (let i = 0; i < 4; i++) {
    await p.evaluate(async (o) => { await window.Liquid.destroy(); window.Liquid.init({ ...o, widgetNow: true }); }, settings);
    await p.waitForFunction(() => document.querySelector('liquid-widget'), null, { timeout: 5000 });
    await W(p, '[data-el=launcher]').waitFor({ state: 'attached' });
    await p.evaluate(() => window.Liquid.open && window.Liquid.open());
    await W(p, '.lq.open').waitFor({ state: 'attached' });
  }
  assert.equal(await count(), 1, 'one sheet after four remounts');
  await p.evaluate(() => window.Liquid.destroy());
  assert.equal(await count(), 0, 'gone with the widget');
  await p.context().close();
});

await t('language tags written with underscores (ar_EG) and data that looks like a label', async () => {
  const p = await newPage('pagelang=ar_EG');
  await p.evaluate(() => window.Liquid.configure({ labels: { 'Change anything…': 'غيّر أي شيء…', Keep: 'احتفظ' } }));
  const shell = await p.evaluate(() => { const s = document.querySelector('liquid-widget').shadowRoot.querySelector('.lq'); return { lang: s.getAttribute('lang'), dir: s.getAttribute('dir') }; });
  assert.deepEqual(shell, { lang: 'ar-EG', dir: 'rtl' });
  // a change titled like a word of the widget keeps its own title everywhere
  await ask(p, 'add a watcher'); await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
  assert.equal((await W(p, '[data-el=title]').textContent()).trim(), 'Keep');
  assert.match(await W(p, '[data-el=keep]').textContent(), /احتفظ/);
  await W(p, '[data-el=keep]').click(); await W(p, '[data-el=toast]').first().waitFor();
  await W(p, '[data-el=changes]').click(); await W(p, '[data-el=toggle]').first().waitFor();
  assert.equal(await W(p, '[data-el=toggle]').first().getAttribute('aria-label'), 'Keep');
  assert.equal((await W(p, '[data-el=name]').first().textContent()).trim(), 'Keep');
  await p.context().close();
});

await t('reduced motion: nothing spins, the busy state stays visible', async () => {
  const p = await newPage('', { reducedMotion: 'reduce' });
  await ask(p, 'slow red'); await W(p, '[data-el=status]').waitFor();
  const anim = await p.evaluate(() => { const r = document.querySelector('liquid-widget').shadowRoot; return [getComputedStyle(r.querySelector('.orb'), '::before').animationIterationCount, getComputedStyle(r.querySelector('.mark.busy'), '::after').animationIterationCount]; });
  assert.deepEqual(anim, ['1', '1']);
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
  await p.context().close();
});

if (BROWSER === 'chromium' || BROWSER === 'chrome' || BROWSER === 'msedge') {
  await t('high contrast (forced colours): edges, switches, dots and the focus ring stay visible', async () => {
    const p = await newPage('', { forcedColors: 'active' });
    await ask(p, 'red'); await W(p, '[data-el=keep]').waitFor({ timeout: 20000 }); await W(p, '[data-el=keep]').click(); await W(p, '[data-el=toast]').first().waitFor();
    await W(p, '[data-el=changes]').click(); await W(p, '[data-el=toggle]').first().waitFor();
    const st = await p.evaluate(() => {
      const r = document.querySelector('liquid-widget').shadowRoot; const sw = r.querySelector('[data-el=toggle]');
      return { bar: getComputedStyle(r.querySelector('.bar')).borderTopStyle, track: getComputedStyle(sw, '::before').borderTopStyle, knob: getComputedStyle(sw, '::after').backgroundColor, dot: getComputedStyle(r.querySelector('.dot')).backgroundColor };
    });
    assert.equal(st.bar, 'solid'); assert.equal(st.track, 'solid');
    assert.notEqual(st.knob, 'rgba(0, 0, 0, 0)'); assert.notEqual(st.dot, 'rgba(0, 0, 0, 0)');
    await p.context().close();
  });
}

await t('the owner dashboard: axe-clean pages, a drawer that takes and returns focus, rows that open from the keyboard', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true });
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`${LIQ}/dashboard#token=${liquid.adminToken}`); await p.locator('nav.menu a').first().waitFor({ timeout: 15000 });
  assert.equal(await p.evaluate(() => document.documentElement.lang), 'en');
  const found = [];
  for (const scheme of ['dark', 'light']) {
    await p.emulateMedia({ colorScheme: scheme });
    for (const route of ['overview', 'changes', 'requests', 'functions', 'data', 'runs', 'people', 'hooks', 'audit', 'settings']) {
      await p.goto(`${LIQ}/dashboard#/${route}`); await p.locator('.ph h1').waitFor(); await p.waitForTimeout(500);
      found.push(...(await axe(p, 'page', `dashboard ${scheme} ${route}`)).map((v) => `${scheme} ${route}: ${v}`));
    }
  }
  // the chart is one image with a summary (its numbers are in the table view), not fourteen unlabelled tab stops
  await p.goto(`${LIQ}/dashboard#/overview`); await p.locator('.chart svg').waitFor();
  assert.equal(await p.locator('.chart svg [tabindex]').count(), 0);
  assert.match(await p.locator('.chart svg').getAttribute('aria-label'), /last 14 days/);
  // a change's drawer: closed it is inert; Enter on a row opens it with focus inside; Escape returns focus to the row
  await p.goto(`${LIQ}/dashboard#/changes`); await p.locator('tbody tr.click').first().waitFor();
  assert.equal(await p.evaluate(() => { const d = document.querySelector('.drawer'); return d.inert && !d.hasAttribute('aria-modal'); }), true, 'closed drawer is inert');
  const id = await p.locator('tbody tr.click').first().getAttribute('data-id');
  await p.locator('tbody tr.click').first().focus(); await p.keyboard.press('Enter');
  await p.locator('.drawer.on [role=tab]').first().waitFor();
  await p.waitForFunction(() => document.querySelector('.drawer').contains(document.activeElement));
  assert.equal(await p.evaluate(() => document.querySelector('.drawer').getAttribute('aria-modal') === 'true' && document.querySelector('.shell').inert), true);
  found.push(...(await axe(p, 'page', 'dashboard drawer')).map((v) => `drawer: ${v}`));
  await p.locator('[role=tab][aria-selected=true]').focus(); await p.keyboard.press('ArrowRight');
  await p.waitForFunction(() => document.activeElement && document.activeElement.id === 'tab-code');
  found.push(...(await axe(p, 'page', 'dashboard drawer code')).map((v) => `drawer code: ${v}`));
  await p.keyboard.press('Escape');
  await p.waitForFunction((x) => document.activeElement && document.activeElement.getAttribute('data-id') === x, id, { timeout: 3000 });
  assert.equal(await p.evaluate(() => document.querySelector('.drawer').inert && !document.querySelector('.shell').inert), true);
  // a run's row opens with Enter
  await p.goto(`${LIQ}/dashboard#/runs`); await p.locator('tbody tr.click').first().waitFor();
  await p.locator('tbody tr.click').first().focus(); await p.keyboard.press('Enter');
  await p.waitForFunction(() => /^#\/runs\/./.test(location.hash));
  await p.locator('.timeline').waitFor();
  found.push(...(await axe(p, 'page', 'dashboard run')).map((v) => `run: ${v}`));
  assert.deepEqual(found, []);
  // a translation installed in the console: its own words change; a change's title and its code never do
  await p.evaluate(() => localStorage.setItem('liquid:dashboard-labels', JSON.stringify({ Changes: 'Änderungen', Code: 'Quelltext', Keep: 'Behalten', ctx: 'Kontext', watch: 'beobachten', h1: 'Überschrift' })));
  await p.goto(`${LIQ}/dashboard#/changes`); await p.reload(); await p.locator('tbody tr.click').first().waitFor();
  assert.equal((await p.locator('.ph h1').textContent()).trim(), 'Änderungen');
  const row = p.locator('tbody tr.click', { hasText: 'Keep' }).first();
  assert.equal((await row.locator('.ttl').textContent()).trim(), 'Keep');
  await row.click(); await p.locator('#tab-code').waitFor();
  assert.equal((await p.locator('#tab-code').textContent()).trim(), 'Quelltext');
  assert.equal((await p.locator('.drawer h2').textContent()).trim(), 'Keep');
  await p.locator('#tab-code').click(); await p.locator('.drawer pre.code').first().waitFor();
  assert.match(await p.locator('.drawer pre.code').first().textContent(), /ctx\.watch\('h1'/);
  await p.evaluate(() => localStorage.removeItem('liquid:dashboard-labels'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

await browser.close(); app.close(); await liquid.close();
if (!AXE) console.log('(axe-core not found: set AXE_CORE=<path to axe.min.js> to include the axe checks)');
console.log(`a11y (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
