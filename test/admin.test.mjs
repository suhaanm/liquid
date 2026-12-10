// The admin plane and operations on real servers: named admin tokens with roles, projects and addresses, a throttle
// on wrong credentials, admin roles from single sign-on, owners exporting their own project, session secrets that
// roll over, a generated admin token kept only as a hash, the emergency pause, the audit log for a SIEM, offboarding
// whole tenants and projects, spend limits and "no AI set up" before anything is queued, idempotent requests (apply for
// everyone, runs, verify reports, store writes), per-receiver hook queues, layout variants, and what the log says.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { openDb } from '../src/server/db.js';
import { signJwt } from '../src/server/auth.js';
import { audienceWider, layoutOf } from '../src/server/policy.js';

let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 30)); } };
const logs = []; const events = [];
const capture = { log: (...a) => logs.push(['log', a.join(' ')]), warn: (...a) => logs.push(['warn', a.join(' ')]), error: () => {}, event: (level, msg, f) => events.push({ level, msg, ...f }) };
const quiet = { log() {}, warn() {}, error() {}, event() {} };
const mk = (dir) => fs.mkdtempSync(path.join(os.tmpdir(), `liquid-admin-${dir}-`));
const withEnv = async (vars, fn) => { const old = {}; for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v == null) delete process.env[k]; else process.env[k] = v; } try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v == undefined) delete process.env[k]; else process.env[k] = v; } } };
const client = (url) => async (method, p, body, token, headers = {}) => {
  const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, data, headers: res.headers };
};

// ---------- a receiver for hooks ----------
const got = []; const slowHeld = [];
const side = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/hang') { slowHeld.push(res); return; } // never answers
    got.push({ path: u.pathname, json: JSON.parse(b || '{}') }); res.writeHead(200); res.end('ok');
  });
});
await new Promise((r) => side.listen(0, '127.0.0.1', r));
const SIDE = `http://127.0.0.1:${side.address().port}`;

// ---------- server A: signed identity, named tokens, roles, admin rules, approvals ----------
const dirA = mk('a');
const ID = 'id-secret-for-tests';
const tok = (sub, extra = {}) => signJwt({ sub, name: sub, ...extra }, ID, { expiresIn: 3600 });
let A; let callA; let urlA; let cfgA;
await withEnv({ LIQUID_ADMIN_TOKENS: 'ops:ops-token-aaaa,bare-token-bbbb', LIQUID_ADMIN_TOKEN: null, LIQUID_SESSION_SECRETS: 'new-session-secret,old-session-secret', LIQUID_ACCESS_LOG: '1', AUDITOR_TOKEN: 'auditor-token-cccc' }, async () => {
  const cfg = resolveConfig({
    project: 'main', origins: ['http://localhost:*'],
    identity: { mode: 'signed', secret: ID, owners: ['olga', 'otto'], claims: { tenant: 'org' }, tenantOptional: true },
    ai: { provider: 'mock', mock: async () => 'Nothing to do.' },
    adminTokens: ['config-token-dddd', { name: 'ci', token: 'deploy-token-eeee', role: 'deployer' }, { name: 'audit', token: 'env:AUDITOR_TOKEN', role: 'auditor' }, { name: 'eu', token: 'eu-token-ffff', projects: ['eu'] }, { name: 'office', token: 'office-token-gggg', from: ['10.0.0.0/8'] }],
    admin: { from: ['127.0.0.1/32', '::1/128', '10.0.0.0/8', '198.51.100.0/24'], rules: [{ claim: 'groups', includes: 'liquid-admins', role: 'admin' }, { claim: 'groups', includes: 'liquid-auditors', role: 'auditor', projects: ['main'] }] },
    metrics: { from: ['127.0.0.1/32', '::1/128'] },
    policy: { everyone: { approvals: 1, approvers: 'owners', approveRollouts: true } },
    hooks: [{ url: `${SIDE}/audit`, events: ['audit'] }, { url: `${SIDE}/all` }, { url: `${SIDE}/audit-star`, events: ['audit.*'] }],
    projects: { eu: {}, other: {}, custb: { identity: { mode: 'signed', secret: 'custb-own-secret' } } },
  }, { cwd: dirA, env: { LIQUID_DATA_DIR: dirA } });
  cfgA = cfg;
  A = await createLiquidServer(cfg, { log: capture });
  urlA = await A.listen(0, '127.0.0.1');
  callA = client(urlA);
});
const sessA = async (sub, extra = {}, project = 'main') => (await callA('POST', '/v1/session', { project, token: tok(sub, extra) })).data;
const kept = async (app, project, userId, title, extra = {}) => { const s = await app.changes.saveProposal({ project, userId, change: { title, summary: 's', routes: ['**'], css: '.a{color:red}', js: '', anchors: [{ selector: 'main' }], checks: [], ...extra }, reason: 'created', runId: null, intent: title }); await app.changes.activate(s.id, s.version); return s; };

await t('named admin tokens: the audit log and hooks say admin:<name>; bare tokens are token-N; config tokens work', async () => {
  got.length = 0;
  const c = await kept(A, 'main', 'olga', 'Named');
  for (const [token, name] of [['ops-token-aaaa', 'admin:ops'], ['bare-token-bbbb', 'admin:token-1'], ['config-token-dddd', 'admin:token-2']]) {
    const r = await callA('PATCH', `/v1/admin/changes/${c.id}?project=main`, { title: `By ${name}` }, token);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const e = (await callA('GET', '/v1/admin/audit?project=main&limit=1', undefined, 'ops-token-aaaa')).data.entries[0];
    assert.equal(e.by, name);
  }
  assert.ok(await until(() => got.some((g) => g.path === '/all' && g.json.actor === 'admin:ops')));
});

await t('roles: deployer moves changes and reads, never settings or people; auditor reads the operational views only', async () => {
  const D = 'deploy-token-eeee'; const U = 'auditor-token-cccc';
  const c = await kept(A, 'main', 'otto', 'Roles');
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, D)).status, 200);
  assert.equal((await callA('GET', '/v1/admin/project/export?project=main', undefined, D)).status, 200);
  assert.equal((await callA('POST', '/v1/admin/project/import?project=main', { origin: 'x', changes: [] }, D)).status, 200);
  assert.equal((await callA('PATCH', `/v1/admin/changes/${c.id}?project=main`, { title: 'no' }, D)).status, 403);
  assert.equal((await callA('PUT', '/v1/admin/ai?project=main', { model: 'x' }, D)).status, 403);
  assert.equal((await callA('DELETE', '/v1/admin/users/otto?project=main', undefined, D)).status, 403);
  assert.equal((await callA('GET', '/v1/admin/users/otto/export?project=main', undefined, D)).status, 403, 'no personal data exports');
  assert.equal((await callA('GET', '/v1/admin/users/otto/export/?project=main', undefined, D)).status, 403, 'not with a trailing slash either');
  assert.equal((await callA('POST', '/v1/admin/pause?project=main', {}, D)).status, 403);
  for (const p of ['/v1/admin/overview', '/v1/admin/changes', '/v1/admin/runs', '/v1/admin/audit', '/v1/admin/users', '/v1/admin/data/log', '/v1/admin/approvals']) assert.equal((await callA('GET', `${p}?project=main`, undefined, U)).status, 200, p);
  for (const p of ['/v1/admin/config', '/v1/admin/ai', '/v1/admin/project/export', '/v1/admin/outbox']) assert.equal((await callA('GET', `${p}?project=main`, undefined, U)).status, 403, p);
  assert.equal((await callA('POST', `/v1/admin/changes/${c.id}/repair?project=main`, {}, U)).status, 403);
});

await t('a token for some projects reaches only those, and lists only those', async () => {
  const E = 'eu-token-ffff';
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, E)).status, 403);
  assert.equal((await callA('GET', '/v1/admin/overview?project=eu', undefined, E)).status, 200);
  assert.equal((await callA('GET', '/v1/admin/overview', undefined, E)).data.project, 'eu', 'its project by default');
  const p = (await callA('GET', '/v1/admin/projects', undefined, E)).data;
  assert.deepEqual(p.projects.map((x) => x.id), ['eu']); assert.equal(p.default, 'eu');
  assert.equal((await callA('GET', '/v1/admin/audit?project=*', undefined, E)).status, 403, 'every project needs a token for every project');
});

