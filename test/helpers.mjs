// Shared helpers for driving the Liquid widget in Playwright tests (uses the widget's data-el hooks).
import { chromium, firefox, webkit } from 'playwright';

// BROWSER=firefox | webkit (Safari's engine; npx playwright install firefox webkit) | chrome | msedge (installed
// Google Chrome / Microsoft Edge) runs a suite in that browser; Chromium by default.
export const BROWSER = process.env.BROWSER || 'chromium';
export function launchBrowser(opts = {}) {
  if (BROWSER === 'chrome' || BROWSER === 'msedge') return chromium.launch({ ...opts, channel: BROWSER });
  const type = { chromium, firefox, webkit }[BROWSER];
  if (!type) throw new Error(`Unknown BROWSER "${BROWSER}" (chromium, firefox, webkit, chrome or msedge)`);
  return type.launch(opts);
}
export const W = (page, sel) => page.locator(`liquid-widget ${sel}`);

export const ready = (page, timeout = 20000) => page.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && window.Liquid.core.state.session.session, null, { timeout });

export async function openBar(page) {
  if (!(await page.locator('liquid-widget .lq.open').count())) await W(page, '[data-el=launcher]').click();
  await W(page, '.lq.open [data-el=dock]').waitFor({ state: 'attached' });
}

export async function ask(page, text) {
  await openBar(page);
  await W(page, '[data-el=input]').fill(text);
  await W(page, '[data-el=input]').press('Enter');
}

export const waitResult = (page, title, timeout = 30000) => W(page, `[data-el=title]:has-text("${title}")`).waitFor({ timeout });
export const waitQuestion = (page, text, timeout = 30000) => W(page, `[data-el=question]:has-text("${text}")`).waitFor({ timeout });
export const waitCannot = (page, timeout = 30000) => W(page, '[data-el=cannot]').waitFor({ timeout });
// Waits for whatever the agent ends with; returns 'proposal' | 'question' | 'cannot' | 'error'.
export async function waitOutcome(page, timeout = 6 * 60000) {
  await W(page, '[data-el=keep], [data-el=question], [data-el=cannot], [data-el=answer], [data-el=error]').first().waitFor({ timeout });
  if (await W(page, '[data-el=keep]').count()) return 'proposal';
  if (await W(page, '[data-el=answer]').count()) return 'answer';
  if (await W(page, '[data-el=question]').count()) return 'question';
  if (await W(page, '[data-el=cannot]').count()) return 'cannot';
  return 'error';
}

export async function keep(page) {
  await openBar(page);
  await W(page, '[data-el=keep]').click();
  await W(page, '[data-el=toast]:has-text("Kept")').first().waitFor();
}
export async function undo(page) { await openBar(page); await W(page, '[data-el=undo]').click(); await W(page, '[data-el=keep]').waitFor({ state: 'detached' }); }
export const tested = async (page) => (await W(page, '[data-el=tested]').textContent()).trim();

export async function openChanges(page) {
  await openBar(page);
  if (!(await W(page, '[data-el=changes-list]').count())) await W(page, '[data-el=changes]').click();
}

export async function closeBar(page) {
  for (let i = 0; i < 3 && (await page.locator('liquid-widget .lq.open').count()); i++) { await W(page, '[data-el=dock]').press('Escape').catch(() => page.keyboard.press('Escape')); await page.waitForTimeout(80); }
}

// Serve the test server's bundle when demo apps point at :4400.
export async function routeBundle(ctx, server) {
  if (/:4400$/.test(server)) return;
  await ctx.route(/localhost:4400\/liquid\.js/, async (route) => { const r = await fetch(`${server}/liquid.js`); route.fulfill({ status: 200, contentType: 'text/javascript', body: await r.text() }); });
}
