// Identity from real sign-in providers (JWKS, RS256/ES256/PS256/EdDSA), claim mapping, owner rules, secret rotation,
// signed-out visitors, and multi-tenant isolation: global changes, admin views and settings stay inside a tenant.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createLiquidServer } from '../src/server/app.js';
import { resolveConfig } from '../src/server/config.js';
import { signJwt } from '../src/server/auth.js';

const b64u = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const keys = {
  rsa: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
  ec: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }),
  ed: crypto.generateKeyPairSync('ed25519'),
  rotated: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
};
function sign(payload, alg, kid, key) {
  const header = { alg, typ: 'JWT', ...(kid ? { kid } : {}) };
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  let sig;
  if (alg === 'RS256') sig = crypto.sign('sha256', Buffer.from(data), key);
  else if (alg === 'PS256') sig = crypto.sign('sha256', Buffer.from(data), { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 });
  else if (alg === 'ES256') sig = crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  else if (alg === 'EdDSA') sig = crypto.sign(null, Buffer.from(data), key);
  else if (alg === 'none') return `${data}.`;
  return `${data}.${b64u(sig)}`;
}
const jwk = (pub, kid, alg) => ({ ...pub.export({ format: 'jwk' }), kid, alg, use: 'sig' });
let published = [jwk(keys.rsa.publicKey, 'rsa1', 'RS256'), jwk(keys.ec.publicKey, 'ec1', 'ES256'), jwk(keys.ed.publicKey, 'ed1', 'EdDSA'), jwk(keys.rsa.publicKey, 'ps1', 'PS256')];
let jwksHits = 0;
const idp = http.createServer((req, res) => { jwksHits++; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ keys: published })); });
await new Promise((r) => idp.listen(0, '127.0.0.1', r));
const JWKS = `http://127.0.0.1:${idp.address().port}/.well-known/jwks.json`;
const ISS = 'https://login.example.test/tenant/v2.0';
const AUD = 'api://liquid';
const OLD = 'old-secret-0123456789'; const NEW = 'new-secret-9876543210';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-identity-'));
const cfg = resolveConfig({
  project: 'saas', origins: ['http://localhost:*'],
  identity: {
    mode: 'signed', jwksUrl: JWKS, issuer: ISS, audience: AUD, secrets: [NEW, OLD], jwksMinRefetchMs: 0,
    claims: { id: 'oid', name: 'name', email: 'email', tenant: 'org' },
    ownerRules: [{ claim: 'roles', includes: 'liquid-admin' }], ownerDomains: ['owners.test'], anonymous: true,
  },
  ai: { provider: 'mock', mock: async () => 'done' },
}, { cwd: dir, env: {} });
const app = await createLiquidServer(cfg, { log: { error() {}, warn() {}, log() {} } });
const base = await app.listen(0, '127.0.0.1');
const call = async (method, p, body, token) => {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:3000', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch (_) {}
  return { status: res.status, data };
};
const now = () => Math.floor(Date.now() / 1000);
const claims = (over = {}) => ({ iss: ISS, aud: AUD, exp: now() + 600, oid: 'u-1', name: 'Una', email: 'una@acme.test', org: 'acme', ...over });
const session = async (token) => call('POST', '/v1/session', { project: 'saas', token });
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