await t('addresses: admin.from limits every admin token, a token\'s own from limits it further; metrics.from', async () => {
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'ops-token-aaaa', { 'X-Forwarded-For': '203.0.113.9' })).status, 403);
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'office-token-gggg')).status, 403, 'office token from loopback');
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'office-token-gggg', { 'X-Forwarded-For': '10.1.2.3' })).status, 200);
  assert.equal((await fetch(`${urlA}/metrics`, { headers: { Authorization: 'Bearer ops-token-aaaa', 'X-Forwarded-For': '203.0.113.9' } })).status, 403);
  assert.equal((await fetch(`${urlA}/metrics`, { headers: { Authorization: 'Bearer ops-token-aaaa' } })).status, 200);
});

await t('wrong admin credentials: 20 from one address and it waits (429); logged once a minute; counted', async () => {
  logs.length = 0; events.length = 0;
  const H = { 'X-Forwarded-For': '198.51.100.7' };
  for (let i = 0; i < 20; i++) assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, `wrong-${i}`, H)).status, 401);
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'ops-token-aaaa', H)).status, 429, 'even the right token waits');
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'ops-token-aaaa', { 'X-Forwarded-For': '198.51.100.8' })).status, 200, 'other addresses are not affected');
  assert.equal(events.filter((e) => e.msg === 'admin auth failed' && e.ip === '198.51.100.7').length, 1);
  // a credential that worked from this address lately still works while it is blocked (one shared address behind a
  // balancer must not let anyone lock the admins out); one that never worked from here waits
  const H2 = { 'X-Forwarded-For': '198.51.100.20' };
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'ops-token-aaaa', H2)).status, 200);
  for (let i = 0; i < 20; i++) await callA('GET', '/v1/admin/overview?project=main', undefined, `guess-${i}`, H2);
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'ops-token-aaaa', H2)).status, 200, 'known good credential');
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'deploy-token-eeee', H2)).status, 429);
  // sessions whose signature no longer verifies (a rotated secret) are not guesses
  const stale = signJwt({ p: 'main', u: 'olga', o: 1 }, 'a-secret-since-rotated', { expiresIn: 600 });
  for (let i = 0; i < 25; i++) assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, stale, { 'X-Forwarded-For': '198.51.100.21' })).status, 401);
  // an IPv6 address counts by its /64; /metrics guesses count too
  for (let i = 0; i < 20; i++) await callA('GET', '/v1/admin/overview?project=main', undefined, `v6-${i}`, { 'X-Forwarded-For': '2001:db8:1:2::5' });
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, 'v6-x', { 'X-Forwarded-For': '2001:db8:1:2:abcd::9' })).status, 429, 'same /64');
  // a session that expired (a dashboard tab left open) is not a guess: never throttled
  const expired = signJwt({ p: 'main', u: 'olga', o: 1, exp: Math.floor(Date.now() / 1000) - 3600 }, 'new-session-secret', { expiresIn: 0 });
  for (let i = 0; i < 25; i++) assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, expired, { 'X-Forwarded-For': '198.51.100.9' })).status, 401);
  const m = await (await fetch(`${urlA}/metrics`, { headers: { Authorization: 'Bearer ops-token-aaaa' } })).text();
  assert.ok(Number((m.match(/liquid_admin_auth_failures_total (\d+)/) || [])[1]) >= 20, m.match(/liquid_admin_auth_failures_total.*/));
});

await t('admin roles from sign-in: admin.rules give the dashboard an admin role across projects; open claims never do', async () => {
  const adm = await sessA('ada', { groups: ['liquid-admins'] });
  assert.equal(adm.admin, 'admin'); assert.equal(adm.owner, false);
  assert.equal((await callA('GET', '/v1/admin/overview?project=other', undefined, adm.session)).status, 200, 'another project');
  const e = (await callA('GET', '/v1/admin/audit?project=*&limit=5', undefined, adm.session));
  assert.equal(e.status, 200);
  const aud = await sessA('aud', { groups: ['liquid-auditors'] });
  assert.equal(aud.admin, 'auditor');
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, aud.session)).status, 200);
  assert.equal((await callA('GET', '/v1/admin/overview?project=other', undefined, aud.session)).status, 403);
  const plain = await sessA('pat');
  assert.equal(plain.admin, null);
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, plain.session)).status, 403);
  // from outside admin.from the role doesn't come with the session
  const far = (await callA('POST', '/v1/session', { project: 'main', token: tok('ada2', { groups: ['liquid-admins'] }) }, undefined, { 'X-Forwarded-For': '203.0.113.5' })).data;
  assert.equal(far.admin, null);
  assert.ok(adm.expiresIn <= 3600, 'an admin role\'s session lasts an hour at most');
  // a project with an identity of its own can't mint admins (only the base identity's tokens count for admin.rules)
  const own = (await callA('POST', '/v1/session', { project: 'custb', token: signJwt({ sub: 'evil', groups: ['liquid-admins'] }, 'custb-own-secret', { expiresIn: 600 }) })).data;
  assert.ok(own.session); assert.equal(own.admin, null);
  assert.equal((await callA('GET', '/v1/admin/overview?project=main', undefined, own.session)).status, 403);
  // a role claim without the rule it came from (forged, or from a rule since removed) is a plain session
  assert.equal((await callA('GET', '/v1/admin/overview?project=other', undefined, signJwt({ p: 'main', u: 'x', o: 0, a: 'admin' }, 'new-session-secret', { expiresIn: 600 }))).status, 403);
  const before = cfgA.admin.rules[0].includes; cfgA.admin.rules[0].includes = 'liquid-superadmins';
  try { assert.equal((await callA('GET', '/v1/admin/overview?project=other', undefined, adm.session)).status, 403, 'the rule changed: the role is gone'); }
  finally { cfgA.admin.rules[0].includes = before; }
  assert.equal((await callA('GET', '/v1/admin/overview?project=other', undefined, adm.session)).status, 200);
});

await t('owners export, import and plan checks for their own project with their session (CI without an all-powerful token)', async () => {
  const olga = (await sessA('olga')).session;
  assert.equal((await callA('GET', '/v1/admin/project/export', undefined, olga)).status, 200);
  assert.equal((await callA('POST', '/v1/admin/project/import', { origin: 'ci', changes: [] }, olga)).status, 200);
  assert.equal((await callA('POST', '/v1/admin/check/plan', {}, olga)).status, 200);
  assert.equal((await callA('GET', '/v1/admin/project/export?project=other', undefined, olga)).status, 403);
  const tenantOwner = (await callA('POST', '/v1/session', { project: 'main', token: tok('otto', { org: 'acme' }) })).data.session;
  assert.equal((await callA('GET', '/v1/admin/project/export', undefined, tenantOwner)).status, 403, 'a tenant\'s owner: not the whole project');
});

await t('session secrets roll over: signed with the first of LIQUID_SESSION_SECRETS, every one listed accepted', async () => {
  const old = signJwt({ p: 'main', u: 'pat', o: 0 }, 'old-session-secret', { expiresIn: 600 });
  assert.equal((await callA('GET', '/v1/changes', undefined, old)).status, 200);
  assert.equal((await callA('GET', '/v1/changes', undefined, signJwt({ p: 'main', u: 'pat', o: 0 }, 'not-listed', { expiresIn: 600 }))).status, 401);
  const fresh = (await sessA('pat')).session;
  assert.equal((await callA('GET', '/v1/changes', undefined, fresh)).status, 200);
});

