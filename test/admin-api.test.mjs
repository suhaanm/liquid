// The admin API as a stable interface (round 7): every list pages the same way (?limit=, ?after= -> nextAfter) with
// cheap filters; entries are camelCase with booleans, parsed JSON and epoch milliseconds; every error body has a code
// (router 404/405 and every 429 too, with Retry-After); PATCH bodies are checked and "nothing changed" stays silent;
// approve/reject are idempotent; auditors follow every project's audit log and the hook deliveries; hooks have stable
// ids, a strict order with seq, a test ping and redelivery, and request.created / change.suggested events; export and
// import carry the audience and map tenants; policy.ask.who "owners" and "/orders/**" matching /orders; environment
// problems reported by pages are informational (one alert a day); liquid.js versions and its SRI hash.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { signJwt } from '../src/server/auth.js';
import { hookKey } from '../src/server/hooks.js';
import { askAllowed, askAllowedForPerson, checkGovernance } from '../src/server/policy.js';
import { matchRoute } from '../src/shared/routes.js';

let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await new Promise((r) => setTimeout(r, 30)); } };
const quiet = { log() {}, warn() {}, error() {}, event() {} };
const logs = []; const capture = { log: (...a) => logs.push(['log', a.join(' ')]), warn: (...a) => logs.push(['warn', a.join(' ')]), error() {}, event() {} };
const mk = (dir) => fs.mkdtempSync(path.join(os.tmpdir(), `liquid-api-${dir}-`));
const withEnv = async (vars, fn) => { const old = {}; for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; if (v == null) delete process.env[k]; else process.env[k] = v; } try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v == undefined) delete process.env[k]; else process.env[k] = v; } } };
const client = (url) => async (method, p, body, token, headers = {}) => {
  const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, data, headers: res.headers };
};

// ---------- receivers: hooks and alerts ----------
const got = []; const status = { '/down': 500 };
const side = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => { const u = new URL(req.url, 'http://x'); got.push({ path: u.pathname, headers: req.headers, json: JSON.parse(b || '{}') }); res.writeHead(status[u.pathname] || 200); res.end('ok'); });
});
await new Promise((r) => side.listen(0, '127.0.0.1', r));
const SIDE = `http://127.0.0.1:${side.address().port}`;
const opened = [];

const ID = 'api-id-secret';
const tok = (sub, extra = {}) => signJwt({ sub, name: sub, ...extra }, ID, { expiresIn: 3600 });
const dir = mk('a');
let S; let call; let urlS;
await withEnv({ LIQUID_ADMIN_TOKENS: 'ops:ops-token-aaaa', LIQUID_ADMIN_TOKEN: null }, async () => {
  const cfg = resolveConfig({
    project: 'main', origins: ['http://localhost:*'],
    identity: { mode: 'signed', secret: ID, owners: ['olga', 'otto'], claims: { tenant: 'org' }, tenantOptional: true },
    ai: { provider: 'mock', mock: async () => 'Nothing to do.' },
    adminTokens: [{ name: 'audit', token: 'audit-token-bbbb', role: 'auditor' }, { name: 'auditmain', token: 'auditmain-token-cccc', role: 'auditor', projects: ['main'] }, { name: 'ci', token: 'deploy-token-dddd', role: 'deployer' }],
    policy: { everyone: { approvals: 1 } },
    hooks: [{ id: 'siem', url: `${SIDE}/siem` }],
    alerts: { webhook: `${SIDE}/alerts`, events: ['environment'] },
    projects: { prod: { policy: null }, owners: { policy: { ask: { who: 'owners' } } }, other: { hooks: [] } },
  }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } });
  S = await createLiquidServer(cfg, { log: capture });
  opened.push(S);
  urlS = await S.listen(0, '127.0.0.1'); call = client(urlS);
});
const OPS = 'ops-token-aaaa';
const sess = async (sub, project = 'main', extra = {}) => (await call('POST', '/v1/session', { project, token: tok(sub, extra) })).data.session;
const kept = async (app, project, userId, title, extra = {}) => { const s = await app.changes.saveProposal({ project, userId, change: { title, summary: 's', routes: ['**'], css: '.a{color:red}', js: '', anchors: [{ selector: 'main' }], checks: [], ...extra }, reason: 'created', runId: null, intent: title }); await app.changes.activate(s.id, s.version); return s; };
const walk = async (p, key, token = OPS) => { const seen = []; let after = null; for (let i = 0; i < 50; i++) { const r = await call('GET', `${p}${p.includes('?') ? '&' : '?'}limit=2${after ? `&after=${encodeURIComponent(after)}` : ''}`, undefined, token); assert.equal(r.status, 200, JSON.stringify(r.data)); seen.push(...r.data[key]); if (!r.data.nextAfter) return seen; assert.equal(r.data[key].length, 2); after = r.data.nextAfter; } throw new Error('no end'); };

