// Real end-to-end runs with Claude: realistic requests on different stacks, through the real widget.
// Each scenario: ask → wait for the agent → check the outcome in the page → keep → reload → re-check.
// Usage: node test/e2e-real.mjs [only-scenario-ids...]   (server on :4400, demos running)
import { launchBrowser } from './helpers.mjs';
import { W, ready, openBar, ask, waitOutcome, keep, tested, closeBar } from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = process.env.SERVER || 'http://localhost:4400';
const ADMIN = process.env.ADMIN_TOKEN;
const OUT = process.env.OUT || path.join(os.tmpdir(), 'liquid-e2e-real');
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);

const scenarios = [
  { id: 'vanilla-highlight', project: 'vanilla', url: 'http://localhost:5101/orders', prompt: 'Highlight orders over $500 with a soft red background',
    verify: async (p) => p.evaluate(() => { const rows = Array.from(document.querySelectorAll('tbody tr')); const bgs = new Set(rows.map((r) => getComputedStyle(r).backgroundColor + getComputedStyle(r.cells[0]).backgroundColor)); return bgs.size > 1 ? 'ok' : `all rows look the same (${[...bgs][0]})`; }) },
  { id: 'react-gbp', project: 'react', url: 'http://localhost:5102/orders', prompt: 'Add a column next to Amount showing the amount in British pounds, using live exchange rates',
    verify: async (p) => p.evaluate(() => { const rows = document.querySelectorAll('tbody tr'); const withGbp = Array.from(rows).filter((r) => /£\s?\d/.test(r.textContent)); return rows.length && withGbp.length === rows.length ? 'ok' : `${withGbp.length}/${rows.length} rows show £`; }) },
  { id: 'next-csv', project: 'next', url: 'http://localhost:5103/orders', prompt: 'Add a button above the table that downloads the orders as a CSV file',
    verify: async (p) => {
      const btn = p.locator('[data-liquid] >> text=/csv|export|download/i').first();
      if (!(await btn.count())) return 'no export button found';
      const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }).catch(() => null), btn.click()]);
      if (!dl) return 'clicking did not download';
      const text = fs.readFileSync(await dl.path(), 'utf8');
      return /ORD-\d+/.test(text) && text.split('\n').length > 5 ? 'ok' : `csv looks wrong: ${text.slice(0, 80)}`;
    } },
  { id: 'vue-star', project: 'vue', url: 'http://localhost:5104/orders', prompt: 'Let me star orders. Starred orders should always show at the top of the table.',
    verify: async (p) => {
      const rows = p.locator('tbody tr');
      const n = await rows.count(); if (n < 3) return 'no rows';
      const last = rows.nth(n - 1);
      const id = (await last.textContent()).match(/ORD-\d+/)[0];
      const star = last.locator('[data-liquid] button, button[data-liquid], [data-liquid][role="button"]').first();
      if (!(await star.count())) return 'no star control in rows';
      await star.click(); await p.waitForTimeout(800);
      await p.reload(); await p.waitForTimeout(2500);
      const first = (await p.locator('tbody tr').first().textContent()).match(/ORD-\d+/)[0];
      return first === id ? 'ok' : `starred ${id} but first row is ${first}`;
    } },
  { id: 'svelte-compact', project: 'svelte', url: 'http://localhost:5105/orders', prompt: 'Hide the Channel column and make the table rows more compact',
    verify: async (p) => p.evaluate(() => { const ths = Array.from(document.querySelectorAll('thead th')).filter((t) => t.offsetParent !== null).map((t) => t.textContent.trim().toLowerCase()); return ths.some((t) => t.includes('channel')) ? `Channel still visible: ${ths}` : 'ok'; }) },
  { id: 'flask-slash', project: 'flask', url: 'http://localhost:5106/orders', prompt: 'Pressing the / key should jump to the search box',
    verify: async (p) => { await p.locator('h1').first().click(); await p.keyboard.press('/'); await p.waitForTimeout(300); return p.evaluate(() => (document.activeElement && /search|find/i.test((document.activeElement.placeholder || '') + document.activeElement.id + document.activeElement.className) ? 'ok' : `focus is on ${document.activeElement && document.activeElement.tagName}`)); } },
  { id: 'lit-summary', project: 'lit', url: 'http://localhost:5107/orders', prompt: 'Show a small summary above the orders table: how many orders are pending and their total value',
    verify: async (p) => p.evaluate(() => { const all = []; const walk = (r) => { for (const el of r.querySelectorAll('[data-liquid]')) all.push(el.textContent); for (const h of r.querySelectorAll('*')) if (h.shadowRoot) walk(h.shadowRoot); }; walk(document); const t = all.join(' '); return /pending/i.test(t) && /\$\s?[\d,]+/.test(t) ? 'ok' : `summary text: "${t.slice(0, 120)}"`; }) },
  { id: 'angular-ago', project: 'angular', url: 'http://localhost:5108/orders', prompt: "Next to each order's date, show how long ago it was, like '3 days ago'",
    verify: async (p) => p.evaluate(() => {
      // visible text includes ::before/::after content (changes may render text with CSS)
      const visibleText = (row) => row.textContent + Array.from(row.querySelectorAll('*')).map((el) => ['::before', '::after'].map((ps) => { const c = getComputedStyle(el, ps).content; return c && c !== 'none' && c !== 'normal' ? c : ''; }).join(' ')).join(' ');
      const rows = Array.from(document.querySelectorAll('tbody tr'));
      const n = rows.filter((r) => /ago|yesterday|today|last|month|week/i.test(visibleText(r))).length;
      return rows.length && n >= rows.length - 1 ? 'ok' : `${n}/${rows.length} rows show a relative time`;
    }) },
  { id: 'csp-dark', project: 'csp', url: 'http://localhost:5109/orders', prompt: 'Add a dark mode toggle to the top bar',
    verify: async (p) => {
      const lum = () => p.evaluate(() => { const c = getComputedStyle(document.body).backgroundColor; const main = document.querySelector('main') || document.body; const c2 = getComputedStyle(main).backgroundColor; const v = (s) => { const m = s.match(/\d+/g); return m ? (Number(m[0]) + Number(m[1]) + Number(m[2])) / 3 : 255; }; return Math.min(v(c), v(c2) || 255); });
      const before = await lum();
      const t = p.locator('[data-liquid] >> text=/dark|theme|light/i').first();
      const t2 = p.locator('button[data-liquid], [data-liquid] button, [data-liquid][role="switch"], [data-liquid] [role="switch"], input[data-liquid]').first();
      const toggle = (await t.count()) ? t : t2;
      if (!(await toggle.count())) return 'no toggle found';
      await toggle.click(); await p.waitForTimeout(500);
      const after = await lum();
      if (Math.abs(after - before) > 60) return 'ok';
      await toggle.click(); await p.waitForTimeout(500);
      const after2 = await lum();
      return Math.abs(after2 - before) > 60 ? 'ok' : `background barely changed (${Math.round(before)} → ${Math.round(after)}/${Math.round(after2)})`;
    } },
  { id: 'vanilla-email', project: 'vanilla', url: 'http://localhost:5101/', user: 'emailer', prompt: 'Email me a summary of the pending orders every weekday at 8am',
    verify: async (p) => {
      if (!ADMIN) return 'ok (no admin token to inspect)';
      const h = { Authorization: `Bearer ${ADMIN}` };
      const fns = await (await fetch(`${SERVER}/v1/admin/functions?project=vanilla`, { headers: h })).json();
      const f = fns.functions.find((x) => x.schedule && x.userId === 'real_emailer');
      if (!f) return `no scheduled function (${fns.functions.map((x) => x.name).join(', ')})`;
      const r = await (await fetch(`${SERVER}/v1/admin/functions/run?project=vanilla`, { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ changeId: f.changeId, name: f.name }) })).json();
      if (!r.ok) return `function failed: ${r.error}`;
      const out = await (await fetch(`${SERVER}/v1/admin/outbox?project=vanilla`, { headers: h })).json();
      const mail = out.emails.find((e) => e.to_addr === 'real_emailer@example.test');
      return mail ? `ok (schedule ${f.schedule}; email "${mail.subject}")` : 'no email in the outbox';
    } },
  { id: 'next-cannot', project: 'next', url: 'http://localhost:5103/', user: 'dbuser', prompt: "Add a 'priority' field to every order in the database so the whole team can see it", expect: 'cannot' },
  { id: 'react-vague', project: 'react', url: 'http://localhost:5102/orders', user: 'vague', prompt: 'make this nicer', expect: 'any' },
];

