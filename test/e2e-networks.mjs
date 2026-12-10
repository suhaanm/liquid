// Liquid's browser core on unreliable networks, in a real browser: answers lost on the way (a request, a test result,
// an Undo, a store write made offline), pages that aren't Liquid's (captive portals, error pages), short drops that
// must not switch to polling, proxies that hold streams back (polling, remembered per page), a server asking browsers to
// reconnect within a window, one run stream per person (not per tab), an admin's emergency pause, guest ids where only
// cookies work, the "could not reach" hint, and the layout in the page context. BROWSER=firefox|webkit runs it there.
// NETWORKS_PORT=<n> uses ports n (Liquid) and n+1 (app) instead of free ones; ONLY=<words> runs some groups.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { chromium } from 'playwright';
import { launchBrowser, BROWSER, withLiquidDebug, sessionToken } from './helpers.mjs';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
const BASE = Number(process.env.NETWORKS_PORT || 0);
let n = 0;
const t = async (name, fn) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const request = (prompt) => ((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '').toLowerCase();
const mock = async ({ prompt, call }) => {
  const r = request(prompt);
  if (r.includes('slowly')) await sleep(4000);
  if (r.includes('store note')) {
    const out = await call('submit_change', { title: `Store note ${r.includes('two') ? 2 : 1}`, summary: 's', routes: ['**'], js: "const n = await ctx.store.get('n', 0); ctx.watch('h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-note', text: 'n=' + n })));", anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: '.lq-note' }] });
    return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
  }
  const out = await call('submit_change', { title: 'Tint the heading', summary: 'Tints the heading.', routes: ['**'], css: 'h1 { color: rgb(9, 8, 7); }', js: "ctx.watch('h1', (el) => ctx.inject(el, 'after', ctx.create('div', { class: 'lq-mark', text: 'marked' })));", anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: '.lq-mark' }] });
  return /PASSED/.test(out) ? 'ok' : `failed ${out}`;
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-networks-'));
const cfg = resolveConfig({ project: 'nw', origins: ['http://127.0.0.1:*', 'http://localhost:*'], identity: { mode: 'open', owners: ['boss'] }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
const liquid = await createLiquidServer(cfg, { log: quiet });
const LIQ = await liquid.listen(BASE || 0, '127.0.0.1');
const page = (title, attrs, head = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}<script src="${LIQ}/liquid.js" data-project="nw" ${attrs}></script></head><body><h1>${title}</h1></body></html>`;
const app = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const as = u.searchParams.get('as') || 'nw-user';
  const noStorage = '<script>Object.defineProperty(window, "localStorage", { get() { throw new DOMException("storage is off", "SecurityError"); } });</script>';
  const html = u.pathname === '/app-trusted' ? page('App', `data-user-id="${as}" data-user-name="N" data-widget="false" data-owner-api="trusted"`)
    : u.pathname === '/app' ? page('App', `data-user-id="${as}" data-user-name="N" data-widget="false"`).replace('</h1>', `</h1><a id="next" href="/app2?as=${as}">next</a>`)
    : u.pathname === '/app2' ? page('App two', `data-user-id="${as}" data-user-name="N" data-widget="false"`)
      : u.pathname === '/guest' ? page('Guest', 'data-widget="false"', noStorage)
        : u.pathname === '/signed-nostorage' ? page('Signed', `data-user-id="${as}" data-user-name="N" data-widget="false"`, noStorage)
          : null;
  if (!html) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html);
});
const APP = await new Promise((r) => app.listen(BASE ? BASE + 1 : 0, '127.0.0.1', () => r(`http://127.0.0.1:${app.address().port}`)));
const browser = await launchBrowser();
const ready = (p) => p.waitForFunction(() => window.Liquid && window.Liquid.core && window.Liquid.core.state.session, null, { timeout: 20000 });
const RUN = Date.now().toString(36);
const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
const fresh = async (user, opts = {}) => { const ctx = await browser.newContext(opts); const p = await ctx.newPage(); await p.goto(`${APP}/app?as=${user}_${RUN}`); await ready(p); return { ctx, p }; };
const keepOne = (p, prompt = 'tint the heading') => p.evaluate(async (prompt) => { const run = window.Liquid.ask(prompt); const o = await run.done; await run.keep(); return { id: run.proposal.id, status: o.status }; }, prompt);
const fakeVisibility = () => {
  let vis = 'visible';
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => vis });
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => vis === 'hidden' });
  window.__setVis = (v) => { vis = v; document.dispatchEvent(new Event('visibilitychange')); };
};

await t('answers that are not Liquid\'s: an HTML page that "succeeds" never empties the changes; error pages are one line', async () => {
  const { ctx, p } = await fresh('html');
  await keepOne(p);
  const cacheBefore = await p.evaluate(() => Object.keys(localStorage).filter((k) => k.endsWith(':changes')).map((k) => localStorage.getItem(k)).join());
  await p.route(/\/v1\/changes(\?|$)/, (r) => r.fulfill({ status: 200, contentType: 'text/html', headers: { 'Access-Control-Allow-Origin': '*' }, body: '<!doctype html><html><body><h1>Sign in to the Wi-Fi</h1></body></html>' }));
  const r = await p.evaluate(() => window.Liquid.core.refresh().then(() => 'ok', (e) => e.code || e.message));
  assert.equal(r, 'bad-response');
  assert.equal(await p.evaluate(() => window.Liquid.changes.length), 1, 'the change is still there');
  assert.equal(await p.evaluate(() => document.querySelectorAll('.lq-mark').length), 1);
  assert.equal(await p.evaluate(() => Object.keys(localStorage).filter((k) => k.endsWith(':changes')).map((k) => localStorage.getItem(k)).join()), cacheBefore, 'the cache is untouched');
  await p.unroute(/\/v1\/changes(\?|$)/);
  await p.route(/\/v1\/runs$/, (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 502, contentType: 'text/html', headers: { 'Access-Control-Allow-Origin': '*' }, body: `<html><head><title>502 Bad Gateway</title></head><body>${'<p>nginx</p>'.repeat(200)}</body></html>` }) : r.continue()));
  const o = await p.evaluate(() => window.Liquid.ask('tint the heading').done);
  assert.equal(o.status, 'error');
  assert.equal(o.message, 'The server answered with an error page (HTTP 502). Try again in a moment.');
  await ctx.close();
});