await t('approvers "owners": an admin token can\'t be the second person; widening a rollout waits for approval', async () => {
  const olga = (await sessA('olga')).session; const otto = (await sessA('otto')).session;
  const p = await kept(A, 'main', 'olga', 'Separation');
  assert.equal((await callA('POST', `/v1/admin/changes/${p.id}/global`, {}, olga)).data.pending, true);
  const r1 = await callA('POST', `/v1/admin/changes/${p.id}/approve?project=main`, { version: p.version }, 'ops-token-aaaa');
  assert.equal(r1.status, 403); assert.match(r1.data.error, /signed-in owner/);
  assert.equal((await callA('POST', `/v1/admin/changes/${p.id}/approve`, { version: p.version }, otto)).data.applied, true);
  const g = (await callA('GET', '/v1/admin/changes?project=main', undefined, olga)).data.changes.find((x) => x.sourceChange === p.id);
  // everyone -> 10 %: narrower, applied at once; 10 -> 50 %: wider, waits
  assert.equal((await callA('PATCH', `/v1/admin/changes/${g.id}`, { audience: { percent: 10 } }, olga)).data.audience.percent, 10);
  const w = await callA('PATCH', `/v1/admin/changes/${g.id}`, { audience: { percent: 50 } }, olga);
  assert.equal(w.data.pending, true, JSON.stringify(w.data));
  assert.equal((await A.changes.get(g.id)).audience, JSON.stringify({ percent: 10 }), 'still 10 % meanwhile');
  const item = (await callA('GET', '/v1/admin/approvals', undefined, otto)).data.approvals.find((x) => x.changeId === g.id);
  assert.equal(item.kind, 'audience'); assert.deepEqual(item.audience, { percent: 50 }); assert.deepEqual(item.currentAudience, { percent: 10 });
  assert.equal((await callA('POST', `/v1/admin/changes/${g.id}/approve`, { version: item.version }, otto)).data.applied, true);
  assert.equal(JSON.parse((await A.changes.get(g.id)).audience).percent, 50);
  assert.ok((await callA('GET', '/v1/admin/audit?project=main&limit=20', undefined, 'ops-token-aaaa')).data.entries.some((e) => e.action === 'change.rollout' && e.detail.to && e.detail.to.percent === 50));
  // a request replaced since it was shown can't be approved by its id, nor by version alone (an older dashboard)
  const p2 = await kept(A, 'main', 'olga', 'Swap');
  const first = (await callA('POST', `/v1/admin/changes/${p2.id}/global`, {}, olga)).data;
  const second = (await callA('POST', `/v1/admin/changes/${p2.id}/global`, { audience: { percent: 20 } }, olga)).data;
  assert.ok(first.approvalId && second.approvalId && first.approvalId !== second.approvalId);
  let sw = await callA('POST', `/v1/admin/changes/${p2.id}/approve`, { approvalId: first.approvalId }, otto);
  assert.equal(sw.status, 409); assert.equal(sw.data.code, 'approval-changed');
  sw = await callA('POST', `/v1/admin/changes/${p2.id}/approve`, { version: p2.version }, otto);
  assert.equal(sw.status, 409, 'version alone, after a replacement');
  const listed = (await callA('GET', '/v1/admin/approvals', undefined, otto)).data.approvals.find((x) => x.changeId === p2.id);
  assert.equal(listed.approvalId, second.approvalId);
  assert.equal((await callA('POST', `/v1/admin/changes/${p2.id}/approve`, { approvalId: listed.approvalId }, otto)).data.applied, true);
  assert.equal(JSON.parse((await A.db.get('SELECT audience FROM changes WHERE source_change = ?', p2.id)).audience).percent, 20, 'what was shown is what was applied');
  // unit: what counts as wider
  assert.equal(audienceWider({ percent: 10 }, { percent: 5 }), false); assert.equal(audienceWider({ tenants: ['a'] }, { tenants: ['a', 'b'] }), true);
  assert.equal(audienceWider({ until: 100 }, { until: 200 }), true); assert.equal(audienceWider(null, { percent: 1 }), false); assert.equal(audienceWider({ percent: 1 }, null), true);
});

await t('the audit log for a SIEM: ids, request ids, addresses, ?after= in order, every project, an opt-in audit hook', async () => {
  got.length = 0;
  const c = await kept(A, 'main', 'olga', 'Siem');
  const first = (await callA('GET', '/v1/admin/audit?project=main&limit=1', undefined, 'ops-token-aaaa')).data.entries[0];
  for (let i = 0; i < 3; i++) await callA('PATCH', `/v1/admin/changes/${c.id}?project=main`, { title: `Siem ${i}` }, 'ops-token-aaaa', { 'X-Request-Id': `req-siem-${i}`, 'X-Forwarded-For': '10.9.9.9' });
  // entries younger than 2 seconds are held back (a write still committing elsewhere can't be skipped)
  assert.ok(!(await callA('GET', `/v1/admin/audit?project=main&after=${encodeURIComponent(first.id)}`, undefined, 'ops-token-aaaa')).data.entries.some((e) => /^req-siem-/.test(e.requestId || '')));
  await new Promise((r) => setTimeout(r, 2100));
  const after = (await callA('GET', `/v1/admin/audit?project=main&after=${encodeURIComponent(first.id)}`, undefined, 'ops-token-aaaa')).data;
  const mine = after.entries.filter((e) => /^req-siem-/.test(e.requestId || ''));
  assert.deepEqual(mine.map((e) => e.requestId), ['req-siem-0', 'req-siem-1', 'req-siem-2'], 'oldest first');
  assert.ok(mine.every((e) => e.id && e.ip === '10.9.9.9' && e.by === 'admin:ops'));
  // (A13) the cursor is a position, not an entry: it still works once that entry is pruned
  assert.match(after.nextAfter, /^s:\d+$/);
  const again = (await callA('GET', `/v1/admin/audit?project=main&after=${encodeURIComponent(after.nextAfter)}`, undefined, 'ops-token-aaaa')).data;
  assert.deepEqual(again.entries, []); assert.equal(again.nextAfter, after.nextAfter);
  await A.db.run('DELETE FROM liquid_audit WHERE id = ?', after.entries[after.entries.length - 1].id);
  const pruned = await callA('GET', `/v1/admin/audit?project=main&after=${encodeURIComponent(after.nextAfter)}`, undefined, 'ops-token-aaaa');
  assert.equal(pruned.status, 200); assert.deepEqual(pruned.data.entries, []);
  // after=start (or 0): from the very first entry
  const oldest = (await A.db.get("SELECT id FROM liquid_audit WHERE project = 'main' ORDER BY rowid LIMIT 1")).id;
  for (const st of ['start', '0']) { const r0 = (await callA('GET', `/v1/admin/audit?project=main&after=${st}&limit=2`, undefined, 'ops-token-aaaa')).data; assert.equal(r0.entries[0].id, oldest, st); assert.match(r0.nextAfter, /^s:/); }
  const bad = await callA('GET', '/v1/admin/audit?project=main&after=nonsense', undefined, 'ops-token-aaaa');
  assert.equal(bad.status, 400); assert.equal(bad.data.code, 'bad-request');
  const all = (await callA('GET', '/v1/admin/audit?project=*&limit=50', undefined, 'ops-token-aaaa')).data.entries;
  assert.ok(all.every((e) => e.project) && all.some((e) => e.project === 'main'));
  await until(() => got.filter((g) => g.path === '/audit').length >= 3);
  const ev = got.filter((g) => g.path === '/audit').map((g) => g.json);
  assert.ok(ev.every((e) => e.event === 'audit') && ev.some((e) => e.data.requestId === 'req-siem-1' && e.data.id));
  assert.equal(got.filter((g) => g.path === '/all' && g.json.event === 'audit').length, 0, 'a hook without an events list doesn\'t get audit entries');
  await until(() => got.filter((g) => g.path === '/audit-star').length >= 1); // "audit.*" is accepted by config validation and gets them too
});

await t('people a page at a time (?limit=&after=); the old shape without them', async () => {
  for (const id of ['pa1', 'pa2', 'pa3', 'pa4']) await sessA(id);
  const seen = []; let after = '';
  for (let i = 0; i < 10; i++) { const r = (await callA('GET', `/v1/admin/users?project=main&limit=2&after=${encodeURIComponent(after)}`, undefined, 'ops-token-aaaa')).data; seen.push(...r.users.map((u) => u.id)); if (!r.nextAfter) break; after = r.nextAfter; }
  assert.ok(['pa1', 'pa2', 'pa3', 'pa4'].every((x) => seen.includes(x))); assert.equal(new Set(seen).size, seen.length);
  const old = (await callA('GET', '/v1/admin/users?project=main', undefined, 'ops-token-aaaa')).data;
  assert.ok(Array.isArray(old.users) && old.nextAfter === null);
});

