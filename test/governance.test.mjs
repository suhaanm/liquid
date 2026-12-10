// Governance on a real server: who may ask where, budgets per group, approvals before a change reaches everyone (and
// the one publish path every route goes through), gradual rollout, context rules and the context capability, agent
// tools from capabilities, lifecycle hooks with an outbox, branding, dashboard embedding, and the scale fixes that came
// with them (exact bookkeeping keys, the audit table and the move of older records, one timer for every schedule).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { openDb } from '../src/server/db.js';
import { cleanAudience, inAudience, bucket } from '../src/server/policy.js';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 30)); } };

// ---------- a receiver for hooks and the app's capabilities ----------
const received = []; let hookStatus = 200; const capCalls = [];
const side = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/hook') { received.push({ headers: req.headers, body, json: JSON.parse(body) }); res.writeHead(hookStatus); res.end('ok'); return; }
    capCalls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (u.pathname === '/ctx') res.end(JSON.stringify({ instructions: `CAPABILITY SAYS: orders here are in ${u.searchParams.get('url') ? 'EUR' : '?'}` }));
    else if (u.pathname === '/order') res.end(JSON.stringify({ id: u.searchParams.get('id'), total: 42, apiKey: 'sk-live-abcdefghijklmnopqrstuvwxyz0123456789' }));
    else res.end('{}');
  });
});
await new Promise((r) => side.listen(0, '127.0.0.1', r));
const SIDE = `http://127.0.0.1:${side.address().port}`;

// ---------- the agent: records what it was given ----------
const seen = [];
const mock = async ({ system, tools, prompt, call }) => {
  seen.push({ system, tools: tools.map((x) => x.name), prompt });
  if (/app tool please/.test(prompt)) return `ANSWER ${await call('app_orders', { id: 'A-7' })}`;
  if (/<repair /.test(prompt)) {
    const out = await call('submit_change', { title: 'Big amounts', summary: 'Repaired.', routes: ['**'], css: 'main { color: red }', js: '', anchors: [{ selector: 'main' }], checks: [] });
    return /PASSED/.test(out) ? 'Repaired.' : `Could not repair: ${out}`;
  }
  return 'Nothing to do.';
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-governance-'));
// older records the way earlier servers kept them: audit entries and a revocation as kv keys
{
  const db0 = await openDb(path.join(dir, 'liquid.db'), { log: quiet });
  await db0.run('INSERT INTO kv (key, value) VALUES (?, ?)', `audit:gov:${String(1000).padStart(15, '0')}:legacy1`, JSON.stringify({ at: 1000, action: 'change.update', target: 'chg_old', by: 'olga', tenant: null, detail: { title: 'x' } }));
  await db0.run('INSERT INTO kv (key, value) VALUES (?, ?)', `revoked:${JSON.stringify(['gov', 'gone'])}`, String(Date.now() + 5000));
  await db0.close();
}
const raw = {
  project: 'gov', origins: ['http://localhost:*'], backendSecret: 'test-backend-secret',
  identity: { mode: 'open', owners: ['olga', 'otto', 'tess'] },
  ai: { provider: 'mock', mock, budgetPerUserPerDayUsd: 10 },
  repair: { applyGlobal: 'auto' },
  functions: { scheduleJitterMs: 0 },
  policy: {
    ask: { who: [{ claim: 'email', endsWith: '@acme.com' }], routes: ['/orders/**'] },
    everyone: { approvals: 1 },
    budgets: [{ when: { claim: 'email', equals: 'frozen@acme.com' }, perUserPerDayUsd: 0 }],
  },
  hooks: [{ url: `${SIDE}/hook`, secret: 'hook-secret' }],
  brand: { name: 'Acme Assist', icon: 'https://cdn.acme.example/icon.svg' },
  dashboard: { frameAncestors: ['https://admin.acme.example'], signInUrl: 'https://sso.acme.example/login' },
  capabilities: [
    { name: 'liquidContext', url: `${SIDE}/ctx` },
    { name: 'orders', url: `${SIDE}/order`, description: 'One order by id', agent: true, args: { id: 'string: the order id', full: 'boolean?: include lines' } },
  ],
  context: { instructions: 'BASE INSTRUCTIONS', rules: [{ when: { claim: 'email', endsWith: '@acme.com' }, routes: ['/orders/**'], instructions: 'RULE: use the Orders design' }, { when: { claim: 'tenant', equals: 'nope' }, instructions: 'RULE THAT MUST NOT APPEAR' }], capability: 'liquidContext' },
  projects: { plain: { policy: null, hooks: [], brand: null }, walled: { origins: ['https://walled.example.org'] } },
};
process.env.LIQUID_MIGRATE_DELAY_MS = '0';
const cfg = resolveConfig(raw, { cwd: dir, env: { LIQUID_DATA_DIR: dir } });
const app = await createLiquidServer(cfg, { log: quiet });
const url = await app.listen(0, '127.0.0.1');
const call = async (method, p, body, token, headers = {}) => {
  const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, data, headers: res.headers };
};
const sessFull = async (id, extra = {}, project = 'gov') => (await call('POST', '/v1/session', { project, user: { id, name: id, email: `${id}@acme.com`, ...extra }, ...(extra.url ? { url: extra.url } : {}) })).data;
const sess = async (id, extra = {}, project = 'gov') => (await sessFull(id, extra, project)).session;
const A = app.adminToken;
const personal = async (userId, title, extra = {}) => {
  const saved = await app.changes.saveProposal({ project: 'gov', userId, change: { title, summary: 's', routes: ['**'], css: '.a{color:red}', js: '', anchors: [{ selector: 'main' }], checks: [], ...extra }, reason: 'created', runId: null, intent: title });
  await app.changes.activate(saved.id, saved.version);
  return saved;
};
const listOf = async (token) => (await call('GET', '/v1/changes', undefined, token)).data.changes;
const auditActions = async () => (await call('GET', '/v1/admin/audit?project=gov&limit=1000', undefined, A)).data.entries.map((e) => e.action);
const hookEvents = () => received.map((r) => r.json.event);