await t('a request whose sending fails is sent again with the same request id; a run already going is followed, not refused', async () => {
  const { ctx, p } = await fresh('rid');
  const bodies = []; let lost = 0;
  await p.route(/\/v1\/runs$/, async (r) => {
    if (r.request().method() !== 'POST') return r.continue();
    bodies.push(JSON.parse(r.request().postData() || '{}').requestId);
    if (lost++ === 0) return r.abort('connectionreset'); // lost on the way
    return r.continue();
  });
  const o = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); const out = await run.done; await run.undo(); return { status: out.status, requestId: run.requestId }; });
  assert.equal(o.status, 'proposal');
  assert.equal(bodies.length, 2); assert.equal(bodies[0], bodies[1], 'the retry carried the same request id');
  assert.match(bodies[0], /^[A-Za-z0-9_-]{16,64}$/); assert.equal(o.requestId, bodies[0]);
  await p.unroute(/\/v1\/runs$/);
  // another tab of the same person while a request is going: the server says "run-active" with its id
  const runA = await p.evaluate(() => { window.__a = window.Liquid.ask('tint slowly'); return new Promise((res) => window.__a.on('started', (d) => res(d.id))); });
  const q = await ctx.newPage(); await q.goto(`${APP}/app?as=rid_${RUN}`); await ready(q);
  await q.route(/\/v1\/runs$/, (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 409, headers: cors, body: JSON.stringify({ error: 'You already have a request in progress.', code: 'run-active', runId: runA }) }) : r.continue()));
  const b = await q.evaluate(async () => { const run = window.Liquid.ask('make it blue'); const seen = []; run.on('*', (d, type) => seen.push(type)); const out = await run.done; return { id: run.id, status: out.status, seen }; });
  assert.equal(b.id, runA, 'the second tab follows the run already going');
  assert.equal(b.status, 'proposal'); assert.ok(b.seen.includes('started'));
  await p.evaluate(() => window.__a.done.then(() => window.__a.undo()));
  await ctx.close();
});

await t('a lost test result is sent again; a lost Undo waits and goes out on the next page', async () => {
  const { ctx, p } = await fresh('lost');
  let dropped = 0;
  await p.route(/\/verify$/, (r) => (dropped++ < 2 ? r.abort('connectionreset') : r.continue()));
  const o = await p.evaluate(() => window.Liquid.ask('tint the heading').done);
  assert.equal(o.status, 'proposal', JSON.stringify(o));
  assert.equal(o.report && o.report.ok, true);
  assert.equal(dropped, 3, 'two lost, the third got through');
  // Undo while the network drops it
  await p.route(/\/discard$/, (r) => r.abort('connectionreset'));
  const runId = await p.evaluate(async () => { const run = Array.from(window.Liquid.core.state.runs.values())[0]; await run.undo(); return run.id; });
  assert.ok(await p.evaluate(() => Object.keys(localStorage).some((k) => k.endsWith(':outbox'))), 'the Undo waits');
  await p.unroute(/\/discard$/);
  await p.reload(); await ready(p);
  await p.waitForFunction(() => !Object.keys(localStorage).some((k) => k.endsWith(':outbox')), null, { timeout: 10000 });
  const run = await liquid.db.get('SELECT status FROM runs WHERE id = ?', runId);
  assert.notEqual(run.status, 'ready', `the run was undone on the server (${run.status})`);
  assert.equal(await p.evaluate(() => window.Liquid.core.state.runs.size), 0, 'the proposal doesn\'t come back');
  await ctx.close();
});

