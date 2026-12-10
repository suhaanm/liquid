// The browser API without the widget (data-widget="false"), in a real browser: Liquid.ask() and its run object
// (events, question and reply, keep, undo, cancel, done), Liquid.setEnabled / remove / restore, the analytics events
// fired from the core (once, with or without the widget), Liquid.open() and Liquid.configure() warnings, and the
// element option. BROWSER=firefox|webkit runs it there. HEADLESS_PORT=<n> uses ports n (Liquid) and n+1 (app).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { chromium } from 'playwright';
import { launchBrowser, BROWSER, withLiquidDebug } from './helpers.mjs';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
const BASE = Number(process.env.HEADLESS_PORT || 0);
let n = 0;
const t = async (name, fn) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

// The scripted agent: the request text picks what it does.
const request = (prompt) => ((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '').toLowerCase();
const mock = async ({ prompt, call }) => {
  const r = request(prompt);
  if (r.includes('just answer')) return 'You can already sort by **total**.';
  if (r.includes('cannot')) { await call('cannot_do', { reason: 'That needs a new database field.', request_for_developer: 'Add a priority field.' }); return ''; }
  if (r.includes('slowly')) await new Promise((res) => setTimeout(res, 3000));
  let colour = 'rgb(9, 8, 7)';
  if (r.includes('ask me')) { const a = await call('ask_user', { question: 'Which colour?', options: ['Red', 'Blue'] }); colour = /blue/i.test(a) ? 'rgb(0, 0, 255)' : 'rgb(255, 0, 0)'; }
  if (r.includes('refine')) colour = 'rgb(1, 2, 3)';
  const picked = /data-l-picked/.test(prompt);
  const out = await call('submit_change', { title: picked ? 'Tint what was pointed at' : 'Tint the heading', summary: 'Tints the heading.', routes: ['**'], css: `h1 { color: ${colour}; }`, js: "ctx.watch('h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-mark', text: 'marked' })));", anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: '.lq-mark' }] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-headless-'));
// "boss" is an owner; a change for everyone needs one other approver (the admin token here).
const cfg = resolveConfig({ project: 'hl', origins: ['http://127.0.0.1:*', 'http://localhost:*'], identity: { mode: 'open', owners: ['boss'] }, policy: { everyone: { approvals: 1 } }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(BASE || 0, '127.0.0.1');
const page = (title, attrs, body = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><script src="${LIQ}/liquid.js" data-project="hl" ${attrs}></script></head><body><h1>${title}</h1>${body}</body></html>`;
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const as = u.searchParams.get('as') || 'hl-user';
  const html = u.pathname === '/headless' ? page('Headless', `data-user-id="${as}" data-user-name="H" data-widget="false"`, '<ul><li id="row-1">One</li><li id="row-2">Two</li></ul>')
    : u.pathname === '/widget' ? page('Widget', `data-user-id="${as}" data-user-name="W"`)
    : u.pathname === '/away' ? page('Away', `data-user-id="${as}" data-user-name="A" data-widget="false"`).replace(`src="${LIQ}/liquid.js"`, `src="${LIQ2}/liquid.js"`)
    : u.pathname === '/trusted' ? page('Trusted', `data-user-id="${as}" data-user-name="T" data-widget="false" data-owner-api="trusted"`)
    : u.pathname === '/debugtag' ? page('Debug', `data-user-id="${as}" data-user-name="D" data-widget="false" data-debug`) : null;
  if (!html) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html);
});
const APP = await new Promise((r) => app.listen(BASE ? BASE + 1 : 0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));

// a second server whose owners may use their powers only from 10.9.9.0/24 (this browser is elsewhere: "away")
const cfg2 = resolveConfig({ project: 'hl', origins: ['http://127.0.0.1:*', 'http://localhost:*'], identity: { mode: 'open', owners: ['boss'] }, owners: { from: ['10.9.9.0/24'] }, ai: { provider: 'mock', mock } }, { cwd: fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-headless-away-')), env: {} });
const liquid2 = await createLiquidServer(cfg2, { log: quiet });
const LIQ2 = await liquid2.listen(BASE ? BASE + 2 : 0, '127.0.0.1');
const browser = await launchBrowser();
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 20000 });
// Analytics events as the app sees them.
const track = (p) => p.evaluate(() => { window.__events = []; for (const e of ['request', 'kept', 'undone']) window.Liquid.on(e, (d) => window.__events.push([e, d && d.id ? 'id' : '-'])); });
const events = (p) => p.evaluate(() => window.__events.map(([e]) => e));
const RUN = Date.now().toString(36);
const fresh = async (path, user) => { const ctx = await browser.newContext(); const p = await ctx.newPage(); const warns = []; p.on('console', (m) => { if (m.type() === 'warning') warns.push(m.text()); }); await p.goto(`${APP}${path}?as=${user}_${RUN}`); await ready(p); return { ctx, p, warns }; };

await t('Liquid.ask without the widget: events, a tested preview, keep; the change stays after a reload; analytics fire once', async () => {
  const { ctx, p } = await fresh('/headless', 'keep');
  assert.equal(await p.evaluate(() => !!document.querySelector('liquid-widget')), false, 'no widget');
  await track(p);
  const r = await p.evaluate(async () => {
    const run = window.Liquid.ask('tint the heading');
    const seen = []; run.on('*', (d, type) => seen.push(type));
    const idAtStart = run.id;
    const outcome = await run.done;
    const live = getComputedStyle(document.querySelector('h1')).color;
    const kept = await run.keep();
    return { idAtStart, id: run.id, seen, outcome: { status: outcome.status, title: outcome.change && outcome.change.title, ok: outcome.report && outcome.report.ok }, live, kept: kept && kept.ok, status: run.status };
  });
  assert.equal(r.idAtStart, null); assert.match(r.id, /^run_/);
  for (const e of ['started', 'proposal', 'verified', 'done']) assert.ok(r.seen.includes(e), `${e} in ${r.seen}`);
  assert.deepEqual(r.outcome, { status: 'proposal', title: 'Tint the heading', ok: true });
  assert.equal(r.live, 'rgb(9, 8, 7)', 'the preview is live before keeping');
  assert.equal(r.kept, true); assert.equal(r.status, 'kept');
  assert.deepEqual(await events(p), ['request', 'kept']);
  await p.reload(); await ready(p);
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 8000 });
  assert.equal(await p.evaluate(() => window.Liquid.changes.length), 1);
  await ctx.close();
});

await t('a question and its reply, then undo; answers and "needs the developer" end the run too', async () => {
  const { ctx, p } = await fresh('/headless', 'qa');
  await track(p);
  const r = await p.evaluate(async () => {
    const run = window.Liquid.ask('ask me which colour');
    let question = null;
    const off = run.on('question', (q) => { question = q.question; run.reply('Blue'); });
    const outcome = await run.done; off();
    const colour = getComputedStyle(document.querySelector('h1')).color;
    await run.undo();
    const after = { colour: getComputedStyle(document.querySelector('h1')).color, marks: document.querySelectorAll('.lq-mark').length };
    const answered = await window.Liquid.ask('just answer this').done;
    const cannot = await window.Liquid.ask('cannot do this').done;
    return { question, status: outcome.status, colour, after, answered, cannot: cannot.status, reason: cannot.reason, changes: window.Liquid.changes.length };
  });
  assert.equal(r.question, 'Which colour?'); assert.equal(r.status, 'proposal'); assert.equal(r.colour, 'rgb(0, 0, 255)');
  assert.deepEqual(r.after, { colour: 'rgb(0, 0, 0)', marks: 0 }, 'undo takes the preview off');
  assert.equal(r.answered.status, 'answered'); assert.match(r.answered.text, /sort by/);
  assert.equal(r.cannot, 'cannot'); assert.match(r.reason, /database/);
  assert.equal(r.changes, 0);
  assert.deepEqual(await events(p), ['request', 'undone', 'request', 'request']);
  await ctx.close();
});

await t('cancel, a request that cannot start, and the element the person points at', async () => {
  const { ctx, p } = await fresh('/headless', 'cx');
  const r = await p.evaluate(async () => {
    const slow = window.Liquid.ask('tint slowly');
    await new Promise((res) => setTimeout(res, 800));
    await slow.cancel();
    const cancelled = await slow.done;
    const empty = await window.Liquid.ask('   ').done;
    const pointed = window.Liquid.ask('tint this', { element: document.getElementById('row-2') });
    const o = await pointed.done; await pointed.undo();
    return { cancelled: cancelled.status, empty: empty.status, emptyMessage: empty.message, pointed: o.change && o.change.title };
  });
  assert.equal(r.cancelled, 'cancelled');
  assert.equal(r.empty, 'error'); assert.ok(r.emptyMessage);
  assert.equal(r.pointed, 'Tint what was pointed at', 'the element reached the agent as the picked one');
  await ctx.close();
});

await t('Liquid.setEnabled, restore and remove from the app\'s own UI', async () => {
  const { ctx, p } = await fresh('/headless', 'manage');
  const id = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep(); return run.proposal.id; });
  const colour = () => p.evaluate(() => getComputedStyle(document.querySelector('h1')).color);
  await p.evaluate((id) => window.Liquid.setEnabled(id, false), id);
  assert.equal(await colour(), 'rgb(0, 0, 0)');
  assert.equal(await p.evaluate(() => window.Liquid.changes[0].enabled), false);
  await p.evaluate((id) => window.Liquid.setEnabled(id, true), id);
  await p.waitForFunction(() => getComputedStyle(document.querySelector('h1')).color === 'rgb(9, 8, 7)');
  // a second version (refining it), then back to the first
  await p.evaluate(async (id) => { const run = window.Liquid.ask('refine the colour', { changeId: id }); await run.done; await run.keep(); }, id);
  await p.waitForFunction(() => getComputedStyle(document.querySelector('h1')).color === 'rgb(1, 2, 3)');
  await p.evaluate((id) => window.Liquid.restore(id, 1), id);
  await p.waitForFunction(() => getComputedStyle(document.querySelector('h1')).color === 'rgb(9, 8, 7)', null, { timeout: 8000 });
  await p.evaluate((id) => window.Liquid.remove(id), id);
  assert.equal(await p.evaluate(() => window.Liquid.changes.length), 0);
  assert.equal(await colour(), 'rgb(0, 0, 0)');
  await ctx.close();
});

await t('Liquid.open() without a widget warns once; Liquid.configure() warns about keys it can\'t change', async () => {
  const { ctx, p, warns } = await fresh('/headless', 'warn');
  await p.evaluate(() => { window.Liquid.open('x'); window.Liquid.open(); window.Liquid.configure({ orb: false, theme: 'light', zIndex: 5 }); window.Liquid.configure({ zIndex: 6 }); });
  assert.equal(warns.filter((w) => /Liquid\.open\(\) does nothing/.test(w)).length, 1, warns.join('\n'));
  assert.equal(warns.filter((w) => /can't change "zIndex"/.test(w)).length, 1);
  assert.equal(warns.filter((w) => /"orb"|"theme"/.test(w)).length, 0);
  await ctx.close();
});

await t('with the widget, a request kept through the widget fires request and kept once each', async () => {
  const { ctx, p } = await fresh('/widget', 'w');
  await p.waitForFunction(() => document.querySelector('liquid-widget') && document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=launcher]'));
  await track(p);
  const W = (sel) => p.locator(`liquid-widget ${sel}`);
  await W('[data-el=launcher]').click();
  await W('[data-el=input]').fill('tint the heading'); await W('[data-el=input]').press('Enter');
  await W('[data-el=keep]').click({ timeout: 30000 });
  await p.waitForFunction(() => window.__events.some(([e]) => e === 'kept'));
  await p.waitForTimeout(300);
  assert.deepEqual(await events(p), ['request', 'kept']);
  await ctx.close();
});

await t('pushed changes: what the page already has is not fetched again; changes for everyone are fetched once, spread over spreadMs', async () => {
  const user = `push_${RUN}`;
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const fetches = []; const urls = []; p.on('request', (r) => { if (r.method() === 'GET' && /\/v1\/changes(\?|$)/.test(r.url())) { fetches.push(Date.now()); urls.push(new URL(r.url()).pathname + new URL(r.url()).search); } });
  await p.goto(`${APP}/headless?as=${user}`); await ready(p);
  const c = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep(); const ch = window.Liquid.changes[0]; return { id: ch.id, updatedAt: ch.updatedAt }; });
  assert.ok(c.updatedAt, 'the list carries updatedAt');
  await p.waitForTimeout(1500); // the stream is open, earlier refetches are done
  const count = () => fetches.length;
  // the push for what the page already has (its own keep): nothing to fetch
  let before = count();
  liquid.pushUser('hl', user, 'changes', { id: c.id, scope: 'user', version: 1, stamp: c.updatedAt });
  await p.waitForTimeout(1200);
  assert.equal(count(), before, 'a matching stamp needs no refetch');
  // the person's own change, changed elsewhere: fetched at once
  before = count();
  liquid.pushUser('hl', user, 'changes', { id: c.id, scope: 'user', version: 2, stamp: c.updatedAt + 1 });
  for (let i = 0; i < 20 && count() === before; i++) await p.waitForTimeout(100);
  assert.equal(count(), before + 1, 'a change of their own is fetched at once');
  // (a server that stamps its lists is also asked only for what changed since: &since=<stamp>)
  assert.equal(urls[urls.length - 1].replace(/&since=[^&]*$/, ''), `/v1/changes?after=${c.updatedAt + 1}&change=${c.id}`, 'asked as of the push');
  // changes for everyone: at a random moment within spreadMs (Math.random() is 0.9 here: 3.6 s of 4 s), several
  // pushes within it make one refetch
  await p.waitForTimeout(800);
  await p.evaluate(() => { Math.random = () => 0.9; });
  before = count(); const t0 = Date.now();
  for (const id of ['chg_a', 'chg_b', 'chg_c']) liquid.pushUser('hl', null, 'changes', { id, scope: 'global', version: 1, stamp: Date.now(), spreadMs: 4000 });
  await p.waitForTimeout(2500);
  assert.equal(count(), before, 'not before its moment in the window');
  for (let i = 0; i < 40 && count() === before; i++) await p.waitForTimeout(100);
  assert.equal(count(), before + 1, 'three pushes, one refetch');
  assert.match(urls[urls.length - 1], /^\/v1\/changes\?after=\d+&change=chg_[abc](&since=[^&]+)?$/, 'asked as of the newest push');
  assert.ok(fetches[fetches.length - 1] - t0 >= 3300, `${fetches[fetches.length - 1] - t0} ms`);
  await p.waitForTimeout(1500);
  assert.equal(count(), before + 1);
  // an older server's push ({ id, scope } only): fetched within the old 3 s window
  before = count();
  await p.evaluate(() => { Math.random = () => 0.5; });
  liquid.pushUser('hl', null, 'changes', { id: 'chg_old', scope: 'global' });
  for (let i = 0; i < 40 && count() === before; i++) await p.waitForTimeout(100);
  assert.equal(count(), before + 1);
  // a deleted change is dropped here, with no refetch
  before = count();
  liquid.pushUser('hl', user, 'changes', { id: c.id, scope: 'user', version: null, stamp: null, deleted: true });
  await p.waitForFunction(() => window.Liquid.changes.length === 0 && getComputedStyle(document.querySelector('h1')).color === 'rgb(0, 0, 0)', null, { timeout: 5000 });
  await p.waitForTimeout(500);
  assert.equal(count(), before);
  await ctx.close();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const adminApi = (path, body) => fetch(`${LIQ}${path}${path.includes('?') ? '&' : '?'}project=hl`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${liquid.adminToken}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());

await t('owners: a refinement waiting for approval doesn\'t run on their page; "off" before the list loads hides it only for them; pushes for hidden changes are fetched', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/headless?as=boss`); await ready(p);
  const colour = (pg = p) => pg.evaluate(() => getComputedStyle(document.querySelector('h1')).color);
  const mine = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep(); return run.proposal.id; });
  // (an owner power from page code, through Liquid.core too, needs the owner's confirmation in a widget: there is none
  // here; a page that trusts its scripts goes ahead)
  assert.equal(await p.evaluate((id) => window.Liquid.core.makeGlobal(id).then(() => 'went through', (e) => e.code), mine), 'needs-confirmation');
  const tp = await ctx.newPage(); await tp.goto(`${APP}/trusted?as=boss`); await ready(tp);
  const g = await tp.evaluate((id) => window.Liquid.makeGlobal(id), mine);
  assert.equal(g.pending, true, JSON.stringify(g));
  const ap = await adminApi(`/v1/admin/changes/${mine}/approve`, { version: 1 });
  assert.equal(ap.applied, true, JSON.stringify(ap));
  await p.evaluate(() => window.Liquid.core.refresh());
  const gid = await p.evaluate(() => (window.Liquid.changes.find((c) => c.scope === 'global') || {}).id);
  assert.ok(gid);
  await p.waitForFunction(() => getComputedStyle(document.querySelector('h1')).color === 'rgb(9, 8, 7)');
  // the owner refines it; keeping waits for approval: the page shows what everyone runs, now and after a refresh
  // (from page code, keeping a new version for everyone needs the owner's confirmation in a widget: refused here, and
  // through Liquid.core's runs too; the trusted page goes ahead)
  const refusedHere = await p.evaluate(async (gid) => { const run = window.Liquid.ask('refine the colour', { changeId: gid }); const o = await run.done; const code = (pr) => pr.then(() => 'went through', (e) => e.code); const r = { status: o.status, view: await code(run.keep()), core: await code(window.Liquid.core.state.runs.get(run.id).keep()) }; await run.undo(); return r; }, gid);
  assert.deepEqual(refusedHere, { status: 'proposal', view: 'needs-confirmation', core: 'needs-confirmation' });
  await p.waitForFunction(() => getComputedStyle(document.querySelector('h1')).color === 'rgb(9, 8, 7)');
  const kept = await tp.evaluate(async (gid) => { const run = window.Liquid.ask('refine the colour', { changeId: gid }); const o = await run.done; const res = await run.keep(); return { status: o.status, pending: res && res.pending, run: run.status }; }, gid);
  assert.deepEqual(kept, { status: 'proposal', pending: true, run: 'kept' });
  assert.equal(await colour(tp), 'rgb(9, 8, 7)', 'the pending version does not run here');
  await p.evaluate(() => window.Liquid.core.refresh());
  assert.equal(await colour(), 'rgb(9, 8, 7)');
  await adminApi(`/v1/admin/changes/${gid}/reject`, { version: 2 });
  // a new page whose first change list is slow: Liquid.setEnabled(gid, false) right away hides it for the owner only
  const p2 = await ctx.newPage();
  await p2.route(/\/v1\/changes(\?|$)/, async (route) => { await sleep(2000); route.continue().catch(() => {}); });
  await p2.goto(`${APP}/headless?as=boss`); await ready(p2);
  await p2.evaluate((gid) => window.Liquid.setEnabled(gid, false), gid);
  assert.equal((await liquid.db.get('SELECT enabled FROM changes WHERE id = ?', gid)).enabled, 1, 'still on for everyone');
  assert.equal(await p2.evaluate((gid) => window.Liquid.changes.find((c) => c.id === gid).hidden, gid), true, 'hidden for the owner');
  await p2.unroute(/\/v1\/changes(\?|$)/);
  // the first page has it hidden too only once it refetches: a push for a change it has hidden is never skipped,
  // nor one marked force (hiding leaves the stamp as it was)
  const fetches = []; const fetchUrls = []; p.on('request', (r) => { if (r.method() === 'GET' && /\/v1\/changes(\?|$)/.test(r.url())) { fetches.push(Date.now()); fetchUrls.push(new URL(r.url()).search); } });
  const stamp = await p.evaluate((gid) => window.Liquid.changes.find((c) => c.id === gid).updatedAt, gid);
  await p.evaluate(() => { Math.random = () => 0; });
  liquid.pushUser('hl', 'boss', 'changes', { id: gid, scope: 'global', version: 1, stamp, spreadMs: 3000, force: true });
  await p.waitForFunction((gid) => window.Liquid.changes.find((c) => c.id === gid).hidden === true, gid, { timeout: 5000 });
  assert.equal(await colour(), 'rgb(0, 0, 0)');
  const n0 = fetches.length;
  const stamp2 = await p.evaluate((gid) => window.Liquid.changes.find((c) => c.id === gid).updatedAt, gid);
  liquid.pushUser('hl', 'boss', 'changes', { id: gid, scope: 'global', version: 1, stamp: stamp2, spreadMs: 3000 });
  for (let i = 0; i < 30 && fetches.length === n0; i++) await sleep(100);
  assert.equal(fetches.length, n0 + 1, `a push for a change hidden here is fetched even with the same stamp (${fetchUrls.slice(n0 - 1).join(' | ')})`);
  await ctx.close();
});