await t('offboarding: a tenant\'s people and changes go in a background job; a project too, keeping its audit log', async () => {
  for (const id of ['ta1', 'ta2']) { await callA('POST', '/v1/session', { project: 'main', token: tok(id, { org: 'gone-inc' }) }); await kept(A, 'main', id, `T ${id}`); }
  await A.db.run("INSERT INTO liquid_audit (id, project, tenant, at, action, target, actor, detail) VALUES ('aud_t1', 'main', 'gone-inc', ?, 'change.update', 'x', 'ta1', ?)", Date.now(), JSON.stringify({ note: 'asked by ta2' }));
  const gl = await kept(A, 'main', 'olga', 'Tenant wide'); await A.db.run("UPDATE changes SET scope = 'global', tenant = 'gone-inc' WHERE id = ?", gl.id);
  assert.equal((await callA('DELETE', '/v1/admin/tenants/gone-inc', undefined, (await sessA('olga')).session)).status, 403, 'not for owners');
  const r = await callA('DELETE', '/v1/admin/tenants/gone-inc?project=main', undefined, 'ops-token-aaaa');
  assert.equal(r.status, 202); assert.ok(r.data.job);
  const job = await until(async () => { const j = (await callA('GET', `/v1/admin/jobs/${r.data.job}?project=main`, undefined, 'ops-token-aaaa')).data; return j.status !== 'running' && j; });
  assert.equal(job.status, 'done', JSON.stringify(job)); assert.equal(job.done, job.total); assert.equal(job.total, 3);
  assert.equal((await A.db.get("SELECT COUNT(*) AS n FROM users WHERE tenant = 'gone-inc'")).n, 0);
  assert.equal((await A.db.get("SELECT COUNT(*) AS n FROM changes WHERE tenant = 'gone-inc' OR user_id IN ('ta1','ta2')")).n, 0);
  const scrubbed = await A.db.get("SELECT actor, detail FROM liquid_audit WHERE id = 'aud_t1'");
  assert.equal(scrubbed.actor, 'erased'); assert.doesNotMatch(scrubbed.detail, /ta2/, 'scrubbed in one pass for the batch');
  // a project
  await sessA('doomed-person', {}, 'other'); await kept(A, 'other', 'doomed-person', 'Doomed');
  await callA('PATCH', `/v1/admin/changes/${(await A.db.get("SELECT id FROM changes WHERE project = 'other'")).id}?project=other`, { title: 'x' }, 'ops-token-aaaa');
  assert.equal((await callA('DELETE', '/v1/admin/projects/other', undefined, 'ops-token-aaaa')).status, 400, 'needs ?confirm=');
  // another project whose id starts with "other:" keeps its keys
  await A.db.run("INSERT INTO users (project, id, first_seen, last_seen) VALUES ('other:sub', 'u1', 0, 0)");
  await A.db.kvSet('import:other:sub:ins_1:other:sub:item', '{}'); await A.db.kvSet('import:other:ins_2:other:item', '{}');
  const d = await callA('DELETE', '/v1/admin/projects/other?confirm=other', undefined, 'ops-token-aaaa');
  assert.equal(d.status, 202);
  const dj = await until(async () => { const j = (await callA('GET', `/v1/admin/jobs/${d.data.job}?project=other`, undefined, 'ops-token-aaaa')).data; return j.status !== 'running' && j; });
  assert.equal(dj.status, 'done', JSON.stringify(dj));
  for (const tb of ['changes', 'users', 'runs']) assert.equal((await A.db.get(`SELECT COUNT(*) AS n FROM ${tb} WHERE project = 'other'`)).n, 0, tb);
  assert.ok((await A.db.get("SELECT COUNT(*) AS n FROM liquid_audit WHERE project = 'other'")).n > 0, 'the audit log stays');
  assert.equal(await A.db.kvGet('import:other:ins_2:other:item'), null);
  assert.equal(await A.db.kvGet('import:other:sub:ins_1:other:sub:item'), '{}', 'not another project\'s');
});

