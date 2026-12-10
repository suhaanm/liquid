// Owner flows and resilience: apply for everyone (+ hide for me), liquid check (CI), auto-repair after
// an app update (vanilla DEMO_VERSION=2), promote to code on a git repo, and the zero-setup proxy.
// Needs: a mock Liquid server started from demos/ (default :4410; pass another as the first argument),
// ADMIN_TOKEN for it, vanilla on :5101 and streamlit on :5110 (APP=http://localhost:<port> runs vanilla on another
// port, STREAMLIT=<url> and PROXY_PORT=<port> move the proxy step).
import { launchBrowser } from './helpers.mjs';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProxy } from '../src/server/proxy.js';
import { W, ready, ask, waitResult, keep, openChanges, closeBar, routeBundle } from './helpers.mjs';

const SERVER = (process.argv[2] || 'http://127.0.0.1:4410').replace(/\/$/, '');
const RUN = process.env.RUN_ID || Date.now().toString(36);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMOS = path.join(ROOT, 'demos');
const ADMIN = process.env.ADMIN_TOKEN;
const APP = (process.env.APP || 'http://localhost:5101').replace(/\/$/, '');
const APP_PORT = Number(new URL(APP).port) || 80;
let passed = 0; let failed = 0;
async function step(name, fn) { const t0 = Date.now(); try { await fn(); passed++; console.log(`  ✓ ${name} (${Date.now() - t0}ms)`); } catch (e) { failed++; console.log(`  ✕ ${name}\n      ${String(e.message).split('\n').slice(0, 5).join('\n      ')}`); } }
const admin = (p, project, opts = {}) => fetch(`${SERVER}${p}${p.includes('?') ? '&' : '?'}project=${project}`, { ...opts, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' } }).then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j; });
const browser = await launchBrowser();
async function user(id, extra = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.addInitScript(({ server, id, extra }) => { window.liquidSettings = { server, user: { id, name: id, email: `${id}@example.test` }, ...extra }; }, { server: SERVER, id, extra });
  await routeBundle(ctx, SERVER);
  const page = await ctx.newPage();
  return { ctx, page };
}
async function askAndKeep(page, text, title) { await ask(page, text); await waitResult(page, title); await keep(page); }
let vanilla = null;
function startVanilla(v2) {
  // only the server listening on the port: in Firefox the browser's own process holds connections to it too
  try { execFileSync('bash', ['-c', `lsof -ti tcp:${APP_PORT} -sTCP:LISTEN | xargs kill 2>/dev/null; true`]); } catch (_) {}
  vanilla = spawn('node', ['server.mjs'], { cwd: path.join(DEMOS, 'vanilla'), env: { ...process.env, PORT: String(APP_PORT), ...(v2 ? { DEMO_VERSION: '2' } : {}) }, stdio: 'ignore', detached: true });
  vanilla.unref();
  return new Promise((r) => setTimeout(r, 1200));
}

console.log(`\nLiquid e2e (advanced) · server ${SERVER}\n`);
// The owner id is fixed by demos/liquid.config.json, and owner changes apply to everyone, so start and finish
// with clean test projects: nothing from this suite leaks into the others that share the server.
async function clearProjects() {
  for (const project of ['vanilla', 'promo']) {
    const { changes: old = [] } = await admin('/v1/admin/changes', project).catch(() => ({}));
    for (const c of old) await admin(`/v1/admin/changes/${c.id}`, project, { method: 'DELETE' }).catch(() => {});
  }
}
await clearProjects();
await startVanilla(false);
const owner = await user('owner');
const jo = await user(`jo_adv_${RUN}`);

await step('owner keeps a change and applies it for everyone', async () => {
  await owner.page.goto(`${APP}/orders`); await ready(owner.page);
  assert.equal(await owner.page.evaluate(() => window.Liquid.core.owner), true, 'owner flag');
  await askAndKeep(owner.page, 'highlight big orders', 'Highlight big orders');
  await openChanges(owner.page);
  const row = W(owner.page, '[data-el=change-row]').first();
  await row.hover(); await row.locator('[data-el=act-global]').click();
  // the owner first sees what the change does (pages, CSS, JavaScript), then confirms
  await W(owner.page, '[data-el=publish]').waitFor(); await W(owner.page, '[data-el=publish-confirm]').click();
  await W(owner.page, '[data-el=toast]:has-text("Applied for everyone")').first().waitFor();
});

await step('everyone else gets it and can hide it just for themselves', async () => {
  await jo.page.goto(`${APP}/orders`); await ready(jo.page);
  await jo.page.locator('tr.lq-big').first().waitFor({ timeout: 8000 });
  await openChanges(jo.page);
  await W(jo.page, '[data-el=owner-section]').waitFor();
  await W(jo.page, '[data-el=toggle]').first().click();
  await jo.page.waitForFunction(() => !document.querySelector('tr.lq-big'), null, { timeout: 8000 });
  await jo.page.reload(); await ready(jo.page); await jo.page.waitForTimeout(1200);
  assert.equal(await jo.page.locator('tr.lq-big').count(), 0, 'stays hidden after reload');
  // un-hide again for the repair test
  await openChanges(jo.page); await W(jo.page, '[data-el=toggle]').first().click(); await closeBar(jo.page);
  await jo.page.locator('tr.lq-big').first().waitFor({ timeout: 8000 });
});

await step('liquid check passes against the current build', async () => {
  const r = await admin('/v1/admin/check', 'vanilla', { method: 'POST', body: JSON.stringify({ url: APP }) });
  assert.equal(r.ok, true, JSON.stringify(r.results));
  assert.ok(r.checked >= 1);
});

// The CLI as CI runs it: the browser runs on this machine, the server plans and records.
const cliCheck = (...extra) => new Promise((resolve) => {
  const p = spawn(process.execPath, [path.join(ROOT, 'src/cli/index.js'), 'check', '--url', APP, '--server', SERVER, '--project', 'vanilla', '--token', ADMIN, '--json', ...extra], { cwd: DEMOS });
  let out = ''; let err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => { let data = null; try { data = JSON.parse(out); } catch (_) {} resolve({ code, data, err, out }); });
});

await step('liquid check from the CLI runs the browser here and the server records it', async () => {
  const r = await cliCheck();
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.data.ok, true); assert.ok(r.data.checked >= 1);
});