const browser = await launchBrowser();
const results = [];
for (const s of scenarios) {
  if (only.length && !only.includes(s.id)) continue;
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
  const userId = `real_${s.user || s.id}${process.env.SUFFIX || ''}`;
  await ctx.addInitScript(({ server, project, userId }) => { window.liquidSettings = { server, project, user: { id: userId, name: 'Sam Rivera', email: `${userId}@example.test` } }; }, { server: SERVER, project: s.project, userId });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const t0 = Date.now();
  const r = { id: s.id, prompt: s.prompt };
  try {
    await page.goto(s.url, { waitUntil: 'load' });
    await ready(page);
    await page.waitForTimeout(1500); // let the app make its API calls so the agent can see them
    await ask(page, s.prompt);
    let kind = await waitOutcome(page);
    if (kind === 'question') {
      r.question = (await W(page, '[data-el=question] .q').textContent()).trim();
      const opt = W(page, '[data-el=option]').first();
      if (await opt.count()) { r.answer = (await opt.textContent()).trim(); await opt.click(); }
      else { r.answer = 'Use your best judgement'; await W(page, '[data-el=input]').fill(r.answer); await W(page, '[data-el=input]').press('Enter'); }
      kind = await waitOutcome(page);
    }
    r.kind = kind;
    r.seconds = Math.round((Date.now() - t0) / 1000);
    await page.screenshot({ path: `${OUT}/${s.id}-preview.png` });
    if (kind === 'proposal') {
      r.title = (await W(page, '[data-el=title]').textContent()).trim();
      r.tested = await tested(page);
      await keep(page);
      await closeBar(page);
      await page.reload({ waitUntil: 'load' });
      await ready(page);
      await page.waitForTimeout(2500);
      r.verify = s.verify ? await s.verify(page) : 'ok';
      await page.screenshot({ path: `${OUT}/${s.id}-kept.png` });
    } else if (s.expect === 'cannot') r.verify = kind === 'cannot' ? 'ok' : `expected cannot, got ${kind}`;
    else if (s.expect === 'any') r.verify = kind === 'error' ? 'error' : 'ok';
    else r.verify = `no proposal (${kind}${kind === 'error' ? `: ${(await W(page, '[data-el=error]').textContent()).trim()}` : ''})`;
    const crashed = await page.evaluate(() => window.Liquid.core.changes().filter((c) => c.live && c.live.state === 'crashed').map((c) => c.title));
    if (crashed.length) r.verify += ` · crashed: ${crashed.join(', ')}`;
    const pageErrs = errors.filter((e) => !/4400/.test(e));
    if (pageErrs.length) r.pageErrors = pageErrs.slice(0, 3);
  } catch (e) {
    r.kind = r.kind || 'timeout'; r.verify = `error: ${e.message.split('\n')[0]}`; r.seconds = Math.round((Date.now() - t0) / 1000);
    await page.screenshot({ path: `${OUT}/${s.id}-fail.png` }).catch(() => {});
  }
  results.push(r);
  console.log(`${r.verify && r.verify.startsWith('ok') ? '✓' : '✕'} ${s.id.padEnd(20)} ${String(r.seconds).padStart(4)}s  ${r.kind}  ${r.verify}${r.title ? `  “${r.title}”` : ''}${r.tested ? `  [${r.tested}]` : ''}${r.question ? `  Q: ${r.question} → ${r.answer}` : ''}`);
  fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  await ctx.close();
}
await browser.close();
const ok = results.filter((r) => r.verify && r.verify.startsWith('ok')).length;
console.log(`\n${ok}/${results.length} scenarios passed`);
