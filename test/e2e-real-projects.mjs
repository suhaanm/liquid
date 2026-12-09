// Real requests answered by Claude on two large open-source projects, installed with `liquid init`:
//   Medusa (e-commerce: Next.js storefront + React admin, Postgres) on its own Liquid server (:4420)
//   Wagtail bakery demo (Django CMS: public website + Wagtail admin, Postgres) on its own server (:4430)
// People sign in through each app's own login; Liquid learns who they are from the app (data-identity
// or template attributes), exactly as in production. Data features go through the projects' connectors.
// Usage: node test/e2e-real-projects.mjs [scenario ids…]   (OUT=dir for screenshots)
import { launchBrowser } from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { W, ready, ask, waitOutcome, keep, tested, closeBar } from './helpers.mjs';

const RW = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'demos', 'real-world');
const OUT = process.env.OUT || path.join(os.tmpdir(), 'liquid-e2e-real-projects');
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);
const medusa = JSON.parse(fs.readFileSync(path.join(RW, 'medusa/liquid-test-login.json'), 'utf8'));
const bakeryPw = (fs.readFileSync(path.join(RW, 'bakerydemo/readme.md'), 'utf8').match(/credentials `admin \/ (\w+)`/) || [])[1];
const STORE = 'http://localhost:8000/dk';
const ADMIN = 'http://localhost:9000/app';
const BAKERY = 'http://127.0.0.1:5210';

const login = {
  async customer(p, email) {
    await p.goto(`${STORE}/account`, { waitUntil: 'load' });
    await p.locator('input[name=email]').fill(email); await p.locator('input[name=password]').fill(medusa.customers[email]);
    await p.locator('[data-testid=sign-in-button], button[type=submit]').first().click();
    await p.waitForFunction(() => /account/.test(location.pathname) && !document.querySelector('input[name=password]'), null, { timeout: 20000 });
  },
  async medusaOwner(p) {
    await p.goto(`${ADMIN}/login`, { waitUntil: 'load' });
    await p.locator('input[name=email]').fill(medusa.email); await p.locator('input[name=password]').fill(medusa.password);
    await p.locator('button[type=submit]').click(); await p.waitForURL((u) => !/login/.test(u.pathname), { timeout: 20000 });
  },
  async wagtailOwner(p) {
    await p.goto(`${BAKERY}/admin/login/`, { waitUntil: 'load' });
    await p.locator('input[name=username]').fill('admin'); await p.locator('input[name=password]').fill(bakeryPw);
    await p.locator('button[type=submit]').click(); await p.waitForURL(/\/admin\/$/, { timeout: 20000 });
  },
};
const liquidText = (p) => p.evaluate(() => Array.from(document.querySelectorAll('[data-liquid]')).map((e) => e.innerText || e.textContent).join(' \n '));