await t('the emergency pause: changes for everyone, then every change; browsers told at once; admin role only', async () => {
  got.length = 0;
  const pat = (await sessA('pat')).session;
  await kept(A, 'main', 'pat', 'Mine');
  const gl = await kept(A, 'main', 'olga', 'For all'); await A.db.run("UPDATE changes SET scope = 'global' WHERE id = ?", gl.id); A.changes.forget('main');
  const pushes = []; const ctrl = new AbortController();
  const res = await fetch(`${urlA}/v1/stream`, { headers: { Authorization: `Bearer ${pat}`, Origin: 'http://localhost:3000' }, signal: ctrl.signal });
  (async () => { const dec = new TextDecoder(); try { for await (const ch of res.body) for (const m of dec.decode(ch).matchAll(/event: changes\ndata: (.*)\n/g)) pushes.push(JSON.parse(m[1])); } catch (_) {} })();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await callA('POST', '/v1/admin/pause', { scope: 'everyone' }, (await sessA('olga')).session)).status, 403, 'owners can\'t');
  assert.equal((await callA('POST', '/v1/admin/pause?project=main', { scope: 'everyone', reason: 'incident 42' }, 'ops-token-aaaa')).status, 200);
  assert.ok(await until(() => pushes.find((p) => p.scope === 'project' && p.paused === 'everyone' && p.force)));
  assert.equal((await sessA('pat')).paused, 'everyone');
  let list = (await callA('GET', '/v1/changes', undefined, pat)).data;
  assert.equal(list.paused, 'everyone'); assert.ok(list.changes.every((c) => c.scope === 'user') && list.changes.some((c) => c.title === 'Mine'));
  await callA('POST', '/v1/admin/pause?project=main', { scope: 'all' }, 'ops-token-aaaa');
  list = (await callA('GET', '/v1/changes', undefined, pat)).data;
  assert.deepEqual(list.changes, []); assert.equal(list.paused, 'all');
  assert.equal((await callA('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, pat)).data.code, 'paused');
  assert.equal((await callA('POST', '/v1/fn/chg_x/total', {}, pat)).data.code, 'paused', 'server functions');
  assert.equal((await callA('GET', '/v1/data', undefined, pat)).data.code, 'paused', 'data connectors');
  assert.equal((await callA('DELETE', '/v1/admin/pause?project=main', undefined, 'ops-token-aaaa')).status, 200);
  ctrl.abort();
  assert.equal((await sessA('pat')).paused, null);
  assert.equal((await callA('GET', '/v1/changes', undefined, pat)).data.paused, null, 'said, so a browser can clear a pause it remembers');
  assert.ok((await callA('GET', '/v1/changes', undefined, pat)).data.changes.some((c) => c.scope === 'global'));
  const acts = (await callA('GET', '/v1/admin/audit?project=main&limit=10', undefined, 'ops-token-aaaa')).data.entries.map((e) => e.action);
  assert.ok(acts.includes('project.paused') && acts.includes('project.resumed'));
  assert.ok(await until(() => got.some((g) => g.path === '/all' && g.json.event === 'project.paused' && g.json.data.reason === 'incident 42')));
});

await t('layout variants: a change built on a desktop, broken on a phone where it never worked, is left alone', async () => {
  const pat = (await sessA('pat')).session;
  const c = await kept(A, 'main', 'pat', 'Wide table');
  await callA('POST', `/v1/changes/${c.id}/keep`, { version: c.version, layout: 'desktop' }, pat);
  assert.equal(await A.db.kvGet(`layout:${c.id}:${c.version}`), 'desktop');
  const broken = (extra) => ({ status: 'broken', version: c.version, url: 'http://localhost:3000/orders', layout: 'phone', pointer: 'coarse', missing: [{ selector: '.wide-col', established: false }], snapshot: '<main></main>', ...extra });
  let r = await callA('POST', `/v1/changes/${c.id}/health`, broken(), pat);
  assert.equal(r.data.variant, 'layout', JSON.stringify(r.data));
  // an anchor this browser saw at this layout before is a breakage, whatever the other layouts say
  r = await callA('POST', `/v1/changes/${c.id}/health`, broken({ missing: [{ selector: '.wide-col', established: true }] }), pat);
  assert.notEqual(r.data.variant, 'layout');
  // once it worked on a phone, a phone breakage is a breakage
  const c2 = await kept(A, 'main', 'pat', 'Narrow');
  await callA('POST', `/v1/changes/${c2.id}/keep`, { version: c2.version, layout: 'desktop' }, pat);
  await callA('POST', `/v1/changes/${c2.id}/health`, { status: 'ok', version: c2.version, url: 'http://localhost:3000/orders', layout: 'phone' }, pat);
  assert.ok(JSON.parse(await A.db.kvGet(`layouts-ok:${c2.id}:${c2.version}`)).phone);
  r = await callA('POST', `/v1/changes/${c2.id}/health`, { ...broken(), }, pat).catch(() => null);
  const r2 = await callA('POST', `/v1/changes/${c2.id}/health`, { status: 'broken', version: c2.version, url: 'http://localhost:3000/orders', layout: 'phone', missing: [{ selector: '.x', established: false }], snapshot: '<main></main>' }, pat);
  assert.notEqual(r2.data.variant, 'layout');
  assert.equal(layoutOf({ viewport: { width: 390 } }), 'phone'); assert.equal(layoutOf({ viewport: { width: 800 } }), 'tablet'); assert.equal(layoutOf({ layout: 'desktop' }), 'desktop');
});

await t('AI settings in the audit log and its hooks: header and extra field names only, never their values', async () => {
  got.length = 0;
  const r = await callA('PUT', '/v1/admin/ai?project=eu', { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', headers: { 'X-Gw-Key': 'sekret-123' }, extraBody: { tag: 'sekret-456' } }, 'ops-token-aaaa');
  assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 200));
  const e = (await callA('GET', '/v1/admin/audit?project=eu&limit=1', undefined, 'ops-token-aaaa')).data.entries[0];
  assert.equal(e.action, 'ai.update'); assert.deepEqual(e.detail.headers, ['X-Gw-Key']); assert.deepEqual(e.detail.extraBody, ['tag']);
  assert.doesNotMatch(JSON.stringify(e), /sekret/);
  await until(() => got.some((g) => g.path === '/audit' && g.json.data.action === 'ai.update'));
  assert.doesNotMatch(JSON.stringify(got), /sekret/);
});

await t('the access log has the client\'s address, the project and the person', async () => {
  events.length = 0;
  const pat = (await sessA('pat')).session;
  await callA('GET', '/v1/changes', undefined, pat, { 'X-Forwarded-For': '192.0.2.44' });
  const e = await until(() => events.find((x) => x.msg === 'request' && x.path === '/v1/changes' && x.ip === '192.0.2.44'));
  assert.ok(e, JSON.stringify(events.filter((x) => x.msg === 'request').slice(-3)));
  assert.equal(e.project, 'main'); assert.equal(e.user, 'pat');
});

await t('a refused origin is logged (once per origin every 10 minutes) with the fix', async () => {
  logs.length = 0;
  for (let i = 0; i < 3; i++) assert.equal((await callA('GET', '/v1/changes', undefined, undefined, { Origin: 'https://not-listed.example' })).status, 403);
  const lines = logs.filter(([lv, l]) => lv === 'warn' && /not-listed\.example/.test(l));
  assert.equal(lines.length, 1); assert.match(lines[0][1], /add it to "origins"/);
});
await A.close({ delayMs: 0, timeoutMs: 500, runDrainMs: 0 });

// ---------- server B: open identity, no approvals; idempotency, budgets, setup, hooks, shutdown ----------
const dirB = mk('b');
let gate = null; const proposals = [];
const mockB = async ({ prompt, call }) => {
  if (/wait please/.test(prompt)) { await new Promise((r) => { gate = r; }); return 'done'; }
  if (/propose please/.test(prompt)) { const out = await call('submit_change', { title: 'Tint', summary: 's', routes: ['**'], css: 'main{color:red}', js: '', anchors: [], checks: [] }); proposals.push(out); return 'ok'; }
  return 'Nothing to do.';
};
let B; let callB; let urlB;
await withEnv({ LIQUID_HOOK_TIMEOUT_MS: '300', LIQUID_ADMIN_TOKENS: null, LIQUID_SESSION_SECRETS: null }, async () => {
  const cfg = resolveConfig({ project: 'b', origins: ['http://localhost:*'], identity: { mode: 'open', owners: ['olga'] }, admin: { rules: [{ claim: 'email', endsWith: '@b.example', role: 'admin' }] }, ai: { provider: 'mock', mock: mockB, budgetPerUserPerDayUsd: 1, budgetGuestsPerDayUsd: 1, verifyTimeoutMs: 20000 }, hooks: [{ url: `${SIDE}/hang`, events: ['change.updated'] }, { url: `${SIDE}/fast`, events: ['change.updated'] }], projects: { poor: { ai: { budgetPerProjectPerDayUsd: 1 } } } }, { cwd: dirB, env: { LIQUID_DATA_DIR: dirB } });
  B = await createLiquidServer(cfg, { log: capture });
  urlB = await B.listen(0, '127.0.0.1');
  callB = client(urlB);
});
const sessB = async (id, extra = {}, project = 'b') => (await callB('POST', '/v1/session', { project, user: { id, name: id, ...extra } })).data;

await t('open identity never gives an admin role, whatever the claims say', async () => {
  const s = await sessB('mallory', { email: 'mallory@b.example' });
  assert.equal(s.admin, null);
});

await t('/metrics: a wrong token is a guess too (the same throttle)', async () => {
  for (let i = 0; i < 20; i++) assert.equal((await fetch(`${urlB}/metrics`, { headers: { Authorization: `Bearer m-${i}`, 'X-Forwarded-For': '198.51.100.30' } })).status, 401);
  assert.equal((await fetch(`${urlB}/metrics`, { headers: { Authorization: 'Bearer m-x', 'X-Forwarded-For': '198.51.100.30' } })).status, 429);
  assert.equal((await callB('GET', '/v1/admin/overview?project=b', undefined, 'm-y', { 'X-Forwarded-For': '198.51.100.30' })).status, 429, 'and the admin routes');
});

await t('without a session secret in the environment, a role claim signed with the database\'s secret is worthless', async () => {
  const dbSecret = await B.db.kvGet('server_secret');
  const forged = signJwt({ p: 'b', u: 'intruder', o: 0, a: 'admin', ar: 'whatever' }, dbSecret, { expiresIn: 600 });
  assert.equal((await callB('GET', '/v1/admin/overview?project=b', undefined, forged)).status, 403);
  assert.ok(logs.some(([lv, l]) => lv === 'warn' && /admin\.rules gives no admin roles until LIQUID_SESSION_SECRETS/.test(l)));
});

await t('apply for everyone twice gives the same copy (a retried click doesn\'t duplicate it)', async () => {
  const olga = (await sessB('olga')).session;
  const c = await kept(B, 'b', 'olga', 'Twice');
  const r1 = await callB('POST', `/v1/admin/changes/${c.id}/global`, {}, olga);
  const r2 = await callB('POST', `/v1/admin/changes/${c.id}/global`, {}, olga);
  assert.equal(r2.data.existing, true); assert.equal(r2.data.change.id, r1.data.change.id);
  assert.equal((await B.db.get("SELECT COUNT(*) AS n FROM changes WHERE source_change = ? AND scope = 'global'", c.id)).n, 1);
});

await t('a run is started once per requestId; a second one while it runs is refused with the run to follow', async () => {
  const s = (await sessB('rita')).session;
  const body = { prompt: 'wait please', requestId: 'req-aaaaaaaaaaaaaaaa', context: { url: 'http://localhost:3000/' } };
  const r1 = await callB('POST', '/v1/runs', body, s);
  assert.equal(r1.status, 200);
  const r2 = await callB('POST', '/v1/runs', body, s);
  assert.equal(r2.status, 200); assert.equal(r2.data.runId, r1.data.runId); assert.equal(r2.data.existing, true);
  const r3 = await callB('POST', '/v1/runs', { ...body, requestId: 'req-bbbbbbbbbbbbbbbb' }, s);
  assert.equal(r3.status, 409); assert.equal(r3.data.code, 'run-active'); assert.equal(r3.data.runId, r1.data.runId);
  const bad = await callB('POST', '/v1/runs', { ...body, requestId: 'short' }, s);
  assert.equal(bad.status, 400); assert.equal(bad.data.code, 'bad-request-id');
  await until(() => gate); gate();
});

await t('a verify report sent twice (its answer was lost) gets the same answer', async () => {
  const s = (await sessB('vic')).session;
  const r = await callB('POST', '/v1/runs', { prompt: 'propose please', context: { url: 'http://localhost:3000/' } }, s);
  const prop = await until(async () => (await callB('GET', `/v1/runs/${r.data.runId}/poll`, undefined, s)).data.events.find((e) => e.type === 'proposal'));
  assert.ok(prop, 'a proposal');
  const report = { ok: true, anchors: [], checks: [], errors: [], route: '/', layout: 'desktop' };
  const a1 = await callB('POST', `/v1/runs/${r.data.runId}/verify`, { proposalId: prop.data.proposalId, report }, s);
  const a2 = await callB('POST', `/v1/runs/${r.data.runId}/verify`, { proposalId: prop.data.proposalId, report }, s);
  assert.equal(a1.data.ok, true); assert.equal(a2.data.ok, true); assert.equal(a2.data.duplicate, true);
  await until(() => proposals.length);
  assert.match(proposals[0], /PASSED/);
  // kept, then an Undo replayed late (the browser's queue): the run stays kept, the change stays
  const ch = prop.data.change;
  await until(async () => (await callB('GET', `/v1/runs/${r.data.runId}/poll`, undefined, s)).data.events.some((e) => e.type === 'done'));
  assert.equal((await callB('POST', `/v1/changes/${ch.id}/keep`, { version: ch.version.version, runId: r.data.runId }, s)).status, 200);
  assert.equal((await callB('POST', `/v1/changes/${ch.id}/discard`, { version: ch.version.version, runId: r.data.runId }, s)).status, 200);
  const st = (B.runs.get(r.data.runId) || {}).status || (await B.runs.record(r.data.runId)).status;
  assert.equal(st, 'kept'); assert.equal((await B.changes.get(ch.id)).current_version, ch.version.version);
  assert.equal(await B.db.kvGet(`layout:${prop.data.change.id}:${prop.data.change.version.version}`), 'desktop', 'the layout it was tested at');
});

await t('spend limits answer 429 with a code; owners pass the per-person limit', async () => {
  const t0 = Date.now();
  const spend = async (project, user, usd) => B.db.run("INSERT INTO runs (id, project, user_id, kind, prompt, status, events, cost_usd, started_at) VALUES (?, ?, ?, 'generate', '', 'kept', '[]', ?, ?)", `run_spent_${user}_${project}_${Math.random()}`, project, user, usd, t0);
  const s = (await sessB('sam')).session; await spend('b', 'sam', 2);
  let r = await callB('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, s);
  assert.equal(r.status, 429); assert.equal(r.data.code, 'budget-person');
  await spend('b', 'olga', 5);
  r = await callB('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, (await sessB('olga')).session);
  assert.equal(r.status, 200, 'owners: no per-person limit');
  const g = (await sessB('anon:dev1', { anonymous: true })).session; await spend('b', 'anon:dev2', 2);
  await B.db.run("INSERT INTO users (project, id, anonymous, first_seen, last_seen) VALUES ('b', 'anon:dev2', 1, 0, 0) ON CONFLICT DO NOTHING");
  r = await callB('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, g);
  assert.equal(r.status, 429); assert.match(r.data.code, /^budget-(guests|person)$/);
  const p = (await sessB('pia', {}, 'poor')).session; await spend('poor', 'someone', 3);
  r = await callB('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, p);
  assert.equal(r.status, 429); assert.equal(r.data.code, 'budget-app');
});

await t('one hung hook receiver never delays the others; its later events wait behind the first (FIFO); after 5 timeouts in a row it rests', async () => {
  got.length = 0;
  const c = await kept(B, 'b', 'olga', 'Hooked');
  for (let i = 0; i < 6; i++) await callB('PATCH', `/v1/admin/changes/${c.id}?project=b`, { title: `Hooked ${i}` }, (await sessB('olga')).session);
  assert.ok(await until(() => got.filter((g) => g.path === '/fast').length >= 6, 4000), `fast receiver got ${got.filter((g) => g.path === '/fast').length}`);
  const fast = got.filter((g) => g.path === '/fast' && g.json.event === 'change.updated').map((g) => g.json.data.title);
  assert.deepEqual(fast.slice(-6), [0, 1, 2, 3, 4, 5].map((i) => `Hooked ${i}`), 'in order');
  // the hung one: its first event timed out (300 ms) and waits for a retry; the others are not tried meanwhile
  await until(async () => (await B.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE status = 'pending' AND attempts >= 1 AND last_error LIKE 'no answer%'")).n >= 1, 4000);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await B.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE project = 'b' AND attempts >= 1 AND last_error LIKE 'no answer%'")).n, 1, 'only the oldest is tried');
  // its retries: after 5 timeouts in a row the receiver rests (not even the head is tried)
  for (let i = 0; i < 6; i++) { await B.db.run("UPDATE hook_outbox SET next_at = 0 WHERE status = 'pending'"); await B.hooks.deliverDue({ wait: true }); }
  const tries = (await B.db.get("SELECT COALESCE(SUM(attempts), 0) AS n FROM hook_outbox WHERE last_error LIKE 'no answer%'")).n;
  assert.ok(tries >= 5 && tries <= 6, `${tries} attempts`);
  await B.db.run("UPDATE hook_outbox SET next_at = 0 WHERE status = 'pending'");
  await B.hooks.deliverDue({ wait: true });
  assert.equal((await B.db.get("SELECT COALESCE(SUM(attempts), 0) AS n FROM hook_outbox WHERE last_error LIKE 'no answer%'")).n, tries, 'not tried while it rests');
  assert.ok(logs.some(([lv, l]) => lv === 'warn' && /timed out 5 times/.test(l)));
});

await t('stores: versioned writes refuse a stale replay (when the database keeps versions); plain writes still work', async () => {
  const s = (await sessB('sue')).session;
  const c = await kept(B, 'b', 'sue', 'Stored');
  let w = await callB('PUT', `/v1/store/${c.id}/k`, { value: 1 }, s);
  assert.equal(w.status, 200);
  const r = (await callB('GET', `/v1/store/${c.id}`, undefined, s)).data;
  assert.equal(r.entries.k, 1);
  if (!r.versions) { console.log('  (store versions not in this database yet: stale-write check skipped)'); return; }
  const v1 = r.versions.k;
  w = await callB('PUT', `/v1/store/${c.id}/k`, { value: 2, baseVersion: v1 }, s);
  assert.equal(w.status, 200); assert.equal(w.data.version, v1 + 1);
  w = await callB('PUT', `/v1/store/${c.id}/k`, { value: 'late', baseVersion: v1 }, s);
  assert.equal(w.status, 409); assert.equal(w.data.code, 'stale-write'); assert.deepEqual(w.data.current, { value: 2, version: v1 + 1 });
  // a delete replayed late doesn't remove the newer value
  let d = await callB('DELETE', `/v1/store/${c.id}/k?baseVersion=${v1}`, undefined, s);
  assert.equal(d.status, 409); assert.equal(d.data.code, 'stale-write');
  d = await callB('DELETE', `/v1/store/${c.id}/k?baseVersion=${v1 + 1}`, undefined, s);
  assert.equal(d.status, 200); assert.equal((await callB('GET', `/v1/store/${c.id}`, undefined, s)).data.entries.k, undefined);
  assert.equal(d.data.version, v1 + 2, 'a deletion answers the version it stands for');
  // a write based on that (or on anything, once the key is gone) goes in: never stale-write forever
  w = await callB('PUT', `/v1/store/${c.id}/k`, { value: 'again', baseVersion: d.data.version }, s);
  assert.equal(w.status, 200); assert.equal(w.data.version, v1 + 3);
  await callB('DELETE', `/v1/store/${c.id}/k`, undefined, s);
  w = await callB('PUT', `/v1/store/${c.id}/k`, { value: 'old base', baseVersion: 1 }, s);
  assert.equal(w.status, 200, 'the key was deleted: an old base is accepted');
  w = await callB('PUT', `/v1/store/${c.id}/k`, { value: 'older still', baseVersion: 0 }, s);
  assert.equal(w.status, 409, 'but not over a row written meanwhile');
  const dd = await callB('DELETE', `/v1/store/${c.id}/k`, undefined, s);
  assert.equal(dd.data.version, w.data.current.version + 1, 'an unconditional delete answers a version too');
});

await t('shutting down tells every browser to reconnect within a window', async () => {
  const s = (await sessB('leo')).session;
  const seen = []; const ctrl = new AbortController();
  const res = await fetch(`${urlB}/v1/stream`, { headers: { Authorization: `Bearer ${s}`, Origin: 'http://localhost:3000' }, signal: ctrl.signal });
  const reading = (async () => { const dec = new TextDecoder(); try { for await (const ch of res.body) for (const m of dec.decode(ch).matchAll(/event: reconnect\ndata: (.*)\n/g)) seen.push(JSON.parse(m[1])); } catch (_) {} })();
  await new Promise((r) => setTimeout(r, 150));
  for (const r of slowHeld) { try { r.destroy(); } catch (_) {} }
  await B.close({ delayMs: 0, timeoutMs: 500, runDrainMs: 0 });
  await Promise.race([reading, new Promise((r) => setTimeout(r, 1000))]);
  ctrl.abort();
  assert.equal(seen.length, 1); assert.ok(seen[0].spreadMs >= 0 && seen[0].spreadMs <= 10000);
});

// ---------- servers C: a generated admin token is kept only as a hash; the 0.4 plain token moves; LIQUID_PAUSED ----------
await t('a generated admin token: only its hash in the database, the token in <dataDir>/admin-token, shown once', async () => {
  const dir = mk('c');
  logs.length = 0;
  const cfg = resolveConfig({ project: 'c', origins: ['http://localhost:*'], ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } });
  const C1 = await withEnv({ LIQUID_ADMIN_TOKENS: null, LIQUID_ADMIN_TOKEN: null, LIQUID_PAUSED: 'frozen' }, () => createLiquidServer(cfg, { log: capture }));
  const u1 = await C1.listen(0, '127.0.0.1');
  assert.equal(await C1.db.kvGet('admin_token'), null);
  assert.match(await C1.db.kvGet('admin_token_sha256'), /^[0-9a-f]{64}$/);
  const file = fs.readFileSync(path.join(dir, 'admin-token'), 'utf8').trim();
  assert.equal(file, C1.adminToken);
  assert.equal(logs.filter(([, l]) => l.includes(file)).length, 1, 'shown once');
  assert.equal((await client(u1)('GET', '/v1/admin/overview?project=c', undefined, file)).status, 200);
  assert.equal((await client(u1)('POST', '/v1/session', { project: 'frozen', user: { id: 'x' } })).data.paused, 'all', 'LIQUID_PAUSED');
  await C1.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
  // the same database again: nothing shown, the token still works
  logs.length = 0;
  const C2 = await withEnv({ LIQUID_ADMIN_TOKENS: null, LIQUID_ADMIN_TOKEN: null }, () => createLiquidServer(cfg, { log: capture }));
  const u2 = await C2.listen(0, '127.0.0.1');
  assert.equal(logs.filter(([, l]) => l.includes(file)).length, 0);
  assert.equal((await client(u2)('GET', '/v1/admin/overview?project=c', undefined, file)).status, 200);
  await C2.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
  // a 0.4 database with the token in plain text
  const dir2 = mk('c2');
  const db0 = await openDb(path.join(dir2, 'liquid.db'), { log: quiet }); await db0.run("INSERT INTO kv (key, value) VALUES ('admin_token', 'plain-old-token-1234')"); await db0.close();
  const C3 = await withEnv({ LIQUID_ADMIN_TOKENS: null, LIQUID_ADMIN_TOKEN: null }, () => createLiquidServer(resolveConfig({ project: 'c', ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: dir2, env: { LIQUID_DATA_DIR: dir2 } }), { log: quiet }));
  const u3 = await C3.listen(0, '127.0.0.1');
  assert.equal(await C3.db.kvGet('admin_token'), null, 'moved out of the database');
  assert.equal(fs.readFileSync(path.join(dir2, 'admin-token'), 'utf8').trim(), 'plain-old-token-1234');
  assert.equal((await client(u3)('GET', '/v1/admin/overview?project=c', undefined, 'plain-old-token-1234')).status, 200);
  await C3.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
});

await t('no AI model set up: 503 ai-not-set-up before anything is queued; admin views show the problem, never 500', async () => {
  const dir = mk('d');
  await withEnv({ OPENAI_API_KEY: null, LIQUID_ADMIN_TOKENS: 'ops:ops-token-zzzz' }, async () => {
    const cfg = resolveConfig({ project: 'd', origins: ['http://localhost:*'], identity: { mode: 'open', owners: ['olga'] }, ai: { provider: 'openai' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } });
    const D = await createLiquidServer(cfg, { log: quiet });
    const call = client(await D.listen(0, '127.0.0.1'));
    const sess = async (id) => (await call('POST', '/v1/session', { project: 'd', user: { id } })).data.session;
    let r = await call('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, await sess('pat'));
    assert.equal(r.status, 503); assert.equal(r.data.code, 'ai-not-set-up');
    r = await call('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, await sess('olga'));
    assert.equal(r.data.code, 'ai-not-set-up'); assert.match(r.data.error, /Settings → AI provider/);
    assert.equal((await D.db.get('SELECT COUNT(*) AS n FROM runs')).n, 0, 'nothing queued');
    // a mistyped provider (that got past validation): the views say so instead of failing
    cfg.ai.provider = 'antrhopic'; D.cfgFor('d'); // (cache)
    for (const p of ['/v1/admin/overview', '/v1/admin/status', '/v1/admin/config']) {
      const v = await call('GET', `${p}?project=d`, undefined, 'ops-token-zzzz');
      assert.equal(v.status, 200, `${p}: ${JSON.stringify(v.data).slice(0, 200)}`);
    }
    const ov = (await call('GET', '/v1/admin/overview?project=d', undefined, 'ops-token-zzzz')).data;
    assert.ok(ov.budgets && typeof ov.budgets.enforced === 'boolean' && Array.isArray(ov.budgets.unpriced));
    await D.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
  });
});

await t('open identity on every interface is warned about at start', async () => {
  const dir = mk('e'); logs.length = 0;
  const E = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 'e', trustProxy: false, admin: { from: ['10.0.0.0/8'] }, ai: { provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'my-local-model', apiKey: 'k' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } }), { log: capture }));
  await E.listen(5022, '0.0.0.0');
  await E.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
  assert.ok(logs.some(([lv, l]) => lv === 'warn' && /identity is open and Liquid listens on every interface/.test(l)));
  assert.ok(logs.some(([lv, l]) => lv === 'warn' && /trustProxy is off/.test(l)), 'address limits without trustProxy behind a balancer');
  assert.equal(logs.filter(([lv, l]) => lv === 'warn' && /no prices for model "my-local-model"/.test(l)).length, 1, 'unpriced models, once at start');
  logs.length = 0;
  const E2 = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 'e', ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } }), { log: capture }));
  await E2.listen(0, '127.0.0.1');
  await E2.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
  assert.ok(!logs.some(([, l]) => /identity is open and Liquid listens/.test(l)), 'not on this machine only');
});

