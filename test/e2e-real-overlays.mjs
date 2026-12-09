// The widget over real component libraries' overlays: a Radix Dialog in shadcn-admin (focus scope, dismissable
// layer, aria-hidden siblings, pointer-events: none on the body, react-remove-scroll) and MUI's Modal-based Popover
// in Material Kit (TrapFocus). Liquid runs here on :4400 with a mock agent; the apps must be up
// (demos/real-world/shadcn-admin/start.sh on :5201, demos/real-world/material-kit/start.sh on :5203).
import { launchBrowser } from './helpers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
const mock = async ({ call }) => {
  const out = await call('submit_change', { title: 'Tinted overlay heading', summary: 'Tints headings in the open overlay.', routes: ['**'], css: '[role=dialog] h2, .MuiPopover-paper h6 { color: rgb(200, 0, 0) !important; }', js: '', anchors: [], checks: [] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const cfg = resolveConfig({ project: 'shadcn-admin', origins: ['http://localhost:*'], ai: { provider: 'mock', mock } }, { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-rov-')), env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
await liquid.listen(4400, '127.0.0.1');

const browser = await launchBrowser();
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const W = (p, sel) => p.locator(`liquid-widget ${sel}`);
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 30000 });
const liquidFocused = (p) => p.waitForFunction(() => { const h = document.querySelector('liquid-widget'); return h && h.shadowRoot.activeElement && h.shadowRoot.activeElement.dataset.el === 'input'; }, null, { timeout: 4000 });

async function useOverlay(p, isOpen, label) {
  await p.keyboard.press('Alt+L');
  await W(p, '.lq.open [data-el=dock]').waitFor();
  await liquidFocused(p);
  await W(p, '[data-el=input]').click();
  await p.keyboard.type('tint this heading');
  assert.equal(await W(p, '[data-el=input]').inputValue(), 'tint this heading', `${label}: typing reaches Liquid`);
  assert.ok(await isOpen(), `${label}: the overlay is still open after clicking and typing in Liquid`);
  await p.keyboard.press('Enter');
  await W(p, '[data-el=keep]').waitFor({ timeout: 20000 });
  await W(p, '[data-el=keep]').click();
  await W(p, '[data-el=toast]:has-text("Kept")').first().waitFor();
  assert.ok(await isOpen(), `${label}: still open after keeping`);
  for (let i = 0; i < 3 && (await p.locator('liquid-widget .lq.open').count()); i++) { await W(p, '[data-el=input]').click().catch(() => {}); await p.keyboard.press('Escape'); await p.waitForTimeout(150); }
  assert.equal(await p.locator('liquid-widget .lq.open').count(), 0, `${label}: Escape closes Liquid`);
  assert.ok(await isOpen(), `${label}: Escape in Liquid left the overlay open`);
}

await t('shadcn-admin: a Radix Dialog stays open and usable while Liquid changes it', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto('http://localhost:5201/tasks'); await ready(p);
  await p.getByRole('button', { name: /create/i }).first().click();
  const dialog = p.locator('[role=dialog]').first();
  await dialog.waitFor();
  await useOverlay(p, async () => (await p.locator('[role=dialog]').count()) > 0, 'radix');
  assert.equal(await dialog.locator('h2').first().evaluate((e) => getComputedStyle(e).color), 'rgb(200, 0, 0)', 'the kept change styles the dialog');
  // the app's own dialog still works: its fields take input and it closes with its own Escape
  await dialog.locator('input').first().click();
  await p.keyboard.type('Bug: x');
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('[role=dialog]'), null, { timeout: 5000 });
  await p.waitForFunction(() => document.querySelector('liquid-widget') && document.querySelector('liquid-widget').parentElement === document.documentElement, null, { timeout: 4000 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

await t('Material Kit: an MUI Popover (Modal + TrapFocus) stays open and usable while Liquid changes it', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  // the template's demo sign-in (its form comes filled in)
  await p.goto('http://localhost:5203/auth/sign-in', { timeout: 120000 }); await p.getByRole('button', { name: /sign in/i }).click(); await p.waitForURL(/dashboard/, { timeout: 60000 });
  await ready(p);
  const avatar = p.locator('.MuiAvatar-root:has(img[src="/assets/avatar.png"])').first();
  await avatar.click();
  await p.locator('.MuiPopover-paper').first().waitFor();
  await useOverlay(p, async () => (await p.locator('.MuiPopover-paper').count()) > 0, 'mui');
  assert.deepEqual(errors.filter((e) => !/hydrat/i.test(e)), []);
  await ctx.close();
});

await browser.close(); await liquid.close();
console.log(`real overlays: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
