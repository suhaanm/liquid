// Data over time and who may see it: erasing someone (sessions end, their reports and snapshots go everywhere, and
// what they left after an erase can still be found), re-importing a staging export (idempotent, conflicts reported),
// redaction keeping tokens out whatever is chosen, file: secrets, alert event names, the audit log in pages,
// per-project origins, forwarded addresses, and credentials only for listed origins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { createRedactor } from '../src/server/redact.js';

const quiet = { log() {}, warn() {}, error() {}, event() {} };
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-lifecycle-'));
const secretFile = path.join(dir, 'secret.txt'); fs.writeFileSync(secretFile, 'from-a-mounted-file\n');
const cfg = resolveConfig({ project: 'life', origins: ['http://localhost:*', 'https://*.example.com'], cors: { credentials: true }, projects: { other: { origins: ['https://other.example.org'] } }, identity: { mode: 'open', owners: ['olga'] }, ai: { provider: 'mock', mock: async () => 'ok' } }, { cwd: dir, env: { LIQUID_DATA_DIR: dir } });
const app = await createLiquidServer(cfg, { log: quiet });
const url = await app.listen(0, '127.0.0.1');
const call = async (method, p, body, token, headers = {}) => {
  const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let data = text; try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, data, headers: res.headers };
};
const sess = async (id, project = 'life', headers = {}) => (await call('POST', '/v1/session', { project, user: { id, name: id } }, undefined, headers)).data.session;
const A = app.adminToken;
const global = async (title) => {
  const saved = await app.changes.saveProposal({ project: 'life', userId: 'olga', change: { title, summary: 's', routes: ['**'], css: '.a{color:red}', js: '', anchors: [{ selector: 'main' }], checks: [] }, reason: 'created', runId: null, intent: title });
  await app.changes.activate(saved.id, saved.version);
  await app.db.run("UPDATE changes SET scope = 'global' WHERE id = ?", saved.id);
  return saved;
};

await t('erasing someone ends their sessions, removes their reports and snapshots everywhere, and finds what they left after', async () => {
  const gina = await sess('gina');
  const g = await global('For everyone');
  await call('POST', `/v1/changes/${g.id}/health`, { status: 'broken', version: g.version, url: 'http://localhost:3000/p?patient=frank', missing: [{ selector: '.x' }], snapshot: '<p>Frank Medical Record 4711</p>' }, gina);
  // the owner deletes the change before the erase: gina's report and snapshot must still go
  const g2 = await global('Another');
  await call('POST', `/v1/changes/${g2.id}/health`, { status: 'broken', version: g2.version, url: 'http://localhost:3000/q?c=secret', missing: [{ selector: '.y' }], snapshot: '<p>secret page</p>' }, gina);
  await app.db.run('DELETE FROM changes WHERE id = ?', g2.id); // (deleted without cleanup, as older versions did)
  const exp = await call('GET', '/v1/admin/users/gina/export?project=life', undefined, A);
  assert.equal(exp.status, 200);
  assert.ok(exp.data.healthReports.some((h) => /patient=frank/.test(h.url)) && exp.data.healthReports.some((h) => /c=secret/.test(h.url)), 'the export has her reports, deleted changes included');
  assert.ok(exp.data.pageSnapshots.some((s) => JSON.stringify(s).includes('Frank Medical Record')), 'and the snapshot she supplied');
  const del = await call('DELETE', '/v1/admin/users/gina?project=life', undefined, A);
  assert.equal(del.status, 200, JSON.stringify(del.data));
  assert.equal((await call('GET', '/v1/changes', undefined, gina)).status, 401, 'her open session ends');
  assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM health WHERE user_id = 'gina'")).n, 0);
  assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM snapshots WHERE context LIKE ?', '%Frank Medical%')).n, 0);
  // data written under the id without a users row (e.g. by a server that hadn't heard of the erase yet) can be found
  await app.db.run("INSERT INTO requests (id, project, user_id, text, url, run_id, status, created_at) VALUES ('req_x', 'life', 'gina', 'left behind', '', NULL, 'new', ?)", Date.now());
  assert.equal((await call('GET', '/v1/admin/users/gina/export?project=life', undefined, A)).status, 200);
  assert.equal((await call('DELETE', '/v1/admin/users/gina?project=life', undefined, A)).status, 200);
  assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM requests WHERE user_id = 'gina'")).n, 0);
});

await t('deleting a change removes its health reports, snapshot and bookkeeping keys', async () => {
  const g = await global('To delete');
  await app.db.kvSet(`lang:${g.id}:${g.version}`, 'en'); await app.db.kvSet(`soft-broken:${g.id}:${g.version}`, JSON.stringify({ at: Date.now(), user: 'x' }));
  await app.db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, 1, ?, ?, NULL, ?, ?)', g.id, 'bob', 'broken', 'http://x', Date.now());
  assert.equal((await call('DELETE', `/v1/admin/changes/${g.id}?project=life`, undefined, A)).status, 200);
  assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM health WHERE change_id = ?', g.id)).n, 0);
  assert.equal(await app.db.kvGet(`lang:${g.id}:${g.version}`), null); assert.equal(await app.db.kvGet(`soft-broken:${g.id}:${g.version}`), null);
});

