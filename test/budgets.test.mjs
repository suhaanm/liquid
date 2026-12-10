// Spend limits and starting runs: every daily limit with its code (person across projects, owner, guests, tenant, app,
// server), the 80 % warning (once a day, as an alert), spend totals for a gauge, the AI-not-set-up message for owners
// and for everyone else, and POST /v1/runs idempotency: the same request id never starts a second run, and two requests
// at once never start two runs for one person (SQLite; PostgreSQL too with PG_TEST_URL, across two "servers").
import assert from 'node:assert/strict';
import { openDb, uid } from '../src/server/db.js';
import { createRuns, identityRealm, AI_NOT_SET_UP_OWNER, AI_NOT_SET_UP_OTHERS } from '../src/server/runs.js';
import { createChangeStore } from '../src/server/changes.js';
import { resolveConfig, projectConfig } from '../src/server/config.js';
import { ALL_ALERT_EVENTS } from '../src/server/alerts.js';

let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const quiet = { log() {}, info() {}, warn() {}, error() {}, event() {} };
const DAY = 86400000;

// A provider that answers when told to (so runs can be kept "running" while a test looks at them).
function gatedProvider(costUsd = 0.01) {
  const gates = [];
  return {
    gates,
    provider: { name: 'test', run: () => new Promise((resolve) => gates.push(() => resolve({ finalText: 'An answer.', costUsd, turns: 1 }))) },
    openAll() { while (gates.length) gates.shift()(); },
  };
}

function makeRuns(db, cfg, { provider = gatedProvider().provider, alerts = [], cfgFor = () => cfg } = {}) {
  return createRuns({
    db, changes: createChangeStore(db), functions: { invoke: async () => ({ ok: true }) }, provider, cfgFor,
    pushUser: () => {}, hasStream: () => false, alert: async (project, event, fields) => { alerts.push({ project, event, ...fields }); }, log: quiet,
  });
}
const spend = (db, { project = 'p', user = 'u1', usd, at = Date.now() - 1000 }) => db.run("INSERT INTO runs (id, project, user_id, kind, status, cost_usd, started_at) VALUES (?, ?, ?, 'generate', 'answered', ?, ?)", uid('run_'), project, user, usd, at);

await t('each daily limit refuses with its own code; a person\'s spend counts across every project', async () => {
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'mock', budgetPerUserPerDayUsd: 1, budgetGuestsPerDayUsd: 0.5, budgetPerTenantPerDayUsd: 3, budgetPerOwnerPerDayUsd: 2, budgetPerProjectPerDayUsd: 10, budgetPerDayUsd: 20 } }, { cwd: '/tmp', env: {} });
  const runs = makeRuns(db, cfg);
  // the invented-project dodge: spend in project "p" and in "p-other" add up for the same person id
  await spend(db, { project: 'p', usd: 0.6 }); await spend(db, { project: 'p-other', usd: 0.5 });
  let r = await runs.spendCheck({ cfg, project: 'p-new', userId: 'u1' });
  assert.equal(r.ok, false); assert.equal(r.code, 'budget-person'); assert.equal(r.scope, 'person'); assert.match(r.message, /today's limit/); assert.equal(r.limitUsd, 1);
  assert.equal((await runs.spendCheck({ cfg, project: 'p', userId: 'u2' })).ok, true, 'another person is fine');
  await spend(db, { user: 'u1', usd: 5, at: Date.now() - DAY - 1000 }); // yesterday's spend doesn't count
  await spend(db, { user: 'boss', usd: 2 });
  r = await runs.spendCheck({ cfg, project: 'p', userId: 'boss', owner: true });
  assert.equal(r.code, 'budget-owner', 'owners were unlimited; budgetPerOwnerPerDayUsd limits them');
  await db.run("INSERT INTO users (project, id, anonymous, tenant) VALUES ('p', 'anon:g1', 1, NULL), ('p', 't1', 0, 'acme'), ('p', 't2', 0, 'acme')");
  await spend(db, { user: 'anon:g1', usd: 0.5 });
  r = await runs.spendCheck({ cfg, project: 'p', userId: 'anon:g2', guest: true });
  assert.equal(r.code, 'budget-guests', 'guests share one allowance');
  await spend(db, { user: 't1', usd: 0.9 }); await spend(db, { user: 't2', usd: 0.9 }); await spend(db, { user: 't2', usd: 0.9 }); await db.run("INSERT INTO users (project, id, tenant) VALUES ('p', 't3', 'acme')"); await spend(db, { user: 't3', usd: 0.4 });
  r = await runs.spendCheck({ cfg, project: 'p', userId: 't4', tenant: 'acme' });
  assert.equal(r.code, 'budget-tenant');
  assert.equal((await runs.spendCheck({ cfg, project: 'p', userId: 'x9', tenant: 'globex' })).ok, true, 'another tenant is fine');
  await spend(db, { user: 'z', usd: 6 });
  r = await runs.spendCheck({ cfg, project: 'p', userId: 'y' });
  assert.equal(r.code, 'budget-app');
  await spend(db, { project: 'q', user: 'z', usd: 10 });
  r = await runs.spendCheck({ cfg, project: 'q2', userId: 'y' });
  assert.equal(r.code, 'budget-server', 'budgetPerDayUsd covers every project');
  const totals = await runs.spendTotals();
  assert.ok(totals.serverUsd > 20); assert.equal(totals.projects.find((x) => x.project === 'q').usd, 10);
  assert.ok(totals.projects[0].usd >= totals.projects[1].usd, 'biggest first');
});

