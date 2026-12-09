// `liquid check`: load the app in headless Chromium as each person and verify every change still fits
// (anchors present, checks pass, no errors). Run it in CI against a preview build before you ship.
//
// Three parts, so the browser can run wherever Playwright is: on the CI machine (the default for the CLI: the server
// plans, the CLI runs the pages, the server records), or on the Liquid server itself (as a background job).
//   planCheck    (server) which pages to load as whom, with a short session for each person
//   executeCheck (anywhere) load the pages and collect each change's report
//   recordCheck  (server) store the results as health records and start repairs
export async function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
    try { const m = await import(name); const c = m.chromium || (m.default && m.default.chromium); if (c) return c; } catch (_) {}
  }
  const e = new Error('liquid check needs Playwright: npm i -D playwright && npx playwright install chromium');
  e.status = 501;
  throw e;
}

export async function planCheck({ project, db, changes, mintSession, users: onlyUsers = null, tenant = null }) {
  const rows = await db.all("SELECT * FROM changes WHERE project = ? AND status IN ('active','broken','needs-attention') AND enabled = 1 AND current_version IS NOT NULL", project);
  const global = rows.filter((c) => c.scope === 'global');
  const byUser = new Map();
  for (const c of rows.filter((x) => x.scope === 'user')) { if (!byUser.has(c.user_id)) byUser.set(c.user_id, []); byUser.get(c.user_id).push(c); }
  if (!byUser.size && global.length) {
    const any = await db.get('SELECT id FROM users WHERE project = ? ORDER BY last_seen DESC LIMIT 1', project);
    if (any) byUser.set(any.id, []);
  }
  const targets = [];
  for (const [userId, own] of byUser) {
    if (onlyUsers && !onlyUsers.includes(userId)) continue;
    const list = [];
    const person = await db.get('SELECT tenant FROM users WHERE project = ? AND id = ?', project, userId);
    // An owner limited to one tenant checks only that tenant's people.
    if (tenant && (!person || person.tenant !== tenant)) continue;
    for (const c of [...own, ...global]) {
      // Global changes in a multi-tenant app only reach people of their tenant.
      if (c.scope === 'global' && c.tenant && (!person || person.tenant !== c.tenant)) continue;
      const v = await changes.versionOf(c.id, c.current_version);
      list.push({ id: c.id, title: c.title, version: c.current_version, lastUrl: c.last_url || null, routes: (v && v.routes) || [] });
    }
    targets.push({ userId, session: await mintSession(project, userId), changes: list });
  }
  return { project, targets };
}

// The page to test a change on: where it was last used, else its first concrete route, else "/" for app-wide ones.
function pathFor(c) {
  if (c.lastUrl) { try { const u = new URL(c.lastUrl); return u.pathname + u.search; } catch (_) {} }
  const concrete = (c.routes || []).find((r) => r.startsWith('/') && !/[*:]/.test(r));
  if (concrete) return concrete;
  return (c.routes || []).some((r) => r === '**' || r === '*') ? '/' : null;
}