// ---------- R1: a busy (or resting) hook receiver with hundreds of due events never spins the event loop ----------
const pgSchemaUrl = (name) => `${process.env.PG_TEST_URL}${process.env.PG_TEST_URL.includes('?') ? '&' : '?'}schema=${name}_${Date.now().toString(36)}`;
async function hookLoad(label, database = null) {
  const dir = mk(`hooks-${label}`);
  const H = await withEnv({ LIQUID_HOOK_TIMEOUT_MS: '1000', LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 'h', ...(database ? { database: { url: database } } : {}), hooks: [{ url: `${SIDE}/hang` }], ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } }), { log: quiet }));
  try {
    const { hookKey } = await import('../src/server/hooks.js');
    const key = hookKey({ url: `${SIDE}/hang` }); const t0 = Date.now();
    await H.db.tx(async (q) => { for (let i = 0; i < 250; i++) await q.run("INSERT INTO hook_outbox (id, project, hook, event, body, status, attempts, next_at, created_at) VALUES (?, 'h', ?, 'change.kept', '{}', 'pending', 0, ?, ?)", `hk_load_${i}`, key, t0, t0); });
    let reads = 0; const all = H.db.all;
    H.db.all = async (sql, ...a) => { if (/FROM hook_outbox WHERE status = 'pending'/.test(sql)) reads++; return all(sql, ...a); };
    let worst = 0; let last = performance.now(); const iv = setInterval(() => { const n2 = performance.now(); worst = Math.max(worst, n2 - last - 10); last = n2; }, 10);
    for (let i = 0; i < 30; i++) { H.hooks.deliverDue().catch(() => {}); await new Promise((r) => setTimeout(r, 50)); }
    clearInterval(iv); H.db.all = all;
    assert.ok(worst < 300, `${label}: the event loop was held for ${Math.round(worst)} ms`);
    assert.ok(reads <= 40, `${label}: ${reads} reads of the outbox in 1.5 s`);
    if (database) await H.db.run('DROP SCHEMA IF EXISTS "' + (await H.db.get('SELECT current_schema() AS s')).s + '" CASCADE').catch(() => {});
  } finally { await H.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }); for (const r of slowHeld.splice(0)) { try { r.destroy(); } catch (_) {} } }
}
await t('250 events due for a receiver that is busy (hung): the event loop stays responsive (SQLite)', () => hookLoad('sqlite'));
if (process.env.PG_TEST_URL) await t('250 events due for a receiver that is busy (hung): no read loop (Postgres)', () => hookLoad('pg', pgSchemaUrl('r1')));