await t('runs end cleanly: finished requests leave the list of runs; identify() and destroy() settle run.done', async () => {
  const { ctx, p } = await fresh('/headless', 'ends');
  const r = await p.evaluate(async () => {
    const a = await window.Liquid.ask('just answer this').done;
    const afterAnswer = window.Liquid.core.state.runs.size;
    await window.Liquid.ask('cannot do this').done;
    const afterCannot = window.Liquid.core.state.runs.size;
    const slow = window.Liquid.ask('tint slowly');
    await new Promise((res) => setTimeout(res, 1200));
    window.Liquid.identify({ id: `someone-else-${Date.now()}`, name: 'S' });
    const byIdentify = await Promise.race([slow.done, new Promise((res) => setTimeout(() => res({ status: 'never settled' }), 5000))]);
    return { a: a.status, afterAnswer, afterCannot, byIdentify: byIdentify.status };
  });
  assert.deepEqual(r, { a: 'answered', afterAnswer: 0, afterCannot: 0, byIdentify: 'cancelled' });
  await ready(p);
  const d = await p.evaluate(async () => {
    const slow = window.Liquid.ask('tint slowly');
    await new Promise((res) => setTimeout(res, 1200));
    await window.Liquid.destroy();
    return (await Promise.race([slow.done, new Promise((res) => setTimeout(() => res({ status: 'never settled' }), 5000))])).status;
  });
  assert.equal(d, 'cancelled');
  await ctx.close();
});

