// The CLI around a running install: restoring a SQLite backup after an unclean stop (kill -9), project import
// conflicts and --force, where the admin token comes from, `liquid init --project`, .env files next to the config, and
// `liquid db copy` in batches (PostgreSQL part: PG_TEST_URL), `liquid check` from a CI origin. Uses ports 4857-4859, 4864-4868 and 6301-6302.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'src', 'cli', 'index.js');
const MOCK = path.join(here, 'mock-agent.mjs');
let n = 0;
const after = []; // processes to stop whatever happens
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-cli-'));
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LIQUID_|PORT$|WEBSITES_PORT$)/.test(k)));
// asynchronous: the stand-in admin server below runs in this process and must keep answering meanwhile
const cli = (cwd, args, env = {}) => new Promise((resolve) => {
  const p = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...clean, NO_COLOR: '1', ...env } });
  let stdout = ''; let stderr = ''; p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (status) => resolve({ status, stdout, stderr }));
});
const integrity = (file) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('PRAGMA integrity_check').get().integrity_check; } finally { db.close(); } };
const count = (file, table) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; } finally { db.close(); } };

// A server process on a folder of its own, configured like the auditor's (SQLite in .liquid).
const serverEnv = (dir, port) => ({ LIQUID_PORT: String(port), LIQUID_HOST: '127.0.0.1', LIQUID_DATA_DIR: path.join(dir, '.liquid'), LIQUID_MOCK: MOCK, LIQUID_PROJECT: 'lc' });
async function startServer(dir, port, extra = {}) {
  const p = spawn(process.execPath, [CLI, 'dev'], { cwd: dir, env: { ...clean, NO_COLOR: '1', ...serverEnv(dir, port), ...extra }, stdio: 'ignore' });
  p.exited = new Promise((r) => p.on('exit', r));
  for (let i = 0; ; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return p; } catch (_) {} if (i > 150) throw new Error('the server did not start'); await new Promise((r) => setTimeout(r, 100)); }
}
const signIn = async (port, id) => (await fetch(`http://127.0.0.1:${port}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'lc', user: { id, name: id } }) })).status;

await t('db restore after kill -9: the documented copy would ruin the backup; restore moves the old files aside and checks it', async () => {
  const dir = path.join(tmp, 'k9'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'liquid.config.json'), '{"project":"lc"}');
  const env = serverEnv(dir, 4857);
  let srv = await startServer(dir, 4857);
  after.push(() => srv.kill('SIGKILL'));
  for (let i = 0; i < 30; i++) assert.equal(await signIn(4857, `before${i}`), 200);
  // refused while the server runs
  const busy = await cli(dir, ['db', 'restore', 'nothing-yet.db'], env);
  assert.notEqual(busy.status, 0);
  const b = await cli(dir, ['db', 'backup', '--to', 'b.db'], env);
  assert.equal(b.status, 0, b.stderr); assert.match(b.stdout, /liquid db restore b\.db/);
  assert.match((await cli(dir, ['db', 'restore', 'b.db'], env)).stderr, /Stop Liquid first: a Liquid server answers on port 4857/);
  for (let i = 0; i < 300; i++) await signIn(4857, `after${i}-${'x'.repeat(200)}`);
  srv.kill('SIGKILL'); await srv.exited;
  const live = path.join(dir, '.liquid', 'liquid.db');
  assert.ok(fs.statSync(`${live}-wal`).size > 0, 'the unclean stop left a WAL file');
  // what the docs used to say: copy the backup over liquid.db (on a copy of the folder)
  fs.cpSync(path.join(dir, '.liquid'), path.join(dir, 'manual'), { recursive: true });
  fs.copyFileSync(path.join(dir, 'b.db'), path.join(dir, 'manual', 'liquid.db'));
  assert.throws(() => integrity(path.join(dir, 'manual', 'liquid.db')), /malformed/, 'the stale WAL is replayed into the backup');
  // liquid db restore: no server answers, and the one that registered in the database is dead
  const r = await cli(dir, ['db', 'restore', 'b.db'], env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Restored .*liquid\.db from .*b\.db \(integrity check ok; 0 changes, 30 users/);
  assert.equal(integrity(live), 'ok'); assert.equal(count(live, 'users'), 30);
  assert.ok(!fs.existsSync(`${live}-wal`) && !fs.existsSync(`${live}-shm`), 'no stale WAL next to the restored database');
  const aside = fs.readdirSync(path.join(dir, '.liquid')).filter((f) => /^liquid\.db\.before-restore-[\dT-]+$/.test(f));
  assert.equal(aside.length, 1); assert.ok(fs.existsSync(path.join(dir, '.liquid', `${aside[0]}-wal`)));
  assert.equal(count(path.join(dir, '.liquid', aside[0]), 'users'), 330, 'the replaced database is kept whole, WAL and all');
  assert.equal(count(path.join(dir, 'b.db'), 'users'), 30, 'the backup itself is untouched');
  // the server starts on the restored database
  srv = await startServer(dir, 4857);
  try { assert.equal((await fetch('http://127.0.0.1:4857/ready')).status, 200); assert.equal(await signIn(4857, 'later'), 200); }
  finally { srv.kill('SIGTERM'); await srv.exited; }
});

await t('db restore refuses a server on another port (it registered in the database), a damaged backup, and PostgreSQL installs', async () => {
  const dir = path.join(tmp, 'other'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'liquid.config.json'), '{"project":"lc"}');
  const srv = await startServer(dir, 4858);
  after.push(() => srv.kill('SIGKILL'));
  try {
    const b = await cli(dir, ['db', 'backup', '--to', 'b.db'], serverEnv(dir, 4858)); assert.equal(b.status, 0, b.stderr);
    const r = await cli(dir, ['db', 'restore', 'b.db'], { ...serverEnv(dir, 4858), LIQUID_PORT: '4859' }); // looks on the wrong port
    assert.equal(r.status, 2); assert.match(r.stderr, /a server \(process \d+\) used it \d+ s ago/);
  } finally { srv.kill('SIGTERM'); await srv.exited; }
  fs.writeFileSync(path.join(dir, 'junk.db'), 'not a database at all, but long enough to look like one '.repeat(100));
  const bad = await cli(dir, ['db', 'restore', 'junk.db'], serverEnv(dir, 4858));
  assert.equal(bad.status, 1); assert.match(bad.stderr, /junk\.db: .*Nothing was changed/);
  assert.equal(integrity(path.join(dir, '.liquid', 'liquid.db')), 'ok');
  const pg = await cli(dir, ['db', 'restore', 'b.db'], { ...serverEnv(dir, 4858), LIQUID_DATABASE_URL: 'postgres://x@127.0.0.1:1/db' });
  assert.equal(pg.status, 2); assert.match(pg.stderr, /PostgreSQL: restore it with pg_restore/);
});

// A stand-in for the Liquid server's admin API: records what it was sent.
const seen = [];
let importReply = null; let jobPolls = 0; let resumeReply = null;
const JOB_PROJECT = { 'job-t': 'shop', 'job-p': 'old-shop' }; // the project each job is kept under (as on the server)
const admin = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const u = new URL(req.url.replace(/^\/(base|lq)\//, '/'), 'http://x');
    if (u.pathname === '/v1/admin/check') return req.headers.authorization === 'Bearer auditor-token' ? send(403, { error: 'This admin token may only read (role auditor)', code: 'admin-role' }) : send(200, { ok: true, checked: 1, broken: 0, results: [{ status: 'ok', title: 'Bigger totals', userId: 'u1' }] });
    if (u.pathname === '/v1/admin/project/export') return send(200, { project: 'lc', changes: [{ id: 'c1' }] });
    if (req.method === 'DELETE' && u.pathname.startsWith('/v1/admin/tenants/')) return send(202, { job: 'job-t' });
    if (req.method === 'DELETE' && u.pathname.startsWith('/v1/admin/projects/')) return send(202, { job: { id: 'job-p' } });
    if (u.pathname.startsWith('/v1/admin/jobs/')) {
      const id = u.pathname.split('/').pop();
      if (u.searchParams.get('project') !== JOB_PROJECT[id]) return send(404, { error: 'No such job' });
      jobPolls++;
      return send(200, jobPolls < 2 ? { status: 'running', done: 1, total: 3 } : { status: 'done', done: 3, total: 3, result: id === 'job-t' ? { done: 3, total: 3, people: 2, changes: 1 } : { done: 3, total: 3 } });
    }
    if (u.pathname === '/v1/admin/pause') return req.headers.authorization === 'Bearer auditor-token' ? send(403, { error: 'This admin token may only read (role auditor)', code: 'admin-role' }) : send(200, req.method === 'POST' ? { paused: body ? JSON.parse(body).scope : 'everyone' } : (resumeReply || { ok: true, paused: null }));
    send(200, importReply);
  });
});
await new Promise((r) => admin.listen(4859, '127.0.0.1', r));
const SERVER = 'http://127.0.0.1:4859';

await t('project import: conflicts are listed and fail the command; --force sends force: true; rejections always fail', async () => {
  const dir = path.join(tmp, 'imp'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'changes.json'), JSON.stringify({ project: 'lc', changes: [{ id: 'c1' }, { id: 'c2' }] }));
  importReply = { created: 1, updated: 0, unchanged: 3, conflicts: [{ id: 'x1', title: 'Bigger totals', changeId: 'chg_9', reason: 'changed here since it was last imported (version 4)' }], rejected: [] };
  let r = await cli(dir, ['project', 'import', 'changes.json', '--server', SERVER, '--token', 'tok']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /1 created, 0 updated, 3 unchanged, 1 conflict/); assert.match(r.stdout, /! Bigger totals \(chg_9\): changed here since it was last imported \(version 4\)/); assert.match(r.stdout, /--force/);
  assert.equal(seen.at(-1).body.force, undefined);
  importReply = { created: 0, updated: 1, unchanged: 3, conflicts: [], rejected: [] };
  r = await cli(dir, ['project', 'import', 'changes.json', '--server', SERVER, '--token', 'tok', '--force']);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(seen.at(-1).body.force, true); assert.equal(seen.at(-1).body.changes.length, 2);
  importReply = { created: 0, updated: 0, unchanged: 0, conflicts: [], rejected: [{ id: 'c2', title: 'Bad', errors: ['js: uses eval'] }] };
  r = await cli(dir, ['project', 'import', 'changes.json', '--server', SERVER, '--token', 'tok', '--force']);
  assert.equal(r.status, 1); assert.match(r.stdout, /✕ Bad: js: uses eval/);
});

await t('project import --tenant-map / --drop-tenant: staging tenant ids renamed or dropped (tenantMap), a flag never eats the file name', async () => {
  const dir = path.join(tmp, 'imp-tenants'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'changes.json'), JSON.stringify({ project: 'lc', changes: [{ id: 'c1', tenant: 'acme-test' }, { id: 'c2', tenant: 'demo' }, { id: 'c3', audience: { tenants: ['beta-test', 'demo'] } }] }));
  importReply = { created: 3, updated: 0, unchanged: 0, pending: 2, audience: 1, conflicts: [], rejected: [] };
  const base = ['--server', SERVER, '--token', 'tok'];
  let r = await cli(dir, ['project', 'import', 'changes.json', ...base]);
  assert.equal(r.status, 0, r.stderr); assert.equal(seen.at(-1).body.tenantMap, undefined);
  assert.match(r.stdout, /3 created, 0 updated, 0 unchanged, 2 waiting for approval, 1 rollout audience applied/);
  assert.match(r.stdout, /names tenants "acme-test", "demo", "beta-test" \(a change's tenant or rollout audience\)\. If the ids differ here, run again with --tenant-map/);
  r = await cli(dir, ['project', 'import', 'changes.json', '--tenant-map', 'acme-test=acme,demo=', ...base]);
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(seen.at(-1).body.tenantMap, { 'acme-test': 'acme', demo: null });
  assert.match(r.stdout, /tenant "acme-test" → "acme"/); assert.match(r.stdout, /tenant "demo" → every tenant/);
  r = await cli(dir, ['project', 'import', '--drop-tenant', 'changes.json', ...base]);
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(seen.at(-1).body.tenantMap, { 'acme-test': null, demo: null, 'beta-test': null }, 'audience tenants too'); assert.equal(seen.at(-1).body.changes.length, 3);
  r = await cli(dir, ['project', 'import', 'changes.json', '--tenant-map=acme-test=acme', '--drop-tenant', ...base]);
  assert.deepEqual(seen.at(-1).body.tenantMap, { 'acme-test': 'acme', demo: null, 'beta-test': null }, 'an explicit mapping wins over --drop-tenant');
  r = await cli(dir, ['project', 'import', 'changes.json', '--tenant-map', 'acme-test=acme', '--tenant-map=demo=', '--tenant-map', 'beta-test=beta', ...base]);
  assert.equal(r.status, 0, r.stderr); assert.deepEqual(seen.at(-1).body.tenantMap, { 'acme-test': 'acme', demo: null, 'beta-test': 'beta' }, 'repeated --tenant-map flags add up');
  r = await cli(dir, ['project', 'import', 'changes.json', '--tenant-map', 'nope=x', ...base]);
  assert.match(r.stdout, /No change in changes\.json names tenant "nope"/);
  const bad = await cli(dir, ['project', 'import', 'changes.json', '--tenant-map', 'oops', ...base]);
  assert.equal(bad.status, 2); assert.match(bad.stderr, /--tenant-map needs from=to \(got "oops"\)/);
  importReply = { created: 2, updated: 0, unchanged: 0, rejected: [] }; // an older server: no conflicts field
  assert.equal((await cli(dir, ['project', 'import', 'changes.json', '--server', SERVER, '--token', 'tok'])).status, 0);
});

await t('the admin token: LIQUID_ADMIN_TOKEN, else the first of LIQUID_ADMIN_TOKENS, else the config, else the stored one (not a stale file)', async () => {
  const dir = path.join(tmp, 'tok'); fs.mkdirSync(path.join(dir, '.liquid'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', adminToken: 'from-config' }));
  fs.writeFileSync(path.join(dir, '.liquid', 'admin-token'), 'stale-file-token');
  const exp = async (env) => { const r = await cli(dir, ['project', 'export', '--server', SERVER], { LIQUID_DATA_DIR: path.join(dir, '.liquid'), ...env }); assert.equal(r.status, 0, r.stderr); return seen.at(-1).auth; };
  assert.equal(await exp({ LIQUID_ADMIN_TOKENS: 'new-one, old-one' }), 'Bearer new-one');
  assert.equal(await exp({ LIQUID_ADMIN_TOKEN: 'single', LIQUID_ADMIN_TOKENS: 'new-one' }), 'Bearer single');
  assert.equal(await exp({}), 'Bearer from-config');
  const tok = await cli(dir, ['token'], { LIQUID_ADMIN_TOKENS: 'new-one,old-one', LIQUID_DATA_DIR: path.join(dir, '.liquid') });
  assert.match(tok.stdout, /\/dashboard {2}\(sign in with the admin token "token-1" from LIQUID_ADMIN_TOKENS\)/); assert.doesNotMatch(tok.stdout, /new-one/);
  // no token anywhere but the server's database: that one, not .liquid/admin-token
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc' }));
  const db = new DatabaseSync(path.join(dir, '.liquid', 'liquid.db'));
  db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO kv VALUES ('admin_token', 'stored-token')"); db.close();
  assert.equal(await exp({}), 'Bearer stored-token');
  assert.match((await cli(dir, ['token'], { LIQUID_DATA_DIR: path.join(dir, '.liquid') })).stdout, /#token=stored-token/);
});
await t('named admin tokens: LIQUID_ADMIN_TOKENS name:token, adminTokens objects (env:/file: values, roles), --token-name', async () => {
  const dir = path.join(tmp, 'named'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc' }));
  const exp = async (env, extra = []) => { const r = await cli(dir, ['project', 'export', '--server', SERVER, ...extra], { LIQUID_DATA_DIR: path.join(dir, '.liquid'), ...env }); assert.equal(r.status, 0, r.stderr); return seen.at(-1).auth; };
  assert.equal(await exp({ LIQUID_ADMIN_TOKENS: 'ci:tok-ci,ops:tok-ops' }), 'Bearer tok-ci');
  assert.equal(await exp({ LIQUID_ADMIN_TOKENS: 'ci:tok-ci,ops:tok-ops' }, ['--token-name', 'ops']), 'Bearer tok-ops');
  fs.writeFileSync(path.join(dir, 'deploy.token'), 'tok-from-file\n');
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', adminTokens: [{ name: 'siem', token: 'env:SIEM_TOKEN', role: 'auditor' }, { name: 'deploy', token: `file:${path.join(dir, 'deploy.token')}`, role: 'deployer' }, { name: 'ops', token: 'env:OPS_TOKEN' }] }));
  assert.equal(await exp({ SIEM_TOKEN: 'tok-siem', OPS_TOKEN: 'tok-ops' }), 'Bearer tok-ops', 'the first token with the admin role');
  assert.equal(await exp({ SIEM_TOKEN: 'tok-siem' }, ['--token-name', 'deploy']), 'Bearer tok-from-file');
  const missing = await cli(dir, ['project', 'export', '--server', SERVER, '--token-name', 'nobody'], { LIQUID_DATA_DIR: path.join(dir, '.liquid') });
  assert.equal(missing.status, 2); assert.match(missing.stderr, /No admin token named "nobody"/);
  const tok = await cli(dir, ['token'], { LIQUID_DATA_DIR: path.join(dir, '.liquid'), OPS_TOKEN: 'tok-ops' });
  assert.match(tok.stdout, /sign in with the admin token "ops" from the config/); assert.doesNotMatch(tok.stdout, /tok-ops/);
});

await t('a generated admin token kept only as a hash in the database: liquid token reads the data folder\'s file, or says where it is', async () => {
  const dir = path.join(tmp, 'hashed'); fs.mkdirSync(path.join(dir, '.liquid'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc' }));
  const db = new DatabaseSync(path.join(dir, '.liquid', 'liquid.db'));
  db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO kv VALUES ('admin_token_sha256', 'abc123')"); db.close();
  const env = { LIQUID_DATA_DIR: path.join(dir, '.liquid') };
  const none = await cli(dir, ['token'], env);
  assert.equal(none.status, 2); assert.match(none.stderr, /keeps only its hash: the token is in the admin-token file of the data folder on the server that created it \(.*admin-token if that was this machine\)/);
  const named = await cli(dir, ['token', '--token-name', 'nope'], env);
  assert.equal(named.status, 2); assert.match(named.stderr, /No admin token named "nope" is configured/);
  fs.writeFileSync(path.join(dir, '.liquid', 'admin-token'), 'plain-generated\n');
  assert.match((await cli(dir, ['token'], env)).stdout, /#token=plain-generated/);
});

await t('liquid sign --tenant --claim: the tenant in the configured claim, extra claims typed as JSON when they read as JSON', async () => {
  const dir = path.join(tmp, 'sign'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', identity: { mode: 'signed', secret: 's3cret-for-tests', claims: { tenant: 'org_id' } } }));
  const r = await cli(dir, ['sign', 'u1', '--tenant', 'acme', '--claim', 'roles=["admin"]', '--claim', 'plan=gold', '--claim', 'seats=5', '--owner']);
  assert.equal(r.status, 0, r.stderr);
  const payload = JSON.parse(Buffer.from(r.stdout.trim().split('.')[1], 'base64url').toString());
  assert.equal(payload.sub, 'u1'); assert.equal(payload.org_id, 'acme'); assert.deepEqual(payload.roles, ['admin']); assert.equal(payload.plan, 'gold'); assert.equal(payload.seats, 5); assert.equal(payload.liquid_role, 'owner');
  const { verifyJwt } = await import('../src/server/auth.js');
  assert.equal(verifyJwt(r.stdout.trim(), 's3cret-for-tests').sub, 'u1');
  const other = await cli(dir, ['sign', 'u2', '--secret', 'other-secret']);
  assert.equal(verifyJwt(other.stdout.trim(), 'other-secret').sub, 'u2');
  assert.match((await cli(dir, ['sign', 'u3', '--claim', 'oops'])).stderr, /--claim needs key=value/);
});

await t('tenant erase and project delete: --yes required, the admin endpoints called, the background job followed to the end', async () => {
  const dir = path.join(tmp, 'offboard'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc' }));
  const env = { LIQUID_ADMIN_TOKEN: 'adm' };
  const noYes = await cli(dir, ['tenant', 'erase', 'acme', '--server', SERVER], env);
  assert.equal(noYes.status, 2); assert.match(noYes.stderr, /Add --yes/);
  jobPolls = 0;
  const r = await cli(dir, ['tenant', 'erase', 'acme', '--yes', '--server', SERVER, '--project', 'shop'], env);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Tenant "acme" erased in project "shop" \(2 people, 1 change\)/);
  assert.ok(seen.some((x) => x.url === '/v1/admin/jobs/job-t?project=shop'), 'the job is looked up in the tenant\'s project');
  const del = seen.find((x) => x.method === 'DELETE' && x.url.startsWith('/v1/admin/tenants/acme'));
  assert.ok(del && /project=shop/.test(del.url) && del.auth === 'Bearer adm');
  assert.ok(jobPolls >= 2, 'the job was followed');
  jobPolls = 0;
  const p = await cli(dir, ['project', 'delete', 'old-shop', '--yes', '--server', SERVER], env);
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /Project "old-shop" deleted \(3 changes and everything else in it\)\. Its audit log is kept/);
  assert.ok(seen.some((x) => x.url === '/v1/admin/jobs/job-p?project=old-shop'), 'the job is looked up in the deleted project');
  assert.ok(seen.some((x) => x.method === 'DELETE' && x.url === '/v1/admin/projects/old-shop?confirm=old-shop'));
  await cli(dir, ['project', 'delete', 'x', '--yes', '--audit', 'delete', '--server', SERVER], env);
  assert.ok(seen.some((x) => x.url === '/v1/admin/projects/x?confirm=x&audit=delete'));
});

await t('pause and resume: scope, project ("*" = all), reason; a token that may not pause gets the server\'s answer and exit 3', async () => {
  const dir = path.join(tmp, 'pause'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc' }));
  const env = { LIQUID_ADMIN_TOKEN: 'adm' };
  let r = await cli(dir, ['pause', '--server', SERVER, '--reason', 'bad change rolled out'], env);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /Paused changes for everyone in project "lc"/);
  let last = seen.at(-1); assert.equal(last.method, 'POST'); assert.equal(last.url, '/v1/admin/pause?project=lc'); assert.deepEqual(last.body, { scope: 'everyone', reason: 'bad change rolled out' });
  r = await cli(dir, ['pause', '--scope', 'all', '--project', '*', '--server', SERVER], env);
  assert.match(r.stdout, /Paused every change \(personal ones too\) in every project/); assert.equal(seen.at(-1).url, '/v1/admin/pause?project=*');
  r = await cli(dir, ['resume', '--server', SERVER], env);
  assert.equal(r.status, 0); last = seen.at(-1); assert.equal(last.method, 'DELETE'); assert.equal(last.url, '/v1/admin/pause?project=lc');
  // the hint names --project only when it isn't the default project
  r = await cli(dir, ['pause', '--server', SERVER], env); assert.match(r.stdout, /until liquid resume\./);
  r = await cli(dir, ['pause', '--project', 'shop', '--server', SERVER], env); assert.match(r.stdout, /until liquid resume --project shop\./);
  r = await cli(dir, ['pause', '--project', '*', '--server', SERVER], env); assert.match(r.stdout, /until liquid resume --project "\*"\./);
  // still paused after resume: by a pause on every project, or by LIQUID_PAUSED in the environment
  resumeReply = { ok: true, project: 'lc', paused: 'all' };
  r = await cli(dir, ['resume', '--server', SERVER], env);
  assert.equal(r.status, 1); assert.doesNotMatch(r.stdout, /Resumed/); assert.match(r.stderr, /Project "lc" is still paused \(scope all\): a pause on every project is lifted only by `liquid resume --project "\*"`/);
  resumeReply = { ok: true, project: '*', paused: null, note: 'LIQUID_PAUSED in the environment still applies' };
  r = await cli(dir, ['resume', '--project', '*', '--server', SERVER], env);
  assert.equal(r.status, 1); assert.match(r.stderr, /Every project is still paused: LIQUID_PAUSED in the environment still applies/); assert.match(r.stderr, /Remove LIQUID_PAUSED/);
  resumeReply = null;
  assert.equal((await cli(dir, ['pause', '--scope', 'some', '--server', SERVER], env)).status, 2);
  r = await cli(dir, ['pause', '--server', SERVER, '--token', 'auditor-token'], env);
  assert.equal(r.status, 3); assert.match(r.stderr, /answered 403: This admin token may only read \(role auditor\) \(admin-role\)/);
});

await t('admin commands in CI don\'t need the server\'s own secrets (database URL, identity secret from unset variables); a broken config exits 2', async () => {
  const dir = path.join(tmp, 'ci-secrets'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', database: 'env:LIQUID_TEST_UNSET_DB', identity: { mode: 'signed', secret: 'env:LIQUID_TEST_UNSET_SECRET' } }));
  const base = ['--server', SERVER, '--token', 'adm'];
  let r = await cli(dir, ['pause', ...base]); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(seen.at(-1).url, '/v1/admin/pause?project=lc');
  r = await cli(dir, ['resume', ...base]); assert.equal(r.status, 0, r.stdout + r.stderr);
  r = await cli(dir, ['project', 'export', ...base]); assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).project, 'lc');
  r = await cli(dir, ['check', '--url', 'http://app.test', '--on-server', ...base]); assert.equal(r.status, 0, r.stdout + r.stderr);
  r = await cli(dir, ['tenant', 'erase', 'acme', ...base]); assert.equal(r.status, 2); assert.match(r.stderr, /Add --yes/, 'gets as far as asking');
  r = await cli(dir, ['pause', ...base], { LIQUID_IDENTITY: 'signed' }); assert.equal(r.status, 0, r.stderr);
  // the server itself and doctor still say what is missing
  const doc = await cli(dir, ['doctor', '--json'], { LIQUID_MOCK: MOCK, LIQUID_DATA_DIR: path.join(dir, '.liquid') });
  assert.equal(doc.status, 1); assert.match(doc.stdout, /LIQUID_TEST_UNSET_DB is not set/);
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', port: 'abc' }));
  r = await cli(dir, ['pause', ...base]); assert.equal(r.status, 2); assert.match(r.stderr, /port must be/);
});

await t('liquid check: the server from --server, LIQUID_URL or this machine\'s port and basePath; a refused token exits 3; no --url exits 2', async () => {
  const dir = path.join(tmp, 'check'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', port: 4859, basePath: '/lq' }));
  const env = { LIQUID_ADMIN_TOKEN: 'adm' };
  let r = await cli(dir, ['check', '--url', 'http://app.test', '--on-server'], { ...env, LIQUID_URL: `${SERVER}/base` });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /All 1 changes fit this build/);
  let last = seen.at(-1); assert.equal(last.url, '/base/v1/admin/check?project=lc'); assert.equal(last.auth, 'Bearer adm'); assert.equal(last.body.url, 'http://app.test');
  r = await cli(dir, ['check', '--url', 'http://app.test', '--on-server', '--project', 'shop'], env); // http://localhost:4859/lq
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(seen.at(-1).url, '/lq/v1/admin/check?project=shop');
  r = await cli(dir, ['check', '--url', 'http://app.test', '--on-server', '--server', SERVER, '--token', 'auditor-token'], env);
  assert.equal(r.status, 3); assert.match(r.stderr, /This admin token may only read/);
  assert.equal((await cli(dir, ['check', '--server', SERVER], env)).status, 2);
});
admin.close();

await t('liquid check from a CI origin that isn\'t in "origins": the page\'s requests to Liquid go through Playwright; a refusal by another server is named', async () => {
  let chromium = null; try { ({ chromium } = await import('playwright')); } catch (_) {}
  if (!chromium) { console.log('  (skipped: Playwright is not installed)'); return; }
  // (CI's Postgres job installs no browser: liquid check needs one)
  let exe = null; try { exe = chromium.executablePath(); } catch (_) {}
  if (!exe || !fs.existsSync(exe)) { console.log('  (skipped: no Chromium for Playwright on this machine)'); return; }
  const dir = path.join(tmp, 'ci-check'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', origins: ['https://shop.example.com'] }));
  const srv = await startServer(dir, 4867, { LIQUID_ADMIN_TOKEN: 'ci-admin' });
  after.push(() => srv.kill('SIGKILL'));
  // the app under test, on an origin Liquid doesn't allow; "elsewhere": its Liquid talks to another server URL
  let mode = 'normal';
  const page = () => (mode === 'elsewhere'
    ? '<!doctype html><h1>Shop</h1><script>Object.defineProperty(window, "liquidSettings", { value: { server: "http://localhost:4867", project: "lc" } })</script><script src="http://localhost:4867/liquid.js"></script>'
    : '<!doctype html><h1>Shop</h1><script src="http://127.0.0.1:4867/liquid.js" data-project="lc"></script>');
  const site = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page()); });
  await new Promise((r) => site.listen(4868, '127.0.0.1', r));
  try {
    assert.equal(await signIn(4867, 'ana'), 200);
    const imp = await fetch('http://127.0.0.1:4867/v1/admin/project/import?project=lc', { method: 'POST', headers: { Authorization: 'Bearer ci-admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ origin: 'staging', changes: [
      { id: 'red', title: 'Red heading', version: { summary: 's', routes: ['/'], css: 'h1 { color: rgb(200, 0, 0); }', js: '', anchors: [{ selector: 'h1' }], checks: [{ type: 'exists', selector: 'h1' }] } },
      { id: 'table', title: 'Tinted orders', version: { summary: 's', routes: ['/'], css: 'table.orders { color: red; }', js: '', anchors: [{ selector: 'table.orders' }], checks: [] } },
    ] }) });
    assert.equal(imp.status, 200, await imp.text());
    const args = ['check', '--url', 'http://127.0.0.1:4868', '--server', 'http://127.0.0.1:4867', '--token', 'ci-admin', '--json'];
    let r = await cli(dir, args);
    let data = JSON.parse(r.stdout);
    const by = Object.fromEntries(data.results.map((x) => [x.title, x]));
    assert.equal(by['Red heading'].status, 'ok', JSON.stringify(data.results));
    assert.equal(by['Tinted orders'].status, 'broken'); assert.deepEqual(by['Tinted orders'].missing.map((m) => m.selector), ['table.orders']);
    assert.equal(r.status, 1);
    mode = 'elsewhere';
    r = await cli(dir, [...args, '--timeout', '4000']);
    data = JSON.parse(r.stdout);
    assert.equal(r.status, 1);
    for (const x of data.results) {
      assert.equal(x.status, 'error');
      assert.match(x.reason, /refused by a Liquid server for its origin \(http:\/\/127\.0\.0\.1:4868\)/);
      assert.match(x.reason, /other than http:\/\/127\.0\.0\.1:4867/);
    }
  } finally { site.close(); srv.kill('SIGTERM'); await srv.exited; }
});

await t('liquid init --project names the app (several apps: <project>-<app>)', async () => {
  const one = path.join(tmp, 'init1'); fs.mkdirSync(one); fs.writeFileSync(path.join(one, 'index.html'), '<html><head></head></html>');
  assert.equal((await cli(one, ['init', '--yes', '--no-db', '--project', 'storefront'])).status, 0);
  assert.match(fs.readFileSync(path.join(one, 'index.html'), 'utf8'), /data-project="storefront"/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(one, 'liquid.config.json'), 'utf8')).project, 'storefront');
  assert.equal(JSON.parse(fs.readFileSync(path.join(one, 'liquid.config.json'), 'utf8')).$schema, undefined, 'no useliquid here: no schema line');
  // useliquid installed (in a parent folder: workspaces): the config points at its JSON Schema, and Liquid accepts the key
  const ws = path.join(tmp, 'init-schema'); const app = path.join(ws, 'apps', 'shop');
  fs.mkdirSync(path.join(ws, 'node_modules/useliquid/docs'), { recursive: true }); fs.writeFileSync(path.join(ws, 'node_modules/useliquid/docs/liquid.config.schema.json'), '{}');
  fs.mkdirSync(app, { recursive: true }); fs.writeFileSync(path.join(app, 'index.html'), '<html><head></head></html>');
  assert.equal((await cli(app, ['init', '--yes', '--no-db', '--project', 'shop'])).status, 0);
  const written = JSON.parse(fs.readFileSync(path.join(app, 'liquid.config.json'), 'utf8'));
  assert.equal(Object.keys(written)[0], '$schema'); assert.equal(written.$schema, '../../node_modules/useliquid/docs/liquid.config.schema.json');
  const doc = await cli(app, ['doctor', '--json'], { LIQUID_MOCK: MOCK, LIQUID_DATA_DIR: path.join(app, '.liquid'), LIQUID_PORT: '4864' });
  assert.ok(!JSON.parse(doc.stdout).results.some((x) => /\$schema/.test(x.message)), doc.stdout);
  const mono = path.join(tmp, 'init2');
  for (const [f, c] of Object.entries({ 'package.json': { private: true, workspaces: ['apps/*'] }, 'apps/web/package.json': { name: 'web', dependencies: { vue: '3' } }, 'apps/web/index.html': '<html><head></head></html>', 'apps/admin/package.json': { name: 'admin', dependencies: { vue: '3' } }, 'apps/admin/index.html': '<html><head></head></html>' })) { fs.mkdirSync(path.dirname(path.join(mono, f)), { recursive: true }); fs.writeFileSync(path.join(mono, f), typeof c === 'string' ? c : JSON.stringify(c)); }
  assert.equal((await cli(mono, ['init', '--yes', '--no-db', '--project', 'acme'])).status, 0);
  assert.match(fs.readFileSync(path.join(mono, 'apps/web/index.html'), 'utf8'), /data-project="acme-web"/);
  assert.match(fs.readFileSync(path.join(mono, 'apps/admin/index.html'), 'utf8'), /data-project="acme-admin"/);
});

await t('.env files are read next to the config (--config or LIQUID_CONFIG), and in the current folder as a fallback', async () => {
  const dir = path.join(tmp, 'envdir'); fs.mkdirSync(path.join(dir, 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'deploy', 'liquid.config.json'), JSON.stringify({ project: 'lc' }));
  fs.writeFileSync(path.join(dir, 'deploy', '.env'), 'LIQUID_PORT=4711\nLIQUID_ADMIN_TOKEN=t\n');
  fs.writeFileSync(path.join(dir, '.env'), 'LIQUID_PORT=4799\nLIQUID_BASE_PATH=/liquid\n');
  const viaFlag = await cli(dir, ['token', '--config', 'deploy/liquid.config.json']);
  assert.match(viaFlag.stdout, /^http:\/\/localhost:4711\/liquid\/dashboard/, viaFlag.stdout + viaFlag.stderr);
  assert.match((await cli(dir, ['token'], { LIQUID_CONFIG: 'deploy/liquid.config.json' })).stdout, /^http:\/\/localhost:4711\/liquid\/dashboard/);
  fs.writeFileSync(path.join(dir, '.env'), 'LIQUID_CONFIG=deploy/liquid.config.json\n'); // LIQUID_CONFIG from this folder's .env
  assert.match((await cli(dir, ['token'])).stdout, /^http:\/\/localhost:4711\/dashboard/);
  assert.match((await cli(dir, ['token'], { LIQUID_PORT: '4722' })).stdout, /^http:\/\/localhost:4722\//, 'the real environment wins');
  // the config FILE itself comes from LIQUID_CONFIG too (not only the .env next to it): doctor names its project
  fs.writeFileSync(path.join(dir, 'deploy', 'liquid.config.json'), JSON.stringify({ project: 'from-file' }));
  fs.writeFileSync(path.join(dir, '.env'), '');
  const doc = await cli(dir, ['doctor'], { LIQUID_CONFIG: 'deploy/liquid.config.json' });
  assert.match(doc.stdout, /config for project "from-file"/, doc.stdout + doc.stderr);
});

await t('the liquid command on an old Node.js says what it needs before loading anything newer', async () => {
  const fake = (v) => new Promise((resolve) => {
    const p = spawn(process.execPath, ['--import', `data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"${v}"}})`, CLI, '--version'], { env: { ...clean } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', (status) => resolve({ status, out }));
  });
  for (const v of ['18.19.0', '20.11.0', '22.12.0']) {
    const r = await fake(v);
    assert.equal(r.status, 1, v); assert.match(r.out, new RegExp(`Liquid needs Node\\.js 22\\.13 or newer \\(this is ${v.replace(/\./g, '\\.')}\\)`)); assert.doesNotMatch(r.out, /SyntaxError|ERR_/);
  }
  const ok = await cli(tmp, ['--version']);
  assert.equal(ok.status, 0); assert.match(ok.stdout, /^\d+\.\d+\.\d+/); assert.doesNotMatch(ok.stdout + ok.stderr, /experimental/i);
  const shim = fs.readFileSync(CLI, 'utf8');
  assert.doesNotMatch(shim.replace(/^\s*\/\/.*$/gm, "").replace(/'[^']*'/g, "''"), /^\s*import\s|=>|\?\.|\?\?|\bconst\b|\blet\b|`/m, 'the shim stays in the oldest JavaScript');
});

