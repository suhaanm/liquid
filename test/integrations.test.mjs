// Liquid inside other people's projects: TypeScript types for every subpath under every moduleResolution, the Next.js
// adapter outside Next's own bundler (plain Node, require), the browser entry typed as what it is, and the dev proxy
// streaming pages (and keeping Secure cookies), and the API reference against a real server's answers. Uses ports
// 4860-4863.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createProxy, injectionPoint } from '../src/server/proxy.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
let n = 0;
const t = async (name, fn) => { process.stdout.write(`… ${name}\n`); try { await fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', e.stack || e.message); process.exitCode = 1; } };

await t('typesVersions maps every subpath export that has types (TypeScript\'s node10 / commonjs resolution)', () => {
  const map = pkg.typesVersions && pkg.typesVersions['*'];
  assert.ok(map, 'typesVersions["*"]');
  for (const [sub, e] of Object.entries(pkg.exports)) {
    if (sub === '.' || !e || typeof e !== 'object' || !e.types) continue;
    const key = sub.slice(2);
    assert.deepEqual(map[key], [e.types.replace(/^\.\//, '')], `typesVersions for ${sub}`);
    assert.ok(fs.existsSync(path.join(ROOT, e.types)), e.types);
  }
});

await t('useliquid/browser is typed as what it is: a script with no exports that defines window.Liquid', () => {
  assert.equal(pkg.exports['./browser'].types, './types/browser.d.ts');
  const d = fs.readFileSync(path.join(ROOT, 'types/browser.d.ts'), 'utf8');
  assert.doesNotMatch(d, /export\s+(declare|default|const|function|\{\s*\w)/);
  assert.match(fs.readFileSync(path.join(ROOT, 'types/client.d.ts'), 'utf8'), /interface Window \{\s*Liquid\?: LiquidApi/);
});

// A TypeScript compiler (5 or 6) from this checkout or a demo app (none is a dependency): every resolution mode type-checks.
const tsVersion = (bin) => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(bin), '..', 'package.json'), 'utf8')).version; } catch (_) { return null; } };
const subdirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'node_modules').map((e) => path.join(d, e.name)); } catch (_) { return []; } };
const tsc = [ROOT, ...subdirs(path.join(ROOT, 'demos')).flatMap((d) => [d, ...subdirs(d)])].map((d) => path.join(d, 'node_modules/typescript/bin/tsc')).find((f) => /^[56]\./.test(tsVersion(f) || ''));
await t(`TypeScript resolves every entry point under node10, node16/nodenext (ESM) and bundler${tsc ? '' : ' (skipped: no TypeScript 5 here)'}`, () => {
  if (!tsc) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-ts-'));
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.symlinkSync(ROOT, path.join(dir, 'node_modules', 'useliquid'), 'dir');
  if (fs.existsSync(path.join(ROOT, 'node_modules/@types'))) fs.symlinkSync(path.join(ROOT, 'node_modules/@types'), path.join(dir, 'node_modules', '@types'), 'dir');
  const code = `import { Liquid } from 'useliquid/client';\nimport 'useliquid/browser';\nimport { LiquidProvider } from 'useliquid/react';\nimport { LiquidPlugin } from 'useliquid/vue';\nimport { LiquidScript } from 'useliquid/next';\nimport { signUserToken } from 'useliquid/node';\nimport { signUserToken as edge } from 'useliquid/edge';\nimport { createLiquidServer } from 'useliquid';\nimport * as c from 'useliquid/connectors';\nLiquid.init({ project: 'x' });\nvoid window.Liquid;\nvoid [LiquidProvider, LiquidPlugin, LiquidScript, signUserToken, edge, createLiquidServer, c];\n`;
  fs.writeFileSync(path.join(dir, 'app.ts'), code); fs.writeFileSync(path.join(dir, 'app.mts'), code);
  fs.writeFileSync(path.join(dir, 'bad.ts'), "import { Liquid } from 'useliquid/browser';\nvoid Liquid;\n");
  const check = (file, ...opts) => spawnSync(process.execPath, [tsc, '--noEmit', '--strict', '--skipLibCheck', '--lib', 'es2022,dom', '--types', fs.existsSync(path.join(ROOT, 'node_modules/@types/node')) ? 'node' : '', ...opts, file], { cwd: dir, encoding: 'utf8' });
  const legacy = /^6\./.test(tsVersion(tsc)) ? ['--ignoreDeprecations', '6.0'] : []; // TypeScript 6 deprecates node10 (still supported)
  for (const [file, opts] of [['app.ts', ['--module', 'commonjs', '--moduleResolution', 'node', ...legacy]], ['app.ts', ['--module', 'commonjs']], ['app.mts', ['--module', 'node16', '--moduleResolution', 'node16']], ['app.mts', ['--module', 'nodenext', '--moduleResolution', 'nodenext']], ['app.ts', ['--module', 'esnext', '--moduleResolution', 'bundler']]]) {
    const r = check(file, ...opts);
    assert.equal(r.status, 0, `${opts.join(' ')}: ${r.stdout}${r.stderr}`);
  }
  assert.match(check('bad.ts', '--module', 'esnext', '--moduleResolution', 'bundler').stdout, /has no exported member 'Liquid'/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// next is an optional peer: this runs where it is installed.
let hasNext = false; try { createRequire(import.meta.url).resolve('next/script.js'); hasNext = true; } catch (_) {}
await t(`useliquid/next works outside Next's bundler: plain Node import and require${hasNext ? '' : ' (skipped: next is not installed)'}`, async () => {
  assert.match(fs.readFileSync(path.join(ROOT, 'src/adapters/next.js'), 'utf8'), /from 'next\/script\.js'/);
  if (!hasNext) return;
  const esm = await import('useliquid/next'); // the package's self-reference: resolved through its exports map
  const el = esm.LiquidScript({ project: 'x', server: 'http://localhost:4400/' });
  assert.equal(typeof el.type, 'function'); assert.equal(el.props.src, 'http://localhost:4400/liquid.js'); assert.equal(el.props['data-project'], 'x');
  const cjs = spawnSync(process.execPath, ['-e', "const m = require('useliquid/next'); process.stdout.write(typeof m.LiquidScript({ project: 'x' }).type)"], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cjs.stdout, 'function', cjs.stderr);
});

await t('where the proxy injects into a page still arriving: once the head is complete, after <head>; never twice', () => {
  assert.equal(injectionPoint('<!doctype html><html><head><title>'), -1, 'the head is not complete yet');
  assert.equal(injectionPoint('<html><head><title>x</title></head><body>'), '<html><head>'.length);
  assert.equal(injectionPoint('<html><head><script src="/l/liquid.js"></script></head>'), null);
  assert.equal(injectionPoint('<html><body>no head'), '<html>'.length);
  assert.equal(injectionPoint('just text', true), 0);
});

await t('the dev proxy streams pages (the tag in the first chunk), decompresses on the fly, and keeps Secure cookies', async () => {
  const app = http.createServer((req, res) => {
    if (req.url === '/stream') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.write('<!doctype html><html><head><title>s</title></head><body><h1>shell</h1>'); setTimeout(() => res.end('<p>late</p></body></html>'), 1500); return; }
    if (req.url === '/gzip') { const z = zlib.createGzip(); res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }); z.pipe(res); z.write('<html><head><title>g</title></head><body>'); z.flush(); setTimeout(() => z.end('done</body></html>'), 300); return; }
    if (req.url === '/login') { res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': ['__Secure-sid=a; Path=/; Secure; HttpOnly; Domain=app.example.com', 'x=b; Path=/; Secure; SameSite=None'] }); res.end('<html><head></head><body>in</body></html>'); return; }
    if (req.url === '/csp') { res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "script-src 'self' 'nonce-r4nd'" }); res.end('<html><head></head></html>'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => app.listen(4861, '127.0.0.1', r));
  const proxy = createProxy({ target: 'http://127.0.0.1:4861', liquidServer: 'http://localhost:4860', project: 'p', port: 4862, log: { log() {}, warn() {}, error() {} } });
  await proxy.listen();
  const get = (p) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    http.get(`http://127.0.0.1:4862${p}`, (res) => { let first = null; let body = ''; res.setEncoding('utf8'); res.on('data', (c) => { if (first === null) first = { ms: Date.now() - t0, text: c }; body += c; }); res.on('end', () => resolve({ res, first, body, ms: Date.now() - t0 })); }).on('error', reject);
  });
  try {
    const s = await get('/stream');
    assert.ok(s.first.ms < 800, `first bytes after ${s.first.ms} ms (the page's end comes at 1500)`);
    assert.match(s.first.text, /<head>\n<script src="http:\/\/localhost:4860\/liquid\.js" data-project="p"><\/script><title>s<\/title>/);
    assert.match(s.body, /<p>late<\/p><\/body><\/html>$/); assert.equal(s.res.headers['content-length'], undefined);
    const g = await get('/gzip');
    assert.equal(g.res.headers['content-encoding'], undefined); assert.match(g.body, /<head>\n<script src="http:\/\/localhost:4860\/liquid\.js"[^>]*><\/script><title>g<\/title><\/head><body>done<\/body><\/html>$/);
    const l = await get('/login');
    assert.deepEqual(l.res.headers['set-cookie'], ['__Secure-sid=a; Path=/; Secure; HttpOnly', 'x=b; Path=/; Secure; SameSite=None']);
    const c = await get('/csp');
    assert.match(c.res.headers['content-security-policy'], /script-src 'self' 'nonce-r4nd' http:\/\/localhost:4860/); assert.match(c.body, /nonce="r4nd"/);
  } finally { await proxy.close(); app.close(); }
});