await t('configuration mistakes stop the start with a clear message', async () => {
  const bad = (over) => { try { resolveConfig({ ...over }, { cwd: dir, env: {} }); return null; } catch (e) { return e.message; } };
  assert.match(bad({ hooks: [{ url: 'https://x', events: ['change.kep'] }] }), /unknown event "change.kep"/);
  assert.match(bad({ policy: { everyone: { aprovals: 1 } } }), /unknown key "aprovals"/);
  assert.match(bad({ policy: { ask: { who: [{ claim: 'team', equal: 'x' }] } } }), /unknown rule key equal/);
  assert.match(bad({ brand: { icon: 'javascript:alert(1)' } }), /brand.icon/);
  assert.match(bad({ dashboard: { frameAncestors: ["https://a.com; script-src 'unsafe-inline'"] } }), /frameAncestors/);
  assert.match(bad({ capabilities: [{ name: 'x', url: 'https://a', method: 'POST', agent: true }] }), /must use GET/);
  assert.match(bad({ capabilities: [{ name: 'x', url: 'https://a', agent: true, args: { id: 'uuid: an id' } }] }), /type: description/);
  assert.match(bad({ context: { capability: 'missing' } }), /no capability named "missing"/);
  assert.match(bad({ projects: { b: { policy: { budgets: [{ perUserPerDayUsd: 'lots' }] } } } }), /projects\.b\.policy\.budgets\[0\]/);
  assert.equal(bad({ policy: { everyone: { approvals: 2 } }, brand: { name: 'X', icon: 'data:image/png;base64,iVBORw0KGgo=' } }), null);
  assert.equal(resolveConfig({}, { cwd: dir, env: { LIQUID_APPROVALS: '2', LIQUID_FRAME_ANCESTORS: 'https://a.example' } }).policy.everyone.approvals, 2);
});

await t('the session answer says whether this person may ask here, how many approvals apply, and the brand', async () => {
  const owner = await sessFull('olga');
  assert.deepEqual([owner.features.ask, owner.features.approvals, owner.features.askRoutes], [true, 1, undefined]);
  assert.deepEqual(owner.brand, { name: 'Acme Assist', icon: 'https://cdn.acme.example/icon.svg' });
  const staff = await sessFull('sam');
  assert.equal(staff.features.ask, true); assert.equal(staff.features.approvals, 0);
  assert.deepEqual(staff.features.askRoutes, ['/orders/**'], 'the widget gets the pages where asking is allowed');
  assert.equal((await sessFull('sam', { url: 'http://localhost:3000/settings' })).features.ask, false, 'with the page known: not here');
  const outsider = await sessFull('ext', { email: 'ext@other.com' });
  assert.equal(outsider.features.ask, false);
  const plain = await sessFull('pat', {}, 'plain');
  assert.equal(plain.features.ask, true); assert.equal(plain.brand, null, 'no brand where none is configured');
});

await t('policy.ask refuses people and pages it does not cover (403 policy-ask); owners always may ask', async () => {
  const ctx = (u) => ({ prompt: 'make it nicer', context: { url: u } });
  let r = await call('POST', '/v1/runs', ctx('http://localhost:3000/orders/1'), await sess('ext', { email: 'ext@other.com' }));
  assert.equal(r.status, 403); assert.equal(r.data.code, 'policy-ask'); assert.ok(r.data.messageKey);
  r = await call('POST', '/v1/runs', ctx('http://localhost:3000/settings'), await sess('sam'));
  assert.equal(r.status, 403, 'not on this page'); assert.equal(r.data.code, 'policy-ask');
  r = await call('POST', '/v1/runs', ctx('http://localhost:3000/orders/1'), await sess('sam'));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  r = await call('POST', '/v1/runs', ctx('http://localhost:3000/settings'), await sess('olga'));
  assert.equal(r.status, 200, 'owners pass');
});

await t('policy.budgets: the first matching rule sets the daily limit (0: no requests)', async () => {
  const r = await call('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/orders/2' } }, await sess('frozen'));
  assert.equal(r.status, 429);
});

await t('context rules and the context capability reach the agent; brand names it; capabilities become app_ tools', async () => {
  const sam = await sess('sam');
  seen.length = 0; capCalls.length = 0;
  const r = await call('POST', '/v1/runs', { prompt: 'app tool please', context: { url: 'http://localhost:3000/orders/9' } }, sam);
  assert.equal(r.status, 200);
  const s = await until(() => seen.find((x) => /app tool please/.test(x.prompt)));
  assert.ok(s, 'the agent ran');
  assert.match(s.system, /^You are Acme Assist\./);
  assert.match(s.system, /BASE INSTRUCTIONS/); assert.match(s.system, /RULE: use the Orders design/); assert.doesNotMatch(s.system, /MUST NOT APPEAR/);
  assert.match(s.system, /CAPABILITY SAYS: orders here are in EUR/);
  assert.ok(s.tools.includes('app_orders') && !s.tools.includes('app_liquidContext'), s.tools.join());
  assert.equal(s.tools.slice(-3).join(), 'submit_change,ask_user,cannot_do', 'app tools come before the last three');
  const ctxCall = capCalls.find((c) => c.path === '/ctx');
  assert.ok(ctxCall && ctxCall.headers['x-liquid-signature'] && ctxCall.query.url === 'http://localhost:3000/orders/9', 'signed as the person, with the page');
  const order = await until(() => capCalls.find((c) => c.path === '/order'));
  assert.equal(order.query.id, 'A-7');
  const done = await until(async () => { const ev = (await call('GET', `/v1/runs/${r.data.runId}/poll`, undefined, sam)).data; return ev.done && ev; });
  const answer = done.events.find((e) => e.type === 'answer');
  assert.match(answer.data.text, /"total": 42/);
  assert.doesNotMatch(answer.data.text, /sk-live-abcdefghij/, 'tokens in the app\'s answer are redacted');
  // a person no rule covers: no rule text (the capability still answers)
  seen.length = 0;
  await call('POST', '/v1/runs', { prompt: 'plain request', context: { url: 'http://localhost:3000/settings' } }, await sess('olga', { email: 'olga@else.org' }));
  const s2 = await until(() => seen.find((x) => /plain request/.test(x.prompt)));
  assert.doesNotMatch(s2.system, /RULE: use the Orders design/);
});

