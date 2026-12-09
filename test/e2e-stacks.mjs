// Runs a probe change (watch + inject + store + shadow-piercing table column + shortcut) on every
// demo stack through the real widget, then keeps it and checks it re-applies after a reload and
// after client-side navigation. Usage: node test/e2e-stacks.mjs [server]
import { launchBrowser } from './helpers.mjs';
import os from 'node:os';
import path from 'node:path';
import { W, ready, ask, waitResult, keep, tested, routeBundle } from './helpers.mjs';
const SERVER = process.argv[2] || 'http://127.0.0.1:4410';
// Fresh people every run, so changes and store values from earlier runs never leak in.
const RUN = process.env.RUN_ID || Date.now().toString(36);
const stacks = [
  ['vanilla', 5101], ['react', 5102], ['next', 5103], ['vue', 5104], ['svelte', 5105], ['flask', 5106], ['lit', 5107], ['angular', 5108], ['csp', 5109],
];
const browser = await launchBrowser();
let failed = 0;
for (const [name, port] of stacks) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.addInitScript(({ server, name, run }) => { window.liquidSettings = { server, project: name, user: { id: `probe_${name}_${run}`, name: 'Probe' } }; }, { server: SERVER, name, run: RUN });
  await routeBundle(ctx, SERVER);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource|_stcore|host-config/.test(m.text())) errors.push(m.text()); });
  const t0 = Date.now();
  const notes = [];
  try {
    await page.goto(`http://localhost:${port}/orders`, { waitUntil: 'load' });
    await ready(page);
    await ask(page, 'stack probe with table');
    await waitResult(page, 'Stack probe');
    const t = await tested(page);
    if (!/Tested on this page/.test(t)) throw new Error(`preview did not pass: ${t}`);
    await keep(page);
    // How the change's code actually ran (Function, blob module or server module under strict CSPs).
    notes.push(`exec=${await page.evaluate(() => window.Liquid.core.execUsed.last)}`);
    const cols = await page.locator('td.lq-col').count();
    notes.push(`cols=${cols}`);
    // reload: re-applies from server
    await page.reload({ waitUntil: 'load' });
    await page.locator('.lq-probe').first().waitFor({ timeout: 10000 });
    const probeText = await page.locator('.lq-probe').first().textContent();
    if (!/probe 2/.test(probeText)) throw new Error(`store did not persist: "${probeText}"`);
    // navigate away and back (client-side where the app supports it)
    const ordersLink = page.locator('a[href="/"], a[href="/overview"]').first();
    if (await ordersLink.count()) { await ordersLink.click(); await page.waitForTimeout(700); }
    await page.goBack(); await page.waitForTimeout(900);
    await page.locator('td.lq-col').first().waitFor({ timeout: 10000 });
    // shortcut
    await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.press('Shift+Slash');
    await page.keyboard.press('Escape');
    const toast = await page.locator('liquid-widget [data-el=toast]:has-text("probe shortcut")').count();
    notes.push(`shortcut=${toast ? 'ok' : 'missed'}`);
    const bad = errors.filter((e) => !/4400|ERR_CONNECTION_REFUSED/.test(e));
    // Anything Liquid itself puts in the app's console (CSP violations for its fonts or code, errors) fails the stack.
    const ours = bad.filter((e) => e.includes(new URL(SERVER).host) || /liquid/i.test(e));
    if (ours.length) throw new Error(`Liquid caused console errors: ${ours.slice(0, 2).join(' | ')}`);
    if (bad.length) notes.push(`console: ${bad.slice(0, 2).join(' | ')}`);
    console.log(`  ✓ ${name.padEnd(8)} ${((Date.now() - t0) / 1000).toFixed(1)}s  ${notes.join('  ')}`);
  } catch (e) {
    failed++;
    console.log(`  ✕ ${name.padEnd(8)} ${e.message.split('\n')[0]}  ${notes.join('  ')}`);
    await page.screenshot({ path: path.join(os.tmpdir(), `liquid-stack-fail-${name}.png`) }).catch(() => {});
  }
  await ctx.close();
}
await browser.close();
console.log(`\n${stacks.length - failed}/${stacks.length} stacks passed`);
process.exit(failed ? 1 : 0);
