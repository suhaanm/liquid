// Several Liquid servers sharing one PostgreSQL database: shared secrets, settings that reach every server, pushes
// and runs that cross servers, schedules kept in step, exactly-once claims, and cleanup after a server dies.
// Needs PostgreSQL: PG_TEST_URL, or a server on localhost:5433 (user liquid).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';

const PG = process.env.PG_TEST_URL || 'postgres://liquid@localhost:5433/postgres';
let ok = false;
try { const pg = (await import('pg')).default; const c = new pg.Client({ connectionString: PG, connectionTimeoutMillis: 1500 }); await c.connect(); await c.query('DROP DATABASE IF EXISTS liquid_cluster_test WITH (FORCE)'); await c.query('CREATE DATABASE liquid_cluster_test'); await c.end(); ok = true; } catch (_) {}
if (!ok) { console.log('cluster: skipped (no PostgreSQL at PG_TEST_URL or localhost:5433)'); process.exit(0); }
const DB = PG.replace(/\/[^/]*$/, '/liquid_cluster_test');

let gate = null; let open = null;
const mock = async ({ prompt, call }) => {
  const r = ((prompt.match(/<request[^>]*>\n([\s\S]*?)\n<\/request>/) || [])[1] || '').toLowerCase();
  if (r.includes('ask me')) { const a = await call('ask_user', { question: 'Which colour?', options: ['Red', 'Blue'] }); return `You chose: ${a}`; }
  if (r.includes('wait')) { await new Promise((res) => { open = res; }); return 'waited'; }
  return 'plain answer';
};
const quiet = { log() {}, warn() {}, error() {} };
const mk = async (ai = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-cluster-'));
  const cfg = resolveConfig({ project: 'cl', database: { url: DB }, origins: ['http://localhost:*'], ai: { provider: 'mock', mock, ...ai } }, { cwd: dir, env: { LIQUID_BUS_POLL_MS: '300' } });
  const app = await createLiquidServer(cfg, { log: quiet });
  const url = await app.listen(0, '127.0.0.1');
  return { app, url };
};
const A = await mk(); const B = await mk();
const call = async (srv, method, p, body, token) => {
  const res = await fetch(srv.url + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch (_) {}
  return { status: res.status, data };
};
const until = async (fn, ms = 5000, what = 'condition') => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 50)); } };
// An event stream as a list of events that fills up as they arrive.
function stream(srv, p, token) {
  const events = []; const ctrl = new AbortController();
  (async () => {
    try {
      const res = await fetch(srv.url + p, { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream', Origin: 'http://localhost:3000' }, signal: ctrl.signal });
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true }); let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const type = (chunk.match(/^event: (.*)$/m) || [])[1]; const data = (chunk.match(/^data: (.*)$/m) || [])[1];
          if (type && type !== 'ping') events.push({ type, data: data ? JSON.parse(data) : null });
        }
      }
    } catch (_) {}
  })();
  return { events, close: () => ctrl.abort() };
}
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const sess = async (srv, id) => (await call(srv, 'POST', '/v1/session', { project: 'cl', user: { id, name: id } })).data.session;

await t('servers agree on the secrets: a session from one works on the other, and so does the admin token', async () => {
  // the database keeps only the generated token's hash: a server that didn't make it verifies against the hash
  assert.ok(A.app.adminToken || B.app.adminToken, 'one of them made it');
  const token = A.app.adminToken || B.app.adminToken;
  for (const srv of [A, B]) assert.equal((await call(srv, 'GET', '/v1/admin/status', undefined, token)).status, 200);
  const s = await sess(A, 'ann');
  assert.equal((await call(B, 'GET', '/v1/changes', undefined, s)).status, 200);
});

await t('AI settings saved on one server are used by the other at once (no restart)', async () => {
  await A.app.settings.setAi('cl', { provider: 'openai', model: 'gpt-test', apiKey: 'sk-test' });
  await until(() => B.app.cfgFor('cl').ai.provider === 'openai' && B.app.cfgFor('cl').ai.apiKey === 'sk-test', 5000, 'settings on B');
  await A.app.settings.clearAi('cl');
  await until(() => B.app.cfgFor('cl').ai.provider === 'mock', 5000, 'cleared on B');
});