await step('liquid check on the server as a background job (no proxy timeout can cut it off)', async () => {
  const res = await fetch(`${SERVER}/v1/admin/check?project=vanilla`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json', Prefer: 'respond-async' }, body: JSON.stringify({ url: APP }) });
  assert.equal(res.status, 202);
  const { jobId } = await res.json();
  let st;
  for (let i = 0; i < 120; i++) { st = await admin(`/v1/admin/jobs/${jobId}`, 'vanilla'); if (st.status !== 'running') break; await new Promise((r) => setTimeout(r, 500)); }
  assert.equal(st.status, 'done', JSON.stringify(st));
  assert.equal(st.result.ok, true, JSON.stringify(st.result));
});

await step('liquid check flags changes an app update breaks (v2)', async () => {
  await startVanilla(true);
  const r = await admin('/v1/admin/check', 'vanilla', { method: 'POST', body: JSON.stringify({ url: APP }) });
  assert.equal(r.ok, false);
  assert.ok(r.results.some((x) => x.status === 'broken' && x.missing.length), JSON.stringify(r.results));
  const cli = await cliCheck();
  assert.equal(cli.code, 1, 'the CLI fails the CI step');
  assert.ok(cli.data.results.some((x) => x.status === 'broken'), cli.out);
});

await step('the app updates; the change for everyone breaks; Liquid repairs it, and the repair waits for an owner', async () => {
  await jo.page.goto(`${APP}/orders`); await ready(jo.page);
  assert.equal(await jo.page.locator('.sales-grid__table').count(), 1, 'running v2 markup');
  // jo is not an owner: the repaired version is saved for review, not applied to everyone behind the owners' backs
  let ch; let detail;
  for (let i = 0; i < 120; i++) {
    ch = (await admin('/v1/admin/changes', 'vanilla')).changes.find((c) => c.scope === 'global');
    detail = await admin(`/v1/admin/changes/${ch.id}`, 'vanilla');
    if (ch.status === 'needs-attention' && detail.versions.some((v) => /repaired/.test(v.reason || ''))) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(ch.status, 'needs-attention');
  const repaired = detail.versions.find((v) => /repaired/.test(v.reason || ''));
  assert.ok(repaired && repaired.version >= 2, JSON.stringify(detail.versions.map((v) => [v.version, v.reason])));
  assert.equal(ch.version.version, 1, 'everyone still runs the current version');
  // the owner looks at it and uses it; jo's page picks it up
  const res = await fetch(`${SERVER}/v1/admin/changes/${ch.id}/activate?project=vanilla`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ version: repaired.version }) });
  assert.equal(res.status, 200);
  await jo.page.reload(); await ready(jo.page);
  await jo.page.locator('tr.lq-big').first().waitFor({ timeout: 10000 });
  ch = (await admin('/v1/admin/changes', 'vanilla')).changes.find((c) => c.scope === 'global');
  assert.equal(ch.status, 'active'); assert.ok(ch.version.version >= 2);
});