await t('at 80 % of a shared limit: a warning in the answer and one budget-warning alert per scope per day', async () => {
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'mock', budgetPerProjectPerDayUsd: 10, budgetPerUserPerDayUsd: 100 } }, { cwd: '/tmp', env: {} });
  const alerts = [];
  const runs = makeRuns(db, cfg, { alerts });
  await spend(db, { user: 'a', usd: 8.5 });
  const r = await runs.spendCheck({ cfg, project: 'p', userId: 'b' });
  assert.equal(r.ok, true); assert.deepEqual(r.warn, { scope: 'app', usedUsd: 8.5, limitUsd: 10 });
  await runs.spendCheck({ cfg, project: 'p', userId: 'c' });
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(alerts.filter((a) => a.event === 'budget-warning').length, 1, 'once a day');
  assert.match(alerts[0].text, /85% of today's AI limit for the app/);
  assert.ok(ALL_ALERT_EVENTS.includes('budget-warning'));
  await spend(db, { user: 'a', usd: 2 });
  assert.equal((await runs.spendCheck({ cfg, project: 'p', userId: 'b' })).code, 'budget-app');
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(alerts.some((a) => a.event === 'budget'), 'used up: the budget alert');
});

await t('AI not set up: owners get the fix, everyone else that it is the owner\'s to do; setup errors are never "ran into a problem"', async () => {
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'openai' } }, { cwd: '/tmp', env: {} });
  const runs = makeRuns(db, cfg);
  const owner = runs.aiSetupProblem(cfg, { owner: true });
  assert.equal(owner.code, 'ai-not-set-up'); assert.equal(owner.message, AI_NOT_SET_UP_OWNER); assert.match(owner.detail, /API key/);
  assert.equal(runs.aiSetupProblem(cfg, { owner: false }).message, AI_NOT_SET_UP_OTHERS);
  assert.equal(runs.aiSetupProblem(cfg, { loopback: true }).message, AI_NOT_SET_UP_OWNER);
  assert.equal(runs.aiSetupProblem(resolveConfig({ ai: { provider: 'mock' } }, { cwd: '/tmp', env: {} })), null);
  // a run whose provider fails with a setup error tells the person so
  const failing = { name: 'x', run: async () => ({ finalText: '', costUsd: 0, turns: 0, error: 'The Anthropic credentials are missing or invalid (add the key in Settings → AI provider, or set ANTHROPIC_API_KEY).' }) };
  const r2 = makeRuns(db, resolveConfig({ ai: { provider: 'mock' } }, { cwd: '/tmp', env: {} }), { provider: failing });
  const { run } = await r2.startRun({ project: 'p', user: { id: 'pat', name: 'Pat' }, prompt: 'x', context: { url: 'http://x/' } });
  for (let i = 0; i < 50 && !run.finalized; i++) await new Promise((res) => setTimeout(res, 20));
  const err = run.events.find((e) => e.type === 'error');
  assert.equal(err.data.message, AI_NOT_SET_UP_OTHERS);
});