const scenarios = [
  // ---------- Medusa storefront (Next.js 16, real web pages) ----------
  { id: 'store-stock', url: `${STORE}/products/sweatpants`, prompt: 'Show how many of each size are left in stock on this product page',
    verify: async (p) => { await p.waitForTimeout(2500); const t = await liquidText(p); return /\d/.test(t) && /(left|stock|available)/i.test(t) ? `ok (${t.replace(/\s+/g, ' ').trim().slice(0, 90)})` : `liquid text: "${t.slice(0, 120)}"`; } },
  { id: 'store-recent', url: `${STORE}`, prompt: 'Show the products I have looked at recently on the home page',
    verify: async (p) => {
      await p.goto(`${STORE}/products/shorts`, { waitUntil: 'load' }); await p.waitForTimeout(3000);
      await p.goto(`${STORE}`, { waitUntil: 'load' }); await p.waitForTimeout(3500);
      const t = await liquidText(p);
      return /shorts/i.test(t) ? 'ok (shows Medusa Shorts after viewing it)' : `home page liquid text: "${t.slice(0, 160)}"`;
    } },
  { id: 'store-spend', login: (p) => login.customer(p, 'maya@liquid.test'), url: `${STORE}/account/orders`, prompt: 'At the top of my orders, show how much I have spent in total',
    verify: async (p) => { await p.waitForTimeout(2500); const t = await liquidText(p); return /100/.test(t) ? `ok (${t.replace(/\s+/g, ' ').trim().slice(0, 80)})` : `liquid text: "${t.slice(0, 120)}" (expected €100)`; } },
  // ---------- Medusa admin (React SPA, owner, data connector) ----------
  { id: 'admin-items', login: login.medusaOwner, url: `${ADMIN}/orders`, prompt: 'Add a column to the orders list showing how many items are in each order',
    verify: async (p) => {
      await p.waitForSelector('table tbody tr', { timeout: 15000 }); await p.waitForTimeout(3000);
      return p.evaluate(() => {
        const head = Array.from(document.querySelectorAll('table thead th')).map((t) => t.textContent.trim());
        const i = head.findIndex((h) => /item/i.test(h));
        if (i < 0) return `no items column (${head.join(' | ')})`;
        const row1 = Array.from(document.querySelectorAll('table tbody tr')).find((r) => /#1\b/.test(r.cells[0] && r.cells[0].textContent));
        const v = row1 && row1.cells[i] ? row1.cells[i].textContent.trim() : '?';
        return /\b3\b/.test(v) ? `ok (order #1 → ${v})` : `order #1 shows "${v}" (expected 3)`;
      });
    } },
  { id: 'admin-bestsellers', login: login.medusaOwner, url: `${ADMIN}/products`, prompt: 'Above the product list, show the best-selling products from the last 30 days with how many units each sold',
    verify: async (p) => { await p.waitForTimeout(4000); const t = await liquidText(p); return /(sweat|shirt|shorts)/i.test(t) && /\d/.test(t) ? `ok (${t.replace(/\s+/g, ' ').trim().slice(0, 100)})` : `liquid text: "${t.slice(0, 160)}"`; } },
  { id: 'admin-repeat', login: login.medusaOwner, url: `${ADMIN}/customers`, prompt: "Mark customers who have placed more than two orders with a 'Repeat' badge",
    verify: async (p) => {
      await p.waitForSelector('table tbody tr', { timeout: 15000 }); await p.waitForTimeout(3500);
      return p.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('table tbody tr'));
        const marked = rows.filter((r) => /repeat/i.test(r.innerText)).map((r) => r.innerText.match(/(Maya|Jonas|Aiko|Sam)/)?.[1]).filter(Boolean).sort();
        return marked.join(',') === 'Aiko,Jonas' ? 'ok (Aiko and Jonas)' : `marked: ${marked.join(',') || 'none'} (expected Aiko,Jonas)`;
      });
    } },
  // ---------- Wagtail bakery public site (Django templates, real web pages) ----------
  { id: 'bakery-reading-time', url: `${BAKERY}/blog/wild-yeast/`, prompt: 'Show an estimated reading time under the title of every blog post',
    verify: async (p) => { await p.goto(`${BAKERY}/blog/icelandic-baking/`, { waitUntil: 'load' }); await p.waitForTimeout(2500); const t = await liquidText(p); return /\d+\s*min/i.test(t) ? `ok (another post: ${t.replace(/\s+/g, ' ').trim().slice(0, 40)})` : `another post liquid text: "${t.slice(0, 100)}"`; } },
  { id: 'bakery-filter', url: `${BAKERY}/breads/`, prompt: 'Add a search box above the breads that filters them as I type',
    verify: async (p) => {
      const input = p.locator('input[data-liquid], [data-liquid] input').first();
      if (!(await input.count())) return 'no search box';
      const visible = () => p.evaluate(() => Array.from(document.querySelectorAll('main a[href*="/breads/"], .bread-list a, article a')).filter((a) => a.offsetParent !== null && !a.closest('[data-liquid]')).length);
      const before = await visible(); await input.fill('rye'); await p.waitForTimeout(700); const after = await visible();
      return after < before && after >= 1 ? `ok (${before} → ${after} for "rye")` : `visible links ${before} → ${after}`;
    } },
  { id: 'bakery-recent-pages', login: login.wagtailOwner, url: `${BAKERY}/`, prompt: 'Add a small panel at the bottom of the page listing the 5 most recently published pages, with links',
    verify: async (p) => { await p.waitForTimeout(3000); const n = await p.evaluate(() => document.querySelectorAll('[data-liquid] a[href]').length); return n >= 3 ? `ok (${n} links)` : `${n} links in Liquid elements`; } },
  // ---------- Wagtail admin (owner, data connector, rich editor) ----------
  { id: 'wagtail-types', login: login.wagtailOwner, url: `${BAKERY}/admin/`, prompt: 'Add a card to the dashboard showing how many pages of each type the site has',
    verify: async (p) => { await p.waitForTimeout(3000); const t = await liquidText(p); return /(blog|bread|location|recipe)/i.test(t) && /\d/.test(t) ? `ok (${t.replace(/\s+/g, ' ').trim().slice(0, 90)})` : `liquid text: "${t.slice(0, 120)}"`; } },
  { id: 'wagtail-word-count', login: login.wagtailOwner, url: null, prompt: 'While I edit this blog post, show a live word count of the body',
    // Find a blog post's editor through Wagtail's own admin search.
    before: async (p) => {
      await p.goto(`${BAKERY}/admin/pages/search/?q=${encodeURIComponent('Wild yeast')}`, { waitUntil: 'load' });
      const href = await p.evaluate(() => { const a = Array.from(document.querySelectorAll('a[href*="/edit/"]')).find((x) => /yeast/i.test(x.textContent)); return a ? a.getAttribute('href') : null; });
      if (!href) throw new Error('could not find the "Wild yeast" blog post in the admin search');
      await p.goto(new URL(href, BAKERY).href, { waitUntil: 'load' });
    },
    verify: async (p) => { await p.waitForTimeout(3000); const t = await liquidText(p); const m = t.match(/([\d,]+)\s*words?/i); return m ? `ok (${m[0]})` : `liquid text: "${t.slice(0, 120)}"`; } },
  // ---------- harder: cross-page state, schedules + email, exports, developer-only requests, parsing ----------
  { id: 'store-saved', login: (p) => login.customer(p, 'maya@liquid.test'), url: `${STORE}/products/shorts`, prompt: 'Let me save products for later with a button on product pages, and list my saved products on my account overview page',
    verify: async (p) => {
      const btn = p.locator('button[data-liquid], [data-liquid] button').filter({ hasText: /save/i }).first();
      const alt = p.locator('[data-liquid] button[aria-label*="ave" i], button[data-liquid][aria-label*="ave" i]').first();
      const target = (await btn.count()) ? btn : alt;
      if (!(await target.count())) return 'no save button on the product page';
      await target.click(); await p.waitForTimeout(1500);
      await p.goto(`${STORE}/account`, { waitUntil: 'load' }); await p.waitForTimeout(3500);
      const t = await liquidText(p);
      return /shorts/i.test(t) ? 'ok (saved on the product page, listed on the account page)' : `account page liquid text: "${t.slice(0, 160)}"`;
    } },
  { id: 'admin-weekly-email', login: login.medusaOwner, url: `${ADMIN}/orders`, prompt: "Email me every Monday at 9am a summary of the past week's orders: how many, total revenue, and the top product",
    verify: async (p) => {
      const token = fs.readFileSync(path.join(RW, 'medusa/.liquid/admin-token'), 'utf8').trim();
      const api = (u, opts = {}) => fetch(`http://127.0.0.1:4420${u}${u.includes('?') ? '&' : '?'}project=backend`, { ...opts, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }).then((r) => r.json());
      const { functions } = await api('/v1/admin/functions');
      const fn = functions.find((f) => f.schedule);
      if (!fn) return `no scheduled server function (${functions.map((f) => f.name).join(', ') || 'none'})`;
      const run = await api('/v1/admin/functions/run', { method: 'POST', body: JSON.stringify({ changeId: fn.changeId, name: fn.name }) });
      if (!run.ok) return `running ${fn.name} failed: ${run.error}`;
      const { emails } = await api('/v1/admin/outbox');
      const e = emails[0];
      return e && /liquid-owner@/.test(e.to_addr) ? `ok (schedule "${fn.schedule}", email "${e.subject}")` : `no email in the outbox after running ${fn.name}`;
    } },
  { id: 'admin-orders-csv', login: login.medusaOwner, url: `${ADMIN}/orders`, prompt: 'Add a button above the orders list that downloads a CSV of all orders with their line items: order number, customer, product, quantity and price',
    verify: async (p) => {
      const btn = p.locator('[data-liquid] button, button[data-liquid]').filter({ hasText: /csv|export|download/i }).first();
      if (!(await btn.count())) return 'no download button';
      const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 15000 }).catch(() => null), btn.click()]);
      if (!dl) return 'clicking did not download';
      const lines = fs.readFileSync(await dl.path(), 'utf8').trim().split(/\r?\n/);
      const items = lines.slice(1).filter((l) => /medusa/i.test(l)).length;
      return items >= 20 ? `ok (${lines.length - 1} rows, ${items} line items)` : `${lines.length - 1} rows, ${items} with a product: "${lines.slice(0, 3).join(' | ').slice(0, 200)}"`;
    } },
  { id: 'wagtail-approval', login: login.wagtailOwner, url: `${BAKERY}/admin/pages/`, prompt: 'Require two different editors to approve any change to a bread page before it can be published', expect: ['cannot', 'answer'],
    verify: async () => 'ok' },
  { id: 'bakery-recipe-scale', url: `${BAKERY}/recipes/hot-cross-bun/`, prompt: 'Add buttons to scale the ingredient amounts: half, double and triple',
    verify: async (p) => {
      const btn = p.locator('[data-liquid] button, button[data-liquid]').filter({ hasText: /double|2\s*[x×]|×\s*2/i }).first();
      if (!(await btn.count())) return 'no double button';
      await btn.click(); await p.waitForTimeout(800);
      const text = await p.evaluate(() => document.querySelector('main') ? document.querySelector('main').innerText : document.body.innerText);
      const ok = /480\s*mL/i.test(text) && /\b6\s*cups?\b/i.test(text);
      return ok ? 'ok (1 cup / 240 mL milk → 480 mL; 3 cups flour → 6 cups)' : `after doubling: ${(text.match(/[^\n]*milk[^\n]*/i) || ['?'])[0]} / ${(text.match(/[^\n]*flour[^\n]*/i) || ['?'])[0]}`;
    } },
];