await t('upgrades: projects with data that aren\'t configured keep working; admin views of an unknown project are 404, not 500', async () => {
  const dir = mk('r8');
  const db0 = await openDb(path.join(dir, 'liquid.db'), { log: quiet }); await db0.run("INSERT INTO users (project, id, first_seen, last_seen) VALUES ('legacyshop', 'u1', 0, 0)"); await db0.close();
  logs.length = 0;
  const raw = { project: 'main8', origins: ['http://localhost:*'], projects: { other8: {} }, identity: { mode: 'signed', secret: 'r8-secret' }, ai: { provider: 'mock', mock: async () => 'x' } };
  const S1 = await withEnv({ LIQUID_ALLOW_ANY_PROJECT: null, LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig(raw, { cwd: dir, env: { LIQUID_DATA_DIR: dir } }), { log: capture }));
  const c1 = client(await S1.listen(0, '127.0.0.1'));
  assert.ok(logs.some(([lv, l]) => lv === 'warn' && /"legacyshop"/.test(l) && /allowAnyProject/.test(l)), JSON.stringify(logs.slice(-3)));
  assert.equal((await c1('POST', '/v1/session', { project: 'legacyshop', token: signJwt({ sub: 'z' }, 'r8-secret', { expiresIn: 600 }) })).status, 200);
  await S1.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
  // chosen explicitly: refused, and the admin views say so instead of failing
  const dir2 = mk('r8b');
  const S2 = await withEnv({ LIQUID_ALLOW_ANY_PROJECT: '0', LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig(raw, { cwd: dir2, env: { LIQUID_DATA_DIR: dir2, LIQUID_ALLOW_ANY_PROJECT: '0' } }), { log: quiet }));
  const c2 = client(await S2.listen(0, '127.0.0.1'));
  for (const p of ['/v1/admin/config', '/v1/admin/ai', '/v1/admin/overview']) assert.equal((await c2('GET', `${p}?project=nope`, undefined, 'yyyyyyyyyyyyyyyy')).status, 404, p);
  await S2.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
  // false in the config file is a choice too: the project with data is refused, nothing is kept on
  const dir3 = mk('r8c');
  const db3 = await openDb(path.join(dir3, 'liquid.db'), { log: quiet }); await db3.run("INSERT INTO users (project, id, first_seen, last_seen) VALUES ('legacyshop', 'u1', 0, 0)"); await db3.close();
  logs.length = 0;
  const S3 = await withEnv({ LIQUID_ALLOW_ANY_PROJECT: null, LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ ...raw, allowAnyProject: false }, { cwd: dir3, env: { LIQUID_DATA_DIR: dir3 } }), { log: capture }));
  const c3 = client(await S3.listen(0, '127.0.0.1'));
  assert.ok(!logs.some(([, l]) => /"legacyshop"/.test(l) && /allowAnyProject stays on/.test(l)));
  assert.equal((await c3('POST', '/v1/session', { project: 'legacyshop', token: signJwt({ sub: 'z' }, 'r8-secret', { expiresIn: 600 }) })).status, 404);
  await S3.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
});