async function idempotency(label, dbA, dbB) {
  const cfg = resolveConfig({ ai: { provider: 'mock' } }, { cwd: '/tmp', env: {} });
  const g = gatedProvider();
  const A = makeRuns(dbA, cfg, { provider: g.provider }); const B = makeRuns(dbB, cfg, { provider: g.provider });
  const user = { id: `p-${label}`, name: 'Pat' };
  const rid = `req_${label}_0123456789abcdef`;
  const first = await A.startRun({ project: 'p', user, prompt: 'make it red', context: { url: 'http://x/' }, requestId: rid });
  assert.equal(first.existing, false);
  const again = await B.startRun({ project: 'p', user, prompt: 'make it red', context: { url: 'http://x/' }, requestId: rid });
  assert.equal(again.existing, true); assert.equal(again.run.id, first.run.id, 'the same request id answers with the same run');
  const busy = await A.startRun({ project: 'p', user, prompt: 'something else', context: { url: 'http://x/' } }).catch((e) => e);
  assert.equal(busy.code, 'run-active'); assert.equal(busy.runId, first.run.id); assert.equal(busy.status, 409);
  await assert.rejects(A.startRun({ project: 'p', user, prompt: 'x', requestId: 'short' }), /requestId must be 16 to 64/);
  g.openAll();
  for (let i = 0; i < 100 && !first.run.finalized; i++) await new Promise((res) => setTimeout(res, 20));
  // ten requests at once (half on each "server"): exactly one starts
  const user2 = { id: `q-${label}`, name: 'Quinn' };
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? B : A).startRun({ project: 'p', user: user2, prompt: `ask ${i}`, context: { url: 'http://x/' }, requestId: `req_${label}_parallel_${i}_xx` }).catch((e) => e)));
  const started = results.filter((r) => r && r.run && !r.existing);
  assert.equal(started.length, 1, `${results.map((r) => r.code || (r.existing ? 'existing' : 'started')).join(', ')}`);
  assert.ok(results.filter((r) => r.code === 'run-active').every((e) => e.runId === started[0].run.id));
  const rows = await dbA.all("SELECT id FROM runs WHERE project = 'p' AND user_id = ? AND status IN ('queued','running','waiting')", user2.id);
  assert.equal(rows.length, 1);
  g.openAll();
}

await t('SQLite: the same request id never starts a second run, and requests at once start one run per person', async () => {
  const db = await openDb(':memory:');
  await idempotency('lite', db, db);
});