// Start from a clean slate: earlier runs' kept changes would otherwise apply (and the agent rightly
// answers "you already have this").
const SERVERS = [
  { url: 'http://127.0.0.1:4420', dir: 'medusa', projects: ['backend', 'storefront'] },
  { url: 'http://127.0.0.1:4430', dir: 'bakerydemo', projects: ['bakerydemo', 'bakerydemo-admin'] },
];
if (!process.env.KEEP_CHANGES) {
  for (const s of SERVERS) {
    const mine = s.dir === 'medusa' ? /^(store|admin)-/ : /^(bakery|wagtail)-/;
    if (only.length && !only.some((id) => mine.test(id))) continue; // leave other servers alone (parallel runs)
    const tokenFile = path.join(RW, s.dir, '.liquid', 'admin-token');
    if (!fs.existsSync(tokenFile)) continue;
    const headers = { Authorization: `Bearer ${fs.readFileSync(tokenFile, 'utf8').trim()}` };
    for (const project of s.projects) {
      const r = await fetch(`${s.url}/v1/admin/changes?project=${project}`, { headers }).then((x) => x.json()).catch(() => ({ changes: [] }));
      for (const c of r.changes || []) await fetch(`${s.url}/v1/admin/changes/${c.id}?project=${project}`, { method: 'DELETE', headers });
    }
  }
}