await t('the API reference: every route the server registers is in docs/api.md and docs/openapi.json, and both are up to date', async () => {
  const { ROUTES, outputs, openapi } = await import('../scripts/api-docs.mjs');
  const app = fs.readFileSync(path.join(ROOT, 'src/server/app.js'), 'utf8');
  const registered = [...app.matchAll(/\br\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)].map(([, m, p]) => `${m.toUpperCase()} ${p.replace(/:([A-Za-z_]\w*)/g, '{$1}')}`);
  assert.ok(registered.length > 60, `found ${registered.length} routes in app.js`);
  const documented = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
  const missing = registered.filter((r) => !documented.has(r));
  assert.deepEqual(missing, [], 'routes missing from scripts/api-docs.mjs (add them, then run it with --write)');
  const gone = ROUTES.filter((r) => !r.dispatcher && !registered.includes(`${r.method} ${r.path}`)).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(gone, [], 'documented routes the server no longer has');
  for (const r of ROUTES.filter((x) => x.dispatcher)) assert.ok(app.includes(`'${r.path.replace(/\{.*$/, '')}`), `${r.path} is served by app.js`);
  const o = outputs();
  assert.equal(fs.readFileSync(o.jsonFile, 'utf8'), o.json, 'docs/openapi.json is out of date: node scripts/api-docs.mjs --write');
  assert.equal(o.md, o.nextMd, 'docs/api.md is out of date: node scripts/api-docs.mjs --write');
  // well formed: every $ref resolves, every path parameter is declared, every operation answers something
  const spec = openapi(pkg.version);
  assert.equal(spec.openapi, '3.1.0');
  const refs = JSON.stringify(spec).match(/#\/components\/schemas\/[A-Za-z]+/g) || [];
  for (const r of new Set(refs)) assert.ok(spec.components.schemas[r.split('/').pop()], `${r} resolves`);
  for (const [p, ops] of Object.entries(spec.paths)) {
    for (const [m, op] of Object.entries(ops)) {
      for (const [, name] of p.matchAll(/\{([^}]+)\}/g)) assert.ok((op.parameters || []).some((x) => x.in === 'path' && x.name === name && x.required), `${m} ${p}: path parameter ${name}`);
      assert.ok(Object.keys(op.responses).length && op.operationId && op.tags.length, `${m} ${p}`);
    }
  }
  assert.equal(new Set(Object.values(spec.paths).flatMap((ops) => Object.values(ops).map((op) => op.operationId))).size, ROUTES.length, 'operationIds are unique');
});