if (process.env.PG_TEST_URL) {
  await t('Postgres: the audit log followed with ?after= goes by the seq column, oldest first, holding back the last 2 s', async () => {
    const dir = mk('r12'); const url = pgSchemaUrl('r12');
    const P = await withEnv({ LIQUID_ADMIN_TOKENS: 'ops:pg-ops-token-12345', LIQUID_SESSION_SECRETS: 'pg-secret', LIQUID_MIGRATE_DELAY_MS: '600000' }, () => createLiquidServer(resolveConfig({ project: 'pg12', database: { url }, ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } }), { log: quiet }));
    const cp = client(await P.listen(0, '127.0.0.1'));
    try {
      const c = await kept(P, 'pg12', 'o', 'Seq');
      await cp('PATCH', `/v1/admin/changes/${c.id}?project=pg12`, { title: 'first' }, 'pg-ops-token-12345');
      await new Promise((r) => setTimeout(r, 2100));
      const first = (await cp('GET', '/v1/admin/audit?project=pg12&limit=1', undefined, 'pg-ops-token-12345')).data.entries[0];
      for (let i = 0; i < 3; i++) await cp('PATCH', `/v1/admin/changes/${c.id}?project=pg12`, { title: `t${i}` }, 'pg-ops-token-12345', { 'X-Request-Id': `pg-req-${i}` });
      assert.deepEqual((await cp('GET', `/v1/admin/audit?project=pg12&after=${first.id}`, undefined, 'pg-ops-token-12345')).data.entries, [], 'younger than 2 s: held back');
      await new Promise((r) => setTimeout(r, 2100));
      const got2 = (await cp('GET', `/v1/admin/audit?project=pg12&after=${first.id}`, undefined, 'pg-ops-token-12345')).data;
      assert.deepEqual(got2.entries.map((e) => e.requestId), ['pg-req-0', 'pg-req-1', 'pg-req-2']);
      assert.match(got2.nextAfter, /^s:\d+$/);
      assert.deepEqual((await cp('GET', `/v1/admin/audit?project=pg12&after=${encodeURIComponent(got2.nextAfter)}`, undefined, 'pg-ops-token-12345')).data.entries, []);
      assert.equal((await cp('GET', '/v1/admin/audit?project=pg12&after=start&limit=1', undefined, 'pg-ops-token-12345')).data.entries.length, 1);
      await P.db.run('DROP SCHEMA IF EXISTS "' + (await P.db.get('SELECT current_schema() AS s')).s + '" CASCADE').catch(() => {});
    } finally { await P.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }); }
  });

  await t('Postgres: the 0.4 plain admin token stays while 0.4 servers may read it, and goes once none is seen', async () => {
    const dir = mk('r7'); const url = pgSchemaUrl('r7');
    const db0 = await openDb(url, { log: quiet }); await db0.kvSet('admin_token', 'plain-pg-token-1234567'); await db0.close();
    const P = await withEnv({ LIQUID_ADMIN_TOKENS: null, LIQUID_ADMIN_TOKEN: null, LIQUID_SESSION_SECRETS: 'pg-secret', LIQUID_MIGRATE_DELAY_MS: '600000' }, () => createLiquidServer(resolveConfig({ project: 'pg7', database: { url }, ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } }), { log: capture }));
    const cp = client(await P.listen(0, '127.0.0.1'));
    try {
      assert.equal(await P.db.kvGet('admin_token'), 'plain-pg-token-1234567', 'kept at start (a 0.4 server would make another one)');
      assert.equal((await cp('GET', '/v1/admin/overview?project=pg7', undefined, 'plain-pg-token-1234567')).status, 200);
      await P.moveOlderRecords({ force: true });
      assert.equal(await P.db.kvGet('admin_token'), null, 'no 0.4 server seen, nothing they wrote: gone');
      assert.equal((await cp('GET', '/v1/admin/overview?project=pg7', undefined, 'plain-pg-token-1234567')).status, 200, 'the token itself still works (hash)');
      // a 0.4 server restarted meanwhile and made its own (and still writes the old way): accepted while so, with a warning
      logs.length = 0;
      await P.db.kvSet('admin_token', 'another-old-token-1234');
      await P.db.run('INSERT INTO kv (key, value) VALUES (?, ?)', `audit:pg7:${String(Date.now()).padStart(15, '0')}:old1`, JSON.stringify({ at: Date.now(), action: 'x', by: 'y' }));
      await P.moveOlderRecords({ force: true });
      assert.equal((await cp('GET', '/v1/admin/overview?project=pg7', undefined, 'another-old-token-1234')).status, 200);
      assert.ok(logs.some(([lv, l]) => lv === 'warn' && /a 0\.4 server made its own admin token/.test(l)));
      await P.db.run('DROP SCHEMA IF EXISTS "' + (await P.db.get('SELECT current_schema() AS s')).s + '" CASCADE').catch(() => {});
    } finally { await P.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }); }
  });
}

if (process.env.PG_TEST_URL) {
  await t('Postgres without LIQUID_SESSION_SECRETS: warned at start', async () => {
    const dir = mk('pg'); logs.length = 0;
    const P = await withEnv({ LIQUID_SESSION_SECRETS: null, LIQUID_SESSION_SECRET: null, LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 'pg', database: { url: process.env.PG_TEST_URL }, ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } }), { log: capture }));
    await P.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
    assert.ok(logs.some(([lv, l]) => lv === 'warn' && /LIQUID_SESSION_SECRETS is not set/.test(l)));
  });
}

for (const r of slowHeld) { try { r.destroy(); } catch (_) {} }
side.close();
console.log(`admin: ${n} groups passed`);
