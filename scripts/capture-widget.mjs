// Screenshots of every widget state, driven by the scripted agent (deterministic) on the demo app: dark and light,
// then right-to-left (translated labels), high contrast (forced colours) and keyboard focus.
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
const ARABIC = { 'Change anything…': 'غيّر أي شيء…', 'Change this app': 'غيّر هذا التطبيق', 'Your changes': 'تغييراتك', Keep: 'احتفظ', Undo: 'تراجع', 'Pause my changes': 'أوقف تغييراتي مؤقتًا', 'Reload in safe mode': 'أعد التحميل في الوضع الآمن', 'Open Liquid': 'افتح Liquid', 'Tested on this page · {n} checks passed': { zero: 'لم يُختبر شيء', one: 'اختُبر على هذه الصفحة · نجح فحص واحد', two: 'اختُبر على هذه الصفحة · نجح فحصان', few: 'اختُبر على هذه الصفحة · نجحت {n} فحوص', many: 'اختُبر على هذه الصفحة · نجح {n} فحصًا', other: 'اختُبر على هذه الصفحة · نجح {n} فحص' } };

async function session(theme, extra = {}, ctxOpts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: theme === 'light' ? 'light' : 'dark', ...ctxOpts });
  await ctx.addInitScript(({ server, theme, id, extra }) => { window.liquidSettings = { server, theme, user: { id, name: 'Sam Rivera', email: `${id}@example.test` }, ...extra }; }, { server: SERVER, theme, id: `shots_${theme}_${Object.keys(extra).join('')}${ctxOpts.forcedColors || ''}_${RUN}`, extra });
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
  // keyboard: focus rings on a change's name and in the menu
  await W(page, '[data-el=name]').first().focus(); await page.keyboard.press('Tab');
  await shot(page, `${theme}-09-keyboard-row`, dock);
  await W(page, '[data-el=more]').focus(); await page.keyboard.press('Enter'); await page.keyboard.press('ArrowDown');
  await shot(page, `${theme}-10-keyboard-menu`, dock);
  await closeBar(page);
  await ctx.close();
}

// Right-to-left with Arabic labels, and high contrast (forced colours, Chromium's emulation).
for (const [name, extra, opts] of [['rtl', { labels: ARABIC, lang: 'ar' }, {}], ['forced', {}, { forcedColors: 'active' }]]) {
  const { ctx, page } = await session('dark', extra, opts);
  await page.keyboard.press('Alt+KeyL');
  await W(page, '[data-el=suggestion]').first().waitFor({ timeout: 5000 }).catch(() => {});
  await shot(page, `${name}-01-open`, dock);
  await ask(page, 'highlight big orders');
  await waitResult(page, 'Highlight big orders');
  await shot(page, `${name}-02-result`, dock);
  await W(page, '[data-el=keep]').click(); await W(page, '[data-el=toast]').first().waitFor(); await page.waitForTimeout(400);
  await openChanges(page);
  await W(page, '[data-el=toggle]').first().click(); await page.waitForTimeout(300);
  await W(page, '[data-el=more]').click();
  await shot(page, `${name}-03-changes-menu`, dock);
  await closeBar(page);
  await ctx.close();
}
await browser.close();