await t('doctor: open identity on every interface is a problem; Liquid\'s option list flags real typos (and only those)', async () => {
  const dir = path.join(tmp, 'doctor'); fs.mkdirSync(dir);
  const doctor = async (cfg, env = {}) => { fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify(cfg)); const r = await cli(dir, ['doctor', '--json'], { LIQUID_MOCK: MOCK, LIQUID_DATA_DIR: path.join(dir, '.liquid'), ...env }); return JSON.parse(r.stdout); };
  let d = await doctor({ project: 'lc', host: '0.0.0.0', port: 4864 });
  assert.ok(d.results.some((x) => x.level === 'problem' && /identity is open and Liquid listens on every interface \(0\.0\.0\.0\).*LIQUID_IDENTITY=signed.*LIQUID_HOST=127\.0\.0\.1/.test(x.message)), JSON.stringify(d.results));
  d = await doctor({ project: 'lc', port: 4864 });
  assert.ok(!d.results.some((x) => /listens on every interface/.test(x.message)), 'not on this machine only');
  const conf = await import('../src/server/config.js');
  if (typeof conf.unknownOptions === 'function') {
    d = await doctor({ project: 'lc', port: 4864, orgins: ['http://localhost:*'], ai: { budgetPerUserPerDay: 3 }, policy: {}, hooks: [], trustProxyFrom: [] });
    const msgs = d.results.filter((x) => x.level === 'problem').map((x) => x.message).join('\n');
    assert.match(msgs, /"orgins" is not a Liquid option \(did you mean "origins"\?\)\. It is ignored\./);
    assert.match(msgs, /"ai\.budgetPerUserPerDay" is not a Liquid option/);
    assert.doesNotMatch(msgs, /"(policy|hooks|trustProxyFrom)"/);
    d = await doctor({ project: 'lc', port: 4864, identity: { mode: 'open', audiance: 'x' } });
    assert.equal(d.results.filter((x) => /audiance/.test(x.message)).length, 1, 'one line per unknown identity key: ' + JSON.stringify(d.results));
  }
});

