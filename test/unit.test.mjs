import assert from 'node:assert/strict';
import { matchRoute, templatePath } from '../src/shared/routes.js';
import { validateChange, lintClientCode } from '../src/server/validate.js';
import { signJwt, verifyJwt, signRequest, verifyRequestSignature } from '../src/server/auth.js';
import { injectScript, adjustCsp } from '../src/server/proxy.js';
import { pageDom } from '../src/server/agent/pagedom.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { merge, resolveConfig, loadEnvFiles, shutdownPlan, detectPlatform, knownOptionPaths, unknownOptions, suggest, adminTokenList, projectConfig } from '../src/server/config.js';
import { unpricedModels, unpricedWarning } from '../src/server/agent/providers.js';
import { createLogger, traceFields, traceparentFor } from '../src/server/log.js';
import { originMatches } from '../src/server/http.js';
import { userMessage, formatReport } from '../src/server/agent/prompt.js';
import { identityProblems } from '../src/server/identity.js';
import { cors, isAdminPath } from '../src/server/http.js';
import { configSchema, configTypes, schemaText, typesText, SCHEMA_FILE, TYPES_FILE } from '../src/server/config-schema.js';
import { adminOriginsOf } from '../src/server/config.js';
import { ALERT_EVENTS, ALL_ALERT_EVENTS } from '../src/server/alerts.js';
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
t('the port a platform assigns is used, on every interface (IPv6 too) only on a known platform or with signed identity; LIQUID_PORT still wins; Kubernetes service links are ignored', () => {
  const at = (env, raw = {}) => { const c = resolveConfig(raw, { cwd: '/srv/app', env }); return [c.port, c.host]; };
  assert.deepEqual(at({}), [4400, '127.0.0.1'], 'a laptop: this machine only');
  for (const p of [{ K_SERVICE: 'liquid', K_REVISION: 'liquid-1' }, { DYNO: 'web.1' }, { FLY_APP_NAME: 'liquid' }, { RENDER: 'true' }, { RAILWAY_ENVIRONMENT: 'production' }, { KUBERNETES_SERVICE_HOST: '10.0.0.1' }]) assert.deepEqual(at({ PORT: '8080', ...p }), [8080, '::'], JSON.stringify(p));
  assert.deepEqual(at({ WEBSITES_PORT: '8000', WEBSITE_SITE_NAME: 'liquid' }), [8000, '::'], 'Azure App Service');
  assert.deepEqual(at({ PORT: '8080', LIQUID_IDENTITY: 'signed', LIQUID_SECRET: 's3cret' }), [8080, '::'], 'anywhere, with signed identity');
  // a PORT left in a shell (direnv, foreman, a dev container) with open identity: the port, but this machine only
  assert.deepEqual(at({ PORT: '3000' }), [3000, '127.0.0.1'], 'no platform recognised, identity open');
  assert.deepEqual(at({ LIQUID_PORT: '4400', PORT: '3000' }), [4400, '127.0.0.1'], 'LIQUID_PORT chose the port: PORT changes nothing');
  assert.deepEqual(at({ LIQUID_PORT: '9000', PORT: '8080', DYNO: 'web.1' }), [9000, '127.0.0.1'], 'not even on a platform');
  assert.deepEqual(at({ PORT: '8080', DYNO: 'web.1', LIQUID_HOST: '0.0.0.0' }), [8080, '0.0.0.0'], 'a host set explicitly is kept');
  assert.deepEqual(at({ PORT: '8080', DYNO: 'web.1' }, { host: '10.0.0.5' }), [8080, '10.0.0.5'], 'so is one in the config file');
  assert.deepEqual(at({ LIQUID_HOST: '::', PORT: '3000' }), [3000, '::'], 'the Docker image says LIQUID_HOST=:: itself');
  assert.deepEqual(at({ LIQUID_PORT: 'tcp://10.96.0.12:80' }), [4400, '127.0.0.1'], 'a Service named "liquid" injects LIQUID_PORT=tcp://…');
  assert.deepEqual(at({ LIQUID_PORT: 'tcp://10.96.0.12:80', PORT: '8080', KUBERNETES_SERVICE_HOST: '10.0.0.1' }), [8080, '::']);
  assert.throws(() => at({ PORT: 'http' }), /PORT must be a number/);
  // an app's .env saying PORT=3000 (for the app) never opens Liquid to the network
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-unit-env-'));
  fs.writeFileSync(path.join(dir, '.env'), 'PORT=3000\nDATABASE_URL=postgres://x@h/db\n');
  const env = { DYNO: 'web.1' }; loadEnvFiles(dir, env);
  assert.deepEqual(at(env), [3000, '127.0.0.1'], 'even on a platform');
});
t('shutdown fits the platform\'s grace period; explicit settings are kept; unknown platforms keep the old defaults', () => {
  const plan = (env, shared = true) => { const p = shutdownPlan({ env, shared }); return [p.platform, p.graceMs, p.delayMs, p.runDrainMs, p.timeoutMs]; };
  assert.deepEqual(plan({}), [null, null, 0, 20000, 10000]);
  assert.deepEqual(plan({}, false), [null, null, 0, 0, 10000]);
  assert.deepEqual(plan({ K_SERVICE: 'liquid', K_REVISION: 'liquid-0001' }), ['Cloud Run', 10000, 0, 7000, 1000]);
  assert.deepEqual(plan({ FLY_APP_NAME: 'liquid' }, false), ['Fly.io', 5000, 0, 0, 4000]);
  assert.deepEqual(plan({ DYNO: 'web.1' }), ['Heroku', 30000, 0, 20000, 8000]);
  assert.deepEqual(plan({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }), ['Kubernetes', null, 0, 20000, 10000], 'the operator sets the grace period there');
  assert.deepEqual(plan({ LIQUID_SHUTDOWN_GRACE_MS: '30000', LIQUID_SHUTDOWN_DELAY_MS: '3000' }), [null, 30000, 3000, 20000, 5000], 'the docker compose example');
  assert.deepEqual(plan({ K_SERVICE: 'x', K_REVISION: 'y', LIQUID_RUN_DRAIN_MS: '9000' }), ['Cloud Run', 10000, 0, 9000, 1000]);
  for (const env of [{ K_SERVICE: 'x', K_REVISION: 'y' }, { FLY_APP_NAME: 'x' }, { DYNO: 'x' }, { LIQUID_SHUTDOWN_GRACE_MS: '20000', LIQUID_SHUTDOWN_DELAY_MS: '3000' }]) {
    const p = shutdownPlan({ env, shared: true });
    assert.ok(p.delayMs + p.runDrainMs + p.timeoutMs < p.graceMs, JSON.stringify(p)); assert.equal(p.overBudget, false);
  }
  assert.equal(shutdownPlan({ env: { FLY_APP_NAME: 'x', LIQUID_RUN_DRAIN_MS: '20000' } }).overBudget, true);
  assert.equal(detectPlatform({ ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/x' }).name, 'Amazon ECS');
  assert.equal(detectPlatform({ RAILWAY_ENVIRONMENT: 'production', RAILWAY_DEPLOYMENT_DRAINING_SECONDS: '15' }).graceMs, 15000);
});
t('JSON logs carry a severity (Google Cloud Logging) and the request\'s trace', () => {
  const lines = []; const out = { write: (s) => lines.push(JSON.parse(s)) };
  const log = createLogger({ format: 'json', out, err: out });
  log.warn('[liquid] careful'); log.error(new Error('boom')); log.event('info', 'request', { status: 200, ...traceFields({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }, {}) });
  assert.deepEqual(lines.map((l) => [l.level, l.severity, l.msg]), [['warn', 'WARNING', 'careful'], ['error', 'ERROR', 'boom'], ['info', 'INFO', 'request']]);
  assert.ok(lines[1].stack.includes('boom'));
  assert.equal(lines[2].traceId, '4bf92f3577b34da6a3ce929d0e0e4736'); assert.equal(lines[2].spanId, '00f067aa0ba902b7');
  const gcp = traceFields({ 'x-cloud-trace-context': '105445aa7843bc8bf206b12000100000/1;o=1' }, { GOOGLE_CLOUD_PROJECT: 'acme' });
  assert.deepEqual(gcp, { traceId: '105445aa7843bc8bf206b12000100000', spanId: '0000000000000001', 'logging.googleapis.com/trace': 'projects/acme/traces/105445aa7843bc8bf206b12000100000', 'logging.googleapis.com/spanId': '0000000000000001', 'logging.googleapis.com/trace_sampled': true });
  for (const bad of ['', 'nope', '00-00000000000000000000000000000000-00f067aa0ba902b7-01', 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7']) assert.deepEqual(traceFields({ traceparent: bad }, {}), {}, bad);
  assert.match(traceparentFor({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }), /^00-4bf92f3577b34da6a3ce929d0e0e4736-(?!00f067aa0ba902b7)[0-9a-f]{16}-01$/);
  assert.equal(traceparentFor({}), null);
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
  // (the marker's wording changed with the surrogate-safe cut; either says the snapshot was shortened)
  assert.match(msg, /snapshot cut at 1000|characters of the snapshot left out/); assert.match(msg, /<request/);
  assert.match(formatReport({ ok: false, checks: [{ status: 'fail', type: 'exists', selector: '.x', detail: '0 found' }], anchors: [{ found: false, selector: 'table' }], errors: [] }), /anchor not found: table[\s\S]*check FAIL/);
});
t('origin port wildcards also match an origin without a port (Capacitor and Cordova Android webviews)', () => {
  for (const [o, p] of [['http://localhost', 'http://localhost:*'], ['https://localhost', 'https://localhost:*'], ['http://[::1]', 'http://[::1]:*'], ['http://localhost:8100', 'http://localhost:*'], ['https://tauri.localhost', 'https://*.localhost']]) assert.ok(originMatches(o, p), `${o} ~ ${p}`);
  for (const [o, p] of [['http://localhostx', 'http://localhost:*'], ['http://localhost.evil.net', 'http://localhost:*'], ['https://localhost', 'http://localhost:*']]) assert.ok(!originMatches(o, p), `${o} !~ ${p}`);
});
t('unknown options are found at any depth, with the likely name; every default is a known option', () => {
  const found = unknownOptions({ orgins: [], ai: { budgetPerUserPerDay: 1, headers: { 'X-Anything': 'ok' } }, context: { rule: [] }, connectors: { anyName: {} }, projects: { shop: { identty: {}, ai: { model: 'x' } } }, functions: { secrets: { MY_KEY: 'env:K' }, limits: { memoryMb: 8 } } });
  assert.deepEqual(found, [
    { path: 'orgins', suggestion: 'origins' }, { path: 'ai.budgetPerUserPerDay', suggestion: 'ai.budgetPerUserPerDayUsd' }, { path: 'context.rule', suggestion: 'context.rules' },
    { path: 'projects.shop.identty', suggestion: 'projects.shop.identity' }, { path: 'functions.limits.memoryMb', suggestion: 'functions.limits.memoryMB' },
  ]);
  assert.deepEqual(unknownOptions(JSON.parse(JSON.stringify({ ...resolveConfig({}, { cwd: '/tmp', env: {} }), cwd: undefined }))), []);
  const paths = knownOptionPaths();
  for (const p of ['origins', 'ai.budgetPerDayUsd', 'ai.streamIdleMs', 'admin.rules', 'metrics.from', 'policy.everyone.approvers', 'policy.everyone.approveRollouts', 'adminTokens', 'identity.trustedHeaders.*', 'connectors.*', 'projects.*']) assert.ok(paths.includes(p), p);
  assert.equal(suggest('hoooks', ['hooks', 'host']), 'hooks'); assert.equal(suggest('zzz', ['hooks']), null);
  const cfg = resolveConfig({ orgins: ['x'] }, { cwd: '/tmp', env: {} });
  assert.deepEqual(cfg.unknownOptions, [{ path: 'orgins', suggestion: 'origins' }]);
  assert.ok(!Object.keys(cfg).includes('unknownOptions'), 'not part of the config itself');
});
t('an unknown AI provider stops the start, with the likely name', () => {
  assert.throws(() => resolveConfig({ ai: { provider: 'opeanai' } }, { cwd: '/tmp', env: {} }), /ai\.provider: unknown AI provider "opeanai" \(did you mean "openai"\?\)/);
  assert.throws(() => resolveConfig({ ai: { provider: 'anthropic', fallback: { provider: 'bedrok' } } }, { cwd: '/tmp', env: {} }), /ai\.fallback\.provider: unknown AI provider "bedrok" \(did you mean "bedrock"\?\)/);
  assert.throws(() => resolveConfig({ projects: { a: { ai: { provider: 'gemeni' } } } }, { cwd: '/tmp', env: {} }), /projects\.a\.ai\.provider.*"gemini"/);
  assert.throws(() => resolveConfig({}, { cwd: '/tmp', env: { LIQUID_PROVIDER: 'claud' } }), /unknown AI provider "claud"/);
  for (const ok of ['auto', 'mock', 'openai', 'agent-sdk', 'ollama']) resolveConfig({ ai: { provider: ok } }, { cwd: '/tmp', env: {} });
});
t('admin tokens: names, roles, projects and addresses are checked; env and config tokens are listed with their names', () => {
  resolveConfig({ adminTokens: ['legacy-token', { name: 'ci', token: 'env:CI_TOKEN', role: 'deployer', projects: ['shop'], from: ['10.0.0.0/8', '2001:db8::/32', '203.0.113.7'] }, { name: 'soc', token: 'x', role: 'auditor' }] }, { cwd: '/tmp', env: {} });
  for (const [bad, re] of [[[{ token: 'x', role: 'root' }], /role must be/], [[{ name: 'a b', token: 'x' }], /name must be/], [[{ name: 'ci' }], /token is missing/], [[{ name: 'ci', token: 'x', from: ['10.0.0.0/33'] }], /not an IP address or CIDR/], [[{ name: 'ci', token: 'x', projects: 'shop' }], /projects must be a list/], [[{ name: 'ci', token: 'x' }, { name: 'ci', token: 'y' }], /two admin tokens are named "ci"/], [[{ name: 'ci', token: 'x', scope: 'all' }], /unknown key scope/], ['token', /adminTokens must be a list/]]) assert.throws(() => resolveConfig({ adminTokens: bad }, { cwd: '/tmp', env: {} }), re);
  const list = adminTokenList({ adminToken: 'env:ADMIN_T', adminTokens: ['aaa', { name: 'ci', token: 'bbb', role: 'deployer', projects: ['shop'] }] }, { LIQUID_ADMIN_TOKEN: 'zzz', LIQUID_ADMIN_TOKENS: 'ops:ccc,ddd', ADMIN_T: 'from-env' });
  assert.deepEqual(list.map((x) => [x.name, x.token, x.role]), [['admin', 'zzz', 'admin'], ['ops', 'ccc', 'admin'], ['token-2', 'ddd', 'admin'], ['admin-2', 'from-env', 'admin'], ['token-1', 'aaa', 'admin'], ['ci', 'bbb', 'deployer']]);
  assert.deepEqual(list.find((x) => x.name === 'ci').projects, ['shop']);
  assert.deepEqual(adminTokenList({}, {}), []);
});
t('admin.from, admin.rules, metrics.from, approvers, budgets and streamIdleMs are checked; env equivalents work', () => {
  resolveConfig({ admin: { from: ['10.0.0.0/8'], rules: [{ claim: 'groups', includes: 'liquid-admins', role: 'admin', projects: ['shop'] }] }, metrics: { from: ['127.0.0.1'] } }, { cwd: '/tmp', env: {} });
  for (const [cfg, re] of [[{ admin: { from: 'x' } }, /admin\.from must be a list/], [{ admin: { rules: [{ includes: 'x' }] } }, /needs a "claim"/], [{ admin: { rules: [{ claim: 'g', role: 'boss' }] } }, /role must be/], [{ admin: { allow: [] } }, /unknown key allow/], [{ metrics: { from: ['nope'] } }, /metrics\.from: "nope" is not an IP/], [{ policy: { everyone: { approvers: 'anyone' } } }, /approvers/], [{ ai: { budgetPerDayUsd: -1 } }, /ai\.budgetPerDayUsd must be a number of dollars/], [{ ai: { budgetPerTenantPerDayUsd: 'lots' } }, /budgetPerTenantPerDayUsd/], [{ ai: { streamIdleMs: 50 } }, /streamIdleMs must be at least 1000/], [{ allowAnyProject: 'yes' }, /allowAnyProject must be true or false/]]) assert.throws(() => resolveConfig(cfg, { cwd: '/tmp', env: {} }), re, JSON.stringify(cfg));
  const env = resolveConfig({ database: 'postgres://x@h/db' }, { cwd: '/tmp', env: { LIQUID_BUDGET_PER_DAY: '50', LIQUID_BUDGET_PER_TENANT: '20', LIQUID_BUDGET_PER_OWNER: '30', LIQUID_AI_STREAM_IDLE_MS: '90000', LIQUID_ADMIN_FROM: '10.0.0.0/8, 192.168.1.4', LIQUID_METRICS_FROM: '10.1.0.0/16', LIQUID_PAUSED: 'shop,blog', LIQUID_SESSION_SECRETS: 'new,old', LIQUID_DB_MIGRATE: 'off' } });
  assert.deepEqual([env.ai.budgetPerDayUsd, env.ai.budgetPerTenantPerDayUsd, env.ai.budgetPerOwnerPerDayUsd, env.ai.streamIdleMs], [50, 20, 30, 90000]);
  assert.deepEqual(env.admin.from, ['10.0.0.0/8', '192.168.1.4']); assert.deepEqual(env.metrics.from, ['10.1.0.0/16']);
  assert.deepEqual(env.paused, { projects: ['shop', 'blog'], scope: 'all', source: 'LIQUID_PAUSED' });
  assert.equal(env.sessionSecrets, 2); assert.equal(env.database.migrate, false);
  assert.throws(() => resolveConfig({}, { cwd: '/tmp', env: { LIQUID_ADMIN_FROM: 'office' } }), /admin\.from: "office"/);
});
t('allowAnyProject: false once projects are configured with signed identity, true otherwise; an explicit value wins', () => {
  const signed = { identity: { mode: 'signed', secret: 'shh' } };
  assert.equal(resolveConfig({ ...signed, projects: { shop: {} } }, { cwd: '/tmp', env: {} }).allowAnyProject, false);
  assert.equal(resolveConfig({ ...signed }, { cwd: '/tmp', env: {} }).allowAnyProject, true);
  assert.equal(resolveConfig({ projects: { shop: {} } }, { cwd: '/tmp', env: {} }).allowAnyProject, true, 'open identity: as before');
  assert.equal(resolveConfig({ ...signed, projects: { shop: {} }, allowAnyProject: true }, { cwd: '/tmp', env: {} }).allowAnyProject, true);
  assert.equal(resolveConfig({ ...signed, projects: { shop: {} } }, { cwd: '/tmp', env: { LIQUID_ALLOW_ANY_PROJECT: '1' } }).allowAnyProject, true);
  const cfg = resolveConfig({ ...signed, projects: { shop: {} } }, { cwd: '/tmp', env: {} });
  assert.equal(projectConfig(cfg, 'shp'), null, 'a typo\'d project is refused');
  const lines = []; const open = resolveConfig({ project: 'main' }, { cwd: '/tmp', env: {} });
  projectConfig(open, 'typo-project', { log: { info: (m) => lines.push(m) } }); projectConfig(open, 'typo-project', { log: { info: (m) => lines.push(m) } });
  assert.equal(lines.length, 1); assert.match(lines[0], /project "typo-project" is not in the configuration/);
});
t('unpriced models: budgets can\'t work for a model without prices; Claude models are priced', () => {
  assert.deepEqual(unpricedModels({ ai: { provider: 'anthropic', model: 'claude-sonnet-5-5' } }), []);
  assert.deepEqual(unpricedModels({ ai: { provider: 'openai', model: 'gpt-x', apiKey: 'k' }, projects: { a: { ai: { model: 'gpt-y', prices: { input: 1, output: 2 } } }, b: { ai: { provider: 'groq', model: 'llama-z' } } } }), ['gpt-x', 'llama-z']);
  assert.deepEqual(unpricedModels({ ai: { provider: 'anthropic', model: 'claude-opus-5-5', fallback: { provider: 'openrouter', model: 'some/model' } } }), ['some/model']);
  assert.match(unpricedWarning(['gpt-x']), /AI budgets are not enforced: Liquid has no prices for model "gpt-x"\. Enter them in Settings → AI provider → Advanced and limits \(ai\.prices\)\./);
  assert.equal(unpricedWarning([]), null);
});
t('prompt: the layout a change was built at and the current one, with media-query guidance', () => {
  const base = { prompt: 'x', context: { url: 'http://a/b', viewport: { width: 390, height: 800 }, layout: 'phone', pointer: 'coarse', snapshot: '<p/>' } };
  const repair = userMessage({ ...base, repair: { title: 'T', reason: 'r', intent: 'i', details: 'd' }, layout: { builtAt: 'desktop' } });
  assert.match(repair, /<layout built-at="desktop" now="phone">/); assert.match(repair, /@media \(max-width: 639px\)/); assert.match(repair, /viewport: 390×800 \(phone layout, coarse pointer\)/);
  assert.doesNotMatch(userMessage({ ...base, repair: { title: 'T', reason: 'r', intent: 'i', details: 'd' }, layout: { builtAt: 'phone' } }), /<layout/);
  assert.doesNotMatch(userMessage(base), /<layout/);
  assert.match(userMessage({ prompt: 'x', context: { url: 'http://a/', viewport: { width: 1300, height: 900 } } }), /desktop layout/);
});
t('suggestions: two swapped letters cost one edit ("metrics.form" -> "metrics.from"); unknown identity keys are said once', () => {
  assert.equal(suggest('form', ['from', 'port']), 'from');
  assert.equal(suggest('metrics.form', knownOptionPaths()), 'metrics.from');
  assert.deepEqual(unknownOptions({ metrics: { form: ['10.0.0.0/8'] } }), [{ path: 'metrics.form', suggestion: 'metrics.from' }]);
  assert.equal(suggest('hoosk', ['hooks', 'host']), 'hooks');
  // identity.audiance: one message (config.js unknownOptions, with its suggestion), not a second one from identity.js
  assert.deepEqual(unknownOptions({ identity: { audiance: 'x' } }), [{ path: 'identity.audiance', suggestion: 'identity.audience' }]);
  assert.deepEqual(identityProblems({ audiance: 'x', tenantId: 'y' }), []);
});
t('allowAnyProjectExplicit: set (not enumerable) when the config file or LIQUID_ALLOW_ANY_PROJECT chose', () => {
  const signed = { identity: { mode: 'signed', secret: 'shh' }, projects: { shop: {} } };
  const dflt = resolveConfig(signed, { cwd: '/tmp', env: {} });
  assert.equal(dflt.allowAnyProject, false); assert.equal(dflt.allowAnyProjectExplicit, false);
  assert.ok(!Object.keys(dflt).includes('allowAnyProjectExplicit'), 'not enumerable (not saved, not shown)');
  assert.equal(resolveConfig({ ...signed, allowAnyProject: false }, { cwd: '/tmp', env: {} }).allowAnyProjectExplicit, true);
  assert.equal(resolveConfig({ ...signed, allowAnyProject: true }, { cwd: '/tmp', env: {} }).allowAnyProjectExplicit, true);
  assert.equal(resolveConfig(signed, { cwd: '/tmp', env: { LIQUID_ALLOW_ANY_PROJECT: '0' } }).allowAnyProjectExplicit, true);
  assert.equal(resolveConfig({}, { cwd: '/tmp', env: {} }).allowAnyProjectExplicit, false);
});
t('daily limits: the validator says what 0 means (no limit for per-user and per-project, nothing allowed for the rest)', () => {
  const msg = (ai) => { try { resolveConfig({ ai }, { cwd: '/tmp', env: {} }); return ''; } catch (e) { return e.message; } };
  assert.match(msg({ budgetPerDayUsd: -1 }), /ai\.budgetPerDayUsd must be a number of dollars.*0 means nothing is allowed/);
  assert.match(msg({ budgetGuestsPerDayUsd: 'x' }), /0 means nothing is allowed/);
  assert.match(msg({ budgetPerUserPerDayUsd: -1 }), /0 means no limit/);
  assert.match(msg({ budgetPerProjectPerDayUsd: -1 }), /0 means no limit/);
  assert.match(msg({ maxCostPerRequestUsd: -1 }), /0 means no cap/);
  assert.equal(msg({ budgetPerDayUsd: 0, budgetPerUserPerDayUsd: 0 }), '');
});
t('admin.origins: who may call /v1/admin/* from a browser (default: the same as origins), checked, LIQUID_ADMIN_ORIGINS', () => {
  const r = (cfg, env = {}) => resolveConfig(cfg, { cwd: '/tmp', env });
  assert.equal(adminOriginsOf(r({})), null, 'not set: as before');
  assert.deepEqual(adminOriginsOf(r({ admin: { origins: ['https://admin.example.com', 'https://*.corp.example', 'http://localhost:*'] } })), ['https://admin.example.com', 'https://*.corp.example', 'http://localhost:*']);
  assert.deepEqual(adminOriginsOf(r({}, { LIQUID_ADMIN_ORIGINS: 'https://a.example.com, https://b.example.com' })), ['https://a.example.com', 'https://b.example.com']);
  assert.deepEqual(adminOriginsOf(r({}, { LIQUID_ADMIN_ORIGINS: 'none' })), [], '"none": only the dashboard (same origin)');
  for (const [cfg, re] of [[{ admin: { origins: 'https://a.example.com' } }, /admin\.origins must be a list/], [{ admin: { origins: ['https://a.example.com/'] } }, /is not an origin/], [{ admin: { origins: ['admin.example.com'] } }, /is not an origin/], [{ projects: { shop: { admin: { origins: ['https://a.example.com'] } } } }, /projects\.shop\.admin\.origins: set admin\.origins at the top level/], [{ admin: { origin: [] } }, /unknown key origin/]]) assert.throws(() => r(cfg), re, JSON.stringify(cfg));
  // CORS: admin routes answer only the admin origins when they are set; every other route keeps "origins"
  const call = (url, origin, opts) => { const h = {}; const ok = cors({ url, headers: { origin } }, { setHeader: (k, v) => { h[k] = v; } }, ['http://localhost:*'], opts); return ok ? h['Access-Control-Allow-Origin'] : false; };
  const admin = { adminOrigins: ['https://admin.example.com'] };
  assert.equal(call('/v1/admin/changes', 'http://localhost:3000', admin), false, 'the widget\'s origin can no longer call the admin API');
  assert.equal(call('/liquid/v1/admin/audit?after=x', 'https://admin.example.com', admin), 'https://admin.example.com', 'under a basePath too');
  assert.equal(call('/v1/session', 'http://localhost:3000', admin), 'http://localhost:3000', 'the widget\'s routes are unchanged');
  assert.equal(call('/v1/session', 'https://admin.example.com', admin), false);
  assert.equal(call('/v1/admin/changes', 'http://localhost:3000', {}), 'http://localhost:3000', 'not set: as before');
  assert.equal(call('/v1/admin/changes', 'http://localhost:3000', { adminOrigins: [] }), false);
  assert.equal(isAdminPath('/v1/administrators'), false); assert.equal(isAdminPath('/v1/admin'), true);
});
t('config: hooks[].id (optional, unique, a short name) and the environment alert event', () => {
  const r = (cfg) => resolveConfig(cfg, { cwd: '/tmp', env: {} });
  assert.equal(r({ hooks: [{ id: 'siem', url: 'https://h.example.com' }, { id: 'ops:v2', url: 'https://o.example.com', events: ['change.global'] }] }).hooks.length, 2);
  assert.throws(() => r({ hooks: [{ id: 'a', url: 'https://h.example.com' }, { id: 'a', url: 'https://o.example.com' }] }), /two hooks have the id "a"/);
  assert.throws(() => r({ hooks: [{ id: 'has space', url: 'https://h.example.com' }] }), /hooks\[0\]\.id must be 1-64/);
  assert.throws(() => r({ hooks: [{ id: 7, url: 'https://h.example.com' }] }), /hooks\[0\]\.id must be/);
  assert.throws(() => r({ hooks: [{ name: 'x', url: 'https://h.example.com' }] }), /unknown key name \(known: id, url, secret, events\)/);
  assert.ok(ALERT_EVENTS.includes('environment') && ALL_ALERT_EVENTS.includes('environment'));
  // policy.ask.who: "owners" accepted (and kept), an empty list refused (it used to let everyone ask)
  assert.equal(r({ policy: { ask: { who: 'owners' } }, projects: { shop: { policy: { ask: { who: 'owners' } } } } }).policy.ask.who, 'owners');
  assert.throws(() => r({ policy: { ask: { who: [] } } }), /policy\.ask\.who is an empty list, which would let nobody ask/);
  assert.throws(() => r({ projects: { shop: { policy: { ask: { who: [] } } } } }), /projects\.shop\.policy\.ask\.who is an empty list/);
  assert.throws(() => r({ policy: { ask: { who: 'admins' } } }), /must be "owners" or claim rules/);
  assert.deepEqual(r({ alerts: { webhook: 'https://a.example.com', events: ['environment'] } }).alerts.events, ['environment']);
});
await (async () => {
  const name = 'config schema and types: generated from the option list, every option typed, both files up to date, the schema accepts real configs and catches typos';
  try {
    assert.doesNotThrow(() => configSchema(), 'every OPTION_TREE leaf has a type in config-schema.js');
    assert.equal(fs.readFileSync(SCHEMA_FILE, 'utf8'), schemaText(), 'docs/liquid.config.schema.json is out of date: node src/server/config-schema.js --write');
    assert.equal(fs.readFileSync(TYPES_FILE, 'utf8'), typesText(), 'types/server.d.ts is out of date: node src/server/config-schema.js --write');
    assert.match(configTypes(), /export interface LiquidConfig \{/); assert.doesNotMatch(fs.readFileSync(TYPES_FILE, 'utf8'), /LiquidConfig = Record<string, any>/);
    // "$schema" in liquid.config.json is for editors: not an unknown option, not a setting
    const withSchema = resolveConfig({ $schema: './node_modules/useliquid/docs/liquid.config.schema.json', port: 4400 }, { cwd: '/tmp', env: {} });
    assert.deepEqual(withSchema.unknownOptions, []); assert.equal(withSchema.$schema, undefined);
    let Ajv = null; try { Ajv = (await import('ajv')).default; } catch (_) { /* not installed: the structural checks above still ran */ }
    if (Ajv) {
      const v = new Ajv({ allErrors: true, strict: true, strictTypes: false, allowUnionTypes: true }).compile(JSON.parse(schemaText()));
      const good = { $schema: 'x', port: 4400, origins: ['https://app.example.com'], identity: { mode: 'signed', secret: 'env:LIQUID_SECRET', ownerRules: [{ claim: 'roles', includes: 'admin' }], claims: { tenant: 'org_id' } }, ai: { provider: 'anthropic', budgetPerDayUsd: 0, streamIdleMs: 0, prices: { input: 3, output: 15 }, headers: { 'X-Team': 'a' } }, admin: { origins: ['https://admin.example.com'], rules: [{ claim: 'groups', includes: 'admins', role: 'auditor' }] }, hooks: [{ id: 'siem', url: 'env:HOOK_URL', events: ['change.global', 'audit.*', 'audit.change.kept'] }], policy: { ask: { who: 'owners', routes: ['/orders/**'] }, budgets: [{ when: { claim: 'plan', equals: 'pro' }, perUserPerDayUsd: 50 }] }, alerts: null, database: 'env:DATABASE_URL', connectors: { shop: 'env:DATABASE_URL', hr: { url: 'x', who: 'everyone', tables: { '*': false, t: { public: true } } } }, functions: { secrets: { KEY: { value: 'env:K', hosts: ['api.example.com'] }, OTHER: 'env:O' } }, projects: { shop: { origins: ['https://shop.example.com'], ai: { maxConcurrent: 2 }, admin: { from: ['10.0.0.0/8'] } } } };
      assert.ok(v(good), JSON.stringify(v.errors));
      for (const f of ['demos/liquid.config.json', 'demos/real-world/medusa/liquid.config.json', 'demos/real-world/bakerydemo/liquid.config.json']) { const file = path.join(path.dirname(SCHEMA_FILE), '..', f); if (fs.existsSync(file)) assert.ok(v(JSON.parse(fs.readFileSync(file, 'utf8'))), `${f}: ${JSON.stringify(v.errors)}`); }
      for (const bad of [{ orgins: [] }, { port: 'x' }, { ai: { provider: 'anthropik' } }, { ai: { budgetPerDayUsd: -1 } }, { identity: { mode: 'sso' } }, { policy: { ask: { who: [] } } }, { projects: { a: { admin: { origins: [] } } } }, { hooks: [{ id: 'a b', url: 'https://x' }] }, { alerts: { events: ['nope'] } }]) assert.equal(v(bad), false, JSON.stringify(bad));
      // what the schema accepts, Liquid accepts (the defaults are valid configuration)
      assert.doesNotThrow(() => resolveConfig({ ...good, $schema: undefined, database: undefined, connectors: undefined, identity: { ...good.identity, secret: 'shh' } }, { cwd: '/tmp', env: {} }));
    } else process.stdout.write('  (ajv not installed: schema validation part skipped)\n');
    n++; process.stdout.write(`… ${name}\n`);
  } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; }
})();
await (async () => {
  const name = 'config schema and config.js agree, both ways: a list of good and bad configurations (review S18/D11)';
  try {
    let Ajv = null; try { Ajv = (await import('ajv')).default; } catch (_) { /* not installed */ }
    if (!Ajv) { process.stdout.write('  (ajv not installed: skipped)\n'); n++; return; }
    const v = new Ajv({ allErrors: true, strict: true, strictTypes: false, allowUnionTypes: true }).compile(JSON.parse(schemaText()));
    const env = { DATABASE_URL: 'postgres://u:p@localhost/db', LIQUID_SECRET: 'x'.repeat(40) };
    const server = (raw) => { try { const c = resolveConfig(JSON.parse(JSON.stringify(raw)), { cwd: '/tmp', env, warnUnknown: false }); return !c.unknownOptions.length; } catch (_) { return false; } };
    const GOOD = [
      { $schema: 'x', project: 'a' }, { project: null }, { database: 'postgres://u:p@h/db' }, { database: { url: 'env:DATABASE_URL', ssl: 'verify-full' } }, { database: { url: 'postgres://u:p@h/db', ssl: 'PREFER' } }, { database: { url: 'postgres://u:p@h/db', ssl: true } }, { database: null },
      { ai: { prices: { input: '3', output: '15' } } }, { ai: { prices: null } }, { ai: { prices: { input: null, output: null } } }, { ai: { prices: { input: '', output: '' } } }, { ai: { prices: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } },
      { ai: { budgetPerUserPerDayUsd: '5' } }, { ai: { streamIdleMs: '0' } }, { ai: { streamIdleMs: 0 } }, { ai: { maxTurns: '40' } }, { ai: { maxConcurrent: 0 } }, { ai: { effort: 'xhigh' } }, { ai: { fallback: { provider: 'mock', model: 'x' } } },
      { origins: 'https://a.com, https://b.com' }, { trustProxyFrom: '10.0.0.0/8,loopback' }, { functions: { allowHosts: 'api.example.com' } }, { runtime: { allowHosts: ['cdn.example.com'] } }, { privacy: { redact: 'emails,phones' } },
      { identity: { sessionHours: 0 } }, { identity: { mode: 'signed', jwksUrl: ['https://a/jwks', 'https://b/jwks'] } }, { identity: { claims: { tenant: 'org.id' } } },
      { hooks: [{ id: 'siem:main', url: 'https://h.example.com', events: ['change.global', 'audit.*', 'audit.change.delete'] }] }, { hooks: [{ url: 'env:HOOK_URL' }] },
      { policy: { ask: { who: 'owners' } } }, { policy: { ask: { who: [{ claim: 'team', equals: 'support' }], routes: ['/orders/**'] } } }, { policy: { budgets: [{ perUserPerDayUsd: '5' }] } }, { policy: { everyone: { approvals: '2' } } }, { policy: null }, { alerts: null },
      { admin: { origins: ['https://admin.example.com', 'https://*.example.com', 'http://localhost:*', '*'] } }, { admin: { origins: [] } }, { admin: { from: ['10.0.0.0/8', '203.0.113.7', '2001:db8::/32'] } }, { metrics: { from: ['::1'] } },
      { publicUrl: 'https://app.example.com/liquid' }, { basePath: '/liquid' }, { retention: { auditDays: null, runsDays: '30' } }, { context: { files: 'docs/guide.md' } }, { capabilities: [{ name: 'orders', url: 'https://a/o', method: 'get', agent: true }] },
      { connectors: null }, { connectors: { main: 'env:DATA_URL', hr: { url: 'x', tables: { '*': false, t: { public: true } } } } }, { projects: { shop: { $schema: 'x', origins: ['https://shop.example.com'] } } }, { projects: { shop: null } }, { port: '4500' },
    ];
    const BAD = [
      { orgins: [] }, { database: { url: 'postgres://u:p@h/db', ssl: { rejectUnauthorized: false } } }, { database: { url: 'postgres://u:p@h/db', ssl: 'sometimes' } }, { ai: { prices: { input: -1, output: 2 } } }, { ai: { prices: { input: 'lots', output: 2 } } }, { ai: { prices: 'x' } },
      { ai: { budgetPerDayUsd: -1 } }, { ai: { streamIdleMs: 50 } }, { ai: { maxTurns: 0 } }, { ai: { effort: 'hgih' } }, { ai: { provider: 'anthropc' } }, { identity: { mode: 'sso' } }, { identity: { claims: { groups: ['groups', 'roles'] } } },
      { hooks: [{ id: 'has space', url: 'https://h.example.com' }] }, { hooks: [{ url: 'ftp://x' }] }, { hooks: [{ url: 'https://h.example.com', events: ['audit.'] }] }, { hooks: [{ url: 'https://h.example.com', events: ['change.globl'] }] },
      { policy: { ask: { who: [] } } }, { policy: { ask: { who: 'everyone' } } }, { policy: { everyone: { approvals: 11 } } },
      { admin: { origins: ['https://admin.example.com/x'] } }, { admin: { origins: 'https://admin.example.com' } }, { admin: { from: ['office'] } }, { projects: { shop: { admin: { origins: [] } } } }, { projects: { shop: { projects: {} } } },
      { publicUrl: 'app.example.com/liquid' }, { basePath: 5 }, { retention: { auditDays: -5 } }, { limits: { maxConnections: -1 } }, { identity: { sessionHours: -1 } }, { capabilities: [{ name: 'orders', url: 'https://a/o', method: 'POST', agent: true }] },
      { context: { rules: [{ routes: '/orders', instructions: 'x' }] } }, { port: 70000 }, { alerts: { events: ['nope'] } },
    ];
    for (const c of GOOD) { assert.ok(v(c), `schema refuses ${JSON.stringify(c)}: ${JSON.stringify(v.errors && v.errors.slice(0, 2))}`); assert.ok(server(c), `config.js refuses ${JSON.stringify(c)}`); }
    for (const c of BAD) { assert.equal(v(c), false, `schema accepts ${JSON.stringify(c)}`); assert.equal(server(c), false, `config.js accepts ${JSON.stringify(c)}`); }
    // the one rule a JSON Schema can't say: hooks[].id unique (the schema describes it; config.js refuses duplicates)
    const dup = { hooks: [{ id: 'a', url: 'https://h.example.com' }, { id: 'a', url: 'https://i.example.com' }] };
    assert.equal(server(dup), false); assert.match(JSON.parse(schemaText()).properties.hooks.items.properties.id.description, /unique/);
    // numbers written as text are read as numbers (and the caller's object is left alone)
    const raw = { ai: { maxTurns: '12', prices: { input: '3', output: '15' } }, projects: { shop: { retention: { runsDays: '30' } } } };
    const c = resolveConfig(raw, { cwd: '/tmp', env: {} });
    assert.equal(c.ai.maxTurns, 12); assert.equal(c.ai.prices.input, 3); assert.equal(c.projects.shop.retention.runsDays, 30); assert.equal(raw.ai.maxTurns, '12');
    assert.deepEqual(resolveConfig({ origins: 'https://a.com, https://b.com' }, { cwd: '/tmp', env: {} }).origins, ['https://a.com', 'https://b.com']);
    n++; process.stdout.write(`… ${name}\n`);
  } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; }
})();
console.log(`unit: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