const browser = await launchBrowser();
const results = [];
for (const s of scenarios) {
  if (only.length && !only.includes(s.id)) continue;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const t0 = Date.now(); const r = { id: s.id, prompt: s.prompt };
  try {
    if (s.login) await s.login(page);
    if (s.before) await s.before(page); else await page.goto(s.url, { waitUntil: 'load', timeout: 60000 });
    const url = page.url();
    await ready(page);
    await page.waitForFunction(() => window.Liquid.core.state.user, null, { timeout: 20000 });
    r.person = await page.evaluate(() => ({ id: window.Liquid.core.state.user.id, owner: window.Liquid.core.state.owner }));
    await page.waitForTimeout(1500);
    await ask(page, s.prompt);
    let kind = await waitOutcome(page, 360000);
    if (kind === 'question') {
      r.question = (await W(page, '[data-el=question] .q').textContent()).trim();
      const opt = W(page, '[data-el=option]').first();
      if (await opt.count()) { r.answer = (await opt.textContent()).trim(); await opt.click(); } else { r.answer = 'Use your best judgement'; await W(page, '[data-el=input]').fill(r.answer); await W(page, '[data-el=input]').press('Enter'); }
      kind = await waitOutcome(page, 360000);
    }
    r.kind = kind; r.seconds = Math.round((Date.now() - t0) / 1000);
    await page.screenshot({ path: `${OUT}/${s.id}-preview.png` });
    if (kind === 'proposal') {
      r.title = (await W(page, '[data-el=title]').textContent()).trim();
      r.tested = await tested(page);
      await keep(page); await closeBar(page);
      await page.goto(url, { waitUntil: 'load' }); await ready(page); await page.waitForTimeout(2500);
      r.verify = await s.verify(page);
      await page.screenshot({ path: `${OUT}/${s.id}-kept.png` });
    } else if (s.expect && s.expect.includes(kind)) {
      r.reason = (await W(page, `[data-el=${kind}] .sub, [data-el=${kind}] .ttl`).first().textContent()).trim();
      r.verify = `ok (${kind}, as expected)`;
    } else if (kind === 'cannot') { r.reason = (await W(page, '[data-el=cannot] .sub').textContent()).trim(); r.verify = 'cannot (unexpected)'; }
    else r.verify = `no proposal (${kind}${kind === 'error' ? `: ${(await W(page, '[data-el=error]').textContent()).trim()}` : ''})`;
    const crashed = await page.evaluate(() => window.Liquid.core.changes().filter((c) => c.live && c.live.state === 'crashed').map((c) => c.title));
    if (crashed.length) r.verify += ` · crashed: ${crashed.join(', ')}`;
    const pageErrs = errors.filter((e) => !/ResizeObserver|hydrat/i.test(e)); if (pageErrs.length) r.pageErrors = pageErrs.slice(0, 3);
  } catch (e) { r.kind = r.kind || 'timeout'; r.verify = `error: ${e.message.split('\n')[0]}`; r.seconds = Math.round((Date.now() - t0) / 1000); await page.screenshot({ path: `${OUT}/${s.id}-fail.png` }).catch(() => {}); }
  results.push(r);
  console.log(`${r.verify && r.verify.startsWith('ok') ? '✓' : '✕'} ${s.id.padEnd(20)} ${String(r.seconds).padStart(4)}s  ${r.person ? `${r.person.owner ? 'owner' : 'person'} ${r.person.id.slice(0, 18)}  ` : ''}${r.kind}  ${r.verify}${r.title ? `  “${r.title}”` : ''}${r.tested ? `  [${r.tested}]` : ''}${r.reason ? `  (${r.reason.slice(0, 140)})` : ''}${r.question ? `  Q: ${r.question} → ${r.answer}` : ''}${r.pageErrors ? `  pageErrors: ${r.pageErrors.join(' | ')}` : ''}`);
  fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  await ctx.close();
}
await browser.close();
console.log(`\n${results.filter((r) => r.verify && r.verify.startsWith('ok')).length}/${results.length} scenarios passed`);