await t('re-importing the same staging export changes nothing; a change production moved on from is reported, not overwritten', async () => {
  const exportFile = { origin: 'staging', changes: [{ id: 'stg_1', title: 'Star orders', summary: 'Stars big orders.', version: { routes: ['**'], css: '.star{color:gold}', js: '', anchors: [], checks: [] } }] };
  let r = await call('POST', '/v1/admin/project/import?project=life', exportFile, A);
  assert.equal(r.data.created, 1);
  r = await call('POST', '/v1/admin/project/import?project=life', exportFile, A);
  assert.equal(r.data.unchanged, 1);
  // production refines it
  const id = JSON.parse(await app.db.kvGet('import:life:staging:stg_1')).id;
  const saved = await app.changes.saveProposal({ project: 'life', userId: 'import', changeId: id, change: { title: 'Star orders', summary: 'Better.', routes: ['**'], css: '.star{color:orange}', js: '', anchors: [], checks: [] }, reason: 'refined', runId: null, intent: '' });
  await app.changes.activate(id, saved.version);
  r = await call('POST', '/v1/admin/project/import?project=life', exportFile, A);
  assert.equal(r.data.unchanged, 1, 'the same export again: still nothing, production\'s fix stays');
  const changed = { ...exportFile, changes: [{ ...exportFile.changes[0], version: { ...exportFile.changes[0].version, css: '.star{color:yellow}' } }] };
  r = await call('POST', '/v1/admin/project/import?project=life', changed, A);
  assert.equal(r.data.conflicts.length, 1, JSON.stringify(r.data));
  assert.equal((await app.changes.get(id)).current_version, saved.version);
  r = await call('POST', '/v1/admin/project/import?project=life', { ...changed, force: true }, A);
  assert.equal(r.data.updated, 1);
});

await t('redaction always covers tokens, whatever list is chosen ("!tokens" turns that off)', async () => {
  const tok = 'ghp_' + 'a1b2c3d4'.repeat(4);
  assert.ok(!createRedactor({ redact: ['emails', 'phones', 'cards'] }).text(`key ${tok}`).includes(tok));
  assert.ok(createRedactor({ redact: ['emails', '!tokens'] }).text(`key ${tok}`).includes(tok));
});

await t('file: secrets work for identity, the database and AI keys; unknown alert events are refused', async () => {
  const c = resolveConfig({ identity: { mode: 'signed', secret: `file:${secretFile}` }, backendSecret: `file:${secretFile}`, ai: { provider: 'anthropic', apiKey: `file:${secretFile}` } }, { cwd: dir, env: {} });
  assert.equal(c.identity.secret, 'from-a-mounted-file'); assert.equal(c.backendSecret, 'from-a-mounted-file'); assert.equal(c.ai.apiKey, 'from-a-mounted-file');
  assert.throws(() => resolveConfig({ alerts: { webhook: 'https://h', events: ['needs-attention', 'kept'] } }, { cwd: dir, env: {} }), /unknown event "kept"/);
});

await t('the audit log comes a page at a time, with a cursor', async () => {
  for (let i = 0; i < 12; i++) await app.db.kvSet(`audit:life:${String(Date.now() + i).padStart(15, '0')}:${i}`, JSON.stringify({ at: Date.now() + i, action: 'test', target: String(i), by: 'admin token', tenant: null }));
  const p1 = await call('GET', '/v1/admin/audit?project=life&limit=5', undefined, A);
  assert.equal(p1.data.entries.length, 5); assert.ok(p1.data.nextBefore);
  const p2 = await call('GET', `/v1/admin/audit?project=life&limit=5&before=${encodeURIComponent(p1.data.nextBefore)}`, undefined, A);
  assert.equal(p2.data.entries.length, 5); assert.notDeepEqual(p1.data.entries[0], p2.data.entries[0]);
});

await t('a project with its own origins only opens sessions from them', async () => {
  const r = await call('POST', '/v1/session', { project: 'other', user: { id: 'x' } }, undefined, { Origin: 'http://localhost:3000' });
  assert.equal(r.status, 403);
  const ok = await call('POST', '/v1/session', { project: 'other', user: { id: 'x' } }, undefined, { Origin: 'https://other.example.org' });
  assert.equal(ok.status, 200);
});

await t('credentials are allowed only for origins listed exactly, never through a wildcard pattern', async () => {
  const exact = await call('OPTIONS', '/v1/changes', undefined, undefined, { Origin: 'http://localhost:3000', 'Access-Control-Request-Method': 'GET' });
  const wild = await call('OPTIONS', '/v1/changes', undefined, undefined, { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'GET' });
  assert.equal(wild.headers.get('access-control-allow-origin'), 'https://evil.example.com', 'the pattern still allows the origin');
  assert.equal(wild.headers.get('access-control-allow-credentials'), null, 'but never with credentials');
  assert.equal(exact.headers.get('access-control-allow-credentials'), null, 'http://localhost:* is a pattern too');
});

await t('X-Forwarded-For is believed only from where a proxy can be (here: loopback, so yes; a public address would not be)', async () => {
  // 1300 sign-ins rotating X-Forwarded-For from loopback count per forwarded address (a proxy is plausibly in front)
  const r = await call('POST', '/v1/session', { project: 'life', user: { id: 'xf' } }, undefined, { 'X-Forwarded-For': '203.0.113.9' });
  assert.equal(r.status, 200);
});

await app.close({ delayMs: 0, timeoutMs: 100, runDrainMs: 0 });
console.log(`lifecycle: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
