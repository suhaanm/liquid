// Screenshots of the owner dashboard (dark and light) from a running Liquid server.
// Usage: node scripts/capture-dashboard.mjs <outDir> <server> <adminTokenFile> [project]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [OUT, SERVER, TOKEN_FILE, PROJECT] = process.argv.slice(2);
if (!OUT || !SERVER || !TOKEN_FILE) { console.error('usage: node scripts/capture-dashboard.mjs <outDir> <server> <adminTokenFile> [project]'); process.exit(1); }
fs.mkdirSync(OUT, { recursive: true });
const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const browser = await chromium.launch();
for (const theme of ['dark', 'light']) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: theme });
  if (PROJECT) await ctx.addInitScript((p) => localStorage.setItem('liquid:project', p), PROJECT);
  const page = await ctx.newPage();
  const go = async (hash, name, wait = 1500) => { await page.goto(`${SERVER}/dashboard${hash}`); await page.waitForTimeout(wait); await page.screenshot({ path: path.join(OUT, `dashboard-${theme}-${name}.png`) }); console.log('  ', theme, name); };
  await page.goto(`${SERVER}/dashboard#token=${token}`); await page.waitForTimeout(2000);
  await go('#/overview', '1-overview');
  await go('#/changes', '2-changes');
  const first = await page.evaluate(() => { const a = document.querySelector('tbody tr.click'); return a ? true : false; });
  if (first) { await page.locator('tbody tr.click').first().click(); await page.waitForTimeout(1200); await page.screenshot({ path: path.join(OUT, `dashboard-${theme}-3-change.png`) }); console.log('  ', theme, '3-change'); }
  await go('#/data', '4-data');
  await go('#/runs', '5-runs');
  const run = await page.locator('tbody tr.click').count();
  if (run) { await page.locator('tbody tr.click').first().click(); await page.waitForTimeout(1200); await page.screenshot({ path: path.join(OUT, `dashboard-${theme}-6-run.png`) }); console.log('  ', theme, '6-run'); }
  await go('#/functions', '7-functions');
  await go('#/settings', '8-settings');
  await ctx.close();
}
await browser.close();