// The review's scenario (round 6, spend.mjs): one person, five projects, a $1 daily allowance, runs of $0.90, one at a
// time. They all used to run ($4.50).
async function acrossProjects(label, dbA, dbB) {
  const cfg = resolveConfig({ ai: { provider: 'mock', budgetPerUserPerDayUsd: 1, maxConcurrent: 1 } }, { cwd: '/tmp', env: {} });
  const g = gatedProvider(0.9);
  const A = makeRuns(dbA, cfg, { provider: g.provider }); const B = makeRuns(dbB, cfg, { provider: g.provider });
  const projects = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const settle = async (list) => { for (let i = 0; i < 300 && !list.every((r) => r.finalized); i++) { if (g.gates.length) g.gates.shift()(); await new Promise((res) => setTimeout(res, 15)); } };
  const spent = async (id) => Number((await dbA.get('SELECT COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE user_id = ?', id)).c);
  // as POST /v1/runs does it (spendCheck, then startRun): while the first is queued or running, it counts as spent
  const user = { id: `mallory-${label}`, name: 'Mallory' };
  const answers = [];
  for (const p of projects) {
    const s2 = await A.spendCheck({ cfg, project: p, userId: user.id });
    answers.push(s2.ok ? (await A.startRun({ project: p, user, prompt: 'hello', context: { url: 'http://x/' } })).run : s2);
  }
  assert.ok(answers[0].id, 'the first starts');
  for (const r of answers.slice(1)) { assert.equal(r.code, 'budget-person'); assert.match(r.message, /in progress in another app/); assert.equal(r.usedUsd, 0); assert.equal(r.reservedUsd, 10); }
  await settle([answers[0]]);
  assert.equal(await spent(user.id), 0.9);
  // the checks at POST time passed for all five at once (as simultaneous requests might): each is checked again as it
  // starts, under a lock for the person. Spend stays within one request of the limit, as inside one project.
  const user2 = { id: `eve-${label}`, name: 'Eve' };
  const started = [];
  for (const [i, p] of projects.entries()) started.push((await (i % 2 ? B : A).startRun({ project: p, user: user2, prompt: 'hello', context: { url: 'http://x/' } })).run);
  await settle(started);
  const total = await spent(user2.id);
  assert.ok(total <= 1.8 + 1e-9, `spent ${total}`);
  const refused = started.filter((r) => r.status === 'error');
  assert.ok(refused.length >= 3, started.map((r) => r.status).join(','));
  for (const r of refused) assert.equal(r.events.find((e) => e.type === 'error').data.code, 'budget-person');
}

await t('per person across projects: requests in progress count as spent, and each queued one is checked again as it starts (review R9)', async () => {
  const db = await openDb(':memory:');
  await acrossProjects('lite', db, db);
});

await t('a queued request is checked again for the person, owner and guests limits when it starts', async () => {
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'mock', budgetPerUserPerDayUsd: 1, budgetPerOwnerPerDayUsd: 1, budgetGuestsPerDayUsd: 1, maxConcurrent: 1 } }, { cwd: '/tmp', env: {} });
  const g = gatedProvider(0.01);
  const runs = makeRuns(db, cfg, { provider: g.provider });
  await db.run("INSERT INTO users (project, id, anonymous) VALUES ('p', 'anon:g1', 1), ('p', 'anon:g2', 1)");
  const go = async (id, extra = {}) => (await runs.startRun({ project: 'p', user: { id, name: id, ...extra }, prompt: 'x', context: { url: 'http://x/' } })).run;
  const holder = await go('holder');
  const queued = [await go('u1'), await go('boss', { owner: true }), await go('anon:g1')];
  for (let i = 0; i < 50 && holder.status !== 'running'; i++) await new Promise((res) => setTimeout(res, 10));
  assert.ok(queued.every((r) => r.status === 'queued'));
  // meanwhile their allowances were used up elsewhere
  await spend(db, { project: 'q', user: 'u1', usd: 1 }); await spend(db, { project: 'q', user: 'boss', usd: 1 }); await spend(db, { project: 'p', user: 'anon:g2', usd: 1 });
  for (let i = 0; i < 200 && !queued.every((r) => r.finalized); i++) { if (g.gates.length) g.gates.shift()(); await new Promise((res) => setTimeout(res, 10)); }
  assert.deepEqual(queued.map((r) => r.events.find((e) => e.type === 'error')?.data.code), ['budget-person', 'budget-owner', 'budget-guests']);
});