await t('a push from one server reaches a person whose stream is on the other; presence is shared', async () => {
  const s = await sess(A, 'bob');
  const { id } = await A.app.changes.saveProposal({ project: 'cl', userId: 'bob', change: { title: 'Bob', summary: '', routes: ['**'], css: 'a{}', js: '', anchors: [], checks: [], server: [] }, reason: 'created', runId: null });
  await A.app.changes.activate(id, 1);
  const st = stream(B, '/v1/stream', s);
  await until(() => A.app.cluster.presence.has('cl', 'bob'), 5000, 'presence');
  assert.equal((await call(A, 'PATCH', `/v1/changes/${id}`, { enabled: false }, s)).status, 200);
  await until(() => st.events.some((e) => e.type === 'changes' && e.data.id === id), 5000, 'push on B');
  st.close();
  await until(async () => !(await A.app.cluster.presence.has('cl', 'bob')), 5000, 'presence gone');
});

await t('a run on one server streams to, and takes answers from, a browser on the other', async () => {
  const s = await sess(A, 'cat');
  const { data } = await call(A, 'POST', '/v1/runs', { prompt: 'ask me something', context: { url: 'http://localhost:3000/' } }, s);
  assert.ok(A.app.runs.get(data.runId), 'the run executes on A');
  const st = stream(B, `/v1/runs/${data.runId}/events`, s);
  await until(() => st.events.some((e) => e.type === 'question'), 8000, 'question via B');
  assert.equal((await call(B, 'POST', `/v1/runs/${data.runId}/reply`, { text: 'Blue' }, s)).status, 200);
  await until(() => st.events.some((e) => e.type === 'answer'), 8000, 'answer via B');
  assert.match(st.events.find((e) => e.type === 'answer').data.text, /Blue/);
  assert.equal((await call(B, 'GET', `/v1/runs/${data.runId}/poll`, undefined, s)).status, 200);
  st.close();
});

await t('cancel through the other server stops the run where it executes', async () => {
  const s = await sess(A, 'dan');
  const { data } = await call(A, 'POST', '/v1/runs', { prompt: 'wait please', context: { url: 'http://localhost:3000/' } }, s);
  await until(() => open, 5000, 'run waiting');
  assert.deepEqual((await call(B, 'POST', `/v1/runs/${data.runId}/cancel`, {}, s)).data, { ok: true });
  await until(() => A.app.runs.get(data.runId).status === 'cancelled', 5000, 'cancelled on A');
  open(); open = null;
  // one request at a time per person holds across servers
  const busy = await call(A, 'POST', '/v1/runs', { prompt: 'wait again', context: { url: 'http://localhost:3000/' } }, s);
  assert.equal((await call(B, 'POST', '/v1/runs', { prompt: 'another', context: { url: 'http://localhost:3000/' } }, s)).status, 409);
  await until(() => open, 5000); open(); open = null;
  await until(async () => (await A.app.runs.record(busy.data.runId)).status !== 'running', 5000);
});

await t('schedules are kept in step: set up or removed on one server, the other follows', async () => {
  await call(A, 'POST', '/v1/session', { project: 'cl', user: { id: 'eve', name: 'eve' } });
  const { id } = await A.app.changes.saveProposal({ project: 'cl', userId: 'eve', change: { title: 'Daily', summary: '', routes: ['**'], css: '', js: '', anchors: [], checks: [], server: [{ name: 'daily', code: 'return 1', schedule: '0 8 * * *' }] }, reason: 'created', runId: null });
  await A.app.changes.activate(id, 1);
  await A.app.functions.schedule(id);
  await until(() => B.app.functions.listSchedules('cl').some((x) => x.changeId === id), 5000, 'schedule on B');
  await A.app.functions.unschedule(id);
  await until(() => !B.app.functions.listSchedules('cl').some((x) => x.changeId === id), 5000, 'removed on B');
});

await t('a claim succeeds exactly once across servers (how one firing, retry or cleanup wins)', async () => {
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? A : B).app.db.claim('fire:test:once')));
  assert.equal(results.filter(Boolean).length, 1);
  const vals = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? A : B).app.db.kvInit('race-key', `v${i}`)));
  assert.equal(new Set(vals).size, 1, 'servers starting together agree on one value');
});