// The reference must describe what a real server answers: responses of a running server (SQLite, the scripted agent)
// are validated against docs/openapi.json with a JSON Schema 2020-12 validator (OpenAPI 3.1's dialect).
let Ajv2020 = null; try { Ajv2020 = (await import('ajv/dist/2020.js')).default; } catch (_) {}
await t(`real responses match docs/openapi.json${Ajv2020 ? '' : ' (skipped: ajv is not installed)'}`, async () => {
  if (!Ajv2020) return;
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/openapi.json'), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema({ $id: 'oas', components: spec.components });
  const local = (x) => JSON.parse(JSON.stringify(x).replaceAll('"#/components/', '"oas#/components/'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-oas-'));
  fs.writeFileSync(path.join(dir, 'liquid.config.json'), JSON.stringify({ project: 'lc', identity: { mode: 'open', owners: ['olga'] } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(LIQUID_|PORT$)/.test(k)));
  const srv = spawn(process.execPath, [path.join(ROOT, 'src/cli/index.js'), 'dev'], { cwd: dir, env: { ...env, NO_COLOR: '1', LIQUID_PORT: '4863', LIQUID_HOST: '127.0.0.1', LIQUID_DATA_DIR: path.join(dir, '.liquid'), LIQUID_MOCK: path.join(ROOT, 'test/mock-agent.mjs'), LIQUID_ADMIN_TOKEN: 'oas-admin' }, stdio: 'ignore' });
  const exited = new Promise((r) => srv.on('exit', r));
  const S = 'http://127.0.0.1:4863';
  try {
    for (let i = 0; ; i++) { try { if ((await fetch(`${S}/health`)).ok) break; } catch (_) {} if (i > 150) throw new Error('the server did not start'); await new Promise((r) => setTimeout(r, 100)); }
    const checked = [];
    // call a route and validate the answer against the documented schema for its status
    const call = async (method, template, actual, { auth, body } = {}) => {
      const res = await fetch(S + actual, { method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const op = spec.paths[template] && spec.paths[template][method.toLowerCase()];
      assert.ok(op, `${method} ${template} is in openapi.json`);
      let doc = op.responses[res.status];
      assert.ok(doc, `${method} ${actual} answered ${res.status}, which the reference doesn't list (${Object.keys(op.responses)})`);
      if (doc.$ref) doc = spec.components.responses[doc.$ref.split('/').pop()];
      const text = await res.text();
      const json = doc.content && doc.content['application/json'];
      if (json) {
        const data = JSON.parse(text);
        const validate = ajv.compile(local(json.schema));
        assert.ok(validate(data), `${method} ${actual} ${res.status}: ${ajv.errorsText(validate.errors)}\n${text.slice(0, 600)}`);
        checked.push(`${method} ${template} ${res.status}`);
        return data;
      }
      return text;
    };
    const A = 'oas-admin';
    await call('GET', '/health', '/health'); await call('GET', '/ready', '/ready'); await call('GET', '/liquid.js.json', '/liquid.js.json');
    const ana = (await call('POST', '/v1/session', '/v1/session', { body: { project: 'lc', user: { id: 'ana', name: 'Ana', tenant: 'acme' } } })).session;
    await call('POST', '/v1/session', '/v1/session', { body: { project: 'lc' } }); // 400: open identity needs user.id
    const imp = await call('POST', '/v1/admin/project/import', '/v1/admin/project/import?project=lc', { auth: A, body: { origin: 'staging', changes: [{ id: 'red', title: 'Red heading', audience: { percent: 50 }, version: { summary: 's', routes: ['/'], css: 'h1 { color: red; }', js: '', anchors: [{ selector: 'h1' }], checks: [] } }] } });
    assert.equal(imp.created, 1);
    const list = await call('GET', '/v1/admin/changes', '/v1/admin/changes?project=lc&limit=10', { auth: A });
    const id = list.changes[0].id;
    await call('GET', '/v1/admin/changes/{id}', `/v1/admin/changes/${id}?project=lc`, { auth: A });
    await call('GET', '/v1/admin/changes/{id}', '/v1/admin/changes/nope?project=lc', { auth: A }); // 404
    await call('PATCH', '/v1/admin/changes/{id}', `/v1/admin/changes/${id}?project=lc`, { auth: A, body: { title: 'Red heading' } }); // unchanged
    await call('PATCH', '/v1/admin/changes/{id}', `/v1/admin/changes/${id}?project=lc`, { auth: A, body: { enable: false } }); // 400
    await call('PATCH', '/v1/admin/changes/{id}', `/v1/admin/changes/${id}?project=lc`, { auth: A, body: { audience: null } });
    await call('GET', '/v1/changes', '/v1/changes', { auth: ana });
    await call('GET', '/v1/changes', '/v1/changes'); // 401
    await call('GET', '/v1/changes/{id}/versions', `/v1/changes/${id}/versions`, { auth: ana });
    await call('PATCH', '/v1/changes/{id}', `/v1/changes/${id}`, { auth: ana, body: { hidden: true } });
    await call('PATCH', '/v1/changes/{id}', `/v1/changes/${id}`, { auth: ana, body: { hidden: true } });
    await call('PUT', '/v1/store/{changeId}/{key}', `/v1/store/${id}/count`, { auth: ana, body: { value: 2 } });
    await call('GET', '/v1/store/{changeId}', `/v1/store/${id}`, { auth: ana });
    await call('PUT', '/v1/store/{changeId}/{key}', `/v1/store/${id}/count`, { auth: ana, body: { value: 3, baseVersion: 0 } }); // 409 stale-write
    await call('DELETE', '/v1/store/{changeId}/{key}', `/v1/store/${id}/count`, { auth: ana });
    await call('GET', '/v1/notifications', '/v1/notifications', { auth: ana });
    await call('POST', '/v1/requests', '/v1/requests', { auth: ana, body: { text: 'a dark mode', url: 'http://app.test/' } });
    await call('POST', '/v1/changes/{id}/suggest', `/v1/changes/${id}/suggest`, { auth: ana, body: { note: 'for all' } });
    await call('GET', '/v1/runs', '/v1/runs', { auth: ana });
    await call('GET', '/v1/data', '/v1/data', { auth: ana });
    for (const p of ['projects', 'overview', 'status', 'config', 'approvals', 'requests', 'runs', 'users', 'hooks', 'ai', 'data', 'data/log', 'functions', 'outbox', 'promotions', 'pause', 'project/export']) await call('GET', `/v1/admin/${p}`, `/v1/admin/${p}?project=lc`, { auth: A });
    await call('GET', '/v1/admin/users', '/v1/admin/users?project=lc&after=nonsense', { auth: A }); // 400 or a page
    await call('GET', '/v1/admin/audit', '/v1/admin/audit?project=lc&limit=5', { auth: A });
    await call('GET', '/v1/admin/audit', '/v1/admin/audit?project=lc&after=start', { auth: A });
    await call('GET', '/v1/admin/audit', '/v1/admin/audit?project=*', { auth: A });
    await call('POST', '/v1/admin/pause', '/v1/admin/pause?project=lc', { auth: A, body: { scope: 'everyone', reason: 'test' } });
    await call('GET', '/v1/admin/pause', '/v1/admin/pause?project=lc', { auth: A });
    await call('DELETE', '/v1/admin/pause', '/v1/admin/pause?project=lc', { auth: A });
    await call('POST', '/v1/admin/check/plan', '/v1/admin/check/plan?project=lc', { auth: A, body: {} });
    const job = await call('DELETE', '/v1/admin/tenants/{tenant}', '/v1/admin/tenants/acme?project=lc', { auth: A });
    for (let i = 0; i < 50; i++) { const st = await call('GET', '/v1/admin/jobs/{id}', `/v1/admin/jobs/${job.jobId}?project=lc`, { auth: A }); if (st.status !== 'running') break; await new Promise((r) => setTimeout(r, 100)); }
    await call('GET', '/v1/admin/overview', '/v1/admin/overview?project=lc', { auth: 'wrong-token' }); // 401
    assert.ok(checked.length >= 50, `${checked.length} answers checked`);
  } finally { srv.kill('SIGTERM'); await exited; fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log(`integrations: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