await t('a person\'s spend is pooled only across projects that share the same sign-in (identityRealm)', async () => {
  const db = await openDb(':memory:');
  const base = resolveConfig({ allowAnyProject: true, identity: { mode: 'signed', secret: 'base-secret-0123456789abcdef0123456789' }, ai: { provider: 'mock', budgetPerUserPerDayUsd: 1 }, projects: { own: { identity: { secret: 'own-secret-0123456789abcdef0123456789ab' } }, same: { title: 'Same sign-in' } } }, { cwd: '/tmp', env: {} });
  const cfgFor = (p) => projectConfig(base, p, { log: quiet });
  const runs = makeRuns(db, base, { cfgFor });
  await spend(db, { project: 'p9', user: '1', usd: 1.5 });
  assert.equal((await runs.spendCheck({ cfg: cfgFor('own'), project: 'own', userId: '1' })).ok, true, 'user "1" of a project with its own identity is someone else');
  assert.equal((await runs.spendCheck({ cfg: cfgFor('p10'), project: 'p10', userId: '1' })).code, 'budget-person', 'another invented project: the same person');
  assert.equal((await runs.spendCheck({ cfg: cfgFor('same'), project: 'same', userId: '1' })).code, 'budget-person', 'a configured project with the default sign-in: the same person');
  await spend(db, { project: 'own', user: '1', usd: 1 });
  assert.equal((await runs.spendCheck({ cfg: cfgFor('own'), project: 'own', userId: '1' })).code, 'budget-person');
  assert.equal(identityRealm(cfgFor('p10')), identityRealm(cfgFor('same')));
  assert.notEqual(identityRealm(cfgFor('own')), identityRealm(cfgFor('p10')));
  assert.equal(identityRealm({ identity: { mode: 'open', secret: 'a' } }), identityRealm({ identity: {} }), 'open: ids are what people say, wherever');
  assert.equal(identityRealm({ identity: { mode: 'signed', jwksUrl: 'https://a/jwks', issuer: 'https://a' } }), identityRealm({ identity: { mode: 'signed', issuer: 'https://a', jwksUrl: ['https://a/jwks'] } }));
  assert.notEqual(identityRealm({ identity: { mode: 'signed', jwksUrl: 'https://a/jwks', issuer: 'https://a' } }), identityRealm({ identity: { mode: 'signed', jwksUrl: 'https://a/jwks', issuer: 'https://b' } }));
});

await t('ai.budgetPerDayUsd 0 allows nothing (like the other shared limits); budgetPerUserPerDayUsd and budgetPerProjectPerDayUsd 0 stay "no limit"', async () => {
  const db = await openDb(':memory:');
  const zero = resolveConfig({ ai: { provider: 'mock', budgetPerDayUsd: 0 } }, { cwd: '/tmp', env: {} });
  const r = await makeRuns(db, zero).spendCheck({ cfg: zero, project: 'p', userId: 'u' });
  assert.equal(r.ok, false); assert.equal(r.code, 'budget-server'); assert.equal(r.limitUsd, 0);
  const old = resolveConfig({ ai: { provider: 'mock', budgetPerUserPerDayUsd: 0, budgetPerProjectPerDayUsd: 0 } }, { cwd: '/tmp', env: {} });
  await spend(db, { user: 'u', usd: 50 });
  assert.equal((await makeRuns(db, old).spendCheck({ cfg: old, project: 'p', userId: 'u' })).ok, true);
});