await t('apply for everyone waits for another owner: requester refused, wrong version 409, approval applies it', async () => {
  received.length = 0;
  const olga = await sess('olga'); const otto = await sess('otto');
  const p = await personal('olga', 'Star big orders');
  let r = await call('POST', `/v1/admin/changes/${p.id}/global`, {}, olga);
  assert.equal(r.status, 200); const { approvalId, ...rest } = r.data; assert.deepEqual(rest, { ok: true, pending: true, approvalsNeeded: 1 }); assert.match(approvalId, /^apr_/);
  assert.equal((await app.changes.get(p.id)).scope, 'user', 'still personal');
  assert.equal((await listOf(await sess('sam'))).some((c) => c.title === 'Star big orders'), false, 'nobody else has it yet');
  r = await call('GET', '/v1/admin/approvals', undefined, otto);
  const item = r.data.approvals.find((x) => x.changeId === p.id);
  assert.ok(item, JSON.stringify(r.data));
  assert.equal(item.kind, 'global'); assert.equal(item.requestedBy, 'olga'); assert.equal(item.approvalsNeeded, 1); assert.deepEqual(item.approvals, []);
  assert.equal(item.code.css, '.a{color:red}'); assert.deepEqual(item.code.routes, ['**']); assert.equal(item.current, null);
  assert.equal((await call('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version }, olga)).status, 403, 'not by the requester');
  assert.equal((await call('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version + 1 }, otto)).status, 409);
  r = await call('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version }, otto);
  assert.equal(r.status, 200); assert.deepEqual(r.data, { ok: true, applied: true, approvals: ['otto'], approvalsNeeded: 1 });
  assert.ok((await listOf(await sess('sam'))).some((c) => c.title === 'Star big orders' && c.scope === 'global'), 'now everyone has it');
  const actions = await auditActions();
  for (const a of ['change.approval_requested', 'change.approve', 'change.global']) assert.ok(actions.includes(a), `${a} audited`);
  const evs = await until(() => { const e = hookEvents(); return ['change.approval_requested', 'change.approved', 'change.global'].every((x) => e.includes(x)) && e; });
  assert.ok(evs, `hooks: ${hookEvents().join()}`);
  // signed like alerts
  const h = received.find((x) => x.json.event === 'change.global');
  assert.equal(h.headers['x-liquid-signature'], crypto.createHmac('sha256', 'hook-secret').update(`${h.headers['x-liquid-timestamp']}.${h.body}`).digest('hex'));
  assert.equal(h.json.project, 'gov'); assert.equal(h.json.actor, 'olga'); assert.equal(h.json.change.scope, 'global'); assert.match(h.json.text, /^Acme Assist · gov:/);
  assert.deepEqual(h.json.data.approvedBy, ['otto']);
});

await t('the admin token needs another approver for its own request, and counts as one for an owner\'s', async () => {
  const p = await personal('otto', 'Compact rows');
  assert.equal((await call('POST', `/v1/admin/changes/${p.id}/global?project=gov`, {}, A)).data.pending, true);
  assert.equal((await call('POST', `/v1/admin/changes/${p.id}/approve?project=gov`, { version: p.version }, A)).status, 403);
  assert.equal((await call('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version }, await sess('tess'))).data.applied, true);
  const q = await personal('tess', 'Wide sidebar');
  await call('POST', `/v1/admin/changes/${q.id}/global`, {}, await sess('tess'));
  assert.equal((await call('POST', `/v1/admin/changes/${q.id}/approve?project=gov`, { version: q.version }, A)).data.applied, true);
});

await t('refining a change for everyone and keeping it waits for approval; the current version keeps running', async () => {
  const olga = await sess('olga');
  const g = (await call('GET', '/v1/admin/changes?project=gov', undefined, A)).data.changes.find((c) => c.title === 'Star big orders' && c.scope === 'global');
  const saved = await app.changes.saveProposal({ project: 'gov', userId: g.userId, changeId: g.id, change: { title: 'Star big orders', summary: 's2', routes: ['**'], css: '.a{color:gold}', js: '', anchors: [], checks: [] }, reason: 'refined', runId: null, intent: '' });
  let r = await call('POST', `/v1/changes/${g.id}/keep`, { version: saved.version }, olga);
  assert.equal(r.status, 200); assert.equal(r.data.pending, true); assert.equal(r.data.approvalsNeeded, 1);
  assert.equal((await listOf(await sess('sam'))).find((c) => c.id === g.id).version.css, '.a{color:red}', 'still the old version for everyone');
  const item = (await call('GET', '/v1/admin/approvals', undefined, await sess('otto'))).data.approvals.find((x) => x.changeId === g.id);
  assert.equal(item.kind, 'version'); assert.equal(item.code.css, '.a{color:gold}'); assert.equal(item.current.css, '.a{color:red}', 'with the current version to compare');
  // the dashboard's change view shows it too
  assert.equal((await call('GET', `/v1/admin/changes/${g.id}?project=gov`, undefined, A)).data.change.pending.version, saved.version);
  r = await call('POST', `/v1/admin/changes/${g.id}/approve`, { version: saved.version }, await sess('otto'));
  assert.equal(r.data.applied, true);
  assert.equal((await listOf(await sess('sam'))).find((c) => c.id === g.id).version.css, '.a{color:gold}');
  // restore of an older version is a publish too
  r = await call('POST', `/v1/changes/${g.id}/restore`, { version: 1 }, olga);
  assert.equal(r.data.pending, true);
  r = await call('POST', `/v1/admin/changes/${g.id}/activate?project=gov`, { version: 1 }, A);
  assert.equal(r.data.pending, true, 'the dashboard\'s "use this version" as well (the newer request replaces the older)');
});

await t('rejecting drops the request (audited, hooked); the requester may withdraw it', async () => {
  received.length = 0;
  const g = (await call('GET', '/v1/admin/changes?project=gov', undefined, A)).data.changes.find((c) => c.title === 'Star big orders' && c.scope === 'global');
  assert.equal((await call('POST', `/v1/admin/changes/${g.id}/reject`, { version: 99 }, await sess('otto'))).status, 409);
  const r = await call('POST', `/v1/admin/changes/${g.id}/reject?project=gov`, { version: 1, reason: 'not now' }, A);
  assert.equal(r.status, 200);
  assert.equal((await call('GET', '/v1/admin/approvals', undefined, await sess('otto'))).data.approvals.some((x) => x.changeId === g.id), false);
  assert.ok((await auditActions()).includes('change.reject'));
  const h = await until(() => received.find((x) => x.json.event === 'change.rejected'));
  assert.equal(h.json.data.reason, 'not now');
});

await t('imports wait for approval: a new change is "pending" (nobody gets it) until approved', async () => {
  const exp = { origin: 'staging', changes: [{ id: 's1', title: 'Imported tint', summary: 'x', version: { routes: ['**'], css: '.t{color:teal}', js: '', anchors: [], checks: [] } }] };
  const r = await call('POST', '/v1/admin/project/import?project=gov', exp, A);
  assert.equal(r.data.pending, 1); assert.equal(r.data.created, 0);
  const id = JSON.parse(await app.db.kvGet('import:gov:staging:s1')).id;
  assert.equal((await app.changes.get(id)).status, 'pending');
  assert.equal((await listOf(await sess('sam'))).some((c) => c.id === id), false);
  assert.equal((await call('POST', '/v1/admin/project/import?project=gov', exp, A)).data.unchanged, 1, 'importing it again changes nothing');
  assert.equal((await call('POST', `/v1/admin/changes/${id}/approve`, { version: 1 }, await sess('otto'))).data.applied, true);
  assert.ok((await listOf(await sess('sam'))).some((c) => c.id === id));
});

await t('audience: unknown keys refused; percent, tenants, claim rules and time windows decide who gets it', async () => {
  assert.throws(() => cleanAudience({ percent: 10, tenant: 'x' }), /unknown key "tenant"/);
  assert.throws(() => cleanAudience({ percent: 120 }), /0 to 100/);
  assert.throws(() => cleanAudience({ from: 'tomorrow-ish' }), /ISO date/);
  assert.throws(() => cleanAudience({ tenants: ['b'] }, { tenant: 'a' }), /your own tenant/);
  assert.equal(cleanAudience({}), null);
  // stable buckets: whoever is in at 30% stays in at 60%
  const ids = Array.from({ length: 400 }, (_, i) => `p${i}`);
  const at30 = ids.filter((u) => inAudience({ percent: 30 }, { changeId: 'chg_x', userId: u }));
  assert.ok(at30.length > 80 && at30.length < 160, `about 30% (${at30.length})`);
  assert.ok(at30.every((u) => inAudience({ percent: 60 }, { changeId: 'chg_x', userId: u })));
  assert.equal(bucket('chg_x', 'p1'), bucket('chg_x', 'p1'));
  // over HTTP (approvals are on: the owner's request, another owner approves)
  const olga = await sess('olga');
  const p = await personal('olga', 'Only some');
  assert.equal((await call('POST', `/v1/admin/changes/${p.id}/global`, { audience: { percent: 10, regions: ['eu'] } }, olga)).status, 400);
  assert.equal((await call('POST', `/v1/admin/changes/${p.id}/global`, { tenants: ['a'] }, olga)).status, 400, 'unknown fields are refused, not ignored');
  await call('POST', `/v1/admin/changes/${p.id}/global`, { audience: { percent: 0 } }, olga);
  await call('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version }, await sess('otto'));
  const g = (await call('GET', '/v1/admin/changes?project=gov', undefined, A)).data.changes.find((c) => c.title === 'Only some' && c.scope === 'global');
  assert.deepEqual(g.audience, { percent: 0 });
  const has = async (token) => (await listOf(token)).some((c) => c.id === g.id);
  assert.equal(await has(await sess('sam')), false, '0%: nobody');
  assert.equal(await has(olga), true, 'its author still has it'); assert.equal(await has(await sess('tess')), true, 'owners see every rollout');
  // ramp: audited, hooked, and the list follows
  received.length = 0;
  let r = await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { audience: { percent: 100, rules: [{ claim: 'email', endsWith: '@acme.com' }] } }, A);
  assert.equal(r.status, 200);
  assert.equal(await has(await sess('sam')), true); assert.equal(await has(await sess('ext', { email: 'ext@other.com' })), false, 'claim rules');
  assert.ok((await auditActions()).includes('change.rollout'));
  assert.ok(await until(() => received.find((x) => x.json.event === 'change.rollout')));
  r = await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { audience: { tenants: ['t1'] } }, A);
  assert.equal(await has(await sess('sam', { tenant: 't1' })), true); assert.equal(await has(await sess('sam2', { tenant: 't2' })), false);
  await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { audience: { from: new Date(Date.now() + 3600000).toISOString() } }, A);
  assert.equal(await has(await sess('sam')), false, 'not before its window opens');
  await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { audience: { until: Date.now() - 1000 } }, A);
  assert.equal(await has(await sess('sam')), false, 'nor after it closes');
  await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { audience: null }, A);
  assert.equal(await has(await sess('sam')), true, 'null: everyone again');
  assert.equal((await call('PATCH', `/v1/admin/changes/${p.id}?project=gov`, { audience: { percent: 5 } }, A)).status, 400, 'only changes for everyone have an audience');
  // a person's list never shows the audience itself (tenant ids, claim names)
  assert.equal((await listOf(await sess('sam'))).find((c) => c.id === g.id).audience, undefined);
});

await t('pushes for a change carry its version and stamp, and a spread for changes for everyone', async () => {
  const events = [];
  const token = await sess('sam');
  const ctrl = new AbortController();
  const res = await fetch(`${url}/v1/stream`, { headers: { Authorization: `Bearer ${token}`, Origin: 'http://localhost:3000' }, signal: ctrl.signal });
  (async () => { const dec = new TextDecoder(); try { for await (const chunk of res.body) { const s = dec.decode(chunk); for (const m of s.matchAll(/event: changes\ndata: (.*)\n/g)) events.push(JSON.parse(m[1])); } } catch (_) {} })();
  await new Promise((r) => setTimeout(r, 200));
  const g = (await call('GET', '/v1/admin/changes?project=gov', undefined, A)).data.changes.find((c) => c.title === 'Only some' && c.scope === 'global');
  await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { title: 'Only some (renamed)' }, A);
  const ev = await until(() => events.find((e) => e.id === g.id));
  ctrl.abort();
  assert.ok(ev, 'pushed');
  const cur = await app.changes.get(g.id);
  assert.equal(ev.scope, 'global'); assert.equal(ev.version, cur.current_version); assert.equal(ev.stamp, cur.updated_at);
  assert.ok(ev.spreadMs >= 3000, `spreadMs ${ev.spreadMs}`);
  const listed = (await listOf(token)).find((c) => c.id === g.id);
  assert.equal(listed.updatedAt, ev.stamp, 'the list says the same stamp, so a browser holding it can skip the refetch');
});

await t('an automatic repair of a change for everyone goes through approvals and waits as a held repair', async () => {
  const p = await personal('olga', 'Big amounts');
  await call('POST', `/v1/admin/changes/${p.id}/global`, {}, await sess('olga'));
  await call('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version }, await sess('otto'));
  const g = (await call('GET', '/v1/admin/changes?project=gov', undefined, A)).data.changes.find((c) => c.title === 'Big amounts' && c.scope === 'global');
  received.length = 0;
  const r = await call('POST', `/v1/changes/${g.id}/health`, { status: 'broken', version: 1, url: 'http://localhost:3000/orders', missing: [{ selector: '.gone' }], snapshot: '<main><p>hello</p></main>' }, await sess('sam'));
  assert.equal(r.data.repairing, true, JSON.stringify(r.data));
  const rec = await until(async () => JSON.parse((await app.db.kvGet(`pending:${g.id}`)) || 'null'));
  assert.ok(rec, 'a request waits for approval');
  assert.equal(rec.requestedBy, 'liquid'); assert.equal(rec.kind, 'version');
  assert.equal(await app.db.kvGet(`repair-held:${g.id}`), String(rec.version));
  assert.equal((await app.changes.get(g.id)).current_version, 1, 'the old version still runs');
  assert.ok(await until(() => received.find((x) => x.json.event === 'repair.held')));
  // any owner can approve Liquid's own request; the repaired version goes live and the hold ends
  const a = await call('POST', `/v1/admin/changes/${g.id}/approve`, { version: rec.version }, await sess('olga'));
  assert.equal(a.data.applied, true);
  const c = await app.changes.get(g.id);
  assert.equal(c.current_version, rec.version); assert.equal(c.status, 'active'); assert.equal(await app.db.kvGet(`repair-held:${g.id}`), null);
});

await t('hooks: a receiver that fails gets the event again later, strictly in order (A1); each delivery is sent once', async () => {
  // whatever earlier tests queued is delivered first
  await new Promise((r) => setTimeout(r, 150)); await app.hooks.deliverDue({ wait: true });
  hookStatus = 500; received.length = 0;
  await call('POST', '/v1/admin/users/nobody-here/deprovision?project=gov', undefined, A).catch(() => {});
  const g = (await call('GET', '/v1/admin/changes?project=gov', undefined, A)).data.changes.find((c) => c.scope === 'global');
  await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { title: 'Hook retry' }, A);
  const row = await until(() => app.db.get("SELECT * FROM hook_outbox WHERE project = 'gov' AND event = 'change.updated' AND attempts >= 1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1"));
  assert.ok(row, 'the failed delivery waits for another attempt');
  assert.ok(row.next_at > Date.now(), 'with a backoff');
  // a later event to the same receiver waits behind it (it is not sent before the failed one gets through)
  await call('PATCH', `/v1/admin/changes/${g.id}?project=gov`, { title: 'Hook retry 2' }, A);
  const later = await until(() => app.db.get("SELECT * FROM hook_outbox WHERE project = 'gov' AND event = 'change.updated' AND created_at >= ? AND id <> ? ORDER BY created_at DESC LIMIT 1", row.created_at, row.id));
  assert.ok(later, 'the second update is queued');
  for (let i = 0; i < 3; i++) { await app.hooks.deliverDue({ wait: true }); await new Promise((r) => setTimeout(r, 30)); }
  const held = await app.db.get('SELECT status, attempts FROM hook_outbox WHERE id = ?', later.id);
  assert.equal(held.status, 'pending'); assert.equal(held.attempts, 0, 'not even tried while an older delivery to the receiver fails');
  assert.equal(received.filter((x) => x.headers['x-liquid-delivery'] === later.id).length, 0);
  hookStatus = 200;
  await app.db.run('UPDATE hook_outbox SET next_at = 0 WHERE id = ?', row.id);
  await Promise.all([app.hooks.deliverDue(), app.hooks.deliverDue(), app.hooks.deliverDue()]);
  await until(async () => (await app.db.get('SELECT status FROM hook_outbox WHERE id = ?', later.id)).status === 'sent');
  const ids = received.filter((x) => x.headers['x-liquid-delivery'] === row.id);
  assert.equal(ids.filter((x) => x.json.event === 'change.updated').length, 2, 'one failed attempt, then exactly one more');
  assert.equal(ids[0].json.id, ids[1].json.id, 'the event id is the same on the retry');
  // in order: the retried one first, then the later one; seq counts up
  const order = received.map((x) => x.headers['x-liquid-delivery']).filter((x) => x === row.id || x === later.id);
  assert.deepEqual(order, [row.id, row.id, later.id]);
  const last = received.find((x) => x.headers['x-liquid-delivery'] === later.id).json;
  assert.ok(Number.isInteger(ids[0].json.seq) && last.seq > ids[0].json.seq, `seq ${ids[0].json.seq} then ${last.seq}`);
  assert.equal(last.data.title, 'Hook retry 2');
  const list = (await call('GET', '/v1/admin/hooks?project=gov', undefined, A)).data.deliveries;
  const d = list.find((x) => x.id === row.id);
  assert.ok(d && d.status === 'sent' && d.attempts === 1, JSON.stringify(d));
  assert.ok(d.hook && d.eventId === ids[0].json.id && d.seq === ids[0].json.seq, JSON.stringify(d));
});

await t('person.deprovisioned and person.erased reach the hooks', async () => {
  received.length = 0;
  await sess('leaver');
  assert.equal((await call('POST', '/v1/admin/users/leaver/deprovision?project=gov', undefined, A)).status, 200);
  await sess('eraseme');
  assert.equal((await call('DELETE', '/v1/admin/users/eraseme?project=gov', undefined, A)).status, 200);
  assert.ok(await until(() => ['person.deprovisioned', 'person.erased'].every((e) => hookEvents().includes(e))), hookEvents().join());
  assert.equal(received.find((x) => x.json.event === 'person.erased').json.data.person, 'eraseme');
});

await t('the dashboard: framing follows dashboard.frameAncestors, and the page carries the brand and sign-in URL', async () => {
  const res = await fetch(`${url}/dashboard`);
  const html = await res.text();
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /frame-ancestors https:\/\/admin\.acme\.example/); assert.equal(res.headers.get('x-frame-options'), null);
  assert.match(csp, /img-src 'self' data: https:\/\/cdn\.acme\.example/, 'the brand icon can load');
  assert.match(html, /<title>Acme Assist<\/title>/); assert.match(html, /<meta name="liquid-brand-name" content="Acme Assist">/);
  assert.match(html, /<meta name="liquid-signin-url" content="https:\/\/sso\.acme\.example\/login">/);
  const cfgRes = await call('GET', '/v1/admin/config?project=gov', undefined, A);
  assert.deepEqual(cfgRes.data.brand, { name: 'Acme Assist', icon: 'https://cdn.acme.example/icon.svg' }); assert.equal(cfgRes.data.policy.approvals, 1);
  assert.deepEqual((await call('GET', '/v1/admin/overview?project=gov', undefined, A)).data.brand, { name: 'Acme Assist', icon: 'https://cdn.acme.example/icon.svg' });
  assert.equal((await call('GET', '/v1/admin/overview?project=plain', undefined, A)).data.brand, null, 'per project');
});

await t('older records move to their tables: audit entries and revocations kept as kv keys still count', async () => {
  assert.ok(await until(() => app.db.kvGet('migrated:kv-v1')), 'moved');
  const entries = (await call('GET', '/v1/admin/audit?project=gov&limit=1000', undefined, A)).data.entries;
  assert.ok(entries.some((e) => e.target === 'chg_old' && e.by === 'olga'), 'the old entry is in the log');
  assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'audit:%' OR key LIKE 'revoked:%'")).n, 0);
  assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM liquid_revocations WHERE user_id = 'gone'")).n, 1);
  // paging with the cursor: two pages, no overlap
  const p1 = (await call('GET', '/v1/admin/audit?project=gov&limit=3', undefined, A)).data;
  const p2 = (await call('GET', `/v1/admin/audit?project=gov&limit=3&before=${encodeURIComponent(p1.nextBefore)}`, undefined, A)).data;
  assert.equal(p1.entries.length, 3); assert.ok(p2.entries.length >= 1);
  assert.ok(p2.entries[0].at <= p1.entries[2].at);
  assert.equal(new Set([...p1.entries, ...p2.entries].map((e) => JSON.stringify(e))).size, p1.entries.length + p2.entries.length);
});

await t('deleting a change drops exactly its bookkeeping keys; undoing a version drops its language key', async () => {
  const p = await personal('olga', 'Keys');
  await app.db.kvSet(`lang:${p.id}:1`, 'en'); await app.db.kvSet(`soft-broken:${p.id}:1`, '{}'); await app.db.kvSet(`repair-held:${p.id}`, '2'); await app.db.kvSet(`pending:${p.id}`, '{}');
  await app.db.kvSet('lang:chg_other:1', 'en');
  const v2 = await app.changes.saveProposal({ project: 'gov', userId: 'olga', changeId: p.id, change: { title: 'Keys', summary: 's', routes: ['**'], css: '', js: '', anchors: [], checks: [] }, reason: 'refined', runId: null, intent: '' });
  await app.db.kvSet(`lang:${p.id}:${v2.version}`, 'de');
  await app.changes.discard(p.id, v2.version);
  assert.equal(await app.db.kvGet(`lang:${p.id}:${v2.version}`), null);
  await app.changes.remove(p.id);
  for (const k of [`lang:${p.id}:1`, `soft-broken:${p.id}:1`, `repair-held:${p.id}`, `pending:${p.id}`]) assert.equal(await app.db.kvGet(k), null, k);
  assert.equal(await app.db.kvGet('lang:chg_other:1'), 'en', 'others stay');
});

await t('schedules: one timer for all of them fires a function when its time comes', async () => {
  const saved = await app.changes.saveProposal({ project: 'gov', userId: 'olga', change: { title: 'Digest', summary: 's', routes: ['**'], css: '', js: '', anchors: [], checks: [], server: [{ name: 'digest', code: 'return 7', schedule: '*/5 * * * *' }] }, reason: 'created', runId: null, intent: '' });
  await app.changes.activate(saved.id, saved.version);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 6 * 60000; // six minutes on: the next */5 has come
    await app.functions.schedule(saved.id);
    const fired = await until(() => app.db.get("SELECT * FROM fn_runs WHERE change_id = ? AND trigger = 'schedule'", saved.id), 8000);
    assert.ok(fired, 'it ran'); assert.equal(fired.status, 'ok');
  } finally { Date.now = realNow; }
  const s = app.functions.listSchedules('gov').find((x) => x.changeId === saved.id);
  assert.ok(s && s.pattern === '*/5 * * * *' && Date.parse(s.next) > Date.now(), JSON.stringify(s));
  assert.equal(app.functions.countSchedules('gov'), app.functions.listSchedules('gov').length);
  await app.functions.unschedule(saved.id);
  assert.equal(app.functions.listSchedules('gov').some((x) => x.changeId === saved.id), false);
});

await t('every governance endpoint needs an owner of the project', async () => {
  const sam = await sess('sam');
  for (const [m, p] of [['GET', '/v1/admin/approvals'], ['POST', '/v1/admin/changes/x/approve'], ['POST', '/v1/admin/changes/x/reject'], ['GET', '/v1/admin/hooks']]) {
    const body = m === 'GET' ? undefined : {};
    assert.equal((await call(m, p, body, sam)).status, 403, `${m} ${p} as a person`);
    assert.equal((await call(m, p, body)).status, 401, `${m} ${p} signed out`);
  }
});

await t('a project without origins of its own accepts the base origins only, not another project\'s', async () => {
  const r = await call('POST', '/v1/session', { project: 'gov', user: { id: 'x1' } }, undefined, { Origin: 'https://walled.example.org' });
  assert.equal(r.status, 403, JSON.stringify(r.data));
  assert.equal((await call('POST', '/v1/session', { project: 'walled', user: { id: 'x1' } }, undefined, { Origin: 'https://walled.example.org' })).status, 200);
  assert.equal((await call('POST', '/v1/session', { project: 'walled', user: { id: 'x1' } })).status, 403, 'and the walled project not the base ones');
});

await t('a repair is trusted only when the page came from an owner; the JSON decides who supplied it', async () => {
  const p = await personal('sam', 'Sam\'s own');
  const snap = async (ctx, by, owner) => app.db.run('INSERT INTO snapshots (change_id, url, context, at, supplied_by, supplied_by_owner) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (change_id) DO UPDATE SET context = excluded.context, supplied_by = excluded.supplied_by, supplied_by_owner = excluded.supplied_by_owner', p.id, 'http://localhost:3000/', JSON.stringify({ url: 'http://localhost:3000/', snapshot: '<main></main>', ...ctx }), Date.now(), by, owner);
  const repair = async () => (await call('POST', `/v1/admin/changes/${p.id}/repair?project=gov`, {}, A)).data;
  await snap({ suppliedBy: 'sam', suppliedByOwner: false }, 'sam', 0);
  assert.equal((await repair()).trusted, false, 'a person\'s own change, their own page: not an owner\'s');
  // a 0.4.x server replaced the snapshot (its JSON) and left the columns of an owner's earlier one
  await snap({ suppliedBy: 'sam', suppliedByOwner: false }, 'olga', 1);
  assert.equal((await repair()).trusted, false);
  await snap({ suppliedBy: 'olga', suppliedByOwner: true }, 'olga', 1);
  assert.equal((await repair()).trusted, true);
  await snap({ suppliedBy: 'olga', suppliedByOwner: true }, 'sam', 0);
  assert.equal((await repair()).trusted, false, 'columns that disagree withdraw the trust');
});

await t('hiding a change pushes to that person only, forced; a refetch after a push reads a stale cached list again', async () => {
  const g = (await call('GET', '/v1/admin/changes?project=gov', undefined, A)).data.changes.find((c) => c.scope === 'global' && c.enabled);
  const events = []; const token = await sess('hid');
  const ctrl = new AbortController();
  const res = await fetch(`${url}/v1/stream`, { headers: { Authorization: `Bearer ${token}`, Origin: 'http://localhost:3000' }, signal: ctrl.signal });
  (async () => { const dec = new TextDecoder(); try { for await (const chunk of res.body) for (const m of dec.decode(chunk).matchAll(/event: changes\ndata: (.*)\n/g)) events.push(JSON.parse(m[1])); } catch (_) {} })();
  await new Promise((r) => setTimeout(r, 150));
  await call('PATCH', `/v1/changes/${g.id}`, { hidden: true }, token);
  const ev = await until(() => events.find((e) => e.id === g.id));
  ctrl.abort();
  assert.equal(ev.force, true); assert.equal(ev.spreadMs, undefined, 'only this person: no spread');
  await call('PATCH', `/v1/changes/${g.id}`, { hidden: false }, token);
  // a stale copy: the database moves on without this server hearing of it (another server wrote it)
  const sam = await sess('sam');
  await listOf(sam);
  const stamp = Date.now() + 5;
  await app.db.run("UPDATE changes SET title = 'Written elsewhere', updated_at = ? WHERE id = ?", stamp, g.id);
  assert.notEqual((await listOf(sam)).find((c) => c.id === g.id).title, 'Written elsewhere', 'the cached copy is stale');
  const fresh = (await call('GET', `/v1/changes?after=${stamp}&change=${g.id}`, undefined, sam)).data.changes.find((c) => c.id === g.id);
  assert.equal(fresh.title, 'Written elsewhere'); assert.equal(fresh.updatedAt, stamp);
  assert.equal((await listOf(sam)).find((c) => c.id === g.id).title, 'Written elsewhere', 'and the copy is current for everyone after');
});

await t('approvals and imports keep a change for everyone switched off when it was', async () => {
  const exp = { origin: 'stg2', changes: [{ id: 'off1', title: 'Off by default', summary: 'x', enabled: false, version: { routes: ['**'], css: '.o{color:olive}', js: '', anchors: [], checks: [] } }] };
  assert.equal((await call('POST', '/v1/admin/project/import?project=gov', exp, A)).data.pending, 1);
  const id = JSON.parse(await app.db.kvGet('import:gov:stg2:off1')).id;
  await call('POST', `/v1/admin/changes/${id}/approve`, { version: 1 }, await sess('otto'));
  const c = await app.changes.get(id);
  assert.equal(c.status, 'active'); assert.equal(c.enabled, 0, 'still off after approval');
  // an owner switched a change for everyone off; a new version approved later doesn't switch it back on
  await call('PATCH', `/v1/admin/changes/${id}?project=gov`, { enabled: true }, A);
  const exp2 = { origin: 'stg2', changes: [{ id: 'off1', title: 'Off by default', summary: 'x', version: { routes: ['**'], css: '.o{color:navy}', js: '', anchors: [], checks: [] } }] };
  await call('PATCH', `/v1/admin/changes/${id}?project=gov`, { enabled: false }, A);
  assert.equal((await call('POST', '/v1/admin/project/import?project=gov', exp2, A)).data.pending, 1);
  await call('POST', `/v1/admin/changes/${id}/approve`, { version: 2 }, await sess('otto'));
  assert.equal((await app.changes.get(id)).current_version, 2); assert.equal((await app.changes.get(id)).enabled, 0);
  // and an import after an approved update is not a conflict
  const exp3 = { origin: 'stg2', changes: [{ id: 'off1', title: 'Off by default', summary: 'x', version: { routes: ['**'], css: '.o{color:teal}', js: '', anchors: [], checks: [] } }] };
  const r3 = (await call('POST', '/v1/admin/project/import?project=gov', exp3, A)).data;
  assert.equal(r3.conflicts.length, 0, JSON.stringify(r3)); assert.equal(r3.pending, 1);
});

await t('LIQUID_MIN_CLIENT_VERSION never turns away the dashboard\'s own requests; the page says the version', async () => {
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-governance-min-'));
  const app2 = await createLiquidServer(resolveConfig({ project: 'm', origins: ['http://localhost:*'], identity: { mode: 'open', owners: ['o'] }, client: { minVersion: '99.0.0' }, ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: d2, env: { LIQUID_DATA_DIR: d2 } }), { log: quiet });
  const u2 = await app2.listen(0, '127.0.0.1');
  const post = (origin) => fetch(`${u2}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ user: { id: 'o' } }) });
  assert.equal((await post(new URL(u2).origin)).status, 200, 'same origin: the dashboard');
  assert.equal((await post('http://localhost:3000')).status, 426, 'an old copy of liquid.js elsewhere');
  assert.match(await (await fetch(`${u2}/dashboard`)).text(), /<meta name="liquid-version" content="[^"]+">/);
  await app2.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
});

await t('rolling upgrade: audit entries an older server writes after the move still count, and move on the next pass', async () => {
  await app.moveOlderRecords({ force: true }); await app.moveOlderRecords({ force: true }); // nothing left: reads use the table alone
  assert.equal(await app.db.kvGet('legacy:found'), '0');
  await app.db.run('INSERT INTO kv (key, value) VALUES (?, ?)', `audit:gov:${String(Date.now()).padStart(15, '0')}:late1`, JSON.stringify({ at: Date.now(), action: 'change.delete', target: 'chg_late', by: 'olga', tenant: null, detail: {} }));
  await app.moveOlderRecords({ force: true });
  assert.equal(await app.db.kvGet('legacy:found'), '1', 'it found one: older servers may still be writing');
  const entries = (await call('GET', '/v1/admin/audit?project=gov&limit=1000', undefined, A)).data.entries;
  assert.ok(entries.some((e) => e.target === 'chg_late'));
  await app.db.run('INSERT INTO kv (key, value) VALUES (?, ?)', `audit:gov:${String(Date.now()).padStart(15, '0')}:late2`, JSON.stringify({ at: Date.now(), action: 'change.delete', target: 'chg_later', by: 'olga', tenant: null, detail: {} }));
  assert.ok((await call('GET', '/v1/admin/audit?project=gov&limit=1000', undefined, A)).data.entries.some((e) => e.target === 'chg_later'), 'merged from kv while that is so');
  await app.moveOlderRecords({ force: true }); await app.moveOlderRecords({ force: true });
  assert.equal(await app.db.kvGet('legacy:found'), '0');
  assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM liquid_audit WHERE target IN ('chg_late', 'chg_later')")).n, 2);
});

await t('privacy.redact "!tokens" is accepted (config and LIQUID_REDACT)', async () => {
  assert.deepEqual(resolveConfig({ privacy: { redact: ['emails', '!tokens'] } }, { cwd: dir, env: {} }).privacy.redact, ['emails', '!tokens']);
  assert.deepEqual(resolveConfig({}, { cwd: dir, env: { LIQUID_REDACT: 'phones,!tokens' } }).privacy.redact, ['phones', '!tokens']);
});

await t('erasing someone takes their id out of the audit log and the hook outbox (the erasure stays, under a pseudonym)', async () => {
  received.length = 0;
  const tess = await sess('tess');
  const p = await personal('tess', 'Shared tweak');
  await call('POST', `/v1/admin/changes/${p.id}/global`, {}, tess);
  await call('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version }, await sess('otto'));
  await until(() => received.some((x) => x.json.event === 'change.global' && x.json.actor === 'tess'));
  assert.ok((await app.db.get("SELECT COUNT(*) AS n FROM liquid_audit WHERE actor = 'tess'")).n > 0);
  assert.equal((await call('DELETE', '/v1/admin/users/tess?project=gov', undefined, A)).status, 200);
  const mentions = (txt) => /(^|[^\w@.-])tess(?=$|[^\w@.-])/.test(String(txt));
  // (person.erased carries the id until it is delivered)
  await until(async () => !(await app.db.all("SELECT body FROM hook_outbox WHERE event = 'person.erased'")).some((x) => mentions(x.body)));
  assert.equal((await app.db.all('SELECT actor, target, detail FROM liquid_audit')).filter((x) => [x.actor, x.target, x.detail].some(mentions)).length, 0);
  const left = (await app.db.all('SELECT event, body FROM hook_outbox')).filter((x) => mentions(x.body));
  assert.deepEqual(left.map((x) => x.event), [], JSON.stringify(left.map((x) => x.body)));
  const erasedEntry = (await call('GET', '/v1/admin/audit?project=gov&limit=5', undefined, A)).data.entries.find((e) => e.action === 'erase person');
  assert.equal(erasedEntry.target, 'erased'); assert.equal(erasedEntry.detail.person, crypto.createHash('sha256').update('tess').digest('hex').slice(0, 16));
  assert.equal(received.find((x) => x.json.event === 'person.erased').json.data.person, 'tess', 'the receiver was told who, once');
});

await app.close({ delayMs: 0, timeoutMs: 500, runDrainMs: 0 });
side.close();
console.log(`governance: ${n} groups passed`);
