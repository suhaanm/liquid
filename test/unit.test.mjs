import assert from 'node:assert/strict';
import { matchRoute, templatePath } from '../src/shared/routes.js';
import { validateChange, lintClientCode } from '../src/server/validate.js';
import { signJwt, verifyJwt, signRequest, verifyRequestSignature } from '../src/server/auth.js';
import { injectScript, adjustCsp } from '../src/server/proxy.js';
import { pageDom } from '../src/server/agent/pagedom.js';
import { merge, resolveConfig } from '../src/server/config.js';
import { originMatches } from '../src/server/http.js';
import { userMessage, formatReport } from '../src/server/agent/prompt.js';
let n = 0; const t = (name, fn) => { try { fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.message); process.exitCode = 1; } };

t('origin patterns', () => {
  for (const [o, p] of [['http://localhost:4000', 'http://localhost:*'], ['http://127.0.0.1:5173', 'http://127.0.0.1:*'], ['http://[::1]:3000', 'http://[::1]:*'], ['https://app.example.com', 'https://*.example.com'], ['https://a.b.example.com', 'https://*.example.com'], ['https://app.example.com', 'https://app.example.com'], ['https://x.dev', '*']]) assert.ok(originMatches(o, p), `${o} ~ ${p}`);
  for (const [o, p] of [['https://example.com.evil.net', 'https://*.example.com'], ['https://evilexample.com', 'https://*.example.com'], ['http://app.example.com', 'https://*.example.com'], ['https://example.com', 'https://*.example.com'], ['http://localhost:4000.evil.net', 'http://localhost:*'], ['http://localhost.evil.net:80', 'http://localhost:*'], ['https://app.example.co', 'https://app.example.com']]) assert.ok(!originMatches(o, p), `${o} !~ ${p}`);
});
t('environment variables configure a server without a config file', () => {
  const cfg = resolveConfig({}, { cwd: '/srv/app', env: { LIQUID_PROJECT: 'shop', LIQUID_ORIGINS: 'https://shop.example.com, https://admin.example.com', LIQUID_IDENTITY: 'signed', LIQUID_SECRET: 's3cret', LIQUID_OWNERS: 'u1,u2', LIQUID_HOST: '0.0.0.0', LIQUID_PORT: '8080' } });
  assert.equal(cfg.project, 'shop'); assert.deepEqual(cfg.origins, ['https://shop.example.com', 'https://admin.example.com']);
  assert.equal(cfg.identity.mode, 'signed'); assert.equal(cfg.identity.secret, 's3cret'); assert.deepEqual(cfg.identity.owners, ['u1', 'u2']);
  assert.equal(cfg.host, '0.0.0.0'); assert.equal(cfg.port, 8080);
  assert.throws(() => resolveConfig({}, { cwd: '/srv/app', env: { LIQUID_IDENTITY: 'signed' } }), /nothing can verify tokens/);
  assert.equal(resolveConfig({ project: 'from-file' }, { cwd: '/srv/app', env: {} }).project, 'from-file');
});
t('routes', () => {
  const m = (p, path, hash = '') => matchRoute([p], { pathname: path, hash });
  assert.ok(m('**', '/a/b')); assert.ok(m('/orders', '/orders/')); assert.ok(!m('/orders', '/orders/1'));
  assert.ok(m('/orders/*', '/orders/ORD-1')); assert.ok(m('/orders/:id', '/orders/7')); assert.ok(m('/a/**', '/a/b/c'));
  assert.ok(m('#/inbox', '/', '#/inbox')); assert.ok(matchRoute([], { pathname: '/x' })); assert.ok(!m('/a.b', '/aXb'));
  assert.equal(templatePath('/api/orders/ORD-1001'), '/api/orders/:id'); assert.equal(templatePath('/api/v1/users'), '/api/v1/users');
});
t('validator accepts a good change and normalises it', () => {
  const { change, errors } = validateChange({ title: ' Big ', summary: 's', routes: '/orders', css: 'a{b:c}', anchors: ['table'], checks: [{ type: 'count', selector: 'tr', min: '1' }] });
  assert.deepEqual(errors, []); assert.equal(change.title, 'Big'); assert.deepEqual(change.routes, ['/orders']); assert.equal(change.anchors[0].selector, 'table'); assert.equal(change.checks[0].min, 1);
});
t('validator rejects bad routes, braces, selectors, checks and missing server fns', () => {
  const { errors } = validateChange({ title: 'x', routes: ['orders'], css: 'a{', anchors: [{ selector: 'div[' }], checks: [{ type: 'nope' }, { type: 'exists' }], js: 'await ctx.server.call("missing")' });
  for (const want of [/route "orders"/, /unbalanced/, /invalid selector/, /unknown/, /needs a selector/, /does not define it/]) assert.ok(errors.some((e) => want.test(e)), `${want} in ${errors.join(' | ')}`);
});
t('lint allows normal DOM work and local shadowing', () => {
  const r = lintClientCode('const top = 1; const fetch = (x) => x; fetch(1); ctx.watch("a", (el) => el.textContent); const o = { self: 1 }; o.self; document.querySelector("a"); window.scrollTo(0, top);');
  assert.deepEqual(r.errors, []);
});
t('lint blocks exfiltration and escapes', () => {
  const r = lintClientCode('window.fetch("x"); navigator.sendBeacon("x"); globalThis.x; document.write("x"); window.location = "x"; window["a"+"b"]');
  for (const re of [/fetch/, /sendBeacon/, /globalThis/, /document\.write/, /assigning location/]) assert.ok(r.errors.some((e) => re.test(e)), `${re} in ${r.errors.join('\n')}`);
});
t('jwt sign/verify, expiry, tamper', () => {
  const tok = signJwt({ sub: 'u1' }, 'k', { expiresIn: 60 });
  assert.equal(verifyJwt(tok, 'k').sub, 'u1');
  assert.throws(() => verifyJwt(tok, 'other'), /signature/);
  assert.throws(() => verifyJwt(signJwt({ sub: 'u', exp: 1 }, 'k', { expiresIn: 0 }), 'k'), /expired/);
  const parts = tok.split('.'); parts[1] = Buffer.from(JSON.stringify({ sub: 'admin' })).toString('base64url');
  assert.throws(() => verifyJwt(parts.join('.'), 'k'), /signature/);
  assert.throws(() => verifyJwt(`${Buffer.from('{"alg":"none"}').toString('base64url')}.${parts[1]}.`, 'k'), /algorithm/);
});
t('request signatures', () => {
  const h = signRequest('k', { userId: 'u', body: '{}' });
  assert.deepEqual(verifyRequestSignature('k', h, '{}'), { userId: 'u' });
  assert.equal(verifyRequestSignature('k', h, '{"x":1}'), null);
  assert.equal(verifyRequestSignature('k', { ...h, 'X-Liquid-Timestamp': String(Date.now() - 3600e3) }, '{}'), null);
});
t('proxy injection', () => {
  assert.match(injectScript('<html><head><title>x</title></head></html>', '<script s>'), /<head>\n<script s>/);
  assert.match(injectScript('<body>x</body>', '<script s>'), /<body>\n<script s>/);
  assert.equal(injectScript('<head><script src="http://l/liquid.js"></script></head>', '<script s>').includes('<script s>'), false);
});
t('proxy CSP adjust keeps nonce and adds origin', () => {
  const { header, nonce } = adjustCsp("default-src 'self'; script-src 'nonce-abc' 'strict-dynamic'; connect-src 'self'", 'http://localhost:4400');
  assert.equal(nonce, 'abc'); assert.match(header, /script-src 'nonce-abc' 'strict-dynamic' http:\/\/localhost:4400/); assert.match(header, /connect-src 'self' http:\/\/localhost:4400/); assert.match(header, /style-src 'self' http:\/\/localhost:4400 'unsafe-inline'/);
});
t('page dom: inspect, find, shadow translation', () => {
  const d = pageDom('<body><main><table class="orders"><tbody><tr><td>ORD-1</td><td>$5</td></tr></tbody></table><ops-app><l-shadow-root><button aria-label="Ship">Ship</button></l-shadow-root></ops-app></main></body>');
  assert.equal(d.count('table.orders tbody tr'), 1); assert.equal(d.count('ops-app >>> button'), 1); assert.equal(d.count('>>> button'), 1);
  assert.match(d.find('Ship').matches[0].path, />>>/); assert.equal(d.inspect('nope').count, 0);
});
t('config merge and project overrides', () => {
  assert.deepEqual(merge({ a: { b: 1, c: 2 } }, { a: { c: 3 } }), { a: { b: 1, c: 3 } });
  const cfg = resolveConfig({ project: 'p', projects: { q: { source: { root: './q' } } } }, { cwd: '/tmp/x', env: {} });
  assert.equal(cfg.projects.q.source.root, '/tmp/x/q');
  assert.throws(() => resolveConfig({ identity: { mode: 'signed' } }, { cwd: '/tmp', env: {} }), /secret/);
});
t('prompt building: truncation and report formatting', () => {
  const msg = userMessage({ prompt: 'hi', context: { url: 'http://a/b', snapshot: 'x'.repeat(50000) }, snapshotLimit: 1000 });
  assert.match(msg, /snapshot cut at 1000/); assert.match(msg, /<request/);
  assert.match(formatReport({ ok: false, checks: [{ status: 'fail', type: 'exists', selector: '.x', detail: '0 found' }], anchors: [{ found: false, selector: 'table' }], errors: [] }), /anchor not found: table[\s\S]*check FAIL/);
});
console.log(`unit: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
