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

// The page's requests to the Liquid server go through this process (Playwright's request API, which no CORS rule
// applies to), so a check works from any CI origin, also one that isn't in "origins": a preview URL, localhost:4173.
// They are sent without the Origin header, as from any server-side client (the session is the person's, minted by the
// plan). The event stream is answered with an empty one: the page loads its changes without it.
const LIQUID_REQUEST_HEADERS_DROPPED = new Set(['origin', 'referer', 'host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade']);
const RESPONSE_HEADERS_DROPPED = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const LIQUID_PATH = /\/(liquid(\.min|\.panel)?\.m?js|v1\/(session|stream|changes|health|notifications|runs|requests|fn|data|code)\b)/;
const originOf = (u) => { try { const o = new URL(u).origin; return o && o !== 'null' ? o : null; } catch (_) { return null; } };

export async function routeLiquidRequests(ctx, server, { timeoutMs = 20000, problems = null } = {}) {
  const base = String(server).replace(/\/+$/, '');
  const basePath = new URL(base).pathname.replace(/\/+$/, '');
  const ours = (u) => { const href = typeof u === 'string' ? u : u.href; return href === base || href.startsWith(`${base}/`) || href.startsWith(`${base}?`); };
  await ctx.route(ours, async (route) => {
    const req = route.request();
    let pageOrigin = null;
    try { pageOrigin = (await req.headerValue('origin')) || originOf(req.frame().url()); } catch (_) {}
    if (pageOrigin === 'null') pageOrigin = null;
    const cors = pageOrigin ? { 'access-control-allow-origin': pageOrigin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {};
    try {
      if (req.method() === 'OPTIONS') {
        const asked = (await req.headerValue('access-control-request-headers')) || 'authorization, content-type';
        return await route.fulfill({ status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS', 'access-control-allow-headers': asked, 'access-control-max-age': '600' } });
      }
      const p = new URL(req.url()).pathname.slice(basePath.length);
      if (p === '/v1/stream') return await route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' }, body: ': liquid check\n\n' });
      const headers = {};
      for (const [k, v] of Object.entries(await req.allHeaders())) if (!k.startsWith(':') && !LIQUID_REQUEST_HEADERS_DROPPED.has(k)) headers[k] = v;
      let res;
      try { res = await route.fetch({ headers, timeout: timeoutMs, maxRedirects: 0 }); }
      catch (e) {
        if (problems && !problems.unreachable) problems.unreachable = `${req.url()}: ${String(e.message || e).split('\n')[0]}`;
        return await route.abort('connectionfailed');
      }
      const out = { ...cors };
      for (const [k, v] of Object.entries(res.headers())) if (!RESPONSE_HEADERS_DROPPED.has(k) && !k.startsWith('access-control-')) out[k] = v;
      Object.assign(out, cors);
      return await route.fulfill({ status: res.status(), headers: out, body: await res.body() });
    } catch (_) { /* the page closed while the request was on its way */ }
  });
  return ours;
}

// Requests the page made to a Liquid server other than the one checked (its script tag's data-server, say) go out from
// the browser and may be refused for their origin: that is said in the results, not reported as broken changes.
function watchProblems(page, ours, problems) {
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error' && /CORS policy|Access-Control-Allow-Origin|Cross-Origin Request Blocked/i.test(t) && LIQUID_PATH.test(t) && !problems.cors) {
      problems.cors = t.slice(0, 400).replace(/\.+$/, '');
      const at = /(https?:\/\/[^\s'"]+)/.exec(t); if (at) problems.url = at[1];
    }
  });
  page.on('requestfailed', (r) => {
    if (ours(r.url()) || problems.failed) return;
    if (LIQUID_PATH.test(new URL(r.url()).pathname)) problems.failed = `${r.url().split('?')[0]}: ${(r.failure() && r.failure().errorText) || 'failed'}`;
  });
  page.on('response', async (r) => {
    if (ours(r.url()) || r.status() !== 403 || !/\/v1\//.test(r.url()) || problems.origin) return;
    try { const j = await r.json(); if (j && /Origin .* is not allowed/.test(String(j.error))) { problems.origin = String(j.error).replace(/\.+$/, ''); problems.url = r.url(); } } catch (_) {}
  });
}

export function explainProblems(problems, { server, pageOrigin }) {
  if (!problems) return null;
  if (problems.origin || problems.cors) {
    const head = `the page's Liquid was refused by a Liquid server for its origin${pageOrigin ? ` (${pageOrigin})` : ''}: ${problems.origin || problems.cors}. `;
    const base = String(server).replace(/\/+$/, '');
    const there = problems.url && (problems.url === base || problems.url.startsWith(`${base}/`));
    return head + (there
      ? `Add the origin to "origins" (LIQUID_ORIGINS) of ${server}`
      : `The page talks to a Liquid server other than ${server} (its script tag's data-server?): check against that server (--server), or add the origin to its "origins" (LIQUID_ORIGINS)`);
  }
  if (problems.unreachable) return `the Liquid server could not be reached from here: ${problems.unreachable}`;
  if (problems.failed) return `the page's requests to Liquid failed: ${problems.failed}`;
  return null;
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
      const problems = {};
      const ours = await routeLiquidRequests(ctx, server, { timeoutMs, problems });
      // The check's settings win over the page's own window.liquidSettings (assigned later by the app's code).
      await ctx.addInitScript(({ project: pr, server: s, session: sess }) => {
        // (on for the check even where the app keeps Liquid off: consent gating, a tests switch, a crawler rule)
        // (debug: Liquid.core, read below for a repair's page context; `check` implies it, said here for clarity)
        const keep = { project: pr, server: s, session: sess, check: true, debug: true, widget: false, auto: true, disabled: false, bots: 'run' };
        let value = { ...keep };
        try { Object.defineProperty(window, 'liquidSettings', { configurable: true, enumerable: true, get: () => value, set: (v) => { value = { ...(v && typeof v === 'object' ? v : {}), ...keep }; } }); }
        catch (_) { window.liquidSettings = keep; }
      }, { project: plan.project, server, session: target.session });
      for (const [url, cs] of urls) {
        log(`checking ${url} as ${userId}`);
        const page = await ctx.newPage();
        for (const k of Object.keys(problems)) delete problems[k];
        watchProblems(page, ours, problems);
        const why = () => explainProblems(problems, { server, pageOrigin: base.origin });
        try {
          await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
          const state = await page.evaluate(() => ({ has: !!(window.Liquid && window.Liquid.version), ready: typeof window.__liquidCheck === 'function' }));
          if (!state.has) { await page.addScriptTag({ url: `${server}/liquid.js` }); await page.evaluate(() => window.Liquid.init()); }
          // a tag that waits for Liquid.init() (data-auto="false", after consent): the check starts it
          else if (!state.ready) await page.evaluate(() => { try { window.Liquid.init(); } catch (_) {} });
          await page.waitForFunction(() => window.__liquidCheck, null, { timeout: timeoutMs }).catch(() => {
            throw new Error(`Liquid did not start on this page within ${Math.round(timeoutMs / 1000)} s (is the tag turned off with data-disabled?)`);
          });
          const report = await page.evaluate(() => window.__liquidCheck());
          for (const c of cs) {
            const r = report.find((x) => x.id === c.id);
            if (!r) { results.push({ changeId: c.id, title: c.title, version: c.version, userId, url, status: why() ? 'error' : 'skipped', reason: why() || 'not active on this page' }); continue; }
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
          const reason = why() || String(e.message || e).split('\n')[0];
          for (const c of cs) results.push({ changeId: c.id, title: c.title, version: c.version, userId, url, status: 'error', reason });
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