await t('ai.maxConcurrentTotal caps requests across all servers: one waits while another server is at the cap', async () => {
  const C = await mk({ maxConcurrentTotal: 1 }); const D = await mk({ maxConcurrentTotal: 1 });
  const sc = await sess(C, 'gil'); const sd = await sess(D, 'hal');
  await call(C, 'POST', '/v1/runs', { prompt: 'wait for it', context: { url: 'http://localhost:3000/' } }, sc);
  await until(() => open, 5000, 'the first request running on C');
  const second = await call(D, 'POST', '/v1/runs', { prompt: 'just answer', context: { url: 'http://localhost:3000/' } }, sd);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await D.app.runs.record(second.data.runId)).status, 'queued', 'waits for the slot on the other server');
  open(); open = null;
  await until(async () => (await D.app.runs.record(second.data.runId)).status === 'answered', 8000, 'the second request ran once the slot was free');
  await C.app.close(); await D.app.close();
});

await t('a background job started on one server is read from the other', async () => {
  const token = A.app.adminToken || B.app.adminToken; // whichever server made the generated token
  const r = await call(A, 'POST', '/v1/admin/insights', { async: true }, token);
  assert.equal(r.status, 202);
  const done = await until(async () => { const j = await call(B, 'GET', `/v1/admin/jobs/${r.data.jobId}`, undefined, token); return j.data.status !== 'running' && j.data; }, 8000, 'job result on B');
  assert.equal(done.status, 'done', JSON.stringify(done));
});

await t('work left by a server that died is cleaned up; live servers are untouched', async () => {
  const t0 = Date.now();
  await A.app.db.run("INSERT INTO runs (id, project, user_id, kind, prompt, status, started_at, instance_id) VALUES ('run_dead', 'cl', 'x', 'generate', '', 'running', ?, 'srv_gone')", t0);
  await A.app.db.run("INSERT INTO runs (id, project, user_id, kind, prompt, status, started_at, instance_id) VALUES ('run_live', 'cl', 'x', 'generate', '', 'running', ?, ?)", t0, B.app.cluster.id);
  await A.app.cluster.reap();
  assert.equal((await A.app.db.get("SELECT status FROM runs WHERE id = 'run_dead'")).status, 'error');
  assert.equal((await A.app.db.get("SELECT status FROM runs WHERE id = 'run_live'")).status, 'running');
  assert.equal((await A.app.cluster.servers()).length, 2);
});

await t('retention deletes old records in batches', async () => {
  const old = Date.now() - 400 * 86400000;
  for (let i = 0; i < 5; i++) await A.app.db.run('INSERT INTO health (change_id, version, user_id, status, at) VALUES (?, 1, ?, ?, ?)', 'chg_x', 'u', 'ok', old);
  await A.app.db.run('INSERT INTO health (change_id, version, user_id, status, at) VALUES (?, 1, ?, ?, ?)', 'chg_x', 'u', 'ok', Date.now());
  await A.app.retention();
  assert.equal((await A.app.db.get("SELECT COUNT(*) AS n FROM health WHERE change_id = 'chg_x'")).n, 1);
});

await t('a server shutting down reports not-ready first, and its runs end with a reason', async () => {
  const C = await mk();
  const s = await sess(C, 'fay');
  const { data } = await call(C, 'POST', '/v1/runs', { prompt: 'wait here', context: { url: 'http://localhost:3000/' } }, s);
  await until(() => open, 5000);
  const closing = C.app.close({ delayMs: 300 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await fetch(`${C.url}/ready`).catch(() => ({ status: 0 }))).status, 503);
  await closing; open(); open = null;
  const rec = await A.app.db.get('SELECT status, error FROM runs WHERE id = ?', data.runId);
  assert.equal(rec.status, 'error'); assert.match(rec.error, /restart|stopped/i);
});