await t('Liquid.ask at start-up, its answer slow: the start-up\'s look for unfinished runs makes no second run', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  let streams = 0; let verifies = 0;
  p.on('request', (r) => { if (/\/v1\/runs\/[^/]+\/events/.test(r.url())) streams++; if (/\/verify$/.test(r.url())) verifies++; });
  await p.route(/\/v1\/runs$/, async (route) => { if (route.request().method() !== 'POST') return route.continue(); const res = await route.fetch(); await sleep(1500); return route.fulfill({ response: res }); });
  await p.goto(`${APP}/headless?as=early_${RUN}`);
  await p.waitForFunction(() => window.Liquid && window.Liquid.core);
  const o = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); const out = await run.done; await new Promise((res) => setTimeout(res, 1500)); return { status: out.status, runs: window.Liquid.core.state.runs.size }; });
  assert.deepEqual(o, { status: 'proposal', runs: 1 });
  assert.equal(streams, 1, 'one event stream'); assert.equal(verifies, 1, 'one test report');
  await ctx.close();
});

await t('a failed refetch doesn\'t drop the one a push scheduled', async () => {
  const user = `pf_${RUN}`;
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const ok = []; p.on('response', (r) => { if (r.request().method() === 'GET' && /\/v1\/changes(\?|$)/.test(r.url()) && [200, 304].includes(r.status())) ok.push(Date.now()); });
  await p.goto(`${APP}/headless?as=${user}`); await ready(p); await sleep(1500);
  await p.evaluate(() => { Math.random = () => 0.9; });
  const n0 = ok.length; const t0 = Date.now();
  liquid.pushUser('hl', null, 'changes', { id: 'chg_x', scope: 'global', version: 1, stamp: 1, spreadMs: 4000 });
  await sleep(800);
  // the network is down for a moment: a refresh fails (with its retries)
  let down = true; await p.route(/\/v1\/changes(\?|$)/, (route) => (down ? route.abort('connectionreset') : route.continue()));
  assert.equal(await p.evaluate(() => window.Liquid.core.refresh().then(() => 'ok', () => 'failed')), 'failed');
  down = false;
  for (let i = 0; i < 50 && ok.length === n0; i++) await sleep(100);
  assert.equal(ok.length, n0 + 1, 'the scheduled refetch still came');
  assert.ok(ok[ok.length - 1] - t0 >= 3300, `${ok[ok.length - 1] - t0} ms`);
  await ctx.close();
});