export async function executeCheck({ plan, baseUrl, server, chromium, timeoutMs = 20000, headless = true, repair = false, log = () => {} }) {
  if (!baseUrl) { const e = new Error('Pass the URL of the running app to check, e.g. --url http://localhost:3000'); e.status = 400; throw e; }
  const base = new URL(baseUrl);
  chromium = chromium || await loadPlaywright();
  const browser = await chromium.launch({ headless });
  const results = [];
  try {
    for (const target of plan.targets) {
      const { userId } = target;
      const urls = new Map();
      for (const c of target.changes) {
        const p = pathFor(c);
        if (!p) { results.push({ changeId: c.id, title: c.title, version: c.version, userId, status: 'skipped', reason: 'no known page to test it on yet' }); continue; }
        const url = new URL(p, base).toString();
        if (!urls.has(url)) urls.set(url, []);
        urls.get(url).push(c);
      }
      const ctx = await browser.newContext();
      await ctx.addInitScript(({ project: pr, server: s, session: sess }) => { window.liquidSettings = { project: pr, server: s, session: sess, check: true, widget: false }; }, { project: plan.project, server, session: target.session });
      for (const [url, cs] of urls) {
        log(`checking ${url} as ${userId}`);
        const page = await ctx.newPage();
        try {
          await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
          const hasLiquid = await page.evaluate(() => !!(window.Liquid && window.Liquid.version));
          if (!hasLiquid) { await page.addScriptTag({ url: `${server}/liquid.js` }); await page.evaluate(() => window.Liquid.init()); }
          await page.waitForFunction(() => window.__liquidCheck, null, { timeout: timeoutMs });
          const report = await page.evaluate(() => window.__liquidCheck());
          for (const c of cs) {
            const r = report.find((x) => x.id === c.id);
            if (!r) { results.push({ changeId: c.id, title: c.title, version: c.version, userId, url, status: 'skipped', reason: 'not active on this page' }); continue; }
            const missing = r.anchors.filter((a) => !a.found);
            const failed = r.checks.filter((k) => k.status === 'fail');
            const status = r.crashed || r.errors.length ? 'crashed' : missing.length ? 'broken' : failed.length ? 'warning' : 'ok';
            const out = { changeId: c.id, title: c.title, version: c.version, userId, url, status, missing, failedChecks: failed, errors: r.errors };
            // What a repair needs, taken while the page is open.
            if (repair && (status === 'broken' || status === 'crashed')) {
              out.repairContext = await page.evaluate(() => window.Liquid.core.buildPageContext({ light: true })).catch(() => null);
            }
            results.push(out);
          }
        } catch (e) {
          for (const c of cs) results.push({ changeId: c.id, title: c.title, version: c.version, userId, url, status: 'error', reason: String(e.message || e).split('\n')[0] });
        } finally { await page.close().catch(() => {}); }
      }
      await ctx.close().catch(() => {});
    }
  } finally { await browser.close().catch(() => {}); }
  return results;
}

// Store results (they may come from a CI machine, so only changes of this project count) and start repairs.
export async function recordCheck({ project, results, db, changes, startRepair }) {
  const out = [];
  for (const r of results || []) {
    const c = r && r.changeId ? await changes.get(r.changeId) : null;
    if (!c || c.project !== project) continue;
    const res = { ...r }; delete res.repairContext;
    // Updated while the check ran: what was checked is no longer what is live, so it is neither recorded nor repaired.
    if (r.version != null && c.current_version != null && Number(r.version) !== Number(c.current_version)) {
      out.push({ ...res, status: 'skipped', reason: `updated to v${c.current_version} while the check ran` });
      continue;
    }
    if (['ok', 'warning', 'broken', 'crashed'].includes(r.status)) {
      await db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, c.current_version, `check:${r.userId}`, r.status === 'warning' ? 'ok' : r.status, JSON.stringify({ missing: r.missing || [], failed: r.failedChecks || [], errors: r.errors || [] }).slice(0, 20000), String(r.url || '').slice(0, 2000), Date.now());
    }
    if (r.repairContext && startRepair && (r.status === 'broken' || r.status === 'crashed')) {
      const run = await startRepair(c, r.userId, r.repairContext, r.status === 'crashed' ? 'it crashed with an error' : 'elements it relies on are missing from the page', r.status === 'crashed' ? (r.errors || []).map((e) => e.message).join('\n') : `missing: ${(r.missing || []).map((a) => a.selector).join(', ')}`).catch(() => null);
      if (run) res.repairRun = run.id;
    }
    out.push(res);
  }
  const bad = out.filter((r) => ['broken', 'crashed', 'error'].includes(r.status));
  return { ok: bad.length === 0, checked: out.filter((r) => r.status !== 'skipped').length, broken: bad.length, results: out };
}

// Everything on the Liquid server (needs Playwright there).
export async function runCheck({ server, project, baseUrl, db, changes, mintSession, startRepair, users = null, tenant = null, repair = false, timeoutMs = 20000, headless = true, log }) {
  if (!baseUrl) { const e = new Error('Pass the URL of the running app to check, e.g. --url http://localhost:3000'); e.status = 400; throw e; }
  const chromium = await loadPlaywright();
  const plan = await planCheck({ project, db, changes, mintSession, users, tenant });
  const results = await executeCheck({ plan, baseUrl, server, chromium, timeoutMs, headless, repair, log });
  return recordCheck({ project, results, db, changes, startRepair });
}