await t('doctor checks the server LIQUID_URL / --server names (base path included), reports degraded readiness, several servers on one SQLite file, and SQLite on wiped disks', async () => {
  const dir = path.join(tmp, 'doctor-url'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', port: 6302 }));
  const env = { LIQUID_MOCK: MOCK, LIQUID_DATA_DIR: path.join(dir, '.liquid') };
  const doctor = async (extra = {}, args = []) => JSON.parse((await cli(dir, ['doctor', '--json', ...args], { ...env, ...extra })).stdout);
  // a stand-in Liquid under /liquid on another port: healthy, then ready-but-degraded (the 0.5 readiness), then not ready
  let ready = { status: 200, body: { ok: true, ready: true } };
  const seen = [];
  const stand = http.createServer((req, res) => {
    seen.push(req.url);
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/liquid/health') return send(200, { ok: true, version: '9.9.9' });
    if (req.url === '/liquid/ready') return send(ready.status, ready.body);
    send(404, { error: 'not found', code: 'not-found' });
  });
  await new Promise((r) => stand.listen(6301, '127.0.0.1', r));
  try {
    let d = await doctor();
    assert.ok(d.results.some((x) => x.level === 'warning' && /no Liquid server answers at http:\/\/localhost:6302 .*LIQUID_URL/.test(x.message)), JSON.stringify(d.results));
    d = await doctor({ LIQUID_URL: 'http://127.0.0.1:6301/liquid/' });
    assert.ok(d.results.some((x) => x.level === 'ok' && x.message === 'server running at http://127.0.0.1:6301/liquid (Liquid 9.9.9)'), JSON.stringify(d.results));
    assert.ok(!d.results.some((x) => /no Liquid server|degraded|not ready/.test(x.message)));
    ready = { status: 200, body: { ok: true, ready: true, degraded: ['database unavailable'] } };
    d = await doctor({}, ['--server', 'http://127.0.0.1:6301/liquid']);
    assert.ok(d.results.some((x) => x.level === 'warning' && /server ready, but degraded: database unavailable\. Pages keep Liquid.*LIQUID_READY_STRICT=1/.test(x.message)), JSON.stringify(d.results));
    ready = { status: 503, body: { ok: false, reason: 'shutting down' } };
    d = await doctor({ LIQUID_URL: 'http://127.0.0.1:6301/liquid' });
    assert.ok(d.results.some((x) => x.level === 'warning' && /server not ready \(503: shutting down\)/.test(x.message)), JSON.stringify(d.results));
    assert.ok(seen.includes('/liquid/health') && !seen.some((u) => !u.startsWith('/liquid/')), 'every request kept the base path: ' + seen.join(' '));
  } finally { await new Promise((r) => stand.close(r)); }
  // two live servers registered in one SQLite file (compose --scale, maxSurge, overlapping systemd units)
  assert.equal((await cli(dir, ['db', 'migrate'], env)).status, 0);
  const file = path.join(dir, '.liquid', 'liquid.db');
  const db = new DatabaseSync(file);
  const now = Date.now();
  db.prepare('INSERT INTO instances (id, host, pid, version, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)').run('a', 'other-host-a', 11, '0.5.0', now - 5000, now - 1000);
  db.close();
  let d = await doctor();
  assert.ok(!d.results.some((x) => /Liquid servers use the SQLite file/.test(x.message)), 'one server is fine');
  const db2 = new DatabaseSync(file);
  db2.prepare('INSERT INTO instances (id, host, pid, version, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)').run('b', 'other-host-b', 12, '0.5.0', now - 5000, now - 2000);
  db2.close();
  d = await doctor();
  assert.equal(d.ok, false);
  assert.ok(d.results.some((x) => x.level === 'problem' && /^2 Liquid servers use the SQLite file .*liquid\.db at once \(a server on other-host-a used it \d+ s ago; a server on other-host-b used it \d+ s ago\)\. SQLite takes one server.*PostgreSQL/.test(x.message)), JSON.stringify(d.results));
  // a database URL through a transaction pooler without the direct address: a hint (unreachable here, which is reported too)
  const pooled = await doctor({ LIQUID_DATABASE_URL: 'postgres://liquid@127.0.0.1:6543/postgres' });
  assert.ok(pooled.results.some((x) => x.level === 'warning' && /looks like a connection pooler .*LIQUID_DATABASE_DIRECT_URL/.test(x.message)), JSON.stringify(pooled.results));
  const direct = await doctor({ LIQUID_DATABASE_URL: 'postgres://liquid@127.0.0.1:6543/postgres', LIQUID_DATABASE_DIRECT_URL: 'postgres://liquid@127.0.0.1:1/postgres' });
  assert.ok(!direct.results.some((x) => /connection pooler/.test(x.message)), JSON.stringify(direct.results));
  // SQLite on a platform that wipes the disk on deploy: the server's own rule (ephemeralStorage)
  const conf = { ...(await import('../src/server/db.js')), ...(await import('../src/server/config.js')) };
  if (typeof conf.ephemeralStorage === 'function') {
    const dir2 = path.join(tmp, 'doctor-dyno'); fs.mkdirSync(dir2); fs.writeFileSync(path.join(dir2, 'liquid.config.json'), JSON.stringify({ project: 'lc', port: 6302 }));
    const heroku = JSON.parse((await cli(dir2, ['doctor', '--json'], { ...env, LIQUID_DATA_DIR: path.join(dir2, '.liquid'), DYNO: 'web.1' })).stdout);
    assert.ok(heroku.results.some((x) => x.level === 'problem' && /^Liquid keeps its data in SQLite at .*Heroku wipes the disk.*LIQUID_EPHEMERAL_OK=1/.test(x.message)), JSON.stringify(heroku.results));
    assert.equal(heroku.ok, false);
    // Fly.io with the data folder on the root filesystem (no volume): a warning, not a problem
    const fly = JSON.parse((await cli(dir2, ['doctor', '--json'], { ...env, LIQUID_DATA_DIR: path.join(dir2, '.liquid'), FLY_APP_NAME: 'x' })).stdout);
    const onRoot = fs.statSync(dir2).dev === fs.statSync('/').dev;
    if (onRoot) assert.ok(fly.results.some((x) => x.level === 'warning' && /Fly\.io replaces the disk/.test(x.message)), JSON.stringify(fly.results));
    const silenced = JSON.parse((await cli(dir2, ['doctor', '--json'], { ...env, LIQUID_DATA_DIR: path.join(dir2, '.liquid'), DYNO: 'web.1', LIQUID_EPHEMERAL_OK: '1' })).stdout);
    assert.ok(!silenced.results.some((x) => /Heroku/.test(x.message)), JSON.stringify(silenced.results));
    const pg = JSON.parse((await cli(dir2, ['doctor', '--json'], { ...env, LIQUID_DATA_DIR: path.join(dir2, '.liquid'), DYNO: 'web.1', LIQUID_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none' })).stdout);
    assert.ok(!pg.results.some((x) => /Heroku/.test(x.message)), 'PostgreSQL keeps its data on deploys');
  }
});

await t('doctor never migrates: a database whose schema is out of date is reported, and left as it was', async () => {
  const dir = path.join(tmp, 'doctor-old'); fs.mkdirSync(path.join(dir, '.liquid'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', port: 4864 }));
  const file = path.join(dir, '.liquid', 'liquid.db');
  const db = new DatabaseSync(file); db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)'); db.close();
  const r = await cli(dir, ['doctor', '--json'], { LIQUID_MOCK: MOCK, LIQUID_DATA_DIR: path.join(dir, '.liquid') });
  const d = JSON.parse(r.stdout);
  assert.ok(d.results.some((x) => /schema out of date: run `liquid db migrate`/.test(x.message)), JSON.stringify(d.results));
  const after = new DatabaseSync(file); const tables = after.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((x) => x.name); after.close();
  assert.deepEqual(tables, ['kv'], 'nothing was created');
});

await t('liquid db migrate creates or updates the schema and stops (SQLite here; PostgreSQL with --database-url below)', async () => {
  const dir = path.join(tmp, 'migrate'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc' }));
  const r = await cli(dir, ['db', 'migrate'], { LIQUID_DATA_DIR: path.join(dir, '.liquid'), LIQUID_DB_MIGRATE: 'off' });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /SQLite .*schema up to date \(\d+ tables, every index in place\)/);
  assert.ok(count(path.join(dir, '.liquid', 'liquid.db'), 'changes') === 0);
  assert.equal((await cli(dir, ['db', 'migrate'], { LIQUID_DATA_DIR: path.join(dir, '.liquid') })).status, 0, 'again: nothing to do');
  // a deploy step (an init container, a CI job) has the storage settings, not the secrets that verify sign-ins
  const signed = await cli(dir, ['db', 'migrate'], { LIQUID_DATA_DIR: path.join(dir, '.liquid'), LIQUID_IDENTITY: 'signed' });
  assert.equal(signed.status, 0, signed.stdout + signed.stderr);
  const dir2 = path.join(tmp, 'migrate-ref'); fs.mkdirSync(dir2);
  fs.writeFileSync(path.join(dir2, 'liquid.config.json'), JSON.stringify({ project: 'lc', identity: { mode: 'signed', secret: 'env:LIQUID_SECRET_NOT_SET_HERE' } }));
  const ref = await cli(dir2, ['db', 'migrate'], { LIQUID_DATA_DIR: path.join(dir2, '.liquid') });
  assert.equal(ref.status, 0, ref.stdout + ref.stderr); assert.match(ref.stdout, /schema up to date/);
  // …but the database itself is never dropped: an unset database variable is an error, not a quiet SQLite migration
  const noDb = await cli(dir2, ['db', 'migrate'], { LIQUID_DATA_DIR: path.join(dir2, '.liquid'), LIQUID_DATABASE_URL: 'env:LIQUID_DB_URL_NOT_SET_HERE' });
  assert.notEqual(noDb.status, 0, noDb.stdout + noDb.stderr);
});

await t('doctor before a migration: AI settings an older version saved in the dashboard are read (read-only), never a false "not set up"', async () => {
  const dir = path.join(tmp, 'doctor-premigrate'); fs.mkdirSync(path.join(dir, '.liquid'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', port: 6302, ai: { provider: 'openai', model: 'gpt-test' } }));
  const env = { LIQUID_DATA_DIR: path.join(dir, '.liquid'), OPENAI_API_KEY: '', PATH: path.dirname(process.execPath) };
  // an old database whose settings can't be read (most tables missing, the settings table too): maybe set up there
  const file = path.join(dir, '.liquid', 'liquid.db');
  const db = new DatabaseSync(file); db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('server_secret', 'a'.repeat(64)); db.close();
  let d = JSON.parse((await cli(dir, ['doctor', '--json'], env)).stdout);
  assert.ok(d.results.some((x) => /schema out of date/.test(x.message)), JSON.stringify(d.results));
  const keyLine = d.results.find((x) => /needs an API key/.test(x.message));
  assert.ok(keyLine && keyLine.level === 'warning' && /can't be read until the storage problem above is fixed/.test(keyLine.message), JSON.stringify(d.results));
  assert.equal(d.ok, true, 'no problem before the migration: ' + JSON.stringify(d.results));
  // with a settings table holding the provider's key (saved in the dashboard), it is read without migrating
  const db2 = new DatabaseSync(file);
  db2.exec('CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, updated_at INTEGER, PRIMARY KEY (scope, key))');
  db2.prepare('INSERT INTO settings (scope, key, value, updated_at) VALUES (?, ?, ?, ?)').run('lc', 'ai', JSON.stringify({ provider: 'openai', model: 'gpt-test', apiKeyEnc: 'sk-plain-test-key' }), Date.now());
  db2.close();
  d = JSON.parse((await cli(dir, ['doctor', '--json'], env)).stdout);
  assert.ok(d.results.some((x) => x.level === 'ok' && /AI: .*gpt-test \(set in the dashboard for this project\)/.test(x.message)), JSON.stringify(d.results));
  assert.ok(!d.results.some((x) => /needs an API key/.test(x.message)), JSON.stringify(d.results));
  const tables = (() => { const x = new DatabaseSync(file, { readOnly: true }); try { return x.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name).sort(); } finally { x.close(); } })();
  assert.deepEqual(tables, ['kv', 'settings'], 'nothing was migrated');
});

await t('liquid dev lists options Liquid doesn\'t know once: in the banner (text), as warnings (JSON logs)', async () => {
  const dir = path.join(tmp, 'banner'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'b', orgins: ['http://localhost:*'], ai: { budgetPerUserPerDay: 3 } }));
  const dev = (json) => new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, 'dev'], { cwd: dir, env: { ...clean, NO_COLOR: '1', LIQUID_PORT: '4865', LIQUID_DATA_DIR: path.join(dir, 'data'), LIQUID_MOCK: MOCK, ...(json ? { LIQUID_LOG_FORMAT: 'json' } : {}) } });
    after.push(() => p.kill('SIGKILL'));
    let out = ''; const done = () => setTimeout(() => p.kill('SIGTERM'), 200);
    p.stdout.on('data', (d) => { out += d; if (/Ctrl\+C|liquid started/.test(out)) done(); }); p.stderr.on('data', (d) => { out += d; });
    p.on('close', () => resolve(out));
  });
  const text = await dev(false);
  assert.equal((text.match(/"orgins" is not a Liquid option \(did you mean "origins"\?\)\. It is ignored\./g) || []).length, 1, text);
  assert.match(text, /Config +"ai\.budgetPerUserPerDay" is not a Liquid option \(did you mean "ai\.budgetPerUserPerDayUsd"\?\)/);
  const json = (await dev(true)).split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
  assert.equal(json.filter((l) => l.level === 'warn' && /"orgins" is not a Liquid option/.test(l.msg)).length, 1);
  assert.equal(fs.realpathSync(json.find((l) => l.msg === 'liquid started').configFile), fs.realpathSync(path.join(dir, 'liquid.config.json')));
});

const PG = process.env.PG_TEST_URL;
await t(`db copy goes in batches, every row arrives, and copying again adds nothing${PG ? '' : ' (skipped: no PG_TEST_URL)'}`, async () => {
  if (!PG) return;
  const pg = (await import('pg')).default;
  const adminDb = new pg.Client({ connectionString: PG }); await adminDb.connect();
  await adminDb.query('DROP DATABASE IF EXISTS liquid_cli_copy WITH (FORCE)'); await adminDb.query('CREATE DATABASE liquid_cli_copy');
  const target = PG.replace(/\/[^/?]*(\?.*)?$/, '/liquid_cli_copy');
  try {
    const dir = path.join(tmp, 'copy'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'liquid.config.json'), '{"project":"lc"}');
    const { openDb } = await import('../src/server/db.js');
    const file = path.join(dir, 'src.db');
    const src = await openDb(file, { log: { warn() {}, log() {} } });
    await src.tx(async (q) => {
      for (let i = 0; i < 12000; i++) await q.run("INSERT INTO health (change_id, version, user_id, status, details, at) VALUES (?, 1, ?, 'ok', ?, ?)", `c${i % 50}`, `u${i % 9}`, `{"n":${i},"text":"ünïcode ✓ 😀"}`, i);
      for (let i = 0; i < 700; i++) await q.run("INSERT INTO runs (id, project, user_id, kind, status, prompt, started_at) VALUES (?, 'lc', 'u', 'agent', 'done', ?, ?)", `r${i}`, 'x'.repeat(20000), i); // 14 MB: chunks by size too
    });
    await src.close();
    let r = await cli(dir, ['db', 'copy', '--from', file, '--to', target]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /health +12000 rows/); assert.match(r.stdout, /runs +700 rows/); assert.match(r.stdout, /the row counts match/);
    // every table Liquid has, not a hand-kept list (revocations, the audit log and queued hooks used to stay behind)
    const { TABLES, EPHEMERAL_TABLES = [] } = await import('../src/server/db.js');
    for (const tbl of TABLES) assert.match(r.stdout, new RegExp(`[✓·] ${tbl} `), tbl);
    for (const tbl of EPHEMERAL_TABLES) assert.match(r.stdout, new RegExp(`· ${tbl} +skipped: it only describes servers running now`), tbl);
    assert.match(r.stdout, new RegExp(`from all ${TABLES.length - EPHEMERAL_TABLES.length} tables \\(${EPHEMERAL_TABLES.join(', ')} skipped`));
    const dst = new pg.Client({ connectionString: target }); await dst.connect();
    assert.equal(Number((await dst.query('SELECT COUNT(*) AS n FROM health')).rows[0].n), 12000);
    assert.equal((await dst.query("SELECT details FROM health WHERE id = 7")).rows[0].details, '{"n":6,"text":"ünïcode ✓ 😀"}');
    const next = Number((await dst.query("SELECT nextval(pg_get_serial_sequence('health', 'id')) AS n")).rows[0].n);
    assert.ok(next > 12000, `the id sequence moved past the copied ids (${next})`);
    await dst.end();
    r = await cli(dir, ['db', 'copy', '--from', file, '--to', target]);
    assert.equal(r.status, 0); assert.match(r.stdout, /health +0 rows \(12000 already there\)/);
    // db migrate against PostgreSQL with --database-url (the owner role), and doctor's session-secret warning
    const m = await cli(dir, ['db', 'migrate', '--database-url', target], { LIQUID_DB_MIGRATE: 'off' });
    assert.equal(m.status, 0, m.stdout + m.stderr); assert.match(m.stdout, /PostgreSQL .*schema up to date/);
    const doc = JSON.parse((await cli(dir, ['doctor', '--json'], { LIQUID_DATABASE_URL: target, LIQUID_MOCK: MOCK, LIQUID_PORT: '4864' })).stdout);
    assert.ok(doc.results.some((x) => x.level === 'warning' && /LIQUID_SESSION_SECRETS is not set: anyone who can read Liquid's database can sign sessions/.test(x.message)));
    const doc2 = JSON.parse((await cli(dir, ['doctor', '--json'], { LIQUID_DATABASE_URL: target, LIQUID_MOCK: MOCK, LIQUID_PORT: '4864', LIQUID_SESSION_SECRETS: 'a,b' })).stdout);
    assert.ok(!doc2.results.some((x) => /LIQUID_SESSION_SECRETS/.test(x.message)));
  } finally { await adminDb.query('DROP DATABASE IF EXISTS liquid_cli_copy WITH (FORCE)').catch(() => {}); await adminDb.end(); }
});

for (const stop of after) { try { stop(); } catch (_) {} }
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`cli: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