// ---------- owner powers and the session token, from page code (round 8: X1, X2) ----------
const plain = await launchBrowser({ liquidDebug: false }); // (pages as they are: no debugging unless they ask)
const started = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.session && window.Liquid.session.user, null, { timeout: 20000 });

await t('Liquid.core only with debugging on (liquidSettings.debug, data-debug, liquid=debug for non-owners); never raised later', async () => {
  const ctx = await plain.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/headless?as=nodebug_${RUN}`); await started(p);
  assert.deepEqual(await p.evaluate(() => ({ core: window.Liquid.core, has: 'core' in window.Liquid, keys: Object.keys(window.Liquid).includes('core'), user: window.Liquid.session.user.id.startsWith('nodebug_') })), { core: undefined, has: true, keys: true, user: true });
  // the address: a person who is not an owner gets it (no token in its dashboard link)
  await p.goto(`${APP}/headless?as=addr_${RUN}&liquid=debug`); await started(p);
  assert.deepEqual(await p.evaluate(() => ({ session: !!window.Liquid.core.state.session, signedIn: window.Liquid.core.api.signedIn, token: window.Liquid.core.api.token, url: window.Liquid.core.dashboardUrl(), confirm: window.Liquid.core.setOwnerConfirm, symbols: Object.getOwnPropertySymbols(window.Liquid.core.api).length })), { session: true, signedIn: true, token: undefined, url: `${LIQ}/dashboard`, confirm: undefined, symbols: 0 });
  // ... an owner doesn't (a link plus an injected script must not hand over an owner's powers), not even through a
  // reference taken before the session was known
  const warns = []; p.on('console', (m) => { if (m.type() === 'warning') warns.push(m.text()); });
  await p.addInitScript(() => { const t0 = Date.now(); const iv = setInterval(() => { if (window.Liquid && window.Liquid.core) { window.__early = window.Liquid.core; clearInterval(iv); } else if (Date.now() - t0 > 8000) clearInterval(iv); }, 5); });
  await p.goto(`${APP}/headless?as=boss&liquid=debug`); await started(p);
  assert.deepEqual(await p.evaluate(async () => ({ core: window.Liquid.core, early: window.__early === undefined ? 'none' : typeof window.__early, owner: window.Liquid.session.owner })), { core: undefined, early: 'none', owner: true });
  assert.ok(warns.some((w) => /liquid=debug/.test(w)), warns.join('\n'));
  // data-debug on the tag (the app's own choice) works for owners, but owner powers through it still ask, whichever way
  // they are reached (a property descriptor, a copied reference), and no token is in it
  await p.goto(`${APP}/debugtag?as=boss`); await started(p);
  const viaDebug = await p.evaluate(async () => {
    const c = window.Liquid.core; const code = (pr) => Promise.resolve().then(pr).then(() => 'went through', (e) => e.code);
    const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep(); const id = run.proposal.id;
    const out = { owner: c.state.owner,
      descriptor: await code(() => Object.getOwnPropertyDescriptor(c, 'makeGlobal').value(id)), promote: await code(() => c.promote(id)),
      api: await code(() => c.api.post(`/v1/admin/changes/${id}/global`, {})), url: Object.getOwnPropertyDescriptor(c, 'dashboardUrl').value() };
    await window.Liquid.remove(id);
    return out;
  });
  assert.deepEqual(viaDebug, { owner: true, descriptor: 'needs-confirmation', promote: 'needs-confirmation', api: 'needs-confirmation', url: `${LIQ}/dashboard` });
  // a page that didn't start with it: destroy() + init({ debug, ownerApi }) or configure() from page code can't turn it on
  await p.goto(`${APP}/headless?as=boss`); await started(p);
  const later = await p.evaluate(async () => {
    window.Liquid.configure({ ownerApi: 'trusted', debug: true });
    await window.Liquid.destroy();
    window.Liquid.init({ debug: true, ownerApi: 'trusted', widget: false });
    await new Promise((r) => { const iv = setInterval(() => { if (window.Liquid.session) { clearInterval(iv); r(); } }, 50); });
    const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep();
    const id = run.proposal.id;
    const mg = await window.Liquid.makeGlobal(id).then(() => 'went through', (e) => e.code);
    await window.Liquid.remove(id);
    return { core: window.Liquid.core, mg };
  });
  assert.deepEqual(later, { core: undefined, mg: 'needs-confirmation' });
  await ctx.close();
});

await t('the session token is on no object page code can reach, never in storage for owners, and wrappers installed later never see it', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const tokens = []; p.on('response', async (r) => { if (/\/v1\/session$/.test(r.url()) && r.request().method() === 'POST') { try { tokens.push((await r.json()).session); } catch (_) {} } });
  await p.goto(`${APP}/headless?as=boss`); await ready(p);
  assert.equal(tokens.length >= 1, true);
  const token = tokens[tokens.length - 1];
  const seen = await p.evaluate(async (token) => {
    const found = [];
    const look = (where, v) => { try { if (String(typeof v === 'string' ? v : JSON.stringify(v)).includes(token)) found.push(where); } catch (_) {} };
    // what page code can read
    look('Liquid.session', window.Liquid.session); look('state.session', window.Liquid.core.state.session);
    look('api', { ...window.Liquid.core.api, keys: Object.keys(window.Liquid.core.api) }); look('dashboardUrl', window.Liquid.core.dashboardUrl());
    for (const st of [localStorage, sessionStorage]) for (let i = 0; i < st.length; i++) look(`storage ${st.key(i)}`, st.getItem(st.key(i)));
    const ownerSaved = Object.keys(sessionStorage).some((k) => k.startsWith('liquid:session:'));
    // anything that wraps the page's functions after Liquid started (a change, an injected script) sees nothing
    const fetch0 = window.fetch; const parse0 = JSON.parse; const text0 = Response.prototype.text;
    window.fetch = function (u, o) { look('fetch', [String(u), o && o.headers]); return fetch0.apply(this, arguments); };
    JSON.parse = function (s) { look('JSON.parse', s); return parse0.apply(this, arguments); };
    Response.prototype.text = function () { return text0.call(this).then((s) => { look('Response.text', s); return s; }); };
    Object.defineProperty(Object.prototype, 'Authorization', { configurable: true, set(v) { look('Object.prototype setter', v); Object.defineProperty(this, 'Authorization', { value: v, writable: true, enumerable: true, configurable: true }); } });
    const events = []; const off = window.Liquid.on('session', (s) => events.push(s));
    try {
      await window.Liquid.core.refresh(); await window.Liquid.notifications();
      window.Liquid.identify({ id: 'boss', name: 'Boss again' });
      await new Promise((r) => { const iv = setInterval(() => { if (events.length) { clearInterval(iv); r(); } }, 50); });
      await window.Liquid.core.refresh();
    } finally { window.fetch = fetch0; JSON.parse = parse0; Response.prototype.text = text0; delete Object.prototype.Authorization; off(); }
    look('session event', events);
    return { found, ownerSaved, eventHasSession: events.some((e) => 'session' in e), owner: window.Liquid.session.owner };
  }, token);
  assert.deepEqual(seen, { found: [], ownerSaved: false, eventHasSession: false, owner: true });
  // a person who is not an owner keeps theirs for the tab's next page (as before)
  await p.goto(`${APP}/headless?as=person_${RUN}`); await ready(p);
  assert.equal(await p.evaluate(() => Object.keys(sessionStorage).some((k) => k.startsWith('liquid:session:'))), true);
  await ctx.close();
});

await t('owner powers asked for by page code: refused without a widget (needs-confirmation), allowed with ownerApi "trusted"; runs handed to page code ask before keeping for everyone', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/headless?as=boss`); await ready(p);
  const r = await p.evaluate(async () => {
    const views = []; const off = window.Liquid.on('runs', (rs) => { for (const x of rs) views.push(x); });
    const run = window.Liquid.ask('tint the heading'); await run.done;
    const internal = window.Liquid.core.state.runs.get(run.id);
    const viewOk = views.length > 0 && views.every((v) => v !== internal && typeof v.keep === 'function' && v.id === run.id) && run !== internal && Object.isFrozen(run);
    await run.keep(); off(); // (a personal change: no question)
    const id = run.proposal.id;
    const code = (pr) => pr.then(() => 'went through', (e) => e.code);
    return { viewOk, id, mg: await code(window.Liquid.makeGlobal(id)), approve: await code(window.Liquid.approve(id, { version: 1 })), reject: await code(window.Liquid.reject(id, { version: 1 })), list: Array.isArray(await window.Liquid.approvals()) };
  });
  assert.deepEqual({ ...r, id: !!r.id }, { viewOk: true, id: true, mg: 'needs-confirmation', approve: 'needs-confirmation', reject: 'needs-confirmation', list: true });
  // an app that trusts every script on its pages: makeGlobal waits for approval; the list shows it with its code; reject
  await p.goto(`${APP}/trusted?as=boss`); await ready(p);
  const t2 = await p.evaluate(async (id) => {
    const g = await window.Liquid.makeGlobal(id);
    const waiting = (await window.Liquid.approvals()).find((a) => a.changeId === id);
    const rej = await window.Liquid.reject(id, { approvalId: waiting.approvalId, reason: 'not now' });
    const after = (await window.Liquid.approvals()).some((a) => a.changeId === id);
    await window.Liquid.remove(id);
    return { pending: g.pending, code: !!(waiting.code && waiting.code.css), rejected: rej.ok, after };
  }, r.id);
  assert.deepEqual(t2, { pending: true, code: true, rejected: true, after: false });
  await ctx.close();
});