await t('tokens straight from a sign-in provider: RS256, ES256, PS256 and EdDSA through its JWKS', async () => {
  for (const [alg, kid, key] of [['RS256', 'rsa1', keys.rsa.privateKey], ['ES256', 'ec1', keys.ec.privateKey], ['PS256', 'ps1', keys.rsa.privateKey], ['EdDSA', 'ed1', keys.ed.privateKey]]) {
    const r = await session(sign(claims({ oid: `u-${alg}` }), alg, kid, key));
    assert.equal(r.status, 200, `${alg}: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.user.id, `u-${alg}`);
    assert.equal(r.data.tenant, 'acme');
  }
});

await t('claims are mapped (id from oid, tenant from org); owners come from roles or a verified email domain', async () => {
  const plain = await session(sign(claims(), 'RS256', 'rsa1', keys.rsa.privateKey));
  assert.equal(plain.data.user.name, 'Una'); assert.equal(plain.data.owner, false);
  const byRole = await session(sign(claims({ oid: 'u-admin', roles: ['reader', 'liquid-admin'] }), 'RS256', 'rsa1', keys.rsa.privateKey));
  assert.equal(byRole.data.owner, true);
  const byDomain = await session(sign(claims({ oid: 'u-dom', email: 'boss@owners.test', email_verified: true }), 'RS256', 'rsa1', keys.rsa.privateKey));
  assert.equal(byDomain.data.owner, true);
  const unverified = await session(sign(claims({ oid: 'u-dom2', email: 'boss@owners.test', email_verified: false }), 'RS256', 'rsa1', keys.rsa.privateKey));
  assert.equal(unverified.data.owner, false, 'an unverified email never makes an owner');
});

await t('refused: expired, no expiry, wrong issuer, wrong audience, unknown key, alg none, tampered', async () => {
  const k = keys.rsa.privateKey;
  const cases = [
    [sign(claims({ exp: now() - 3600 }), 'RS256', 'rsa1', k), /expired/],
    [sign({ ...claims(), exp: undefined }, 'RS256', 'rsa1', k), /no expiry/],
    [sign(claims({ iss: 'https://evil.test' }), 'RS256', 'rsa1', k), /issuer/],
    [sign(claims({ aud: 'api://other' }), 'RS256', 'rsa1', k), /audience/],
    [sign(claims(), 'RS256', 'nope', k), /no key with id/],
    [sign(claims(), 'none', null, null), /not accepted/],
  ];
  for (const [tok, re] of cases) { const r = await session(tok); assert.equal(r.status, 401, JSON.stringify(r.data)); assert.match(r.data.error, re); }
  const good = sign(claims(), 'RS256', 'rsa1', k);
  const parts = good.split('.'); const p = JSON.parse(Buffer.from(parts[1], 'base64url')); p.oid = 'someone-else';
  const r = await session(`${parts[0]}.${b64u(JSON.stringify(p))}.${parts[2]}`);
  assert.equal(r.status, 401); assert.match(r.data.error, /signature/);
});

await t('a shared-secret token is never checked against the public keys (algorithm confusion)', async () => {
  const pem = keys.rsa.publicKey.export({ type: 'spki', format: 'pem' });
  const forged = signJwt(claims(), pem);
  const r = await session(forged);
  assert.equal(r.status, 401); assert.match(r.data.error, /signature/);
});

await t('rotating the shared secret: tokens signed with the old or the new one both work', async () => {
  assert.equal((await session(signJwt({ sub: 'x', oid: 'u-old', org: 'acme', iss: ISS, aud: AUD }, OLD))).status, 200);
  assert.equal((await session(signJwt({ sub: 'x', oid: 'u-new', org: 'acme', iss: ISS, aud: AUD }, NEW))).status, 200);
  assert.equal((await session(signJwt({ sub: 'x', oid: 'u-bad', org: 'acme', iss: ISS, aud: AUD }, 'some-other-secret'))).status, 401);
});

await t('the provider rotates its keys: a new key id is fetched once and accepted', async () => {
  const before = jwksHits;
  published = [...published, jwk(keys.rotated.publicKey, 'rsa2', 'RS256')];
  const r = await session(sign(claims({ oid: 'u-rot' }), 'RS256', 'rsa2', keys.rotated.privateKey));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(jwksHits, before + 1);
  await session(sign(claims({ oid: 'u-rot' }), 'RS256', 'rsa2', keys.rotated.privateKey));
  assert.equal(jwksHits, before + 1, 'cached afterwards');
});

await t('signed-out visitors get a guest session when identity.anonymous allows it, never as owners', async () => {
  const r = await call('POST', '/v1/session', { project: 'saas', user: { id: 'dev_123', anonymous: true } });
  assert.equal(r.status, 200); assert.equal(r.data.user.id, 'anon:dev_123'); assert.equal(r.data.owner, false);
  assert.equal((await call('POST', '/v1/session', { project: 'saas', user: { id: 'boss' } })).status, 401, 'a named user without a token is refused');
});

const tok = (oid, org, extra = {}) => sign(claims({ oid, org, name: oid, email: `${oid}@acme.test`, ...extra }), 'RS256', 'rsa1', keys.rsa.privateKey);
const ownerA = (await session(tok('owner-a', 'acme', { roles: ['liquid-admin'] }))).data.session;
const userA = (await session(tok('user-a', 'acme'))).data.session;
const userB = (await session(tok('user-b', 'globex'))).data.session;
const ownerB = (await session(tok('owner-b', 'globex', { roles: ['liquid-admin'] }))).data.session;
const change = async (userId, tenant, title) => {
  const { id } = await app.changes.saveProposal({ project: 'saas', userId, tenant, change: { title, summary: 's', routes: ['**'], css: 'a{}', js: '', anchors: [], checks: [], server: [] }, reason: 'created', runId: null });
  await app.changes.activate(id, 1);
  return id;
};

await t('multi-tenant: an owner applies a change for everyone in their tenant only', async () => {
  const id = await change('owner-a', 'acme', 'Acme wide');
  const g = await call('POST', `/v1/admin/changes/${id}/global`, {}, ownerA);
  assert.equal(g.status, 200, JSON.stringify(g.data));
  const seenA = (await call('GET', '/v1/changes', undefined, userA)).data.changes.map((c) => c.title);
  const seenB = (await call('GET', '/v1/changes', undefined, userB)).data.changes.map((c) => c.title);
  assert.ok(seenA.includes('Acme wide')); assert.ok(!seenB.includes('Acme wide'), 'another tenant never sees it');
});

await t('multi-tenant: owners see and manage only their own tenant in the dashboard API', async () => {
  const idB = await change('user-b', 'globex', 'Globex private');
  const usersA = (await call('GET', '/v1/admin/users', undefined, ownerA)).data.users.map((u) => u.id);
  assert.ok(usersA.includes('user-a')); assert.ok(!usersA.includes('user-b'));
  const changesA = (await call('GET', '/v1/admin/changes', undefined, ownerA)).data.changes.map((c) => c.title);
  assert.ok(!changesA.includes('Globex private'));
  assert.equal((await call('GET', `/v1/admin/changes/${idB}`, undefined, ownerA)).status, 404);
  assert.equal((await call('DELETE', `/v1/admin/changes/${idB}`, undefined, ownerA)).status, 404);
  assert.equal((await call('GET', `/v1/admin/changes/${idB}`, undefined, ownerB)).status, 200);
  assert.equal((await call('PATCH', `/v1/changes/${idB}`, { enabled: false }, ownerA)).status, 404, 'nor through the person API');
});

await t('owners never reach another project or the AI settings of a multi-tenant app; the admin token does', async () => {
  assert.equal((await call('GET', '/v1/admin/overview?project=other', undefined, ownerA)).status, 403);
  assert.equal((await call('PUT', '/v1/admin/ai', { provider: 'openai', model: 'x' }, ownerA)).status, 403);
  const adm = await fetch(`${base}/v1/admin/ai?project=saas`, { method: 'PUT', headers: { Authorization: `Bearer ${app.adminToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'mock' }) });
  assert.notEqual(adm.status, 403);
  const id = await change('user-b', 'globex', 'For globex');
  const g = await fetch(`${base}/v1/admin/changes/${id}/global?project=saas`, { method: 'POST', headers: { Authorization: `Bearer ${app.adminToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ tenant: 'globex' }) });
  assert.equal(g.status, 200);
  assert.ok((await call('GET', '/v1/changes', undefined, userB)).data.changes.some((c) => c.title === 'For globex'));
  assert.ok(!(await call('GET', '/v1/changes', undefined, userA)).data.changes.some((c) => c.title === 'For globex'));
});

await t('owner and admin actions are written to the audit log', async () => {
  const r = await call('GET', '/v1/admin/audit', undefined, ownerA);
  assert.equal(r.status, 200);
  assert.ok(r.data.entries.some((e) => e.action === 'change.global' && e.by === 'owner-a'));
  assert.ok(r.data.entries.every((e) => e.tenant === 'acme'), 'a tenant owner sees only their tenant');
});

await app.close();
idp.close();
console.log(`identity: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