await t('queued runs: "Waiting for a free slot" saved and published once, then only their place in the queue, to open streams (review L4)', async () => {
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'mock', maxConcurrent: 1, budgetPerUserPerDayUsd: null } }, { cwd: '/tmp', env: {} });
  const g = gatedProvider(0);
  let updates = 0; const published = [];
  const counted = Object.create(db); counted.run = (sql, ...a) => { if (/^UPDATE runs SET status = \?, events/.test(sql)) updates++; return db.run(sql, ...a); };
  const cluster = { id: 'test', shared: true, publish: async (ch, m) => { if (ch === 'run') published.push(m); }, on() {} };
  const runs = createRuns({ db: counted, changes: createChangeStore(db), functions: { invoke: async () => ({ ok: true }) }, provider: g.provider, cfgFor: () => cfg, pushUser: () => {}, hasStream: () => false, cluster, log: quiet });
  const go = async (id) => (await runs.startRun({ project: 'p', user: { id, name: id }, prompt: 'x', context: { url: 'http://x/' } })).run;
  const holder = await go('holder');
  for (let i = 0; i < 50 && !g.gates.length; i++) await new Promise((r) => setTimeout(r, 10));
  const queued = []; for (let i = 0; i < 6; i++) queued.push(await go(`q${i}`));
  // a browser following the last one
  const seen = []; const stream = { send: (type, data, id) => seen.push({ type, data, id }), close() {} };
  await runs.subscribe(queued[5].id, stream, 0);
  const waiting = (r) => r.events.filter((e) => e.type === 'status' && e.data.status === 'queued');
  for (const [i, r] of queued.entries()) { assert.equal(waiting(r).length, 1, `${r.userId}: one saved waiting event`); assert.equal(waiting(r)[0].data.position, i + 1); }
  // the queue moves one at a time: the followed run hears its new place each time, nothing more is saved or published
  for (let i = 0; i < 200 && queued.some((r) => !r.finalized); i++) { if (g.gates.length) g.gates.shift()(); await new Promise((r) => setTimeout(r, 5)); }
  for (let i = 0; i < 50 && !holder.finalized; i++) await new Promise((r) => setTimeout(r, 5));
  for (const r of queued) assert.equal(waiting(r).length, 1, `${r.userId}: still one`);
  const positions = seen.filter((e) => e.type === 'status' && e.data.status === 'queued').map((e) => e.data.position);
  assert.deepEqual(positions, [6, 5, 4, 3, 2, 1], 'its place, counting down (the first from its saved event)');
  assert.ok(seen.filter((e) => e.type === 'status' && e.data.status === 'queued').slice(1).every((e) => e.id == null), 'places are not events with ids (not saved, not replayed)');
  assert.equal(published.filter((m) => m.ev && m.ev.data && m.ev.data.status === 'queued').length, 6, 'one published waiting event per queued run');
  assert.ok(updates <= 7 * 6, `${updates} run updates for 7 runs`);
  const saved = (await db.all("SELECT events FROM runs WHERE user_id LIKE 'q%'")).map((r) => JSON.parse(r.events));
  for (const ev of saved) assert.equal(ev.filter((e) => e.type === 'status' && e.data.status === 'queued').length, 1);
});

await t('queued runs followed from another server count down there too (current place in the replay, then throttled updates)', async () => {
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'mock', maxConcurrent: 1, budgetPerUserPerDayUsd: null } }, { cwd: '/tmp', env: {} });
  // two servers on one bus
  const handlers = []; const published = [];
  const bus = (id) => ({ id, shared: true, on: (ch, fn) => handlers.push({ id, ch, fn }), publish: async (ch, m) => { published.push({ ch, m }); for (const h of handlers) if (h.ch === ch) setImmediate(() => h.fn(m, { local: h.id === id, from: id })); } });
  const g = gatedProvider(0);
  const mk = (id) => createRuns({ db, changes: createChangeStore(db), functions: { invoke: async () => ({ ok: true }) }, provider: g.provider, cfgFor: () => cfg, pushUser: () => {}, hasStream: () => false, cluster: bus(id), log: quiet });
  const A = mk('A'); const B = mk('B');
  const go = async (id) => (await A.startRun({ project: 'p', user: { id, name: id }, prompt: 'x', context: { url: 'http://x/' } })).run;
  await go('holder');
  for (let i = 0; i < 50 && !g.gates.length; i++) await new Promise((r) => setTimeout(r, 10));
  const queued = []; for (let i = 0; i < 4; i++) queued.push(await go(`q${i}`));
  // let the queue move one place before anyone on B looks: B's stream must see the current place, not the saved one
  g.gates.shift()();
  for (let i = 0; i < 50 && queued[0].status === 'queued'; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 30));
  const seen = []; const stream = { send: (type, data, id) => seen.push({ type, data, id }), close() {} };
  await B.subscribe(queued[3].id, stream, 0);
  for (let i = 0; i < 50 && !seen.some((e) => e.type === 'status' && e.data.position === 3); i++) await new Promise((r) => setTimeout(r, 10));
  const places = () => seen.filter((e) => e.type === 'status' && e.data.status === 'queued').map((e) => e.data.position);
  assert.deepEqual(places(), [4, 3], 'the saved event (place 4), then the current place from the replay');
  // the queue keeps moving: B hears it (unsaved bus messages, at most one every 2 s per run)
  for (let i = 0; i < 400 && queued[3].status === 'queued'; i++) { if (g.gates.length) g.gates.shift()(); await new Promise((r) => setTimeout(r, 10)); }
  for (let i = 0; i < 300 && !seen.some((e) => e.type === 'status' && e.data.status === 'running'); i++) await new Promise((r) => setTimeout(r, 10));
  const p2 = places();
  assert.ok(p2.length >= 3 && p2.at(-1) < 3, `counted down on B: ${p2.join(',')}`);
  assert.ok(seen.some((e) => e.type === 'status' && e.data.status === 'running'), 'and then it started');
  const posMsgs = published.filter((x) => x.ch === 'run' && x.m.position != null);
  assert.ok(posMsgs.every((x) => x.m.id === queued[3].id), 'only the run followed from B publishes its place');
  for (const gte of g.gates.splice(0)) gte();
});