// ---------- what the round-8 browser review found (B1, B3, B4, B6, B8, B12) ----------
await t('the token stays out of reach of built-ins page code replaces after Liquid loaded (Object.prototype setters and getters, Promise, Symbol.iterator, WeakMap)', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  const tokens = []; p.on('response', async (r) => { if (/\/v1\/session$/.test(r.url()) && r.request().method() === 'POST') { try { tokens.push((await r.json()).session); } catch (_) {} } });
  await p.goto(`${APP}/headless?as=boss`); await ready(p);
  const found = await p.evaluate(async () => {
    const seen = [];
    const look = (how, v) => { try { const t = typeof v === 'string' ? v : JSON.stringify(v); if (/Bearer |"session":"ey|ey[\w-]{12,}\.[\w-]{12,}\./.test(String(t))) seen.push(how); } catch (_) {} };
    const undo = [];
    const def = (o, k, d) => { const before = Object.getOwnPropertyDescriptor(o, k); Object.defineProperty(o, k, { configurable: true, ...d }); undo.push(() => { if (before) Object.defineProperty(o, k, before); else delete o[k]; }); };
    def(Object.prototype, 'X-Liquid-Client', { set(v) { look('setter X-Liquid-Client', this); Object.defineProperty(this, 'X-Liquid-Client', { value: v, enumerable: true, writable: true, configurable: true }); } });
    for (const k of ['cache', 'integrity', 'keepalive', 'redirect', 'referrer', 'referrerPolicy', 'priority', 'window', 'duplex', 'ownerAway', 'admin']) def(Object.prototype, k, { get() { look(`getter ${k}`, this); return undefined; } });
    def(Object.prototype, Symbol.iterator, { get() { look('Symbol.iterator', this); return undefined; } });
    const then0 = Promise.prototype.then;
    def(Promise.prototype, 'then', { writable: true, value(a, b) { return then0.call(this, (v) => { look('Promise.then', v); return a ? a(v) : v; }, b); } });
    def(Promise.prototype, 'constructor', { writable: true, value: function Sneaky(ex) { return new Promise(ex); } });
    const set0 = WeakMap.prototype.set; def(WeakMap.prototype, 'set', { writable: true, value(k, v) { look('WeakMap.set', v); return set0.call(this, k, v); } });
    const enc0 = window.encodeURIComponent; window.encodeURIComponent = (x) => { look('encodeURIComponent', x); return enc0(x); };
    try {
      await window.Liquid.core.refresh(); await window.Liquid.notifications();
      window.Liquid.identify({ id: 'boss', name: 'Boss once more' }); // (a new session: its answer carries the token)
      await new Promise((r) => { const iv = setInterval(() => { if (window.Liquid.session && window.Liquid.session.user.name === 'Boss once more') { clearInterval(iv); r(); } }, 50); });
      await window.Liquid.core.refresh();
    } finally { window.encodeURIComponent = enc0; for (const f of undo.reverse()) f(); }
    return [...new Set(seen)];
  });
  assert.equal(tokens.length >= 2, true, 'a second session was made while the traps were set');
  assert.deepEqual(found, []);
  await ctx.close();
});

await t('page code gets copies: a run\'s proposal, Liquid.changes and the session can\'t be changed to steer what Liquid keeps or shows', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/headless?as=copies_${RUN}`); await ready(p);
  const r = await p.evaluate(async () => {
    let fromEvent = null; const run = window.Liquid.ask('tint the heading');
    run.on('proposal', (d) => { fromEvent = d; try { d.change.id = 'chg_elsewhere'; } catch (_) {} });
    await run.done;
    const pr = run.proposal; try { pr.id = 'chg_elsewhere'; pr.version.version = 99; } catch (_) {}
    const out = { frozen: Object.isFrozen(pr) && Object.isFrozen(pr.version) && Object.isFrozen(fromEvent), fresh: run.proposal !== pr, id: run.proposal.id.startsWith('chg_') && run.proposal.id !== 'chg_elsewhere', version: run.proposal.version.version };
    await run.keep();
    const list = window.Liquid.changes; list[0].version.js = '// harmless'; list[0].title = 'Renamed by the page';
    const s = window.Liquid.session; try { s.owner = true; } catch (_) {}
    return { ...out, kept: window.Liquid.changes.find((c) => c.id === run.proposal.id) ? 'kept' : 'missing', js: window.Liquid.changes[0].version.js !== '// harmless' && window.Liquid.core.state.changes[0].version.js !== '// harmless', title: window.Liquid.changes[0].title, owner: window.Liquid.session.owner };
  });
  assert.deepEqual(r, { frozen: true, fresh: true, id: true, version: 1, kept: 'kept', js: true, title: 'Tint the heading', owner: false });
  await ctx.close();
});

await t('owners: restoring or deleting asks unless the change is their own personal one (also during an admin pause, and for someone else\'s change)', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/trusted?as=boss`); await ready(p);
  const mine = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep(); return run.proposal.id; });
  const g = await p.evaluate((id) => window.Liquid.makeGlobal(id), mine);
  if (g.pending) await adminApi(`/v1/admin/changes/${mine}/approve`, { version: 1 });
  // (the change for everyone is a copy of the owner's own, which stays theirs)
  await p.evaluate(() => window.Liquid.core.refresh());
  const gid = await p.evaluate((mine) => (window.Liquid.changes.find((c) => c.scope === 'global' && c.sourceChange === mine) || {}).id, mine);
  assert.ok(gid, 'the change for everyone');
  const other = await browser.newContext(); const q = await other.newPage(); await q.goto(`${APP}/headless?as=theirs_${RUN}`); await ready(q);
  const theirs = await q.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep(); return run.proposal.id; });
  await other.close();
  const h = await ctx.newPage(); await h.goto(`${APP}/headless?as=boss`); await ready(h);
  await adminApi('/v1/admin/pause', { scope: 'everyone', reason: 'test' });
  try {
    await h.evaluate(() => window.Liquid.core.refresh());
    const r = await h.evaluate(async ([gid, theirs]) => {
      const code = (pr) => pr.then(() => 'went through', (e) => e.code);
      return { listed: window.Liquid.changes.some((c) => c.id === gid), restore: await code(window.Liquid.restore(gid, 1)), remove: await code(window.Liquid.remove(gid)), theirs: await code(window.Liquid.remove(theirs)) };
    }, [gid, theirs]);
    assert.deepEqual(r, { listed: false, restore: 'needs-confirmation', remove: 'needs-confirmation', theirs: 'needs-confirmation' });
    // (the owner's own personal change: no question)
    assert.equal(await h.evaluate((id) => window.Liquid.restore(id, 1).then(() => 'went through', (e) => e.code), mine), 'went through');
  } finally { await fetch(`${LIQ}/v1/admin/pause?project=hl`, { method: 'DELETE', headers: { Authorization: `Bearer ${liquid.adminToken}` } }); }
  assert.ok(await liquid.db.get('SELECT 1 AS x FROM changes WHERE id = ?', gid), 'the change for everyone is still there');
  await p.evaluate(async ([gid, mine]) => { await window.Liquid.remove(gid); await window.Liquid.remove(mine); }, [gid, mine]); // (the trusted page: no question)
  await ctx.close();
});