await t('liquid db copy moves a SQLite install into PostgreSQL, and a server on it sees everything', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-copy-'));
  const cfg = resolveConfig({ project: 'cp', ai: { provider: 'mock', mock } }, { cwd: dir, env: {} });
  const old = await createLiquidServer(cfg, { log: quiet });
  const { id } = await old.changes.saveProposal({ project: 'cp', userId: 'gus', change: { title: 'Copied change', summary: '', routes: ['**'], css: 'a{}', js: '', anchors: [], checks: [], server: [] }, reason: 'created', runId: null });
  await old.changes.activate(id, 1);
  await old.settings.setAi('cp', { provider: 'openai', model: 'gpt-x', apiKey: 'sk-kept' });
  await old.db.run('INSERT INTO health (change_id, version, user_id, status, at) VALUES (?, 1, ?, ?, ?)', id, 'gus', 'ok', Date.now());
  await old.close();
  const pg = (await import('pg')).default; const c = new pg.Client({ connectionString: PG }); await c.connect(); await c.query('DROP DATABASE IF EXISTS liquid_copy_test WITH (FORCE)'); await c.query('CREATE DATABASE liquid_copy_test'); await c.end();
  const target = PG.replace(/\/[^/]*$/, '/liquid_copy_test');
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '../src/cli/index.js'), 'db', 'copy', '--to', target], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /changes\s+1 row/);
  const again = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '../src/cli/index.js'), 'db', 'copy', '--to', target], { cwd: dir, encoding: 'utf8' });
  assert.match(again.stdout, /changes\s+0 rows/, 'copying again skips what is there');
  const moved = await createLiquidServer(resolveConfig({ project: 'cp', database: { url: target }, ai: { provider: 'mock', mock } }, { cwd: dir, env: {} }), { log: quiet });
  assert.equal((await moved.changes.get(id)).title, 'Copied change');
  assert.equal(moved.settings.ai('cp').apiKey, 'sk-kept', 'saved keys still decrypt (same secret)');
  await moved.db.run('INSERT INTO health (change_id, version, user_id, status, at) VALUES (?, 1, ?, ?, ?)', id, 'gus', 'ok', Date.now());
  await moved.close();
});

await t('a database connection killed mid-transaction (failover, restart) never crashes the server; requests carry on', async () => {
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: DB }); await admin.connect();
  let crashed = null; const onCrash = (e) => { crashed = e; };
  process.on('uncaughtException', onCrash);
  try {
    const s = (await call(A, 'POST', '/v1/session', { project: 'cl', user: { id: 'kim', name: 'Kim' } })).data.session;
    // hold a transaction open on one of A's pooled connections, then kill every Liquid connection
    const tx = A.app.db.tx(async (q) => { await q.get('SELECT 1 AS x'); await new Promise((r) => setTimeout(r, 400)); await q.get('SELECT 1 AS x'); }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 100));
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'liquid_cluster_test' AND pid <> pg_backend_pid() AND application_name = 'liquid'");
    assert.ok((await tx) instanceof Error, 'the interrupted transaction fails');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(crashed, null, `the server crashed: ${crashed && crashed.message}`);
    const r = await until(async () => { const x = await call(A, 'GET', '/v1/changes', undefined, s); return x.status === 200 && x; }, 8000, 'requests to work again');
    assert.ok(Array.isArray(r.data.changes));
    assert.equal((await call(A, 'GET', '/ready')).status, 200);
  } finally { process.off('uncaughtException', onCrash); await admin.end(); }
});

await t('a server starting while a long report holds a table still starts at once, and sign-ins keep working', async () => {
  const pg = (await import('pg')).default;
  const reader = new pg.Client({ connectionString: DB }); await reader.connect();
  await reader.query('BEGIN'); await reader.query('SELECT * FROM users LIMIT 1'); // like pg_dump or a slow report
  try {
    const started = Date.now();
    const C = await mk();
    assert.ok(Date.now() - started < 5000, `start took ${Date.now() - started}ms`);
    const r = await call(C, 'POST', '/v1/session', { project: 'cl', user: { id: 'lee', name: 'Lee' } });
    assert.equal(r.status, 200);
    await C.app.close();
  } finally { await reader.query('ROLLBACK'); await reader.end(); }
});

await A.app.close(); await B.app.close();
console.log(`cluster: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
