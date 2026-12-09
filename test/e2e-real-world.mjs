// Real requests answered by Claude on real-world apps: cloned open-source codebases (shadcn-admin,
// Mosaic, Material Kit), Docusaurus, Astro, a login-protected Django admin, a 5,000-row live grid with
// nested shadow DOM, and a 10,000-row virtualized grid. Usage: node test/e2e-real-world.mjs [ids...]
import { launchBrowser } from './helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { W, ready, ask, waitOutcome, keep, tested, closeBar } from './helpers.mjs';

const SERVER = process.env.SERVER || 'http://localhost:4400';
const OUT = process.env.OUT || path.join(os.tmpdir(), 'liquid-e2e-real-world');
const RW = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../demos/real-world');
fs.mkdirSync(OUT, { recursive: true });
const only = process.argv.slice(2);
const suffix = process.env.SUFFIX || '';

const visibleBg = (el) => { let n = el; while (n && n.nodeType === 1) { const c = getComputedStyle(n).backgroundColor; if (c && !/rgba\(0, 0, 0, 0\)|transparent/.test(c)) return c; n = n.parentElement; } return 'none'; };

const scenarios = [
  { id: 'shadcn-priority', project: 'shadcn-admin', url: 'http://localhost:5201/tasks', prompt: 'Make high priority tasks stand out by giving their rows a subtle red background',
    verify: async (p) => { await p.waitForFunction(() => Array.from(document.querySelectorAll('tbody tr')).some((r) => /High/.test(r.innerText)), null, { timeout: 15000 }).catch(() => {}); return p.evaluate(() => { const rows = Array.from(document.querySelectorAll('tbody tr')); const bg = (r) => getComputedStyle(r).backgroundColor + getComputedStyle(r.cells[1] || r).backgroundColor; const has = (r, word) => Array.from(r.cells).some((c) => c.innerText.trim().toLowerCase() === word); const hi = rows.filter((r) => has(r, 'high')); const lo = rows.filter((r) => has(r, 'low')); if (!hi.length || !lo.length) return `rows hi=${hi.length} lo=${lo.length}`; return bg(hi[0]) !== bg(lo[0]) ? 'ok' : 'high and low rows look the same'; }); } },
  { id: 'shadcn-csv', project: 'shadcn-admin', url: 'http://localhost:5201/users', prompt: 'Add a button above the users table that exports the users shown to a CSV file',
    verify: async (p) => {
      const btn = p.locator('[data-liquid] >> text=/csv|export|download/i').first();
      if (!(await btn.count())) return 'no export button';
      const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 8000 }).catch(() => null), btn.click()]);
      if (!dl) return 'clicking did not download';
      const lines = fs.readFileSync(await dl.path(), 'utf8').trim().split('\n');
      return lines.length >= 5 ? `ok (${lines.length} lines)` : `only ${lines.length} lines`;
    } },
  { id: 'shadcn-portal-prefill', project: 'shadcn-admin', url: 'http://localhost:5201/tasks', prompt: "When I open the form to create a new task, prefill the title with 'Bug: '",
    verify: async (p) => {
      await p.getByRole('button', { name: /create/i }).first().click();
      await p.waitForTimeout(1200);
      const v = await p.evaluate(() => { const dlg = document.querySelector('[role=dialog]'); if (!dlg) return 'no dialog'; const input = dlg.querySelector('input:not([type=hidden]), textarea'); return input ? input.value : 'no input'; });
      return /^bug:/i.test(v) ? 'ok' : `title field holds "${v}"`;
    } },
  { id: 'mosaic-hide-card', project: 'mosaic', url: 'http://localhost:5202/', prompt: "Hide the 'Real Time Value' card, I never look at it",
    verify: (p) => p.evaluate(() => { const h = Array.from(document.querySelectorAll('h2')).find((e) => /Real Time Value/i.test(e.textContent)); if (!h) return 'ok (gone)'; const visible = (el) => { while (el) { const s = getComputedStyle(el); if (s.display === 'none' || s.visibility === 'hidden') return false; el = el.parentElement; } return true; }; return visible(h) ? 'card still visible' : 'ok'; }) },
  { id: 'mosaic-canvas', project: 'mosaic', url: 'http://localhost:5202/', user: 'canvas', prompt: 'Change the colour of all the chart lines and bars to purple', expect: 'any' },
  { id: 'material-filter', project: 'material-kit', url: 'http://localhost:5203/dashboard/customers', login: 'material', prompt: 'Add a box above the customers table that filters the rows as I type',
    verify: async (p) => {
      const input = p.locator('input[data-liquid], [data-liquid] input').first();
      if (!(await input.count())) return 'no filter box';
      const before = await p.locator('tbody tr').count();
      const name = (await p.locator('tbody tr').nth(1).innerText()).split('\n').map((s) => s.trim()).find((s) => /^[A-Z][a-z]+ [A-Z]/.test(s)) || 'a';
      await input.fill(name.split(' ')[0]); await p.waitForTimeout(600);
      const shown = await p.evaluate(() => Array.from(document.querySelectorAll('tbody tr')).filter((r) => r.offsetParent !== null).length);
      return shown < before && shown >= 1 ? `ok (${before} → ${shown} for "${name.split(' ')[0]}")` : `rows ${before} → ${shown}`;
    } },
  { id: 'docs-reading-time', project: 'docs', url: 'http://localhost:5204/docs/intro', prompt: 'Show an estimated reading time at the top of every docs article',
    verify: async (p) => {
      const has = () => p.evaluate(() => /\b\d+\s*min/i.test(Array.from(document.querySelectorAll('[data-liquid]')).map((e) => e.textContent).join(' ')));
      if (!(await has())) return 'no reading time on this article';
      const before = p.url();
      // "Next" can land on a generated category index (no article body); keep going until a real article.
      for (let hop = 0; hop < 3; hop++) {
        const from = p.url();
        await p.locator('a.pagination-nav__link--next').first().click(); await p.waitForFunction((u) => location.href !== u, from); await p.waitForTimeout(1500);
        if (await p.locator('article .theme-doc-markdown').count()) break;
      }
      if (p.url() === before) return 'did not navigate';
      return (await has()) ? `ok (also after client-side navigation to ${new URL(p.url()).pathname})` : 'missing after navigating to another article';
    } },
  { id: 'astro-toc', project: 'astro-blog', url: 'http://localhost:5205/blog/markdown-style-guide/', prompt: 'Add a table of contents at the top of long blog posts, built from the headings',
    verify: (p) => p.evaluate(() => { const links = Array.from(document.querySelectorAll('[data-liquid] a[href^="#"]')); return links.length >= 3 ? `ok (${links.length} links)` : `${links.length} heading links`; }) },
  { id: 'django-overdue', project: 'django-admin', url: 'http://localhost:5206/admin/billing/invoice/', login: 'django', prompt: 'Highlight overdue invoices, meaning unpaid with a due date in the past, in red',
    verify: (p) => p.evaluate(() => { const rows = Array.from(document.querySelectorAll('#result_list tbody tr')); const looks = new Set(rows.map((r) => getComputedStyle(r).backgroundColor + getComputedStyle(r.cells[1] || r).backgroundColor + getComputedStyle(r.cells[1] || r).color)); return rows.length && looks.size > 1 ? `ok (${looks.size} row styles)` : 'all rows look the same'; }) },
  { id: 'stress-change-colors', project: 'stress', url: 'http://localhost:5208/', prompt: 'In the big grid, colour the Change % values green when positive and red when negative',
    verify: async (p) => {
      const r = await p.evaluate(() => { const ths = Array.from(document.querySelectorAll('#grid th')).map((t) => t.textContent.trim()); const i = ths.findIndex((t) => /Change %/.test(t)); const rows = Array.from(document.querySelectorAll('#grid tbody tr')).slice(0, 200); const col = (td) => getComputedStyle(td.querySelector('*') || td).color; const pos = rows.filter((tr) => !/^-|−/.test(tr.cells[i].textContent.trim())).map((tr) => col(tr.cells[i])); const neg = rows.filter((tr) => /^-|−/.test(tr.cells[i].textContent.trim())).map((tr) => col(tr.cells[i])); return { pos: pos[0], neg: neg[0], n: rows.length }; });
      const fps = await p.evaluate(() => new Promise((res) => { let f = 0; const t0 = performance.now(); const step = () => { f++; if (performance.now() - t0 < 3000) requestAnimationFrame(step); else res(Math.round(f / 3)); }; requestAnimationFrame(step); }));
      return r.pos && r.neg && r.pos !== r.neg && fps >= 45 ? `ok (${fps} fps)` : `pos=${r.pos} neg=${r.neg} fps=${fps}`;
    } },
  { id: 'stress-shadow-cards', project: 'stress', url: 'http://localhost:5208/', user: 'shadow', prompt: 'Make the member cards in the team section bigger, with a stronger shadow',
    verify: (p) => p.evaluate(() => { const find = (root) => { for (const el of root.querySelectorAll('*')) { if (el.tagName === 'MEMBER-CARD') return el; if (el.shadowRoot) { const f = find(el.shadowRoot); if (f) return f; } } return null; }; const card = find(document); if (!card) return 'no member-card'; const inner = card.shadowRoot ? (Array.from(card.shadowRoot.children).find((e) => e.tagName !== 'STYLE' && e.tagName !== 'LINK') || card) : card; const s = getComputedStyle(inner); const s2 = getComputedStyle(card); return (s.boxShadow !== 'none' || s2.boxShadow !== 'none') ? `ok (shadow ${(s.boxShadow !== 'none' ? s : s2).boxShadow.slice(0, 40)})` : 'no shadow change visible'; }) },
  { id: 'virtual-grid-status', project: 'virtual-grid', url: 'http://localhost:5209/', prompt: 'Highlight the rows of customers whose status is not Active in amber',
    verify: async (p) => {
      const check = () => p.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('[role=row], tbody tr')).filter((r) => !r.querySelector('[role=columnheader], th'));
        const cells = (r) => Array.from(r.querySelectorAll('[role=cell], [role=gridcell], td'));
        const status = (r) => (cells(r).map((c) => c.textContent.trim()).find((t) => /^(Active|Trialing|Churned|Paused|Past due)$/.test(t)) || '');
        const look = (r) => [r, ...cells(r)].map((el) => { const s = getComputedStyle(el); return `${s.backgroundColor}|${s.boxShadow}|${s.borderLeftColor}`; }).join(';');
        const act = rows.filter((r) => status(r) === 'Active'); const other = rows.filter((r) => status(r) && status(r) !== 'Active');
        return { act: act.length, other: other.length, diff: act.length && other.length ? look(act[0]) !== look(other[0]) : null };
      });
      const first = await check();
      await p.mouse.move(700, 500); for (let i = 0; i < 12; i++) { await p.mouse.wheel(0, 1600); await p.waitForTimeout(80); }
      await p.waitForTimeout(800);
      const after = await check();
      return first.diff && after.diff ? 'ok (also on rows created by scrolling)' : `before ${JSON.stringify(first)} after scrolling ${JSON.stringify(after)}`;
    } },
  { id: 'stress-iframe', project: 'stress', url: 'http://localhost:5208/', user: 'iframe', prompt: 'In the embedded form, make the submit button big and green',
    verify: (p) => p.evaluate(() => { const f = document.querySelector('iframe'); const d = f && f.contentDocument; if (!d) return 'no iframe document'; const b = d.querySelector('button[type=submit], input[type=submit], button'); if (!b) return 'no button in iframe'; const s = f.contentWindow.getComputedStyle(b); const m = s.backgroundColor.match(/\d+/g) || []; const green = m.length >= 3 && Number(m[1]) > Number(m[0]) + 30 && Number(m[1]) > Number(m[2]); return green ? `ok (${s.backgroundColor}, ${s.fontSize})` : `button is ${s.backgroundColor}`; }) },
  { id: 'stress-rtl', project: 'stress', url: 'http://localhost:5208/', user: 'rtl', prompt: 'Make the Arabic text panel larger and easier to read',
    verify: (p) => p.evaluate(() => { const el = document.querySelector('[dir=rtl]'); if (!el) return 'no rtl panel'; const t = el.querySelector('p') || el; const fs = parseFloat(getComputedStyle(t).fontSize); return fs >= 17 ? `ok (${fs}px)` : `font ${fs}px`; }) },
  { id: 'material-remember-email', project: 'material-kit', url: 'http://localhost:5203/auth/sign-in', user: 'remember', prompt: 'Remember the email address I type on this sign-in form for next time',
    verify: async (p) => {
      const email = p.locator('input[name=email], input[type=email]').first();
      await email.fill(''); await email.type('ops.lead@example.test'); await email.press('Tab'); await p.waitForTimeout(1200);
      await p.reload({ waitUntil: 'load' }); await p.waitForTimeout(3000);
      const v = await p.locator('input[name=email], input[type=email]').first().inputValue();
      return v === 'ops.lead@example.test' ? 'ok (prefilled after reload)' : `field holds "${v}"`;
    } },
];