await step('liquid check passes on v2 after the repair', async () => {
  const r = await admin('/v1/admin/check', 'vanilla', { method: 'POST', body: JSON.stringify({ url: APP }) });
  assert.equal(r.ok, true, JSON.stringify(r.results));
});

await step('promote to code: the owner turns a change into a commit on a new branch', async () => {
  const repo = path.join(DEMOS, '.promo-repo');
  fs.rmSync(repo, { recursive: true, force: true });
  fs.cpSync(path.join(DEMOS, 'vanilla'), repo, { recursive: true, filter: (src) => !src.includes('node_modules') });
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  await startVanilla(false);
  const promo = await user('owner', { project: 'promo' });
  await promo.page.goto(`${APP}/orders`); await ready(promo.page);
  await askAndKeep(promo.page, 'highlight big orders', 'Highlight big orders');
  await openChanges(promo.page);
  const prow = W(promo.page, '[data-el=change-row]').first();
  await prow.hover(); await prow.locator('[data-el=act-promote]').click();
  await W(promo.page, '[data-el=toast]:has-text("Building it on")').first().waitFor();
  let p;
  for (let i = 0; i < 40; i++) { const list = await admin('/v1/admin/promotions', 'promo'); p = list.promotions[0]; if (p && p.status !== 'running') break; await new Promise((r) => setTimeout(r, 500)); }
  assert.equal(p.status, 'ready', p.error || '');
  assert.ok(git('branch', '--list', p.branch).includes(p.branch), 'branch exists');
  assert.match(git('log', '-1', '--format=%B', p.branch), /Promoted from a Liquid change/);
  assert.equal(git('status', '--porcelain'), '', 'owner working copy untouched');
  assert.equal(git('worktree', 'list').split('\n').length, 1, 'temporary worktree cleaned up');
  await promo.ctx.close();
});

await step('zero-setup proxy: Liquid inside a Streamlit app with no code changes', async () => {
  const proxyPort = Number(process.env.PROXY_PORT || 4402);
  const proxy = createProxy({ target: process.env.STREAMLIT || 'http://localhost:5110', liquidServer: SERVER, project: 'streamlit', port: proxyPort, host: '127.0.0.1' });
  await proxy.listen();
  try {
    const s = await user(`st_user_${RUN}`);
    await s.page.goto(`http://127.0.0.1:${proxyPort}/`);
    await ready(s.page);
    await s.page.getByText('Ops Desk').first().waitFor({ timeout: 20000 }); // Streamlit rendered through the proxied websocket
    await askAndKeep(s.page, 'invalid code test', 'Good');
    await s.page.reload(); await ready(s.page);
    await s.page.waitForFunction(() => (document.adoptedStyleSheets || []).some((x) => x.liquidMarker && x.liquidMarker !== 'ui'), null, { timeout: 10000 });
    await s.ctx.close();
  } finally { await proxy.close(); }
});

await owner.ctx.close(); await jo.ctx.close(); await browser.close();
await startVanilla(false);
await clearProjects();
console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
