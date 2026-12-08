// `liquid check`: load the app in headless Chromium as each person and verify every change still fits
// (anchors present, checks pass, no errors). Run it in CI against a preview build before you ship.
async function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
    try { const m = await import(name); return m.chromium || (m.default && m.default.chromium); } catch (_) {}
  }
  const e = new Error('liquid check needs Playwright: npm i -D playwright && npx playwright install chromium');
  e.status = 501;
  throw e;
}

export async function runCheck({ server, project, baseUrl, db, changes, mintSession, startRepair, users: onlyUsers = null, repair = false, timeoutMs = 20000, headless = true }) {
  if (!baseUrl) { const e = new Error('Pass the URL of the running app to check, e.g. --url http://localhost:3000'); e.status = 400; throw e; }
  const base = new URL(baseUrl);
  const rows = await db.all("SELECT * FROM changes WHERE project = ? AND status IN ('active','broken','needs-attention') AND enabled = 1 AND current_version IS NOT NULL", project);
  const global = rows.filter((c) => c.scope === 'global');
  const byUser = new Map();
  for (const c of rows.filter((x) => x.scope === 'user')) { if (!byUser.has(c.user_id)) byUser.set(c.user_id, []); byUser.get(c.user_id).push(c); }
  if (!byUser.size && global.length) {
    const any = await db.get('SELECT id FROM users WHERE project = ? ORDER BY last_seen DESC LIMIT 1', project);
    if (any) byUser.set(any.id, []);
  }
  const chromium = await loadPlaywright();
  const browser = await chromium.launch({ headless });
  const results = [];
  try {
    for (const [userId, own] of byUser) {
      if (onlyUsers && !onlyUsers.includes(userId)) continue;
      const list = [...own, ...global];
      // One page load per distinct URL; changes without a known URL use their first concrete route.
      const urls = new Map();
      for (const c of list) {
        const v = await changes.versionOf(c.id, c.current_version);
        let path = null;
        if (c.last_url) { try { const u = new URL(c.last_url); path = u.pathname + u.search; } catch (_) {} }
        if (!path) { const concrete = (v.routes || []).find((r) => r.startsWith('/') && !/[*:]/.test(r)); path = concrete || (v.routes || []).some((r) => r === '**' || r === '*') ? (concrete || '/') : null; }
        if (!path) { results.push({ changeId: c.id, title: c.title, userId, status: 'skipped', reason: 'no known page to test it on yet' }); continue; }
        const url = new URL(path, base).toString();
        if (!urls.has(url)) urls.set(url, []);
        urls.get(url).push(c);
      }
      const session = await mintSession(project, userId);
      const ctx = await browser.newContext();
      await ctx.addInitScript(({ project: p, server: s, session: sess }) => { window.liquidSettings = { project: p, server: s, session: sess, check: true, widget: false }; }, { project, server, session });
      for (const [url, cs] of urls) {
        const page = await ctx.newPage();
        const consoleErrors = [];
        page.on('pageerror', (e) => consoleErrors.push(e.message));
        try {
          await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
          const hasLiquid = await page.evaluate(() => !!(window.Liquid && window.Liquid.version));
          if (!hasLiquid) { await page.addScriptTag({ url: `${server}/liquid.js` }); await page.evaluate(() => window.Liquid.init()); }
          await page.waitForFunction(() => window.__liquidCheck, null, { timeout: timeoutMs });
          const report = await page.evaluate(() => window.__liquidCheck());
          for (const c of cs) {
            const r = report.find((x) => x.id === c.id);
            if (!r) { results.push({ changeId: c.id, title: c.title, userId, url, status: 'skipped', reason: 'not active on this page' }); continue; }
            const missing = r.anchors.filter((a) => !a.found);
            const failed = r.checks.filter((k) => k.status === 'fail');
            const status = r.crashed || r.errors.length ? 'crashed' : missing.length ? 'broken' : failed.length ? 'warning' : 'ok';
            results.push({ changeId: c.id, title: c.title, userId, url, status, missing, failedChecks: failed, errors: r.errors });
            await db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, c.current_version, `check:${userId}`, status === 'warning' ? 'ok' : status, JSON.stringify({ missing, failed, errors: r.errors, source: 'liquid check' }), url, Date.now());
            if (repair && (status === 'broken' || status === 'crashed') && startRepair) {
              const context = await page.evaluate(() => window.Liquid.core.buildPageContext({ light: true }));
              const run = await startRepair(c, userId, context, status === 'crashed' ? 'it crashed with an error' : 'elements it relies on are missing from the page', status === 'crashed' ? r.errors.map((e) => e.message).join('\n') : `missing: ${missing.map((a) => a.selector).join(', ')}`);
              results[results.length - 1].repairRun = run && run.id;
            }
          }
        } catch (e) {
          for (const c of cs) results.push({ changeId: c.id, title: c.title, userId, url, status: 'error', reason: e.message.split('\n')[0] });
        } finally { await page.close(); }
      }
      await ctx.close();
    }
  } finally { await browser.close(); }
  const bad = results.filter((r) => ['broken', 'crashed', 'error'].includes(r.status));
  return { ok: bad.length === 0, checked: results.filter((r) => r.status !== 'skipped').length, broken: bad.length, results };
}