const browser = await launchBrowser();
const results = [];
const seed = (() => { try { return JSON.parse(fs.readFileSync(path.join(RW, 'django-admin/seed.json'), 'utf8')).superuser; } catch (_) { return null; } })();
for (const s of scenarios) {
  if (only.length && !only.includes(s.id)) continue;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const userId = `rw_${s.user || s.id}${suffix}`;
  await ctx.addInitScript(({ server, userId }) => { window.liquidSettings = { server, user: { id: userId, name: 'Sam Rivera', email: `${userId}@example.test` } }; }, { server: SERVER, userId });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const t0 = Date.now(); const r = { id: s.id, prompt: s.prompt };
  try {
    if (s.login === 'django') { await page.goto('http://localhost:5206/admin/login/'); await page.fill('#id_username', seed.username); await page.fill('#id_password', seed.password); await page.click('input[type=submit]'); await page.waitForURL(/\/admin\/$/); }
    if (s.login === 'material') { await page.goto('http://localhost:5203/auth/sign-in'); await page.getByRole('button', { name: /sign in/i }).click(); await page.waitForURL(/dashboard/, { timeout: 30000 }); }
    await page.goto(s.url, { waitUntil: 'load', timeout: 60000 });
    await ready(page);
    await page.waitForTimeout(1500);
    await ask(page, s.prompt);
    let kind = await waitOutcome(page);
    if (kind === 'question') {
      r.question = (await W(page, '[data-el=question] .q').textContent()).trim();
      const opt = W(page, '[data-el=option]').first();
      if (await opt.count()) { r.answer = (await opt.textContent()).trim(); await opt.click(); } else { r.answer = 'Use your best judgement'; await W(page, '[data-el=input]').fill(r.answer); await W(page, '[data-el=input]').press('Enter'); }
      kind = await waitOutcome(page);
    }
    r.kind = kind; r.seconds = Math.round((Date.now() - t0) / 1000);
    await page.screenshot({ path: `${OUT}/${s.id}-preview.png` });
    if (kind === 'proposal') {
      r.title = (await W(page, '[data-el=title]').textContent()).trim();
      r.tested = await tested(page);
      await keep(page); await closeBar(page);
      await page.reload({ waitUntil: 'load' }); await ready(page); await page.waitForTimeout(2500);
      r.verify = s.verify ? await s.verify(page) : 'ok';
      await page.screenshot({ path: `${OUT}/${s.id}-kept.png` });
    } else if (kind === 'cannot') { r.reason = (await W(page, '[data-el=cannot] .sub').textContent()).trim(); r.verify = s.expect === 'any' ? 'ok' : 'cannot (unexpected)'; }
    else r.verify = s.expect === 'any' ? `${kind}` : `no proposal (${kind}${kind === 'error' ? `: ${(await W(page, '[data-el=error]').textContent()).trim()}` : ''})`;
    const crashed = await page.evaluate(() => window.Liquid.core.changes().filter((c) => c.live && c.live.state === 'crashed').map((c) => c.title));
    if (crashed.length) r.verify += ` · crashed: ${crashed.join(', ')}`;
    const pageErrs = errors.filter((e) => !/4400|ResizeObserver/.test(e)); if (pageErrs.length) r.pageErrors = pageErrs.slice(0, 3);
  } catch (e) { r.kind = r.kind || 'timeout'; r.verify = `error: ${e.message.split('\n')[0]}`; r.seconds = Math.round((Date.now() - t0) / 1000); await page.screenshot({ path: `${OUT}/${s.id}-fail.png` }).catch(() => {}); }
  results.push(r);
  console.log(`${r.verify && r.verify.startsWith('ok') ? '✓' : '✕'} ${s.id.padEnd(22)} ${String(r.seconds).padStart(4)}s  ${r.kind}  ${r.verify}${r.title ? `  “${r.title}”` : ''}${r.tested ? `  [${r.tested}]` : ''}${r.reason ? `  (${r.reason.slice(0, 120)})` : ''}${r.question ? `  Q: ${r.question} → ${r.answer}` : ''}${r.pageErrors ? `  pageErrors: ${r.pageErrors.join(' | ')}` : ''}`);
  fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  await ctx.close();
}
await browser.close();
console.log(`\n${results.filter((r) => r.verify && r.verify.startsWith('ok')).length}/${results.length} scenarios passed`);