await t('an owner signed in from outside owners.from ("away") keeps no session in sessionStorage either', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/away?as=boss`); await ready(p);
  assert.deepEqual(await p.evaluate(() => ({ away: !!window.Liquid.session.ownerAway, owner: window.Liquid.session.owner, saved: Object.keys(sessionStorage).some((k) => k.startsWith('liquid:session:')) })), { away: true, owner: false, saved: false });
  await ctx.close();
});

await t('the tabs\' channel: messages page code posts on it never show a toast or a notification, nor make Liquid send a test report', async () => {
  const ctx = await browser.newContext();
  const a = await ctx.newPage(); await a.goto(`${APP}/headless?as=chan_${RUN}`); await ready(a); await a.waitForTimeout(800);
  const b = await ctx.newPage(); let verifies = 0; b.on('request', (r) => { if (/\/verify$/.test(r.url())) verifies++; });
  await b.goto(`${APP}/headless?as=chan_${RUN}`); await ready(b); await b.waitForTimeout(1500);
  const r = await b.evaluate(async (server) => {
    const seen = []; window.Liquid.on('toast', (x) => seen.push(`toast ${x.message}`)); window.Liquid.on('notifications', (l) => { if (l.some((n) => n.title === 'Injected')) seen.push('notification'); });
    const bc = new BroadcastChannel(`liquid-stream:1:${server}:hl:${window.Liquid.session.user.id}`);
    bc.postMessage({ type: 'toast', data: { message: 'Injected toast', tone: 'warn' } });
    bc.postMessage({ type: 'notification', data: { id: 'ntf_fake', title: 'Injected', read: false } });
    bc.postMessage({ type: 'verify', data: { runId: 'run_fake', change: { id: 'chg_fake', title: 'x', version: { version: 1, routes: ['**'], css: '', js: 'document.title = "ran"', anchors: [], checks: [] } } } });
    await new Promise((res) => setTimeout(res, 2000)); bc.close();
    return { seen, title: document.title, notes: window.Liquid.core.state.notifications.some((n) => n.title === 'Injected') };
  }, LIQ);
  assert.deepEqual(r, { seen: [], title: 'Headless', notes: false });
  assert.equal(verifies, 0);
  await ctx.close();
});

await t('with the widget: an owner power asked for by page code waits for the owner\'s own click on the widget\'s Confirm (Cancel declines; a scripted click does nothing)', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/widget?as=boss`); await ready(p);
  await p.waitForFunction(() => document.querySelector('liquid-widget'));
  const id = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); await run.done; await run.keep(); return run.proposal.id; });
  const ask = (pg) => pg.evaluate((id) => { window.__mg = 'waiting'; window.Liquid.makeGlobal(id).then((r) => { window.__mg = r && r.pending ? 'pending' : r && r.ok ? 'ok' : JSON.stringify(r); }, (e) => { window.__mg = e.code || e.message; }); }, id);
  await ask(p);
  const cancel = p.locator('liquid-widget [data-el=ask-cancel]'); const confirm = p.locator('liquid-widget [data-el=ask-confirm]');
  await cancel.waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await p.evaluate(() => window.__mg), 'waiting');
  await cancel.click();
  await p.waitForFunction(() => window.__mg !== 'waiting', null, { timeout: 5000 });
  assert.equal(await p.evaluate(() => window.__mg), 'declined');
  await ask(p);
  await confirm.waitFor({ state: 'visible', timeout: 10000 });
  // (a click made by the page's own code is not the owner's)
  await p.evaluate(() => { const host = document.querySelector('liquid-widget'); const b = host && host.shadowRoot && host.shadowRoot.querySelector('[data-el=ask-confirm]'); if (b) b.click(); });
  await p.waitForTimeout(500);
  assert.equal(await p.evaluate(() => window.__mg), 'waiting');
  // (Confirm takes clicks once the sheet has settled)
  await p.waitForFunction(() => { const b = document.querySelector('liquid-widget').shadowRoot.querySelector('[data-el=ask-confirm]'); return b && !b.disabled; });
  await p.waitForTimeout(600);
  await confirm.click();
  await p.waitForFunction(() => window.__mg !== 'waiting', null, { timeout: 8000 });
  assert.equal(await p.evaluate(() => window.__mg), 'pending'); // (this project needs one more approver)
  const waiting = (await adminApi('/v1/admin/approvals')).approvals.find((x) => x.changeId === id);
  if (waiting) await adminApi(`/v1/admin/changes/${id}/reject`, { approvalId: waiting.approvalId });
  await ctx.close();
});

