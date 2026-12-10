// Shared helpers for driving the Liquid widget in Playwright tests (uses the widget's data-el hooks).
import { chromium, firefox, webkit } from 'playwright';

// BROWSER=firefox | webkit (Safari's engine; npx playwright install firefox webkit) | chrome | msedge (installed
// Google Chrome / Microsoft Edge) runs a suite in that browser; Chromium by default.
export const BROWSER = process.env.BROWSER || 'chromium';
// Liquid.core only exists with debugging on: every page of a browser from launchBrowser() gets liquidSettings.debug =
// true, merged into whatever liquidSettings the page (or another init script) sets, as liquid check does.
// launchBrowser({ liquidDebug: false }) leaves pages as they are; withLiquidDebug(browser) for a browser launched otherwise.
export function launchBrowser({ liquidDebug = true, ...opts } = {}) {
  const debug = (b) => (liquidDebug ? withLiquidDebug(b) : b);
  if (BROWSER === 'chrome' || BROWSER === 'msedge') return chromium.launch({ ...opts, channel: BROWSER }).then(debug);
  const type = { chromium, firefox, webkit }[BROWSER];
  if (!type) throw new Error(`Unknown BROWSER "${BROWSER}" (chromium, firefox, webkit, chrome or msedge)`);
  return type.launch(opts).then(debug);
}
export function liquidDebugScript() {
  let value = { debug: true };
  try { Object.defineProperty(window, 'liquidSettings', { configurable: true, enumerable: true, get: () => value, set: (v) => { value = { debug: true, ...(v && typeof v === 'object' ? v : {}) }; } }); } catch (_) {}
}
export function withLiquidDebug(browser) {
  if (browser.__liquidDebug) return browser;
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (o) => { const c = await newContext(o); await c.addInitScript(liquidDebugScript); return c; };
  browser.__liquidDebug = true; // (newPage goes through newContext)
  return browser;
}
export const W = (page, sel) => page.locator(`liquid-widget ${sel}`);

export const ready = (page, timeout = 20000) => page.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session && window.Liquid.core.api.signedIn, null, { timeout });

// The session token of a person who is not an owner, as this tab keeps it for its next page (Liquid's objects never
// hold it; owners' sessions are kept nowhere page scripts can read).
export const sessionToken = (page) => page.evaluate(() => { const k = Object.keys(sessionStorage).find((x) => x.startsWith('liquid:session:')); return k ? JSON.parse(sessionStorage.getItem(k)).res.session : null; });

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

// Serve the test server's bundle when demo apps point at :4400: liquid.js, and the widget's panel it loads on first open
// (with CORS: liquid.js loads it pinned by its integrity hash).
export async function routeBundle(ctx, server) {
  if (/:4400$/.test(server)) return;
  await ctx.route(/localhost:4400\/liquid(\.panel)?\.js/, async (route) => { const u = new URL(route.request().url()); const r = await fetch(`${server}${u.pathname}${u.search}`); route.fulfill({ status: r.status, headers: { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*' }, body: await r.text() }); });
}
