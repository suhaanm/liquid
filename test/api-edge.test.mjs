// API edge cases against an in-process server (signed identity, isolation, limits, access control).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { signJwt } from '../src/server/auth.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-api-'));
const SECRET = 'test-secret-123';
let release = null;
const blocker = new Promise((r) => { release = r; });
const flaky = { done: false };
const cfg = resolveConfig({
  project: 'edge', identity: { mode: 'signed', secret: SECRET, owners: ['boss'] }, origins: ['http://localhost:*'],
  ai: { provider: 'mock', mock: async ({ prompt }) => {
    if (/<request[^>]*>\nslow/.test(prompt)) await blocker;
    if (/<request[^>]*>\nflaky/.test(prompt) && !flaky.done) { flaky.done = true; throw new Error('Claude is overloaded right now (529)'); }
    if (/<request[^>]*>\nbroken/.test(prompt)) throw new Error("org settings failed for operator@example.com's Organization");
    return 'done';
  }, budgetPerUserPerDayUsd: 0.5 },
  projects: { nofn: { functions: { enabled: false } } },
}, { cwd: dir, env: {} });
const app = await createLiquidServer(cfg, { log: { error() {}, warn() {}, log() {} } });
const base = await app.listen(0, '127.0.0.1');
const ORIGIN = 'http://localhost:3000';
const call = async (method, p, body, { token, origin = ORIGIN, admin } = {}) => {
  const headers = { 'Content-Type': 'application/json', Origin: origin };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (admin) headers.Authorization = `Bearer ${app.adminToken}`;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch (_) {}
  return { status: res.status, data };
};
const session = async (sub, extra = {}, project = 'edge') => (await call('POST', '/v1/session', { project, token: signJwt({ sub, name: sub, ...extra }, SECRET) })).data.session;
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };

await t('signed identity: valid, forged, expired, missing', async () => {
  assert.equal((await call('POST', '/v1/session', { project: 'edge', token: signJwt({ sub: 'ann' }, SECRET) })).status, 200);
  assert.equal((await call('POST', '/v1/session', { project: 'edge', token: signJwt({ sub: 'ann' }, 'wrong') })).status, 401);
  assert.equal((await call('POST', '/v1/session', { project: 'edge', token: signJwt({ sub: 'ann', exp: 1 }, SECRET, { expiresIn: 0 }) })).status, 401);
  assert.equal((await call('POST', '/v1/session', { project: 'edge', user: { id: 'ann' } })).status, 401, 'open identity refused in signed mode');
});
await t('owner role from config and from claim', async () => {
  const boss = await call('POST', '/v1/session', { project: 'edge', token: signJwt({ sub: 'boss' }, SECRET) });
  assert.equal(boss.data.owner, true);
  const claim = await call('POST', '/v1/session', { project: 'edge', token: signJwt({ sub: 'x', liquid_role: 'owner' }, SECRET) });
  assert.equal(claim.data.owner, true);
});
await t('disallowed origins are refused', async () => {
  assert.equal((await call('GET', '/v1/changes', undefined, { origin: 'https://evil.example' })).status, 403);
});
await t("Liquid's own dashboard is same-origin even when origins lists only the embedding app", async () => {
  const { request } = await import('node:http');
  const raw = (p, headers) => new Promise((res, rej) => { const u = new URL(base + p); const r = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, headers }, (resp) => { resp.resume(); resp.on('end', () => res(resp.statusCode)); }); r.on('error', rej); r.end(); });
  const host = new URL(base).host;
  assert.equal(await raw('/dashboard/bundle.js', { Origin: base }), 200, 'the module script loads');
  assert.equal((await call('GET', '/v1/admin/overview?project=edge', undefined, { origin: base, admin: true })).status, 200, 'admin calls from the dashboard');
  assert.equal(await raw('/dashboard/bundle.js', { Origin: 'https://liquid.example.com', Host: '127.0.0.1:1', 'X-Forwarded-Host': 'liquid.example.com' }), 200, 'behind a proxy that rewrites Host');
  assert.equal(await raw('/dashboard/bundle.js', { Origin: 'https://evil.example', Host: host }), 403, 'other sites are still refused');
  assert.equal(await raw('/dashboard/bundle.js', { Origin: 'https://evil.example', Host: host, 'X-Forwarded-Host': 'liquid.example.com' }), 403);
  assert.equal(await raw('/dashboard/bundle.js', { Origin: 'null', Host: host }), 403, 'opaque origins are refused');
});
await t('sessions are required and checked', async () => {
  assert.equal((await call('GET', '/v1/changes')).status, 401);
  assert.equal((await call('GET', '/v1/changes', undefined, { token: 'nonsense' })).status, 401);
});
const ann = await session('ann');
const bob = await session('bob');
await t('one active request per person', async () => {
  const r1 = await call('POST', '/v1/runs', { prompt: 'slow please', context: { url: 'http://localhost:3000/' } }, { token: ann });
  assert.equal(r1.status, 200);
  const r2 = await call('POST', '/v1/runs', { prompt: 'another', context: { url: 'http://localhost:3000/' } }, { token: ann });
  assert.equal(r2.status, 409);
  const other = await call('POST', '/v1/runs', { prompt: 'bob is fine', context: { url: 'http://localhost:3000/' } }, { token: bob });
  assert.equal(other.status, 200, 'another person is not blocked');
  release();
});
await t('empty and oversized prompts', async () => {
  assert.equal((await call('POST', '/v1/runs', { prompt: '   ' }, { token: bob })).status, 400);
  assert.equal((await call('POST', '/v1/runs', { prompt: 'x'.repeat(4001) }, { token: bob })).status, 400);
});
await t('daily budget', async () => {
  await app.db.run('INSERT INTO runs (id, project, user_id, kind, prompt, status, started_at, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', 'run_spent', 'edge', 'carl', 'generate', 'x', 'kept', Date.now(), 1.2);
  const carl = await session('carl');
  assert.equal((await call('POST', '/v1/runs', { prompt: 'hi' }, { token: carl })).status, 429);
  const boss = await session('boss');
  await app.db.run('INSERT INTO runs (id, project, user_id, kind, prompt, status, started_at, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', 'run_spent2', 'edge', 'boss', 'generate', 'x', 'kept', Date.now(), 9);
  assert.notEqual((await call('POST', '/v1/runs', { prompt: 'owners are exempt', context: { url: 'http://localhost:3000/' } }, { token: boss })).status, 429);
});
// a change that belongs to ann
const { id: annChange } = await app.changes.saveProposal({ project: 'edge', userId: 'ann', change: { title: 'Ann change', summary: 's', routes: ['**'], css: 'a{}', js: '', anchors: [{ selector: 'table' }], checks: [], server: [{ name: 'f', code: 'return 1' }] }, reason: 'created', runId: null, intent: 'x' });
await app.changes.activate(annChange, 1);
await t('people cannot see or touch each other\'s changes', async () => {
  const bobList = (await call('GET', '/v1/changes', undefined, { token: bob })).data.changes;
  assert.ok(!bobList.some((c) => c.id === annChange));
  assert.equal((await call('PATCH', `/v1/changes/${annChange}`, { enabled: false }, { token: bob })).status, 404);
  assert.equal((await call('DELETE', `/v1/changes/${annChange}`, undefined, { token: bob })).status, 404);
  assert.equal((await call('POST', `/v1/fn/${annChange}/f`, {}, { token: bob })).status, 404);
  assert.equal((await call('GET', `/v1/changes/${annChange}/versions`, undefined, { token: ann })).status, 200);
});
await t('store: per person, size limits', async () => {
  assert.equal((await call('PUT', `/v1/store/${annChange}/k`, { value: { a: 1 } }, { token: ann })).status, 200);
  assert.deepEqual((await call('GET', `/v1/store/${annChange}`, undefined, { token: ann })).data.entries, { k: { a: 1 } });
  assert.deepEqual((await call('GET', `/v1/store/${annChange}`, undefined, { token: bob })).data.entries, {}, 'bob sees his own empty store');
  assert.equal((await call('PUT', `/v1/store/${annChange}/big`, { value: 'x'.repeat(120000) }, { token: ann })).status, 413);
  assert.equal((await call('PUT', `/v1/store/${annChange}/${'k'.repeat(201)}`, { value: 1 }, { token: ann })).status, 400);
});
await t('server functions run for the owner of the change, and can be turned off', async () => {
  const r = await call('POST', `/v1/fn/${annChange}/f`, { input: null }, { token: ann });
  assert.equal(r.status, 200); assert.equal(r.data.result, 1);
  assert.equal((await call('POST', `/v1/fn/${annChange}/missing`, {}, { token: ann })).status, 404);
  const nofnUser = await session('dee', {}, 'nofn');
  const { id: c2 } = await app.changes.saveProposal({ project: 'nofn', userId: 'dee', change: { title: 'x', summary: '', routes: ['**'], css: '', js: '', anchors: [], checks: [], server: [{ name: 'f', code: 'return 1' }] }, reason: 'created', runId: null });
  await app.changes.activate(c2, 1);
  assert.equal((await call('POST', `/v1/fn/${c2}/f`, {}, { token: nofnUser })).status, 403);
});
await t('health: stale versions and late-loading anchors are ignored', async () => {
  assert.equal((await call('POST', `/v1/changes/${annChange}/health`, { version: 99, status: 'broken' }, { token: ann })).data.stale, true);
  const r = await call('POST', `/v1/changes/${annChange}/health`, { version: 1, status: 'broken', missing: [{ selector: 'table' }], snapshot: '<body><table></table></body>', url: 'http://localhost:3000/' }, { token: ann });
  assert.equal(r.data.ignored, 'anchors present in snapshot');
  assert.equal((await app.changes.get(annChange)).status, 'active');
});
await t('admin endpoints need the admin token or an owner session', async () => {
  assert.equal((await call('GET', '/v1/admin/overview?project=edge')).status, 401);
  assert.equal((await call('GET', '/v1/admin/overview?project=edge', undefined, { token: ann })).status, 403);
  assert.equal((await call('GET', '/v1/admin/overview?project=edge', undefined, { admin: true })).status, 200);
  const boss = await session('boss');
  assert.equal((await call('GET', '/v1/admin/changes', undefined, { token: boss })).status, 200);
});
await t('code modules for strict-CSP pages', async () => {
  const res = await fetch(`${base}/v1/code/${annChange}/1.mjs`);
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /javascript/); assert.match(await res.text(), /export default async function liquidChange/);
  assert.equal((await fetch(`${base}/v1/code/${annChange}/9.mjs`)).status, 404);
});
await t('the browser bundle is served with permissive CORS', async () => {
  const res = await fetch(`${base}/liquid.js`, { headers: { Origin: 'https://anything.example' } });
  assert.equal(res.status, 200); assert.equal(res.headers.get('access-control-allow-origin'), '*');
});
await t('AI service errors: busy ones are retried; people never see the raw error, owners do', async () => {
  const dee = await session('dee');
  const waitRun = async (id) => { for (let i = 0; i < 100; i++) { const r = await call('GET', `/v1/admin/runs/${id}?project=edge`, undefined, { admin: true }); if (['answered', 'error', 'ready', 'cannot'].includes(r.data.status)) return r.data; await new Promise((x) => setTimeout(x, 150)); } throw new Error('run did not finish'); };
  const r1 = await call('POST', '/v1/runs', { prompt: 'flaky please', context: { url: 'http://localhost:3000/' } }, { token: dee });
  const done1 = await waitRun(r1.data.runId || r1.data.id);
  assert.equal(done1.status, 'answered', JSON.stringify(done1.error));
  assert.ok(done1.events.some((e) => e.type === 'step' && /busy, trying again/.test(e.data.label)), 'a retry step was shown');
  const r2 = await call('POST', '/v1/runs', { prompt: 'broken please', context: { url: 'http://localhost:3000/' } }, { token: dee });
  const done2 = await waitRun(r2.data.runId || r2.data.id);
  assert.equal(done2.status, 'error');
  const shown = done2.events.find((e) => e.type === 'error').data.message;
  assert.ok(!/operator@example\.com/.test(shown), `the person saw: ${shown}`);
  assert.match(shown, /AI service ran into a problem/);
  assert.match(done2.error, /operator@example\.com/, 'the owner still has the detail');
});
await app.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`api edge cases: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
setTimeout(() => { console.log('process still alive 9s after the tests:', process.getActiveResourcesInfo().join(', ')); process.exit(1); }, 9000).unref();