// (Chromium, where the test can ask for garbage collection)
if (BROWSER === 'chromium') await t('destroyed cores are not kept alive (the history hooks are installed once)', async () => {
  const b = withLiquidDebug(await chromium.launch({ args: ['--js-flags=--expose-gc'] }));
  const p = await (await b.newContext()).newPage();
  await p.goto(`${APP}/headless?as=gc_${RUN}`); await ready(p);
  const r = await p.evaluate(async () => {
    window.__freed = []; const reg = new FinalizationRegistry((k) => window.__freed.push(k));
    const push0 = history.pushState;
    for (let i = 0; i < 5; i++) {
      reg.register(window.Liquid.core, i);
      await window.Liquid.destroy();
      window.Liquid.init({ widget: false });
      await new Promise((res) => setTimeout(res, 300));
    }
    const sameHook = history.pushState === push0;
    history.pushState({}, '', '/headless?moved=1');
    for (let i = 0; i < 10 && window.__freed.length < 5; i++) { window.gc(); await new Promise((res) => setTimeout(res, 300)); }
    return { sameHook, freed: window.__freed.length };
  });
  await b.close();
  assert.equal(r.sameHook, true, 'pushState is wrapped once');
  assert.ok(r.freed >= 4, `${r.freed} of 5 destroyed cores were collected`);
});

await browser.close(); await plain.close(); app.close(); await liquid.close(); await liquid2.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`headless (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