try {
  await t('A3: every admin list pages with ?limit= and ?after= (nextAfter whenever cut, null at the end); cheap filters', async () => {
    for (const u of ['pu1', 'pu2', 'pu3']) await sess(u);
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) await kept(S, 'main', i % 2 ? 'pu1' : 'pu2', `Paged ${i}`);
    for (let i = 0; i < 5; i++) {
      await S.db.run("INSERT INTO runs (id, project, user_id, kind, prompt, status, events, cost_usd, started_at) VALUES (?, 'main', ?, 'generate', 'p', 'kept', '[]', 0.01, ?)", `run_page_${i}`, i % 2 ? 'pu1' : 'pu2', t0 - i);
      await S.db.run("INSERT INTO outbox (id, project, user_id, to_addr, subject, text, html, status, attempts, created_at) VALUES (?, 'main', 'pu1', 'a@b.c', 's', 't', '', 'sent', 1, ?)", `ob_page_${i}`, t0 - i);
      await S.db.run("INSERT INTO data_log (project, connector, op, tables, rows, ms, user_id, source, dry_run, ok, at) VALUES ('main', 'db', 'select', 'orders', 1, 2, 'pu1', 'fn', 0, 1, ?)", t0 - i);
    }
    const s1 = await sess('pu1');
    for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/v1/requests', { text: `please ${i}`, url: 'http://localhost:3000/x' }, s1)).status, 200);
    for (const [p, key, min] of [['/v1/admin/changes?project=main', 'changes', 5], ['/v1/admin/runs?project=main', 'runs', 5], ['/v1/admin/outbox?project=main', 'emails', 5], ['/v1/admin/data/log?project=main', 'log', 5], ['/v1/admin/requests?project=main', 'requests', 3], ['/v1/admin/users?project=main', 'users', 3], ['/v1/admin/projects', 'projects', 3], ['/v1/admin/hooks?project=main', 'deliveries', 2], ['/v1/admin/promotions?project=main', 'promotions', 0], ['/v1/admin/approvals?project=main', 'approvals', 0]]) {
      const all = await walk(p, key);
      assert.ok(all.length >= min, `${p}: ${all.length}`);
      const ids = all.map((x) => x.id || x.changeId);
      assert.equal(new Set(ids).size, ids.length, `${p}: no duplicates`);
    }
    // the old default answers still come whole, with nextAfter null
    assert.equal((await call('GET', '/v1/admin/changes?project=main', undefined, OPS)).data.nextAfter, null);
    const bad = await call('GET', '/v1/admin/runs?project=main&after=garbage', undefined, OPS);
    assert.equal(bad.status, 400); assert.equal(bad.data.code, 'bad-request');
    // filters
    const byUser = (await call('GET', '/v1/admin/changes?project=main&userId=pu1', undefined, OPS)).data.changes;
    assert.ok(byUser.length >= 2 && byUser.every((c) => c.userId === 'pu1'));
    assert.ok((await call('GET', '/v1/admin/changes?project=main&scope=global', undefined, OPS)).data.changes.every((c) => c.scope === 'global'));
    assert.equal((await call('GET', '/v1/admin/changes?project=main&scope=nope', undefined, OPS)).status, 400);
    assert.equal((await call('GET', `/v1/admin/changes?project=main&updatedSince=${Date.now() + 60000}`, undefined, OPS)).data.changes.length, 0);
    assert.ok((await call('GET', '/v1/admin/runs?project=main&userId=pu1', undefined, OPS)).data.runs.every((r) => r.userId === 'pu1'));
    assert.ok((await call('GET', '/v1/admin/requests?project=main&userId=pu1', undefined, OPS)).data.requests.length >= 3);
    assert.equal((await call('GET', '/v1/admin/requests?project=main&userId=nobody', undefined, OPS)).data.requests.length, 0);
  });

  await t('A6: users, runs, requests, outbox entries: camelCase, booleans, parsed JSON, epoch ms; export dates in ms', async () => {
    await sess('shape-owner'); await sess('olga', 'main', { org: 'acme' });
    const users = (await call('GET', '/v1/admin/users?project=main', undefined, OPS)).data.users;
    const o = users.find((u) => u.id === 'olga');
    assert.equal(o.owner, true); assert.equal(o.anonymous, false); assert.equal(typeof o.lastSeen, 'number'); assert.equal(typeof o.firstSeen, 'number');
    assert.ok(o.claims === null || typeof o.claims === 'object'); assert.ok(!('last_seen' in o));
    assert.equal(users.find((u) => u.id === 'pu1').owner, false);
    const run = (await call('GET', '/v1/admin/runs?project=main', undefined, OPS)).data.runs.find((r) => r.id === 'run_page_0');
    assert.equal(run.costUsd, 0.01); assert.equal(typeof run.startedAt, 'number'); assert.ok(!('cost_usd' in run));
    const one = (await call('GET', '/v1/admin/runs/run_page_0?project=main', undefined, OPS)).data;
    assert.equal(one.costUsd, 0.01); assert.equal(one.userId, 'pu2'); assert.ok(Array.isArray(one.events)); assert.ok(!('user_id' in one));
    const q = (await call('GET', '/v1/admin/requests?project=main', undefined, OPS)).data.requests[0];
    assert.equal(typeof q.createdAt, 'number'); assert.equal(q.userId, 'pu1'); assert.equal(q.url, 'http://localhost:3000/x'); assert.ok(!('user_id' in q));
    const e = (await call('GET', '/v1/admin/outbox?project=main', undefined, OPS)).data.emails[0];
    assert.equal(e.to, 'a@b.c'); assert.equal(typeof e.createdAt, 'number'); assert.ok(!('to_addr' in e));
    const ex = (await call('GET', '/v1/admin/project/export?project=main', undefined, OPS)).data;
    assert.equal(typeof ex.exportedAt, 'number'); assert.equal(new Date(ex.exportedAtIso).getTime(), ex.exportedAt);
  });

  await t('A7: every error has a code (router 404/405 included); every 429 has Retry-After', async () => {
    const nf = await call('GET', '/v1/nothing-here', undefined, OPS);
    assert.equal(nf.status, 404); assert.equal(nf.data.code, 'not-found');
    const na = await call('DELETE', '/v1/admin/overview?project=main', undefined, OPS);
    assert.equal(na.status, 405); assert.equal(na.data.code, 'method-not-allowed');
    const un = await call('GET', '/v1/admin/overview?project=main', undefined, 'not-a-token-at-all');
    assert.equal(un.status, 401); assert.ok(un.data.code, JSON.stringify(un.data));
    const nochange = await call('GET', '/v1/admin/changes/chg_nope?project=main', undefined, OPS);
    assert.equal(nochange.status, 404); assert.equal(nochange.data.code, 'not-found');
    const s = await sess('spammer'); let last;
    for (let i = 0; i < 22; i++) { last = await call('POST', '/v1/requests', { text: `x${i}` }, s); if (last.status === 429) break; }
    assert.equal(last.status, 429); assert.equal(last.data.code, 'rate-limited');
    assert.ok(Number(last.headers.get('retry-after')) >= 1 && Number(last.headers.get('retry-after')) <= 60, last.headers.get('retry-after'));
  });

  await t('A7: approve and reject are idempotent: the same decision again -> { already: true }; a decided request -> 409 approval-decided', async () => {
    const c = await kept(S, 'main', 'pu3', 'Approve me');
    const r = await call('POST', `/v1/admin/changes/${c.id}/global?project=main`, {}, OPS);
    assert.equal(r.status, 200); assert.equal(r.data.pending, true, JSON.stringify(r.data));
    const otto = await sess('otto');
    const a1 = await call('POST', `/v1/admin/changes/${c.id}/approve?project=main`, { approvalId: r.data.approvalId }, otto);
    assert.equal(a1.status, 200, JSON.stringify(a1.data)); assert.equal(a1.data.applied, true);
    const a2 = await call('POST', `/v1/admin/changes/${c.id}/approve?project=main`, { approvalId: r.data.approvalId }, otto);
    assert.equal(a2.status, 200, JSON.stringify(a2.data)); assert.equal(a2.data.already, true);
    const rj = await call('POST', `/v1/admin/changes/${c.id}/reject?project=main`, { approvalId: r.data.approvalId }, otto);
    assert.equal(rj.status, 409); assert.equal(rj.data.code, 'approval-decided');
    // the global copy went live once
    assert.equal((await S.db.get("SELECT COUNT(*) AS n FROM changes WHERE source_change = ? AND scope = 'global'", c.id)).n, 1);
    // reject twice
    const c2 = await kept(S, 'main', 'pu3', 'Reject me');
    const r2 = await call('POST', `/v1/admin/changes/${c2.id}/global?project=main`, {}, OPS);
    const olga = await sess('olga');
    assert.equal((await call('POST', `/v1/admin/changes/${c2.id}/reject?project=main`, { approvalId: r2.data.approvalId }, olga)).status, 200);
    const j2 = await call('POST', `/v1/admin/changes/${c2.id}/reject?project=main`, { approvalId: r2.data.approvalId }, olga);
    assert.equal(j2.status, 200); assert.equal(j2.data.already, true);
    const ap = await call('POST', `/v1/admin/changes/${c2.id}/approve?project=main`, { approvalId: r2.data.approvalId }, otto);
    assert.equal(ap.status, 409); assert.equal(ap.data.code, 'approval-decided');
    // nothing ever asked: still 404
    assert.equal((await call('POST', `/v1/admin/changes/${c.id}/approve?project=main`, { approvalId: 'apr_other' }, otto)).status, 404);
  });

  await t('A5: PATCH checks its body (400 bad-request); a request that changes nothing: no audit entry, no hook; hooks carry booleans', async () => {
    const c = await kept(S, 'main', 'olga', 'Patchy');
    const g = (await call('POST', `/v1/admin/changes/${c.id}/global?project=main`, {}, OPS)).data;
    await call('POST', `/v1/admin/changes/${c.id}/approve?project=main`, { approvalId: g.approvalId }, await sess('otto'));
    const gid = (await S.db.get("SELECT id FROM changes WHERE source_change = ? AND scope = 'global'", c.id)).id;
    for (const body of [{ enabled: 'false' }, { enable: false }, { status: 'disabled' }, { title: '' }, { title: 5 }, [1]]) {
      const r = await call('PATCH', `/v1/admin/changes/${gid}?project=main`, body, OPS);
      assert.equal(r.status, 400, JSON.stringify(body)); assert.equal(r.data.code, 'bad-request');
    }
    assert.equal((await S.changes.get(gid)).enabled, 1, 'still on');
    await new Promise((r) => setTimeout(r, 100));
    const auditBefore = (await S.db.get("SELECT COUNT(*) AS n FROM liquid_audit WHERE target = ? AND action = 'change.update'", gid)).n;
    const hooksBefore = (await S.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE event = 'change.updated'")).n;
    const same = await call('PATCH', `/v1/admin/changes/${gid}?project=main`, { enabled: true, title: 'Patchy' }, OPS);
    assert.equal(same.status, 200); assert.equal(same.data.unchanged, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await S.db.get("SELECT COUNT(*) AS n FROM liquid_audit WHERE target = ? AND action = 'change.update'", gid)).n, auditBefore);
    assert.equal((await S.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE event = 'change.updated'")).n, hooksBefore);
    got.length = 0;
    assert.equal((await call('PATCH', `/v1/admin/changes/${gid}?project=main`, { enabled: false }, OPS)).status, 200);
    const h = await until(() => got.find((x) => x.path === '/siem' && x.json.event === 'change.updated'));
    assert.equal(h.json.data.enabled, false, 'a boolean, not 0');
    // the people's route too
    const s = await sess('olga');
    assert.equal((await call('PATCH', `/v1/changes/${gid}`, { hidden: 'yes' }, s)).status, 400);
    assert.equal((await call('PATCH', `/v1/changes/${gid}`, { nope: 1 }, s)).status, 400);
    assert.equal((await call('PATCH', `/v1/changes/${gid}`, { enabled: false }, s)).data.unchanged, true);
    assert.equal((await call('PATCH', `/v1/changes/${gid}`, { hidden: true }, s)).data.ok, true);
    assert.equal((await call('PATCH', `/v1/changes/${gid}`, { hidden: true }, s)).data.unchanged, true);
  });

  await t('A4: an auditor for every project reads audit?project=* and the hook deliveries; one limited to projects does not; auditors can\'t test hooks', async () => {
    const all = await call('GET', '/v1/admin/audit?project=*&limit=5', undefined, 'audit-token-bbbb');
    assert.equal(all.status, 200, JSON.stringify(all.data)); assert.ok(all.data.entries.every((e) => e.project));
    const lim = await call('GET', '/v1/admin/audit?project=*&limit=5', undefined, 'auditmain-token-cccc');
    assert.equal(lim.status, 403); assert.equal(lim.data.code, 'forbidden');
    const hk = await call('GET', '/v1/admin/hooks?project=main', undefined, 'audit-token-bbbb');
    assert.equal(hk.status, 200); assert.ok(Array.isArray(hk.data.deliveries));
    assert.equal((await call('POST', '/v1/admin/hooks/test?project=main', {}, 'audit-token-bbbb')).status, 403);
    assert.equal((await call('POST', '/v1/admin/hooks/redeliver?project=main', { status: 'failed' }, 'audit-token-bbbb')).status, 403);
  });

  await t('A11: request.created and change.suggested reach the hooks', async () => {
    got.length = 0;
    const s = await sess('asker');
    const r = await call('POST', '/v1/requests', { text: 'Can we export to CSV?', url: 'http://localhost:3000/orders', runId: 'run_x' }, s);
    assert.equal(r.status, 200); assert.ok(r.data.id);
    const h = await until(() => got.find((x) => x.path === '/siem' && x.json.event === 'request.created'));
    assert.deepEqual({ ...h.json.data }, { requestId: r.data.id, userId: 'asker', runId: 'run_x', url: 'http://localhost:3000/orders', text: 'Can we export to CSV?' });
    const c = await kept(S, 'main', 'asker', 'Suggest me');
    assert.equal((await call('POST', `/v1/changes/${c.id}/suggest`, { note: 'everyone needs this' }, s)).status, 200);
    const h2 = await until(() => got.find((x) => x.path === '/siem' && x.json.event === 'change.suggested'));
    assert.equal(h2.json.data.changeId, c.id); assert.equal(h2.json.data.userId, 'asker'); assert.equal(h2.json.data.text, 'everyone needs this'); assert.ok(h2.json.data.requestId);
    assert.equal(h2.json.change.id, c.id);
  });

  await t('A2: hooks/test pings now (outside the queue); deliveries name their hook; redelivery keeps the event id', async () => {
    got.length = 0;
    const r = await call('POST', '/v1/admin/hooks/test?project=main', {}, OPS);
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.ok, true);
    assert.deepEqual(r.data.results.map((x) => [x.hook, x.ok, x.status]), [['siem', true, 200]]);
    const ping = got.find((x) => x.path === '/siem' && x.json.event === 'ping');
    assert.ok(ping && ping.json.seq === null && ping.json.id && ping.headers['x-liquid-event'] === 'ping');
    assert.equal((await call('POST', '/v1/admin/hooks/test?project=main', { hook: 'siem' }, OPS)).data.results.length, 1);
    const nf = await call('POST', '/v1/admin/hooks/test?project=main', { hook: 'nope' }, OPS);
    assert.equal(nf.status, 404); assert.equal(nf.data.code, 'not-found');
    assert.equal((await call('POST', '/v1/admin/hooks/test?project=other', {}, OPS)).status, 404, 'no hooks there');
    const list = (await call('GET', '/v1/admin/hooks?project=main&limit=5', undefined, OPS)).data;
    assert.ok(list.deliveries.length && list.deliveries.every((d) => d.hook === 'siem' && Number.isInteger(d.seq) && typeof d.createdAt === 'number'), JSON.stringify(list.deliveries[0]));
    assert.deepEqual(list.hooks, ['siem']);
    // redeliver a sent one: same event id, delivered again
    const d = list.deliveries.find((x) => x.status === 'sent');
    got.length = 0;
    const rd = await call('POST', '/v1/admin/hooks/redeliver?project=main', { ids: [d.id] }, OPS);
    assert.equal(rd.status, 200); assert.equal(rd.data.redelivered, 1);
    const again = await until(() => got.find((x) => x.headers['x-liquid-delivery'] === d.id));
    assert.equal(again.json.id, d.eventId);
    // failed ones, by status
    await S.db.run("UPDATE hook_outbox SET status = 'failed', last_error = 'x' WHERE id = ?", d.id);
    got.length = 0;
    assert.equal((await call('POST', '/v1/admin/hooks/redeliver?project=main', { status: 'failed', since: 0 }, OPS)).data.redelivered, 1);
    assert.ok(await until(() => got.find((x) => x.headers['x-liquid-delivery'] === d.id)));
    for (const body of [{}, { status: 'sent' }, { ids: 'x' }, { ids: [] }, { status: 'failed', since: 'yesterday' }]) assert.equal((await call('POST', '/v1/admin/hooks/redeliver?project=main', body, OPS)).status, 400, JSON.stringify(body));
    const audits = (await call('GET', '/v1/admin/audit?project=main&limit=20', undefined, OPS)).data.entries.map((e) => e.action);
    assert.ok(audits.includes('hooks.test') && audits.includes('hooks.redeliver'));
  });

  await t('A2: deliveries queued under a hook id survive a change of its URL; under the resolved URL, env: and the URL written out are one receiver; old url-text keys still deliver', async () => {
    const d2 = mk('hookid');
    const cfgWith = (hooks) => resolveConfig({ project: 'h', origins: ['http://localhost:*'], identity: { mode: 'open', owners: ['o'] }, ai: { provider: 'mock', mock: async () => 'x' }, hooks }, { cwd: d2, env: { LIQUID_DATA_DIR: d2 } });
    process.env.HOOK_URL = `${SIDE}/envurl`;
    const start = async (hooks) => { const app = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(cfgWith(hooks), { log: quiet })); opened.push(app); await app.listen(0, '127.0.0.1'); return app; };
    let H = await start([{ id: 'crm', url: `${SIDE}/down`, events: ['change.updated'] }, { url: 'env:HOOK_URL', events: ['change.updated'] }]);
    const c = await kept(H, 'h', 'o', 'Moving');
    got.length = 0;
    await H.changes.update(c.id, {});
    await H.hooks.emit('h', 'change.updated', { actor: 'o', change: await H.changes.get(c.id), data: { title: 'x' } });
    await H.hooks.deliverDue({ wait: true });
    assert.ok(await until(async () => (await H.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE hook = 'id:crm' AND attempts = 1 AND status = 'pending'")).n === 1), 'failed once at the old URL');
    await H.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
    // the receiver moved; the env: one is now written out
    H = await start([{ id: 'crm', url: `${SIDE}/up`, events: ['change.updated'] }, { url: `${SIDE}/envurl`, events: ['change.updated'] }]);
    // and a row an older server queued under the url text's hash
    await H.db.run("INSERT INTO hook_outbox (id, project, hook, event, body, status, attempts, next_at, created_at) VALUES ('hk_legacy_1', 'h', ?, 'change.updated', '{\"id\":\"evt_legacy\",\"event\":\"change.updated\"}', 'pending', 0, 0, ?)", hookKey({ url: `${SIDE}/envurl` }), Date.now());
    got.length = 0;
    await H.db.run("UPDATE hook_outbox SET next_at = 0 WHERE status = 'pending'");
    await H.hooks.deliverDue({ wait: true });
    assert.ok(await until(() => got.some((x) => x.path === '/up')), 'delivered to the new URL');
    assert.ok(await until(() => got.filter((x) => x.path === '/envurl').length >= 1), 'the u: key matched the written-out URL');
    assert.ok(await until(() => got.some((x) => x.json.id === 'evt_legacy')), 'the legacy key matched');
    assert.equal((await H.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE status = 'dropped'")).n, 0);
    await H.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 });
    delete process.env.HOOK_URL;
  });

  // A1: one order per receiver, a seq per project (also when events are queued at once, also on PostgreSQL)
  const fifo = async (label, database = null) => {
    const d4 = mk(`fifo-${label}`);
    const H = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 'f', ...(database ? { database: { url: database } } : {}), identity: { mode: 'open' }, ai: { provider: 'mock', mock: async () => 'x' }, hooks: [{ id: 'gone', url: `${SIDE}/down` }, { id: 'ok', url: `${SIDE}/inorder` }] }, { cwd: d4, env: { LIQUID_DATA_DIR: d4 } }), { log: quiet }));
    opened.push(H);
    try {
      got.length = 0;
      await Promise.all(Array.from({ length: 20 }, (_, i) => H.hooks.emit('f', 'change.updated', { actor: 'o', change: { id: `chg_${i}`, title: `T${i}`, scope: 'global' }, data: { i } })));
      await until(() => got.filter((x) => x.path === '/inorder').length >= 20, 8000);
      const seqs = got.filter((x) => x.path === '/inorder').map((x) => x.json.seq);
      assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1), `${label}: delivered in seq order`);
      const ats = got.filter((x) => x.path === '/inorder').map((x) => x.json.at);
      assert.ok(ats.every((a, i) => i === 0 || a >= ats[i - 1]), 'at never goes back');
      // the failing receiver: only its oldest was tried; once given up on (after the last backoff), the next one goes
      assert.equal((await H.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE hook = 'id:gone' AND attempts > 0")).n, 1);
      const head = await H.db.get("SELECT id FROM hook_outbox WHERE hook = 'id:gone' AND attempts > 0");
      await H.db.run('UPDATE hook_outbox SET attempts = 7, next_at = 0 WHERE id = ?', head.id);
      await H.hooks.deliverDue({ wait: true });
      assert.equal((await H.db.get('SELECT status FROM hook_outbox WHERE id = ?', head.id)).status, 'failed');
      // the next one goes at the receiver's next try (its backoff is the receiver's)
      assert.equal((await H.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE hook = 'id:gone' AND attempts > 0 AND status = 'pending'")).n, 0, 'not at once');
      await H.db.run("UPDATE hook_outbox SET next_at = 0 WHERE hook = 'id:gone' AND status = 'pending'");
      await H.hooks.deliverDue({ wait: true });
      assert.equal((await H.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE hook = 'id:gone' AND attempts > 0 AND status = 'pending'")).n, 1, 'the next one went');
      if (database) await H.db.run('DROP SCHEMA IF EXISTS "' + (await H.db.get('SELECT current_schema() AS s')).s + '" CASCADE').catch(() => {});
    } finally { await H.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }); }
  };
  await t('A1: strict order per receiver with a seq per project; a given-up delivery lets the next one go (SQLite)', () => fifo('sqlite'));
  if (process.env.PG_TEST_URL) await t('A1: the same on PostgreSQL (seq from one locked counter, 20 events queued at once)', () => fifo('pg', `${process.env.PG_TEST_URL}${process.env.PG_TEST_URL.includes('?') ? '&' : '?'}schema=fifo_${Date.now().toString(36)}`));

  await t('A12/T11: export carries the audience; import applies it and maps tenants (tenantMap; null drops a tenant, not for deployers)', async () => {
    const c = await kept(S, 'main', 'olga', 'Ramped');
    await S.db.run("UPDATE changes SET scope = 'global', tenant = 'stage-acme', audience = ? WHERE id = ?", JSON.stringify({ percent: 20, tenants: ['stage-acme', 'stage-beta'] }), c.id);
    const ex = (await call('GET', '/v1/admin/project/export?project=main', undefined, OPS)).data;
    const item = ex.changes.find((x) => x.id === c.id);
    assert.deepEqual(item.audience, { percent: 20, tenants: ['stage-acme', 'stage-beta'] });
    const only = { ...ex, changes: [item] };
    const deny = await call('POST', '/v1/admin/project/import?project=prod', { ...only, tenantMap: { 'stage-acme': null } }, 'deploy-token-dddd');
    assert.equal(deny.status, 403); assert.equal(deny.data.code, 'forbidden');
    assert.equal((await call('POST', '/v1/admin/project/import?project=prod', { ...only, tenantMap: { 'stage-acme': 5 } }, OPS)).status, 400);
    const imp = await call('POST', '/v1/admin/project/import?project=prod', { ...only, tenantMap: { 'stage-acme': 'acme', 'stage-beta': null } }, OPS);
    assert.equal(imp.status, 200, JSON.stringify(imp.data)); assert.equal(imp.data.created, 1);
    const p = await S.db.get("SELECT * FROM changes WHERE project = 'prod' AND title = 'Ramped'");
    assert.equal(p.tenant, 'acme');
    assert.deepEqual(JSON.parse(p.audience), { percent: 20, tenants: ['acme'] });
    // the audience changed there: importing again applies it (the content is the same)
    item.audience = { percent: 50, tenants: ['stage-acme'] };
    const again = await call('POST', '/v1/admin/project/import?project=prod', { ...only, tenantMap: { 'stage-acme': 'acme' } }, OPS);
    assert.equal(again.data.unchanged, 1); assert.equal(again.data.audience, 1, JSON.stringify(again.data));
    assert.deepEqual(JSON.parse((await S.changes.get(p.id)).audience), { percent: 50, tenants: ['acme'] });
    // an export without audience (older servers) leaves it alone
    const { audience: _x, ...noAud } = item;
    assert.equal((await call('POST', '/v1/admin/project/import?project=prod', { ...only, changes: [noAud] }, OPS)).data.audience, 0);
  });

  await t('A10: policy.ask.who "owners" (only owners ask), an empty list refused at start; "/orders/**" matches /orders', async () => {
    const owner = (await call('POST', '/v1/session', { project: 'owners', token: tok('olga') })).data;
    const other = (await call('POST', '/v1/session', { project: 'owners', token: tok('pete') })).data;
    assert.equal(owner.features.ask, true); assert.equal(other.features.ask, false);
    const r = await call('POST', '/v1/runs', { prompt: 'x', context: { url: 'http://localhost:3000/' } }, other.session);
    assert.equal(r.status, 403);
    assert.equal(askAllowed({ ask: { who: 'owners' } }, { owner: false }), false); assert.equal(askAllowedForPerson({ ask: { who: 'owners' } }, { owner: true }), true);
    assert.equal(askAllowed({ ask: { who: [] } }, { owner: false }), false, 'fail closed');
    assert.throws(() => resolveConfig({ project: 'x', policy: { ask: { who: [] } } }, { cwd: dir, env: {} }), /empty list/);
    assert.throws(() => checkGovernance({ policy: { ask: { who: [] } } }), /empty list/);
    assert.throws(() => checkGovernance({ policy: { ask: { who: 'admins' } } }), /"owners"/);
    checkGovernance({ policy: { ask: { who: 'owners', routes: ['/orders/**'] } } });
    for (const [p, want] of [['/orders', true], ['/orders/', true], ['/orders/42/edit', true], ['/orders-archive', false], ['/other', false]]) assert.equal(matchRoute(['/orders/**'], { pathname: p }), want, p);
    assert.equal(askAllowed({ ask: { routes: ['/orders/**'] } }, { url: 'http://localhost:3000/orders' }), true);
  });

  await t('§3: environment problems in health reports are informational (never a repair or "crashed"); one alert a day per project', async () => {
    const c = await kept(S, 'main', 'envuser', 'Env');
    const s = await sess('envuser');
    got.length = 0;
    const env = [{ kind: 'trusted-types', message: 'Refused to create a TrustedScript', policy: 'liquid' }];
    for (let i = 0; i < 3; i++) {
      const r = await call('POST', `/v1/changes/${c.id}/health`, { status: i === 2 ? 'crashed' : 'ok', version: c.version, environment: env, url: 'http://localhost:3000/' }, s);
      assert.equal(r.status, 200, JSON.stringify(r.data));
    }
    const cur = await S.changes.get(c.id);
    assert.equal(cur.status, 'active', 'not broken, not repairing');
    assert.equal((await S.db.get("SELECT COUNT(*) AS n FROM runs WHERE change_id = ? AND kind = 'repair'", c.id)).n, 0);
    assert.equal((await S.db.get("SELECT COUNT(*) AS n FROM health WHERE change_id = ? AND status != 'ok'", c.id)).n, 0);
    await until(() => got.some((x) => x.path === '/alerts'), 2000);
    await new Promise((r) => setTimeout(r, 200));
    const alerts = got.filter((x) => x.path === '/alerts');
    assert.equal(alerts.length, 1); assert.equal(alerts[0].json.event, 'environment'); assert.match(alerts[0].json.text, /trusted-types/);
    const ov = (await call('GET', '/v1/admin/overview?project=main', undefined, OPS)).data;
    assert.equal(ov.environment.items[0].kind, 'trusted-types'); assert.equal(ov.environment.changeId, c.id);
  });

  await t('§9: liquid.js?v=<another version> is never immutable; /liquid.js.json gives the version, SRI hash and URL', async () => {
    const file = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'dist', 'liquid.js');
    if (!fs.existsSync(file)) { console.log('  (no dist/liquid.js: skipped)'); return; }
    const meta = await call('GET', '/liquid.js.json');
    assert.equal(meta.status, 200); assert.ok(meta.data.version);
    assert.equal(meta.data.url, `/liquid.js?v=${meta.data.version}`);
    const cur = await call('GET', meta.data.url);
    assert.match(cur.headers.get('cache-control'), /immutable/); assert.equal(cur.headers.get('x-liquid-version'), meta.data.version);
    const bytes = await (await fetch(urlS + meta.data.url, { headers: { 'Accept-Encoding': 'identity' } })).arrayBuffer();
    assert.equal(meta.data.integrity, `sha384-${crypto.createHash('sha384').update(Buffer.from(bytes)).digest('base64')}`);
    const old = await call('GET', '/liquid.js?v=0.0.1');
    assert.equal(old.headers.get('cache-control'), 'no-cache'); assert.equal(old.headers.get('x-liquid-version'), meta.data.version);
    assert.equal((await call('GET', '/liquid.js')).headers.get('cache-control'), 'no-cache');
  });

  await t('L1: health "ok"s for changes known healthy are answered from memory (no query); a report that isn\'t ok makes the next ok count again', async () => {
    const s = await sess('hl1');
    const list = []; for (let i = 0; i < 6; i++) list.push(await kept(S, 'main', 'hl1', `Healthy ${i}`));
    const reports = list.map((c) => ({ id: c.id, version: c.version, status: 'ok', url: 'http://localhost:3000/' }));
    assert.equal((await call('POST', '/v1/health', { reports }, s)).status, 200);
    let q = 0; const fns = {}; for (const m of ['get', 'all', 'run']) { fns[m] = S.db[m]; S.db[m] = (...a) => { if (/health|changes|kv/.test(String(a[0]))) q++; return fns[m].apply(S.db, a); }; }
    try {
      const r = await call('POST', '/v1/health', { reports }, s);
      assert.ok(r.data.results.every((x) => x.ok)); assert.equal(q, 0, `${q} queries for fresh reports`);
      // someone else's change (not visible): not answered from memory
      const other = await sess('hl1-other');
      const r2 = await call('POST', '/v1/health', { reports: reports.slice(0, 1) }, other);
      assert.equal(r2.data.results[0].ok, false);
    } finally { Object.assign(S.db, fns); }
    // broken, then ok: this ok is recorded (what tells a variant from a breakage)
    const c = list[0];
    await call('POST', `/v1/changes/${c.id}/health`, { status: 'broken', version: c.version, missing: [{ selector: '#gone' }], url: 'http://localhost:3000/' }, s);
    const before = (await S.db.get("SELECT COUNT(*) AS n FROM health WHERE change_id = ? AND status = 'ok'", c.id)).n;
    await call('POST', '/v1/health', { reports: [reports[0]] }, s);
    assert.equal((await S.db.get("SELECT COUNT(*) AS n FROM health WHERE change_id = ? AND status = 'ok'", c.id)).n, before + 1);
    // bookkeeping leaves updatedAt alone
    const fresh = await kept(S, 'main', 'hl1', 'Never reported');
    const u0 = (await S.changes.get(fresh.id)).updated_at; await new Promise((r) => setTimeout(r, 5));
    await call('POST', `/v1/changes/${fresh.id}/health`, { status: 'ok', version: fresh.version, url: 'http://localhost:3000/b' }, s);
    const after = await S.changes.get(fresh.id);
    assert.equal(after.updated_at, u0); assert.ok(after.last_ok_at > 0); assert.equal(after.last_url, 'http://localhost:3000/b');
  });

  await t('L3: the change list\'s ETag comes from stamps (304 with no body); ?since=<stamp> answers what changed plus the ids', async () => {
    const s = await sess('l3user');
    const mine = []; for (let i = 0; i < 3; i++) mine.push(await kept(S, 'main', 'l3user', `Listed ${i}`));
    const full = await call('GET', '/v1/changes', undefined, s);
    assert.equal(full.status, 200); assert.ok(full.data.stamp && full.data.changes.length >= 3);
    const etag = full.headers.get('etag');
    assert.equal((await call('GET', '/v1/changes', undefined, s, { 'If-None-Match': etag })).status, 304);
    // (entries updated within 5 s of the newest come again too: servers' clocks differ)
    await S.db.run("UPDATE changes SET updated_at = ? WHERE project = 'main'", Date.now() - 600000);
    await S.db.run('UPDATE changes SET updated_at = ? WHERE id = ?', Date.now() - 60000, mine[0].id); S.changes.forget('main');
    const stamp = (await call('GET', '/v1/changes', undefined, s)).data.stamp;
    await S.changes.update(mine[1].id, { title: 'Listed again' });
    const d = await call('GET', `/v1/changes?since=${encodeURIComponent(stamp)}`, undefined, s);
    assert.equal(d.status, 200); assert.equal(d.data.delta, true);
    assert.deepEqual(d.data.changes.map((c) => c.title), ['Listed 0', 'Listed again'], 'the newest before the stamp (within 5 s) and the edited one');
    assert.ok(mine.every((c) => d.data.ids.includes(c.id))); assert.equal(d.data.ids.length, full.data.changes.length);
    assert.notEqual((await call('GET', '/v1/changes', undefined, s, { 'If-None-Match': etag })).status, 304, 'changed: a new ETag');
    // a deleted one leaves ids
    await S.changes.remove(mine[2].id);
    const d2 = await call('GET', `/v1/changes?since=${encodeURIComponent(stamp)}`, undefined, s);
    assert.ok(!d2.data.ids.includes(mine[2].id));
    // something hidden since: the whole list
    const g = await kept(S, 'main', 'olga', 'Everyone sees');
    await S.db.run("UPDATE changes SET scope = 'global' WHERE id = ?", g.id); S.changes.forget('main');
    const st2 = (await call('GET', '/v1/changes', undefined, s)).data.stamp;
    assert.equal((await call('PATCH', `/v1/changes/${g.id}`, { hidden: true }, s)).status, 200);
    const d3 = await call('GET', `/v1/changes?since=${encodeURIComponent(st2)}`, undefined, s);
    assert.ok(!d3.data.delta && d3.data.changes.some((c) => c.id === g.id && c.hidden === true));
    // gzip for the list most people get, made once
    const p1 = await sess('l3plain', 'other'); const p2 = await sess('l3plain2', 'other');
    for (let i = 0; i < 12; i++) { const x = await kept(S, 'other', 'olga', `Other ${i}`, { css: '.y{color:blue}'.repeat(30) }); await S.db.run("UPDATE changes SET scope = 'global' WHERE id = ?", x.id); }
    S.changes.forget('other');
    const a1 = await call('GET', '/v1/changes', undefined, p1, { 'Accept-Encoding': 'gzip' }); const a2 = await call('GET', '/v1/changes', undefined, p2, { 'Accept-Encoding': 'gzip' });
    assert.equal(a1.headers.get('etag'), a2.headers.get('etag')); assert.equal(a1.data.changes.length, 12);
  });

  await t('L2: several changes\' stores in one request', async () => {
    const s = await sess('st2');
    const a = await kept(S, 'main', 'st2', 'Store A'); const b = await kept(S, 'main', 'st2', 'Store B');
    assert.equal((await call('PUT', `/v1/store/${a.id}/count`, { value: 3 }, s)).status, 200);
    assert.equal((await call('PUT', `/v1/store/${b.id}/name`, { value: { x: 1 } }, s)).status, 200);
    const r = await call('GET', `/v1/store?changes=${a.id},${b.id},chg_none`, undefined, s);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.stores[a.id].entries, { count: 3 }); assert.deepEqual(r.data.stores[b.id].entries, { name: { x: 1 } });
    assert.deepEqual(r.data.stores.chg_none.entries, {});
    const one = await call('GET', `/v1/store/${a.id}`, undefined, s);
    assert.deepEqual(r.data.stores[a.id], one.data, 'the same as the per-change answer');
    assert.equal((await call('GET', '/v1/store?changes=', undefined, s)).status, 400);
    // another person's store is theirs
    assert.deepEqual((await call('GET', `/v1/store?changes=${a.id}`, undefined, await sess('st2-other'))).data.stores[a.id].entries, {});
  });

  // ---------- review round 7 ----------
  await t('S1: a receiver that keeps failing backs off as a receiver; past the retry window its old deliveries are given up together; backlog limits; GET /v1/admin/hooks shows each receiver', async () => {
    const d5 = mk('s1');
    const H = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy', LIQUID_HOOK_BACKLOG: '5' }, () => createLiquidServer(resolveConfig({ project: 's1', identity: { mode: 'open' }, ai: { provider: 'mock', mock: async () => 'x' }, hooks: [{ id: 'down', url: `${SIDE}/down` }] }, { cwd: d5, env: { LIQUID_DATA_DIR: d5 } }), { log: quiet }));
    opened.push(H); const cs = client(await H.listen(0, '127.0.0.1'));
    try {
      for (let i = 0; i < 3; i++) await H.hooks.emit('s1', 'change.updated', { actor: 'o', change: { id: `chg_${i}`, title: `T${i}`, scope: 'global' }, data: { i } });
      await H.hooks.deliverDue({ wait: true });
      const rows = await H.db.all("SELECT id, attempts, next_at, status FROM hook_outbox WHERE project = 's1' ORDER BY id");
      assert.equal(rows[0].attempts, 1); assert.ok(rows.every((r) => r.status === 'pending'));
      assert.ok(rows.slice(1).every((r) => r.attempts === 0 && Number(r.next_at) >= Number(rows[0].next_at)), 'the ones behind wait for the receiver\'s next try');
      // the receiver's streak continues across deliveries: after the head was given up, the next one waits longer than 10 s
      const old = Date.now() - 25 * 3600e3;
      await H.db.run("UPDATE hook_outbox SET created_at = ?, next_at = 0 WHERE project = 's1'", old);
      await H.hooks.deliverDue({ wait: true });
      const after = await H.db.all("SELECT id, status, last_error FROM hook_outbox WHERE project = 's1' ORDER BY id");
      assert.ok(after.every((r) => r.status === 'failed'), `all older than the window are given up together: ${JSON.stringify(after)}`);
      assert.match(after[2].last_error, /retry window/);
      await H.hooks.emit('s1', 'change.updated', { actor: 'o', change: { id: 'chg_n', title: 'N', scope: 'global' }, data: {} });
      await H.hooks.deliverDue({ wait: true });
      const fresh = await H.db.get("SELECT attempts, next_at, status FROM hook_outbox WHERE project = 's1' AND status = 'pending'");
      assert.equal(fresh.attempts, 1);
      assert.ok(Number(fresh.next_at) - Date.now() > 50000, 'the receiver\'s 3rd failure in a row: 5 minutes, not 10 s');
      // GET /v1/admin/hooks: receivers
      const r = (await cs('GET', '/v1/admin/hooks?project=s1', undefined, 'yyyyyyyyyyyyyyyy')).data;
      assert.equal(r.receivers.length, 1);
      assert.equal(r.receivers[0].hook, 'down'); assert.equal(r.receivers[0].pending, 1); assert.equal(r.receivers[0].failing, true); assert.ok(r.receivers[0].fails >= 3 && /answered 500/.test(r.receivers[0].lastError));
      // backlog limits: more than LIQUID_HOOK_BACKLOG (5) waiting: the oldest go; older than 30 days: dropped
      for (let i = 0; i < 7; i++) await H.hooks.emit('s1', 'change.updated', { actor: 'o', change: { id: `chg_b${i}`, title: `B${i}`, scope: 'global' }, data: { i } });
      await H.db.run("DELETE FROM claims WHERE key LIKE 'hook-sweep:%'"); // (one sweep per 10 minutes: this one now)
      assert.ok((await H.hooks.sweepBacklog()) >= 3);
      assert.equal((await H.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE project = 's1' AND status = 'pending'")).n, 5);
      const dropped = await H.db.all("SELECT data FROM (SELECT body AS data FROM hook_outbox WHERE project = 's1' AND status = 'dropped')");
      assert.ok(dropped.length >= 3 && !dropped.some((x) => JSON.parse(x.data).data.i === 6), 'the newest stay');
      assert.ok(Number((await H.db.get("SELECT MIN(next_at) AS m FROM hook_outbox WHERE project = 's1' AND status = 'pending'")).m) - Date.now() > 50000, 'dropping the head doesn\'t end the receiver\'s rest: the rest still wait');
      const aged = Date.now() - 31 * 86400e3;
      // (the receiver's head may be in flight right now: only rows still pending are aged)
      const agedN = (await H.db.run("UPDATE hook_outbox SET created_at = ? WHERE project = 's1' AND status = 'pending'", aged)).changes;
      assert.ok(agedN >= 4, `aged ${agedN}`);
      await new Promise((r2) => setTimeout(r2, 1)); // (a new 10-minute claim is needed: run it directly with a new bucket)
      await H.db.run("DELETE FROM claims WHERE key LIKE 'hook-sweep:%'");
      await H.hooks.sweepBacklog();
      assert.equal((await H.db.get("SELECT COUNT(*) AS n FROM hook_outbox WHERE project = 's1' AND status = 'pending' AND created_at = ?", aged)).n, 0);
      // (exactly the rows that were aged: rows dropped earlier for the backlog may carry older timestamps from steps above)
      const agedRows = await H.db.all("SELECT last_error FROM hook_outbox WHERE project = 's1' AND status = 'dropped' AND created_at = ?", aged);
      assert.equal(agedRows.length, agedN); assert.ok(agedRows.every((x) => /30 days/.test(x.last_error)), JSON.stringify(agedRows));
      // ?hook= filters in the query (a full page, not a page filtered afterwards)
      const page = (await cs('GET', '/v1/admin/hooks?project=s1&hook=down&limit=2', undefined, 'yyyyyyyyyyyyyyyy')).data;
      assert.equal(page.deliveries.length, 2); assert.ok(page.nextAfter);
      assert.equal((await cs('GET', '/v1/admin/hooks?project=s1&hook=nope', undefined, 'yyyyyyyyyyyyyyyy')).data.deliveries.length, 0);
    } finally { await H.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }); }
  });

  await t('S8: a delivery queued after another server\'s (clock ahead) event is due on this server\'s clock', async () => {
    const d6 = mk('s8');
    const H = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 's8', identity: { mode: 'open' }, ai: { provider: 'mock', mock: async () => 'x' }, hooks: [{ id: 'up', url: `${SIDE}/s8` }] }, { cwd: d6, env: { LIQUID_DATA_DIR: d6 } }), { log: quiet }));
    opened.push(H);
    try {
      await H.db.kvSet('hook-seq:s8', JSON.stringify({ seq: 41, at: Date.now() + 10 * 60000 })); // another server, 10 minutes ahead
      got.length = 0;
      await H.hooks.emit('s8', 'change.updated', { actor: 'o', change: { id: 'chg_s8', title: 'S8', scope: 'global' }, data: {} });
      const g8 = await until(() => got.find((x) => x.path === '/s8'), 3000);
      assert.ok(g8, 'delivered now'); assert.equal(g8.json.seq, 42); assert.ok(g8.json.at >= Date.now() + 9 * 60000, 'the body\'s at stays monotonic');
      const row = await H.db.get("SELECT created_at FROM hook_outbox WHERE project = 's8'");
      assert.ok(Math.abs(Number(row.created_at) - Date.now()) < 5000, 'created_at on this server\'s clock');
    } finally { await H.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }); }
  });

  await t('S2: an audit cursor past every entry ever written is 409 cursor-ahead', async () => {
    const ahead = await call('GET', '/v1/admin/audit?project=main&after=s:999999999', undefined, OPS);
    assert.equal(ahead.status, 409); assert.equal(ahead.data.code, 'cursor-ahead');
  });

  await t('S2: SQLite audit cursors survive deleting the newest rows: a project deleted with its audit log, retention emptying the table', async () => {
    const d7 = mk('s2'); const T = 'x:yyyyyyyyyyyyyyyy'.split(':')[1];
    const H = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 'keep', identity: { mode: 'open', owners: ['o'] }, projects: { gone: {} }, retention: { auditDays: 0.00001 }, ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: d7, env: { LIQUID_DATA_DIR: d7 } }), { log: quiet }));
    opened.push(H); const cs = client(await H.listen(0, '127.0.0.1'));
    try {
      const k = await kept(H, 'keep', 'o', 'Keep'); await cs('PATCH', `/v1/admin/changes/${k.id}?project=keep`, { title: 'k1' }, T);
      const g = await kept(H, 'gone', 'o', 'Gone'); for (let i = 0; i < 3; i++) await cs('PATCH', `/v1/admin/changes/${g.id}?project=gone`, { title: `g${i}` }, T);
      await new Promise((r) => setTimeout(r, 2100));
      const cur = (await cs('GET', '/v1/admin/audit?project=*&after=start&limit=1000', undefined, T)).data.nextAfter;
      const del = await cs('DELETE', '/v1/admin/projects/gone?project=keep&audit=delete&confirm=gone', undefined, T);
      assert.ok([200, 202].includes(del.status), JSON.stringify(del.data));
      await until(async () => !(await H.db.get("SELECT 1 AS x FROM liquid_audit WHERE project = 'gone' AND action = 'change.update' LIMIT 1")), 5000);
      await cs('PATCH', `/v1/admin/changes/${k.id}?project=keep`, { title: 'k2' }, T);
      await new Promise((r) => setTimeout(r, 2100));
      const got2 = (await cs('GET', `/v1/admin/audit?project=*&after=${encodeURIComponent(cur)}`, undefined, T)).data;
      assert.ok(got2.entries.some((e) => e.detail && e.detail.title === 'k2'), JSON.stringify(got2.entries.map((e) => e.action)));
      // retention (auditDays) empties the table: the next entry still comes after the last cursor
      const cur2 = got2.nextAfter;
      await new Promise((r) => setTimeout(r, 1000));
      await H.retention();
      assert.equal((await H.db.get('SELECT COUNT(*) AS n FROM liquid_audit')).n, 0, 'emptied');
      await cs('PATCH', `/v1/admin/changes/${k.id}?project=keep`, { title: 'k3' }, T);
      await new Promise((r) => setTimeout(r, 2100));
      const got3 = (await cs('GET', `/v1/admin/audit?project=*&after=${encodeURIComponent(cur2)}`, undefined, T)).data;
      assert.ok(got3.entries.some((e) => e.detail && e.detail.title === 'k3'), JSON.stringify(got3));
    } finally { await H.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }); }
  });

  await t('S3: a /v1/code module works when called with ctx only (0.4 clients)', async () => {
    const c = await kept(S, 'main', 'olga', 'Module', { js: 'ctx.out.push(typeof setTimeout, typeof queueMicrotask); setTimeout(() => {}, 0);' });
    const r = await fetch(`${urlS}/v1/code/${c.id}/${c.version}.mjs`); const src = await r.text();
    assert.match(src, /setTimeout = globalThis\.setTimeout/);
    const m = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
    const ctx = { out: [] }; await m.default(ctx);
    assert.deepEqual(ctx.out, ['function', 'function']);
    let used = false; await m.default({ out: [] }, () => { used = true; }); assert.equal(used, true, 'the runtime\'s guarded timer, when passed');
  });

  await t('S5, S19, S18: promotion detail has the patch; config view says who may ask; overridden reports are kept; saving prices keeps cache prices', async () => {
    const c = await kept(S, 'main', 'olga', 'Promoted');
    await S.db.run("INSERT INTO promotions (id, project, change_id, branch, status, summary, diffstat, patch, created_at) VALUES ('prm_1', 'main', ?, 'liquid/x', 'done', 's', '1 file', 'diff --git a/x b/x', ?)", c.id, Date.now());
    assert.equal((await call('GET', '/v1/admin/promotions/prm_1?project=main', undefined, OPS)).data.patch, 'diff --git a/x b/x');
    assert.equal((await call('GET', '/v1/admin/config?project=owners', undefined, OPS)).data.policy.ask.who, 'owners');
    // overridden
    const s = await sess('ovr'); const o = await kept(S, 'main', 'ovr', 'Overridden');
    await call('POST', `/v1/changes/${o.id}/health`, { status: 'ok', version: o.version, url: 'http://localhost:3000/' }, s);
    await call('POST', `/v1/changes/${o.id}/health`, { status: 'ok', version: o.version, overridden: true, overriddenSelectors: ['.price'], url: 'http://localhost:3000/' }, s);
    const h = (await call('GET', `/v1/admin/changes/${o.id}?project=main`, undefined, OPS)).data.health;
    assert.ok(h.some((x) => x.details && x.details.overridden === true && x.details.overriddenSelectors[0] === '.price'), JSON.stringify(h));
    // prices
    assert.equal((await call('PUT', '/v1/admin/ai?project=main', { prices: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }, OPS)).status, 200);
    assert.equal((await call('PUT', '/v1/admin/ai?project=main', { prices: { input: 4, output: 16 } }, OPS)).status, 200);
    const saved = S.settings ? S.settings.ai('main') : null;
    const st = saved || (await call('GET', '/v1/admin/ai?project=main', undefined, OPS)).data.saved.project;
    const pr = st.prices || (st.values || {}).prices;
    assert.deepEqual(pr, { input: 4, output: 16, cacheRead: 0.3, cacheWrite: 3.75 }, JSON.stringify(st));
    await call('PUT', '/v1/admin/ai?project=main', { prices: '' }, OPS);
  });

  await t('S9/S10: cursors carry their sort key (an approval decided between pages doesn\'t break paging); ?order=id walks users and changes completely', async () => {
    const pend = [];
    for (let i = 0; i < 4; i++) { const c = await kept(S, 'main', 'pu3', `Pending ${i}`); const r = await call('POST', `/v1/admin/changes/${c.id}/global?project=main`, {}, OPS); pend.push({ id: c.id, approvalId: r.data.approvalId }); await new Promise((r2) => setTimeout(r2, 3)); }
    const p1 = (await call('GET', '/v1/admin/approvals?project=main&limit=2', undefined, OPS)).data;
    assert.equal(p1.approvals.length, 2); assert.ok(p1.nextAfter);
    // the last one shown is decided meanwhile
    const last = p1.approvals[1];
    await call('POST', `/v1/admin/changes/${last.changeId}/reject?project=main`, { approvalId: last.approvalId }, OPS);
    const p2 = await call('GET', `/v1/admin/approvals?project=main&limit=50&after=${encodeURIComponent(p1.nextAfter)}`, undefined, OPS);
    assert.equal(p2.status, 200); assert.ok(!p2.data.approvals.some((x) => p1.approvals.some((y) => y.changeId === x.changeId)), 'no repeats');
    const shown = new Set([...p1.approvals, ...p2.data.approvals].map((x) => x.changeId));
    assert.ok(pend.filter((x) => x.id !== last.changeId).every((x) => shown.has(x.id)), 'none skipped');
    for (const x of pend) await call('POST', `/v1/admin/changes/${x.id}/reject?project=main`, { approvalId: x.approvalId }, OPS).catch(() => {});
    // order=id: complete even when people are seen (and changes edited) between pages
    for (const [p, key] of [['/v1/admin/users?project=main&order=id', 'users'], ['/v1/admin/changes?project=main&order=id', 'changes']]) {
      const seen = []; let after = null;
      for (let i = 0; i < 200; i++) {
        const r = (await call('GET', `${p}&limit=3${after ? `&after=${encodeURIComponent(after)}` : ''}`, undefined, OPS)).data;
        seen.push(...r[key].map((x) => x.id));
        if (i === 0) { await sess('pu1'); await S.db.run("UPDATE changes SET updated_at = ? WHERE project = 'main'", Date.now() + 1000); }
        if (!r.nextAfter) break; after = r.nextAfter;
      }
      const ids = [...seen].sort(); assert.deepEqual(seen, ids, `${key}: by id`); assert.equal(new Set(seen).size, seen.length);
      const total = key === 'users' ? (await S.db.get("SELECT COUNT(*) AS n FROM users WHERE project = 'main'")).n : (await S.db.get("SELECT COUNT(*) AS n FROM changes WHERE project = 'main' AND status != 'draft'")).n;
      assert.equal(seen.length, total, `${key}: all of them`);
    }
  });

  await t('S11/S12: a delta always has the pushed change; status, enabled and verified are part of the list\'s ETag; D8: paused "all" has a stamp', async () => {
    const s = await sess('s11');
    const a = await kept(S, 'main', 's11', 'Delta A'); const b = await kept(S, 'main', 's11', 'Delta B');
    await S.db.run("UPDATE changes SET updated_at = ? WHERE project = 'main'", Date.now() - 600000); S.changes.forget('main');
    const full = await call('GET', '/v1/changes', undefined, s);
    // the pushed change's stamp is older than the list's stamp - 5 s (a slow clock): it still comes
    await S.db.run("UPDATE changes SET title = 'Delta B2', updated_at = ? WHERE id = ?", Date.now() - 300000, b.id);
    const d = (await call('GET', `/v1/changes?since=${encodeURIComponent(full.data.stamp)}&change=${b.id}&after=${Date.now() - 300000}`, undefined, s)).data;
    assert.ok(d.delta && d.changes.some((c) => c.id === b.id && c.title === 'Delta B2'), JSON.stringify(d.changes.map((c) => c.title)));
    // a status change without a new updatedAt still changes the ETag
    const e1 = (await call('GET', '/v1/changes', undefined, s)).headers.get('etag');
    await S.db.run("UPDATE changes SET status = 'broken' WHERE id = ?", a.id);
    assert.notEqual((await call('GET', '/v1/changes', undefined, s)).headers.get('etag'), e1);
    // a verify report on the current version is an edit
    const u0 = (await S.changes.get(b.id)).updated_at;
    await S.changes.setReport(b.id, b.version, { ok: true });
    assert.ok((await S.changes.get(b.id)).updated_at > u0);
    // paused "all"
    assert.equal((await call('POST', '/v1/admin/pause?project=main', { scope: 'all', reason: 't' }, OPS)).status, 200);
    const pz = (await call('GET', '/v1/changes', undefined, s)).data;
    assert.equal(pz.paused, 'all'); assert.ok(typeof pz.stamp === 'string');
    assert.equal((await call('DELETE', '/v1/admin/pause?project=main', undefined, OPS)).status, 200);
  });

  await t('S13: a deployer can\'t import a change for every tenant (no tenant in the export, or tenantMap dropping it); S16: a failed apply leaves the approval to retry', async () => {
    const c = await kept(S, 'main', 'olga', 'Tenantless');
    await S.db.run("UPDATE changes SET scope = 'global', tenant = NULL WHERE id = ?", c.id);
    const ex = (await call('GET', '/v1/admin/project/export?project=main', undefined, OPS)).data;
    const item = ex.changes.find((x) => x.id === c.id);
    const r = await call('POST', '/v1/admin/project/import?project=main', { origin: 'tenantless-test', changes: [{ ...item, tenant: null }] }, 'deploy-token-dddd');
    assert.equal(r.status, 200); assert.equal(r.data.created, 0); assert.match(JSON.stringify(r.data.rejected), /every tenant/);
    assert.equal((await call('POST', '/v1/admin/project/import?project=main', { origin: 'tenantless-test2', changes: [{ ...item, tenant: 'acme' }] }, 'deploy-token-dddd')).data.created + 0 >= 0, true);
    // S16
    const p = await kept(S, 'main', 'pu3', 'Fails to apply');
    const req = (await call('POST', `/v1/admin/changes/${p.id}/global?project=main`, {}, OPS)).data;
    const otto = await sess('otto');
    const orig = S.changes.makeGlobal; S.changes.makeGlobal = async () => { throw new Error('disk full'); };
    const f1 = await call('POST', `/v1/admin/changes/${p.id}/approve?project=main`, { approvalId: req.approvalId }, otto);
    S.changes.makeGlobal = orig;
    assert.equal(f1.status, 409); assert.equal(f1.data.code, 'apply-failed');
    assert.ok((await call('GET', '/v1/admin/approvals?project=main', undefined, OPS)).data.approvals.some((x) => x.changeId === p.id), 'still waiting');
    const f2 = await call('POST', `/v1/admin/changes/${p.id}/approve?project=main`, { approvalId: req.approvalId }, otto);
    assert.equal(f2.status, 200, JSON.stringify(f2.data)); assert.equal(f2.data.applied, true);
    const f3 = await call('POST', `/v1/admin/changes/${p.id}/approve?project=main`, { approvalId: req.approvalId }, otto);
    assert.equal(f3.data.already, true); assert.equal(f3.data.applied, true);
  });

  await t('projects: limited says the credential reaches some projects only; the config view names hooks by id', async () => {
    assert.equal((await call('GET', '/v1/admin/projects', undefined, 'auditmain-token-cccc')).data.limited, true);
    assert.equal((await call('GET', '/v1/admin/projects', undefined, OPS)).data.limited, false);
    assert.equal((await call('GET', '/v1/admin/config?project=main', undefined, OPS)).data.hooks[0].id, 'siem');
  });

  await t('admin.origins: a browser page not in it can\'t call the admin API, and the answer says admin.origins', async () => {
    const d3 = mk('ao');
    const app = await withEnv({ LIQUID_ADMIN_TOKENS: 'x:yyyyyyyyyyyyyyyy' }, () => createLiquidServer(resolveConfig({ project: 'ao', origins: ['http://localhost:*'], admin: { origins: ['https://admin.example.org'] }, identity: { mode: 'open' }, ai: { provider: 'mock', mock: async () => 'x' } }, { cwd: d3, env: { LIQUID_DATA_DIR: d3 } }), { log: capture }));
    opened.push(app);
    const c3 = client(await app.listen(0, '127.0.0.1'));
    logs.length = 0;
    const r = await c3('GET', '/v1/admin/overview?project=ao', undefined, 'yyyyyyyyyyyyyyyy');
    assert.equal(r.status, 403); assert.equal(r.data.code, 'origin-not-allowed'); assert.match(r.data.error, /admin\.origins/);
    assert.ok(logs.some(([lv, l]) => lv === 'warn' && /admin\.origins/.test(l)));
    assert.equal((await c3('GET', '/v1/admin/overview?project=ao', undefined, 'yyyyyyyyyyyyyyyy', { Origin: 'https://admin.example.org' })).status, 200);
    assert.equal((await c3('POST', '/v1/session', { project: 'ao', user: { id: 'u' } })).status, 200, 'the widget\'s origins are unchanged');
  });
} finally {
  for (const app of opened) await app.close({ delayMs: 0, timeoutMs: 300, runDrainMs: 0 }).catch(() => {});
  side.close();
}
console.log(`admin api: ${n} groups passed`);
process.exit(process.exitCode || 0);