await t('store writes made offline go out on the next page; a write older than the server\'s value is dropped for it', async () => {
  const { ctx, p } = await fresh('store');
  await p.route(/\/v1\/store\//, (r) => (r.request().method() === 'PUT' ? r.abort('internetdisconnected') : r.continue()));
  await p.evaluate(async () => { const s = window.Liquid.core.runtime._store('chg_demo'); await s.ready(); await s.set('starred', ['A', 'B']); });
  await p.unroute(/\/v1\/store\//);
  await p.reload(); await ready(p);
  const token = await sessionToken(p);
  let got = null;
  for (let i = 0; i < 30 && !got; i++) { await sleep(200); const r = await (await fetch(`${LIQ}/v1/store/chg_demo`, { headers: { Authorization: `Bearer ${token}` } })).json(); got = r.entries && r.entries.starred; }
  assert.deepEqual(got, ['A', 'B'], 'flushed when the next page started');
  // a stale replay: an offline write replayed on the next page is answered 409 stale-write; it is dropped, and the page
  // shows what the server has
  await p.route(/\/v1\/store\/chg_demo\/starred/, (r) => r.abort('internetdisconnected'));
  await p.evaluate(async () => { const s = window.Liquid.core.runtime._store('chg_demo'); await s.ready(); await s.set('starred', ['old offline']); });
  await p.unroute(/\/v1\/store\/chg_demo\/starred/);
  let replayed = null;
  await p.route(/\/v1\/store\/chg_demo\/starred/, (r) => { if (r.request().method() !== 'PUT') return r.continue(); replayed = JSON.parse(r.request().postData() || '{}'); return r.fulfill({ status: 409, headers: cors, body: JSON.stringify({ error: 'stale', code: 'stale-write', current: { value: ['A', 'B'], version: 99 } }) }); });
  await p.reload(); await ready(p);
  await p.waitForFunction(() => !Object.entries(localStorage).some(([k, v]) => k.endsWith(':pending') && v !== '[]'), null, { timeout: 10000 });
  assert.ok(replayed && 'baseVersion' in replayed, `the replay says which version it replaces (${JSON.stringify(replayed)})`);
  await p.unroute(/\/v1\/store\/chg_demo\/starred/);
  await p.waitForFunction(() => JSON.stringify(window.Liquid.core.runtime._store('chg_demo').peek('starred')) === '["A","B"]', null, { timeout: 5000 });
  // online writes always go through: set, delete, set again; two at once; from a second tab
  const online = await p.evaluate(async () => {
    const s = window.Liquid.core.runtime._store('chg_seq'); await s.ready();
    const out = [];
    try { await s.set('k', 1); await s.delete('k'); await s.set('k', 2); out.push('sequence ok'); } catch (e) { out.push(`sequence ${e.code || e.message}`); }
    try { await Promise.all([s.set('j', 'a'), s.set('j', 'b')]); out.push('overlap ok'); } catch (e) { out.push(`overlap ${e.code || e.message}`); }
    return out;
  });
  assert.deepEqual(online, ['sequence ok', 'overlap ok']);
  const q = await ctx.newPage(); await q.goto(`${APP}/app?as=store_${RUN}`); await ready(q);
  assert.equal(await q.evaluate(async () => { const s = window.Liquid.core.runtime._store('chg_seq'); await s.ready(); try { await s.set('k', 3); return 'ok'; } catch (e) { return e.code || e.message; } }), 'ok');
  await p.reload(); await ready(p);
  assert.equal(await p.evaluate(async () => { const s = window.Liquid.core.runtime._store('chg_seq'); await s.ready(); try { await s.delete('k'); await s.set('k', 4); return s.get('k'); } catch (e) { return e.code || e.message; } }), 4);
  await ctx.close();
});

await t('a short drop never switches to polling; a stream held back (connected but silent) does, for the page\'s other streams too', async () => {
  const { ctx, p } = await fresh('poll');
  let aborts = 3;
  await p.route(/\/v1\/stream/, (r) => (aborts-- > 0 ? r.abort('internetdisconnected') : r.continue()));
  await p.evaluate(() => { const s = window.Liquid.core; s.__opened = 0; });
  // the live stream drops three times (offline for a moment), then comes back
  liquid.pushUser('nw', `poll_${RUN}`, 'reconnect', { spreadMs: 0 });
  await p.waitForTimeout(6000);
  assert.equal(await p.evaluate(() => window.Liquid.core.api.streamsHeld), 0, 'not polling after a drop');
  await p.unroute(/\/v1\/stream/);
  // a proxy that accepts streams and sends nothing: twice silent (10 s each) and the page polls
  await p.route(/\/v1\/(stream|runs\/[^/]+\/events)/, () => {}); // never answered
  liquid.pushUser('nw', `poll_${RUN}`, 'reconnect', { spreadMs: 0 });
  await p.waitForFunction(() => window.Liquid.core.api.streamsHeld > 0, null, { timeout: 40000 });
  // a run started now polls at once (no 20 s of probing first)
  const polls = []; p.on('request', (r) => { if (/\/v1\/runs\/[^/]+\/poll/.test(r.url())) polls.push(Date.now()); });
  const t0 = Date.now();
  const o = await p.evaluate(() => window.Liquid.ask('tint the heading').done);
  assert.equal(o.status, 'proposal');
  assert.ok(polls.length && polls[0] - t0 < 4000, `first poll after ${polls.length ? polls[0] - t0 : 'never'} ms`);
  await ctx.close();
});

await t('a server going away asks browsers to come back at a random moment within its window', async () => {
  const { ctx, p } = await fresh('rc');
  await p.waitForTimeout(800);
  const streams = []; p.on('request', (r) => { if (/\/v1\/stream/.test(r.url()) && r.method() === 'GET') streams.push(Date.now()); });
  await p.evaluate(() => { Math.random = () => 0.9; });
  const t0 = Date.now();
  liquid.pushUser('nw', `rc_${RUN}`, 'reconnect', { spreadMs: 3000 });
  await p.waitForTimeout(2300);
  assert.equal(streams.length, 0, 'not before its moment');
  for (let i = 0; i < 30 && !streams.length; i++) await p.waitForTimeout(100);
  assert.equal(streams.length, 1);
  assert.ok(streams[0] - t0 >= 2500 && streams[0] - t0 < 4500, `${streams[0] - t0} ms`);
  await ctx.close();
});

await t('one run stream per person: the tab that started it follows it until the proposal is ready; another tab only once it is gone', async () => {
  const ctx = await browser.newContext(); await ctx.addInitScript(fakeVisibility);
  const a = await ctx.newPage(); await a.goto(`${APP}/app?as=tabs_${RUN}`); await ready(a);
  const id = await a.evaluate(() => { window.__r = window.Liquid.ask('tint slowly'); return new Promise((res) => window.__r.on('started', (d) => res(d.id))); });
  const b = await ctx.newPage();
  // (following means its event stream, or polling where this browser holds streams back)
  const bFollows = []; b.on('request', (r) => { if (/\/v1\/runs\/[^/]+\/(events|poll)/.test(r.url()) && r.url().includes(id)) bFollows.push(r.url()); });
  await b.goto(`${APP}/app?as=tabs_${RUN}`); await ready(b); await b.waitForTimeout(1500);
  assert.equal(bFollows.length, 0, 'the other tab leaves the run to the tab that started it');
  const aDone = []; a.on('requestfailed', (r) => { if (r.url().includes(`/v1/runs/${id}/events`)) aDone.push('closed'); }); a.on('requestfinished', (r) => { if (r.url().includes(`/v1/runs/${id}/events`)) aDone.push('closed'); });
  assert.equal(await a.evaluate(() => window.__r.done.then((o) => o.status)), 'proposal');
  await a.waitForTimeout(800);
  assert.ok(aDone.length >= 1, 'the run stream closed once the proposal was ready');
  await a.close();
  // the starter is gone: the other tab follows the open proposal once it is in view
  await b.evaluate(() => { window.__setVis('hidden'); window.__setVis('visible'); });
  await b.waitForFunction((id) => window.Liquid.core.state.runs.has(id), id, { timeout: 10000 });
  for (let i = 0; i < 30 && !bFollows.length; i++) await b.waitForTimeout(100);
  assert.ok(bFollows.length >= 1, 'the other tab follows the run');
  await b.evaluate((id) => window.Liquid.core.state.runs.get(id).discard(), id);
  await ctx.close();
});

await t('an admin\'s pause: changes come off at once and the cache is forgotten; a starting page waits for the answer, unless Liquid is down', async () => {
  const user = `pause_${RUN}`;
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/app?as=${user}`); await ready(p);
  await keepOne(p);
  // the server pauses Liquid for the project ("all": every change)
  let paused = null;
  await p.route(/\/v1\/changes(\?|$)/, async (r) => { if (!paused) return r.continue(); return r.fulfill({ status: 200, headers: cors, body: JSON.stringify({ changes: [] }) }); });
  paused = 'all';
  const events = await p.evaluate(() => { window.__pauses = []; window.Liquid.on('admin-pause', (v) => window.__pauses.push(v)); return true; });
  void events;
  liquid.pushUser('nw', user, 'changes', { scope: 'project', paused: 'all', force: true });
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 0 && window.Liquid.core.state.adminPause === 'all', null, { timeout: 5000 });
  assert.deepEqual(await p.evaluate(() => window.__pauses), ['all']);
  assert.equal(await p.evaluate(() => Object.keys(localStorage).filter((k) => k.endsWith(':changes') && localStorage.getItem(k) !== '[]').length), 0, 'no cached changes left');
  // resumed: the list comes back
  paused = null;
  await p.evaluate(() => { Math.random = () => 0; });
  liquid.pushUser('nw', user, 'changes', { scope: 'project', paused: null, force: true });
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1 && window.Liquid.core.state.adminPause === null, null, { timeout: 5000 });
  // a page starting while the session answer is slow, with nothing seen lately: the cache waits for the answer
  await p.evaluate((k) => localStorage.removeItem(k), 'liquid:nw:paused');
  await p.route(/\/v1\/session$/, async (r) => { await sleep(2000); const res = await r.fetch(); const body = await res.json(); body.paused = 'all'; await r.fulfill({ status: 200, headers: cors, body: JSON.stringify(body) }); });
  await p.evaluate(() => { for (const k of Object.keys(sessionStorage)) sessionStorage.removeItem(k); });
  paused = 'all';
  await p.reload();
  await p.waitForTimeout(1000);
  assert.equal(await p.evaluate(() => document.querySelectorAll('.lq-mark').length), 0, 'not applied before the server answered');
  await ready(p); await p.waitForTimeout(800);
  assert.equal(await p.evaluate(() => document.querySelectorAll('.lq-mark').length), 0, 'and not after: it is paused');
  // Liquid down: the cache applies (down isn't paused)
  paused = null; await p.unroute(/\/v1\/session$/); await p.unroute(/\/v1\/changes(\?|$)/);
  await p.evaluate((k) => localStorage.removeItem(k), 'liquid:nw:paused');
  await p.evaluate(() => window.Liquid.core.refresh()); // the cache holds the change again
  await p.evaluate((k) => localStorage.removeItem(k), 'liquid:nw:paused');
  await p.evaluate(() => { for (const k of Object.keys(sessionStorage)) sessionStorage.removeItem(k); });
  await p.route(/\/v1\/session$/, (r) => r.abort('connectionrefused'));
  await p.reload();
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 8000 });
  await ctx.close();
});

await t('signed-out visitors keep one id where only cookies work; "could not reach" explains origins and CSP; the layout is in the context', async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } }); const p = await ctx.newPage();
  const ids = [];
  for (let i = 0; i < 2; i++) { await p.goto(`${APP}/guest`); await ready(p); ids.push(await p.evaluate(() => window.Liquid.core.state.user.id)); }
  assert.equal(ids[0], ids[1], ids.join(' '));
  assert.equal(await p.evaluate(() => window.Liquid.core.buildPageContext().layout), 'phone');
  assert.ok(['coarse', 'fine'].includes(await p.evaluate(() => window.Liquid.core.buildPageContext().pointer)));
  // an "ok" seen at another layout is reported too (it tells the server a break elsewhere is a layout variant)
  const reports = []; p.on('request', (r) => { if (r.method() === 'POST' && /\/v1\/health$/.test(r.url())) for (const x of JSON.parse(r.postData() || '{}').reports || []) reports.push(`${x.status}:${x.layout}:${x.missing ? x.missing.map((m) => m.established).join() : ''}`); });
  await p.evaluate(() => { const rt = window.Liquid.core.runtime; rt.emit('health', { id: 'chg_lay', version: 1, status: 'ok', layout: 'desktop', pointer: 'fine' }); rt.emit('health', { id: 'chg_lay', version: 1, status: 'ok', layout: 'desktop', pointer: 'fine' }); rt.emit('health', { id: 'chg_lay', version: 1, status: 'ok', layout: 'phone', pointer: 'coarse' }); });
  for (let i = 0; i < 30 && reports.length < 2; i++) await p.waitForTimeout(200);
  assert.deepEqual(reports.sort(), ['ok:desktop:', 'ok:phone:']);
  const warns = []; p.on('console', (m) => { if (m.type() === 'warning') warns.push(m.text()); });
  await p.route(/\/v1\/session$/, (r) => r.abort('failed'));
  await p.evaluate(() => { for (const k of Object.keys(sessionStorage)) sessionStorage.removeItem(k); });
  await p.goto(`${APP}/app?as=unreach_${RUN}`);
  await p.waitForFunction(() => true, null, { timeout: 100 }).catch(() => {});
  for (let i = 0; i < 50 && !warns.some((w) => /could not reach/.test(w)); i++) await p.waitForTimeout(200);
  const w = warns.find((x) => /could not reach/.test(x)) || '';
  assert.match(w, /this page's origin \(http:\/\/127\.0\.0\.1:\d+\) may be missing from "origins" in liquid\.config\.json \(or LIQUID_ORIGINS\)/);
  assert.match(w, /may not allow http:\/\/127\.0\.0\.1:\d+ in connect-src/);
  await ctx.close();
});

await t('pages that leave mid-request: the next page (Chromium\'s back/forward cache too) and the person\'s other tab in view take the run over', async () => {
  // (Playwright's default Chromium has no back/forward cache: the full Chromium build does)
  const b = BROWSER === 'chromium' ? withLiquidDebug(await chromium.launch({ channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] })) : browser;
  try {
    const ctx = await b.newContext(); const p = await ctx.newPage();
    await p.addInitScript(() => addEventListener('pageshow', (e) => { (window.__shows ||= []).push(e.persisted); }));
    await p.goto(`${APP}/app?as=mpa_${RUN}`); await ready(p);
    const id = await p.evaluate(() => { window.__r = window.Liquid.ask('tint slowly'); return new Promise((res) => window.__r.on('started', (d) => res(d.id))); });
    await p.waitForTimeout(400);
    await p.click('#next'); await p.waitForURL(/app2/); await ready(p);
    await p.waitForFunction((id) => window.Liquid.core.state.runs.has(id), id, { timeout: 8000 });
    assert.equal(await p.evaluate((id) => window.Liquid.core.state.runs.get(id).done.then((o) => o.status), id), 'proposal');
    await p.evaluate((id) => window.Liquid.core.state.runs.get(id).discard(), id);
    await p.goBack({ waitUntil: 'commit' }); await p.waitForTimeout(1500);
    if (BROWSER === 'chromium') assert.deepEqual(await p.evaluate(() => window.__shows), [false, true], 'restored from the back/forward cache');
    await ctx.close();
    // two tabs in view; the one that started the request closes; the other (loaded before the request) takes it over
    const ctx2 = await b.newContext();
    const t1 = await ctx2.newPage(); await t1.goto(`${APP}/app?as=close_${RUN}`); await ready(t1);
    const t2 = await ctx2.newPage(); await t2.goto(`${APP}/app?as=close_${RUN}`); await ready(t2);
    // (a tab still starting when the request begins may pick it up from its first answers: on slow CI machines that
    // startup outlasts ready(); let it settle so this checks the takeover rule, not that race)
    await t2.waitForTimeout(1500);
    const id2 = await t1.evaluate(() => { window.__r = window.Liquid.ask('tint slowly'); return new Promise((res) => window.__r.on('started', (d) => res(d.id))); });
    await t1.waitForTimeout(400);
    assert.equal(await t2.evaluate((id) => window.Liquid.core.state.runs.has(id), id2), false, 'not while the starter follows it');
    await t1.close();
    await t2.waitForFunction((id) => window.Liquid.core.state.runs.has(id), id2, { timeout: 8000 });
    assert.equal(await t2.evaluate((id) => window.Liquid.core.state.runs.get(id).done.then((o) => o.status), id2), 'proposal');
    await t2.evaluate((id) => window.Liquid.core.state.runs.get(id).discard(), id2);
    // the starter undoes its proposal: the other tab, waiting all along, doesn't take up a run that is over
    const t3 = await ctx2.newPage(); await t3.goto(`${APP}/app?as=close_${RUN}`); await ready(t3);
    const id3 = await t2.evaluate(async () => { const r = window.Liquid.ask('tint the heading'); await r.done; await r.discard(); return r.id; });
    await t3.waitForTimeout(2000);
    assert.equal(await t3.evaluate((id) => window.Liquid.core.state.runs.has(id), id3), false, 'a run undone in the starter is not followed elsewhere');
    await ctx2.close();
  } finally { if (b !== browser) await b.close(); }
});

await t('quiet where nothing needs saying: no "repairing" toast for anchors never seen at this layout; a stream refused 401 backs off', async () => {
  const { ctx, p } = await fresh('quiet');
  const toasts = await p.evaluate(() => { const seen = []; window.Liquid.on('toast', (t) => seen.push(t.message)); const rt = window.Liquid.core.runtime;
    rt.emit('health', { id: 'chg_l', version: 1, status: 'broken', layout: 'phone', missing: [{ selector: '#side', established: false }] });
    rt.emit('health', { id: 'chg_m', version: 1, status: 'broken', layout: 'phone', missing: [{ selector: '#side', established: true }] });
    return seen; });
  assert.equal(toasts.length, 1, JSON.stringify(toasts));
  // setup problems and outside overwrites reach the server as the runtime gave them (and an "ok" seen before doesn't hide them)
  const sent = []; p.on('request', (r) => { if (/\/v1\/health$/.test(r.url()) && r.method() === 'POST') sent.push(...(JSON.parse(r.postData() || '{}').reports || [])); });
  await p.evaluate(() => { const rt = window.Liquid.core.runtime;
    rt.emit('health', { id: 'chg_env', version: 1, status: 'ok', layout: 'desktop' });
    rt.emit('health', { id: 'chg_env', version: 1, status: 'ok', layout: 'desktop', environment: [{ kind: 'trusted-types', message: 'policy refused' }] });
    rt.emit('health', { id: 'chg_over', version: 1, status: 'ok', layout: 'desktop', overridden: true, overriddenSelectors: ['#price'] }); });
  for (let i = 0; i < 40 && !(sent.some((r) => r.environment) && sent.some((r) => r.overridden)); i++) await p.waitForTimeout(100);
  const env = sent.find((r) => r.id === 'chg_env' && r.environment); const over = sent.find((r) => r.id === 'chg_over');
  assert.deepEqual(env && env.environment, [{ kind: 'trusted-types', message: 'policy refused' }], JSON.stringify(sent));
  assert.deepEqual(over && [over.overridden, over.overriddenSelectors], [true, ['#price']], JSON.stringify(sent));
  // a stream answered 401 while sessions keep working
  await p.waitForTimeout(800);
  const counts = { stream: 0, session: 0 };
  p.on('request', (r) => { if (r.url().includes('/v1/stream')) counts.stream++; if (/\/v1\/session$/.test(r.url())) counts.session++; });
  await p.route(/\/v1\/stream/, (r) => r.fulfill({ status: 401, headers: cors, body: '{"error":"Session expired"}' }));
  liquid.pushUser('nw', `quiet_${RUN}`, 'reconnect', { spreadMs: 0 });
  await p.waitForTimeout(8000);
  assert.ok(counts.session <= 2 && counts.stream <= 8, JSON.stringify(counts));
  await ctx.close();
});

await t('signed-in people get no cookie where storage is off; an Undo kept elsewhere meanwhile is not replayed', async () => {
  const ctx = await browser.newContext(); const p = await ctx.newPage();
  await p.goto(`${APP}/signed-nostorage?as=nocookie_${RUN}`); await ready(p);
  assert.ok(!(await ctx.cookies()).some((c) => c.name === 'liquid_device'), 'no liquid_device cookie for a signed-in person');
  await p.goto(`${APP}/guest`); await ready(p);
  assert.ok((await ctx.cookies()).some((c) => c.name === 'liquid_device'), 'a guest keeps one');
  await ctx.close();
  // an Undo that waited offline, for a version kept since on another device
  const { ctx: c2, p: q } = await fresh('replay');
  await q.route(/\/discard$/, (r) => r.abort('internetdisconnected'));
  const prop = await q.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); await run.done; const p = run.proposal; await run.undo(); return { id: p.id, version: p.version.version, runId: run.id }; });
  // (the Undo stays stuck until the change is kept elsewhere)
  const token = await sessionToken(q);
  const kept = await (await fetch(`${LIQ}/v1/changes/${prop.id}/keep`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ version: prop.version, runId: prop.runId }) })).json();
  assert.ok(kept.ok, JSON.stringify(kept));
  // the next page (the stuck one closed: none of its sends can land late) finds the Undo waiting, and drops it
  assert.ok(await q.evaluate(() => Object.keys(localStorage).some((k) => k.endsWith(':outbox'))), 'the Undo waited');
  await q.close();
  const q2 = await c2.newPage();
  let replays = 0; q2.on('request', (r) => { if (/\/discard$/.test(r.url())) replays++; });
  await q2.goto(`${APP}/app?as=replay_${RUN}`); await ready(q2);
  await q2.waitForFunction(() => !Object.keys(localStorage).some((k) => k.endsWith(':outbox')), null, { timeout: 10000 });
  assert.equal(replays, 0, 'the Undo was dropped');
  await q2.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 8000 });
  await c2.close();
});

await t('stores are read only by changes that use them; several at once in one request where the server can', async () => {
  const { ctx, p } = await fresh('lazy');
  await keepOne(p);
  await keepOne(p, 'store note one');
  await keepOne(p, 'store note two');
  const storeReqs = (page) => { const seen = []; page.on('request', (r) => { if (/\/v1\/store/.test(r.url())) seen.push(`${r.method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`); }); return seen; };
  // a server that reads them one by one (no stamp on its lists): one read for each change that uses its store, none for
  // the one that doesn't
  const q = await ctx.newPage(); const seen = storeReqs(q);
  await q.route(/\/v1\/changes(\?|$)/, async (route) => { const res = await route.fetch(); const j = await res.json(); delete j.stamp; await route.fulfill({ response: res, json: j }); });
  await q.goto(`${APP}/app?as=lazy_${RUN}`); await ready(q);
  await q.waitForFunction(() => document.querySelectorAll('.lq-note').length === 2 && document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 10000 });
  await q.waitForTimeout(500);
  const gets = seen.filter((x) => x.startsWith('GET'));
  assert.equal(gets.length, 2, gets.join(' | '));
  assert.ok(gets.every((x) => /^GET \/v1\/store\/chg_[^/?]+$/.test(x)), gets.join(' | '));
  await q.close();
  // a server that takes several at once (features.storeBatch): one request for both
  const ids = await p.evaluate(() => window.Liquid.changes.filter((c) => /Store note/.test(c.title)).map((c) => c.id));
  const r = await ctx.newPage(); const seen2 = storeReqs(r);
  await r.route(/\/v1\/session$/, async (route) => { const res = await route.fetch(); const j = await res.json(); j.features = { ...(j.features || {}), storeBatch: true }; await route.fulfill({ response: res, json: j }); });
  await r.route(/\/v1\/store\?changes=/, (route) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ stores: { [ids[0]]: { entries: { n: 5 }, versions: { n: 3 } }, [ids[1]]: { entries: { n: 7 }, versions: { n: 4 } } } }) }));
  await r.goto(`${APP}/app?as=lazy_${RUN}`); await ready(r);
  await r.waitForFunction(() => Array.from(document.querySelectorAll('.lq-note')).map((e) => e.textContent).sort().join() === 'n=5,n=7', null, { timeout: 10000 });
  const gets2 = seen2.filter((x) => x.startsWith('GET'));
  assert.equal(gets2.length, 1, gets2.join(' | '));
  assert.ok(new RegExp(`changes=(${ids[0]},${ids[1]}|${ids[1]},${ids[0]})$`).test(gets2[0]), gets2[0]);
  await ctx.close();
});

await t('a pushed change is fetched as a delta (?since=) where the server gives the list a cursor, and merged into the list; otherwise the whole list', async () => {
  const { ctx, p } = await fresh('delta');
  const id = (await keepOne(p)).id;
  const urls = []; p.on('request', (r) => { if (/\/v1\/changes(\?|$)/.test(r.url())) urls.push(new URL(r.url()).search); });
  // a server without stamps: the whole list after a push
  await p.route(/\/v1\/changes(\?|$)/, async (route) => { const res = await route.fetch(); const j = await res.json(); delete j.stamp; await route.fulfill({ response: res, json: j }); });
  await p.evaluate(() => window.Liquid.core.refresh());
  urls.length = 0;
  liquid.pushUser('nw', `delta_${RUN}`, 'changes', { id, scope: 'user', version: 1, stamp: Date.now(), force: true });
  await p.waitForFunction(() => true); await p.waitForTimeout(800);
  assert.ok(urls.length >= 1 && urls.every((u) => !/since=/.test(u)), urls.join(' | '));
  // a server that stamps its lists (SRV-A's shape: the changes updated since, and every id of the list in order)
  await p.unroute(/\/v1\/changes(\?|$)/);
  let step = 0; let fulls = 0;
  await p.route(/\/v1\/changes(\?|$)/, async (route) => {
    const u = new URL(route.request().url());
    const since = u.searchParams.get('since');
    if (!since) { fulls++; const res = await route.fetch(); const j = await res.json(); j.stamp = 's1'; return route.fulfill({ response: res, json: j }); }
    step++;
    const cur = await p.evaluate((id) => window.Liquid.core.state.changes.find((c) => c.id === id), id);
    if (since === 's1') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ delta: true, changes: [{ ...cur, title: 'Renamed by a delta' }], ids: [id], stamp: 's2', paused: null }) });
    if (since === 's2') return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ delta: true, changes: [], ids: [id, 'chg_unknown'], stamp: 's3', paused: null }) }); // (one it can't place: the whole list)
    return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ delta: true, changes: [], ids: [], stamp: 's4', paused: null }) });
  });
  await p.evaluate(() => window.Liquid.core.refresh()); // (the list this page has now came with a stamp)
  urls.length = 0;
  liquid.pushUser('nw', `delta_${RUN}`, 'changes', { id, scope: 'user', version: 1, stamp: Date.now(), force: true });
  await p.waitForFunction((id) => (window.Liquid.core.state.changes.find((c) => c.id === id) || {}).title === 'Renamed by a delta', id, { timeout: 8000 });
  assert.ok(urls.some((u) => /since=s1/.test(u)), urls.join(' | '));
  assert.equal(await p.evaluate(() => window.Liquid.core.state.changes.length), 1);
  const before = fulls;
  liquid.pushUser('nw', `delta_${RUN}`, 'changes', { id, scope: 'user', version: 2, stamp: Date.now() + 1, force: true });
  await p.waitForFunction((n) => true, before); await p.waitForTimeout(1200);
  assert.equal(fulls, before + 1, 'a delta naming a change this page lacks: the whole list');
  await p.evaluate(() => { /* the full list came with stamp s1 again: make the next delta the removal */ });
  await p.unroute(/\/v1\/changes(\?|$)/);
  await p.route(/\/v1\/changes(\?|$)/, async (route) => {
    const since = new URL(route.request().url()).searchParams.get('since');
    if (!since) { const res = await route.fetch(); const j = await res.json(); j.stamp = 's9'; return route.fulfill({ response: res, json: j }); }
    step++;
    return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ delta: true, changes: [], ids: [], stamp: 's10', paused: null }) });
  });
  await p.evaluate(() => window.Liquid.core.refresh());
  liquid.pushUser('nw', `delta_${RUN}`, 'changes', { id, scope: 'user', version: 3, stamp: Date.now() + 2, force: true });
  await p.waitForFunction(() => window.Liquid.core.state.changes.length === 0 && document.querySelectorAll('.lq-mark').length === 0, null, { timeout: 8000 });
  assert.equal(step, 3);
  await ctx.close();
});

// ---------- end to end, with a server that has the round's counterparts (skipped, and said, against one that hasn't) ----------
const adminFetch = (path, method = 'GET', body) => fetch(`${LIQ}${path}${path.includes('?') ? '&' : '?'}project=nw`, { method, headers: { Authorization: `Bearer ${liquid.adminToken}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
async function serverHasRequestIds() {
  const s = await (await fetch(`${LIQ}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'nw', user: { id: `probe_${RUN}` } }) })).json();
  const post = () => fetch(`${LIQ}/v1/runs`, { method: 'POST', headers: { Authorization: `Bearer ${s.session}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'tint the heading', requestId: `req_probe_${RUN}_0123456789`, context: { url: `${APP}/app` } }) }).then((r) => r.json());
  const a = await post(); const b = await post();
  if (a.runId) await fetch(`${LIQ}/v1/runs/${a.runId}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${s.session}` } }).catch(() => {});
  return !!(a.runId && b.runId === a.runId);
}

await t('end to end: an answer lost after the server took the request gets the same run on the retry, never a second', async () => {
  if (!(await serverHasRequestIds())) { console.log('  SKIPPED: this server ignores requestId'); return; }
  const { ctx, p } = await fresh('lostans');
  let lost = 0;
  await p.route(/\/v1\/runs$/, async (r) => { if (r.request().method() !== 'POST' || lost++) return r.continue(); await r.fetch(); return r.abort('connectionreset'); });
  const o = await p.evaluate(async () => { const run = window.Liquid.ask('tint the heading'); let started = null; run.on('started', (d) => { started = d; }); const out = await run.done; await run.undo(); return { status: out.status, id: run.id, requestId: run.requestId, existing: !!(started && started.existing) }; });
  assert.equal(o.status, 'proposal');
  assert.equal(o.existing, false, 'the answer to its own retried request is not "another request already running"');
  const rows = await liquid.db.all('SELECT id FROM runs WHERE user_id = ?', `lostans_${RUN}`);
  assert.deepEqual(rows.map((r) => r.id), [o.id], 'one run');
  await ctx.close();
});

await t('end to end: a store write replayed after a newer one from another device is refused, and the newer value wins', async () => {
  const user = `stale_${RUN}`;
  const ctx1 = await browser.newContext(); const a = await ctx1.newPage(); await a.goto(`${APP}/app?as=${user}`); await ready(a);
  await a.evaluate(async () => { const s = window.Liquid.core.runtime._store('chg_demo'); await s.ready(); await s.set('note', 'one'); });
  const versioned = await a.evaluate(() => JSON.stringify(Object.entries(localStorage).filter(([k]) => k.endsWith('chg_demo:v'))));
  if (versioned === '[]') { console.log('  SKIPPED: this server keeps no store versions'); await ctx1.close(); return; }
  // device A goes offline and edits; device B (online) edits meanwhile; A comes back
  await a.route(/\/v1\/store\//, (r) => (r.request().method() === 'PUT' ? r.abort('internetdisconnected') : r.continue()));
  await a.evaluate(async () => { await window.Liquid.core.runtime._store('chg_demo').set('note', 'old offline edit'); });
  const ctx2 = await browser.newContext(); const b = await ctx2.newPage(); await b.goto(`${APP}/app?as=${user}`); await ready(b);
  await b.evaluate(async () => { const s = window.Liquid.core.runtime._store('chg_demo'); await s.ready(); await s.set('note', 'newer from B'); });
  await a.unroute(/\/v1\/store\//);
  await a.reload(); await ready(a);
  await a.waitForFunction(() => !Object.entries(localStorage).some(([k, v]) => k.endsWith(':pending') && v !== '[]'), null, { timeout: 10000 });
  const token = await sessionToken(b);
  const r = await (await fetch(`${LIQ}/v1/store/chg_demo`, { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.equal(r.entries.note, 'newer from B', 'the late offline write did not overwrite');
  await a.waitForFunction(() => window.Liquid.core.runtime._store('chg_demo').peek('note') === 'newer from B', null, { timeout: 5000 });
  await ctx1.close(); await ctx2.close();
});

await t('end to end: an admin pauses changes for everyone; open pages take them off, and resuming brings them back', async () => {
  const probe = await adminFetch('/v1/admin/pause', 'POST', { scope: 'everyone', reason: 'probe' });
  if (probe.status === 404) { console.log('  SKIPPED: this server has no emergency pause'); return; }
  await adminFetch('/v1/admin/pause', 'DELETE');
  // (an owner power through Liquid.core: without a widget, only on a page that trusts its scripts)
  const ctx = await browser.newContext(); const o = await ctx.newPage(); await o.goto(`${APP}/app-trusted?as=boss`); await ready(o);
  const mine = await keepOne(o);
  const g = await o.evaluate((id) => window.Liquid.core.makeGlobal(id), mine.id);
  assert.ok(g.ok, JSON.stringify(g));
  const p = await ctx.newPage(); await p.goto(`${APP}/app?as=viewer_${RUN}`); await ready(p);
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 8000 });
  assert.equal((await adminFetch('/v1/admin/pause', 'POST', { scope: 'everyone', reason: 'test' })).status, 200);
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 0 && window.Liquid.core.state.adminPause === 'everyone', null, { timeout: 8000 });
  await p.reload(); await ready(p); await p.waitForTimeout(800);
  assert.equal(await p.evaluate(() => document.querySelectorAll('.lq-mark').length), 0, 'still off after a reload');
  assert.equal((await adminFetch('/v1/admin/pause', 'DELETE')).status, 200);
  await p.waitForFunction(() => document.querySelectorAll('.lq-mark').length === 1 && window.Liquid.core.state.adminPause === null, null, { timeout: 10000 });
  // a tab whose saved session was made during a pause, and which misses the resume (its stream is held up): after a
  // reload it follows the change list's answer, not the saved session's
  const q = await ctx.newPage(); await q.route(/\/v1\/stream/, () => {});
  assert.equal((await adminFetch('/v1/admin/pause', 'POST', { scope: 'everyone' })).status, 200);
  await q.goto(`${APP}/app?as=viewer2_${RUN}`); await ready(q);
  await q.waitForFunction(() => window.Liquid.core.state.adminPause === 'everyone', null, { timeout: 8000 });
  assert.equal((await adminFetch('/v1/admin/pause', 'DELETE')).status, 200);
  await q.reload(); await ready(q);
  await q.waitForFunction(() => window.Liquid.core.state.adminPause === null && document.querySelectorAll('.lq-mark').length === 1, null, { timeout: 8000 });
  assert.deepEqual(await q.evaluate(() => JSON.parse(localStorage.getItem('liquid:nw:paused')).p), null);
  await ctx.close();
});

await browser.close(); app.close(); await liquid.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`networks (${BROWSER}): ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
