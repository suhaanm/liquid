// Screenshots of every widget state, driven by the scripted agent (deterministic) on the demo app.
// Usage: node scripts/capture-widget.mjs <outDir> [server=http://127.0.0.1:4410] [app=http://localhost:5101]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { W, ready, ask, waitResult, keep, closeBar, routeBundle, openChanges } from '../test/helpers.mjs';

const OUT = process.argv[2];
const SERVER = process.argv[3] || 'http://127.0.0.1:4410';
const APP = process.argv[4] || 'http://localhost:5101';
if (!OUT) { console.error('usage: node scripts/capture-widget.mjs <outDir>'); process.exit(1); }
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const RUN = Date.now().toString(36);

async function session(theme) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: theme === 'light' ? 'light' : 'dark' });
  await ctx.addInitScript(({ server, theme, id }) => { window.liquidSettings = { server, theme, user: { id, name: 'Sam Rivera', email: `${id}@example.test` } }; }, { server: SERVER, theme, id: `shots_${theme}_${RUN}` });
  await routeBundle(ctx, SERVER);
  const page = await ctx.newPage();
  await page.goto(`${APP}/orders`); await ready(page); await page.waitForTimeout(800);
  return { ctx, page };
}
const shot = async (page, name, clip) => { await page.waitForTimeout(450); await page.screenshot({ path: path.join(OUT, `${name}.png`), ...(clip ? { clip } : {}) }); console.log('  ', name); };
const dock = { x: 220, y: 380, width: 1000, height: 520 };

for (const theme of ['dark', 'light']) {
  const { ctx, page } = await session(theme);
  await shot(page, `${theme}-01-orb`, { x: 1040, y: 640, width: 400, height: 260 });
  await page.keyboard.press('Alt+KeyL');
  await W(page, '[data-el=suggestion]').first().waitFor({ timeout: 5000 }).catch(() => {});
  await shot(page, `${theme}-02-open`);
  await ask(page, 'slowly highlight big orders');
  await W(page, '[data-el=status]').waitFor();
  await page.waitForTimeout(1500);
  await W(page, '[data-el=status]').click().catch(() => {});
  await shot(page, `${theme}-03-working`, dock);
  await waitResult(page, 'Highlight big orders');
  await shot(page, `${theme}-04-result`);
  await keep(page);
  await page.waitForTimeout(600);
  await ask(page, 'ask me about colours');
  await W(page, '[data-el=option]').first().waitFor({ timeout: 15000 });
  await shot(page, `${theme}-05-question`, dock);
  await W(page, '[data-el=option]').first().click();
  await waitResult(page, 'Tint big orders'); await keep(page); await page.waitForTimeout(600);
  await ask(page, 'cannot store a priority');
  await W(page, '[data-el=cannot]').waitFor({ timeout: 15000 });
  await shot(page, `${theme}-06-cannot`, dock);
  await W(page, '[data-el=dismiss]').click();
  await ask(page, 'just answer');
  await W(page, '[data-el=answer]').waitFor({ timeout: 15000 });
  await shot(page, `${theme}-07-answer`, dock);
  await W(page, '[data-el=dismiss]').click();
  await openChanges(page);
  await shot(page, `${theme}-08-changes`, dock);
  await closeBar(page);
  await ctx.close();
}
await browser.close();