await t('a run\'s history keeps its first and last events (a long run can\'t push its start out)', async () => {
  const db = await openDb(':memory:');
  const cfg = resolveConfig({ ai: { provider: 'mock', budgetPerUserPerDayUsd: null } }, { cwd: '/tmp', env: {} });
  const chatty = { name: 'chatty', run: async ({ onStep }) => { for (let i = 0; i < 600; i++) onStep({ label: `step ${i}` }); return { finalText: 'Done.', costUsd: 0, turns: 1 }; } };
  const runs = makeRuns(db, cfg, { provider: chatty });
  const { run } = await runs.startRun({ project: 'p', user: { id: 'u', name: 'U' }, prompt: 'x', context: { url: 'http://x/' } });
  for (let i = 0; i < 200 && !run.finalized; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  const ev = JSON.parse((await db.get('SELECT events FROM runs WHERE id = ?', run.id)).events);
  assert.equal(ev.length, 200);
  assert.equal(ev[0].id, 1); assert.equal(ev[0].data.status, 'running', 'the start is kept');
  assert.ok(ev.slice(0, 40).every((e, i) => e.id === i + 1), 'the first 40 in order');
  assert.ok(ev.slice(40).every((e, i, a) => i === 0 || e.id === a[i - 1].id + 1), 'then the last 160, ids as they were');
  assert.equal(ev.at(-1).id, run.seq);
  assert.ok(run.events.length <= 40 + 320 + 40, `in memory too: ${run.events.length}`);
  assert.ok(run.events.every((e, i, a) => i === 0 || e.id > a[i - 1].id), 'ids only grow');
});

const PG = process.env.PG_TEST_URL;
if (PG) {
  await t('PostgreSQL, two servers: the same request id never starts a second run, and requests at once start one run per person', async () => {
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG }); await admin.connect();
    await admin.query('DROP DATABASE IF EXISTS liquid_budgets_test'); await admin.query('CREATE DATABASE liquid_budgets_test'); await admin.end();
    const url = PG.replace(/\/[^/?]*(\?|$)/, '/liquid_budgets_test$1');
    const a = await openDb(url, { log: quiet }); const b = await openDb(url, { log: quiet });
    try { await idempotency('pg', a, b); await acrossProjects('pg', a, b); } finally {
      await a.close(); await b.close();
      const c = new pg.Client({ connectionString: PG }); await c.connect(); await c.query('DROP DATABASE IF EXISTS liquid_budgets_test'); await c.end();
    }
  });
} else console.log('… PostgreSQL part skipped (set PG_TEST_URL)');

console.log(`budgets: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
