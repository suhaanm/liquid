// The npm package, installed the way people install it: `npm pack`, then install.sh with that tarball into a throwaway
// home folder (and `npm install -g` into a throwaway prefix). Checks what the tarball contains, the installer (PATH,
// upgrades, uninstall, old Node), the `liquid` command, `liquid init` on a fresh app, the server it starts (health,
// script, dashboard) and one full request in a real browser through the scripted agent.
//
//   node test/package.test.mjs               # optional dependencies left out, as install.sh does by default
//   PACKAGE_FULL=1 node test/package.test.mjs   # with them (the Agent SDK's bundled Claude Code binary, 190 MB)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-package-'));
let passed = 0; const step = (name) => { passed++; console.log(`  ✓ ${name}`); };
const children = [];
const cleanup = () => { for (const c of children) { try { c.kill('SIGKILL'); } catch (_) {} } fs.rmSync(tmp, { recursive: true, force: true }); };
process.on('exit', cleanup);

console.log('package');

// 1. The tarball.
const packed = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', tmp], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))[0];
const tarball = path.join(tmp, packed.filename);
const files = packed.files.map((f) => f.path);
for (const need of ['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'src/cli/index.js', 'src/version.js', 'src/server/app.js', 'dist/liquid.js', 'dist/liquid.panel.js', 'dist/liquid.mjs', 'dist/dashboard.js', 'dist/fonts/geist.woff2', 'dist/fonts/geist-mono.woff2', 'dashboard/index.html', 'python/liquid_software.py', 'dist/liquid.integrity.json', 'docs/liquid.config.schema.json']) assert.ok(files.includes(need), `the tarball should contain ${need}`);
// (the config's JSON Schema is the one file of docs/ in the package: "$schema": "./node_modules/useliquid/docs/liquid.config.schema.json")
for (const f of files) assert.ok(f === 'docs/liquid.config.schema.json' || !/^(test|demos|docs|website|scripts|\.github)\/|\.liquid\/|node_modules\/|\.db$|\.env/.test(f), `the tarball should not contain ${f}`);
// the SRI hash the build wrote is the hash of the script tag's file, for this version
{
  const { createHash } = await import('node:crypto');
  const sri = JSON.parse(fs.readFileSync(path.join(root, 'dist/liquid.integrity.json'), 'utf8'));
  assert.equal(sri.version, pkg.version);
  assert.equal(sri.integrity, `sha384-${createHash('sha384').update(fs.readFileSync(path.join(root, 'dist/liquid.js'))).digest('base64')}`);
  // and the widget's panel's, which liquid.js carries (so a self-hosted copy of dist/ needs both files, side by side)
  const panel = fs.readFileSync(path.join(root, 'dist/liquid.panel.js'));
  assert.equal(sri.panel.integrity, `sha384-${createHash('sha384').update(panel).digest('base64')}`);
  assert.ok(fs.readFileSync(path.join(root, 'dist/liquid.js'), 'utf8').includes(sri.panel.integrity));
}
assert.ok(packed.size < 2_000_000, `tarball is ${packed.size} bytes`);
step(`npm pack: ${files.length} files, ${(packed.size / 1024).toFixed(0)} KB`);

// 2. install.sh: a light install into ~/.useliquid, on PATH through the shell profile.
const home = path.join(tmp, 'home'); fs.mkdirSync(home);
const env = (extra) => ({ PATH: process.env.PATH, HOME: home, SHELL: '/bin/zsh', TMPDIR: tmp, npm_config_cache: process.env.npm_config_cache || path.join(os.homedir(), '.npm'), npm_config_update_notifier: 'false', USELIQUID_PACKAGE: tarball, ...(process.env.PACKAGE_FULL ? { USELIQUID_FULL: '1' } : {}), ...extra });
const install = (args = [], extra = {}) => spawnSync('sh', [path.join(root, 'install.sh'), ...args], { env: env(extra), encoding: 'utf8', timeout: 10 * 60000 });
let r = install();
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.match(r.stdout, new RegExp(`Liquid ${pkg.version.replace(/\./g, '\\.')}`));
assert.match(r.stdout, /liquid init/); assert.match(r.stdout, /Open a new terminal/);
assert.doesNotMatch(r.stdout + r.stderr, /install-scripts|allow-scripts|npm warn/i, 'installing must not trigger npm warnings');
const liquid = path.join(home, '.useliquid/bin/liquid');
assert.equal(execFileSync(liquid, ['--version'], { encoding: 'utf8' }).trim(), pkg.version);
assert.equal(execFileSync(path.join(home, '.useliquid/bin/useliquid'), ['--version'], { encoding: 'utf8' }).trim(), pkg.version);
const zshrc = () => fs.readFileSync(path.join(home, '.zshrc'), 'utf8');
assert.equal(zshrc().split('.useliquid/bin').length - 1, 1);
const sdkDir = path.join(home, '.useliquid/lib/node_modules/@anthropic-ai');
assert.ok(fs.existsSync(path.join(sdkDir, 'claude-agent-sdk')), 'the Agent SDK itself is installed');
for (const heavy of ['next', 'react', 'vue', 'geist', 'lucide', 'playwright', 'esbuild']) assert.ok(!fs.existsSync(path.join(home, '.useliquid/lib/node_modules', heavy)), `${heavy} must not be installed for people using Liquid`);
assert.equal(fs.existsSync(path.join(sdkDir, `claude-agent-sdk-${process.platform}-${process.arch}`)), !!process.env.PACKAGE_FULL, 'the bundled Claude Code binary is installed only with USELIQUID_FULL=1');
step('install.sh: ~/.useliquid, liquid and useliquid commands, PATH in ~/.zshrc, no npm warnings, no 190 MB binary');

// 3. Running it again upgrades in place without touching the profile twice; --uninstall removes everything.
r = install();
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.equal(zshrc().split('.useliquid/bin').length - 1, 1, 'the PATH line is added once');
r = install([], { USELIQUID_HOME: path.join(tmp, 'other-home'), USELIQUID_NO_MODIFY_PATH: '1' });
assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /is not on your PATH/);
assert.equal(execFileSync(path.join(tmp, 'other-home/bin/liquid'), ['--version'], { encoding: 'utf8' }).trim(), pkg.version);
r = install(['--uninstall'], { USELIQUID_HOME: path.join(tmp, 'other-home') });
assert.equal(r.status, 0, r.stdout + r.stderr); assert.ok(!fs.existsSync(path.join(tmp, 'other-home')));
assert.match(zshrc(), /\.useliquid\/bin/, 'uninstalling another folder leaves this one alone');
step('install.sh again upgrades in place; USELIQUID_HOME, USELIQUID_NO_MODIFY_PATH and --uninstall work');

// 3b. Plain `npm install -g` works too, without warnings about install scripts.
const prefix = path.join(tmp, 'prefix');
const g = spawnSync('npm', ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', tarball], { env: env({}), encoding: 'utf8', timeout: 10 * 60000 });
assert.equal(g.status, 0, g.stdout + g.stderr);
assert.doesNotMatch(g.stdout + g.stderr, /install-scripts|allow-scripts/i);
assert.equal(execFileSync(path.join(prefix, 'bin/liquid'), ['--version'], { encoding: 'utf8' }).trim(), pkg.version);
step('npm install -g works, with no install-script warnings');

// 4b. The framework adapters bundle from the installed package (an app's bundler sees only what the package ships).
{
  const esbuild = await import('esbuild');
  const appDir = fs.mkdtempSync(path.join(tmp, 'app-'));
  const nm = path.join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules');
  for (const [name, code] of [
    ['react', "import { LiquidProvider, useLiquid } from 'useliquid/react'; console.log(typeof LiquidProvider, typeof useLiquid);"],
    ['vue', "import { LiquidPlugin, useLiquidExpose } from 'useliquid/vue'; console.log(typeof LiquidPlugin, typeof useLiquidExpose);"],
    ['svelte', "import { initLiquid, liquidExpose } from 'useliquid/svelte'; console.log(typeof initLiquid, typeof liquidExpose);"],
    ['client', "import { Liquid } from 'useliquid/client'; console.log(Liquid.version);"],
  ]) {
    const entry = path.join(appDir, `${name}.js`); fs.writeFileSync(entry, code);
    const out = await esbuild.build({ entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'browser', external: ['react', 'vue', 'svelte', 'svelte/*'], nodePaths: [nm], logLevel: 'silent' }).catch((e) => ({ errors: e.errors || [{ text: e.message }] }));
    assert.ok(!out.errors || !out.errors.length, `useliquid/${name} does not bundle: ${(out.errors || []).map((x) => x.text).join('; ')}`);
  }
}
step('the React, Vue, Svelte and client entry points bundle from the installed package');

// 4c. TypeScript projects get types for every entry point (strict, with bundler and node16 resolution).
{
  const tscPath = [path.join(root, 'node_modules/typescript/bin/tsc'), path.join(root, 'demos/angular/node_modules/typescript/bin/tsc'), process.env.TSC].find((p) => p && fs.existsSync(p));
  if (!tscPath) console.log('  - TypeScript not found here: skipping the types check');
  else {
    const tsDir = fs.mkdtempSync(path.join(tmp, 'ts-'));
    fs.mkdirSync(path.join(tsDir, 'node_modules'));
    fs.symlinkSync(path.join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules', 'useliquid'), path.join(tsDir, 'node_modules/useliquid'), 'dir');
    fs.writeFileSync(path.join(tsDir, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(tsDir, 'app.ts'), `import { Liquid } from 'useliquid/client';
import { LiquidProvider, useLiquidExpose } from 'useliquid/react';
import { LiquidPlugin } from 'useliquid/vue';
import { initLiquid } from 'useliquid/svelte';
import { LiquidScript, signLiquidToken } from 'useliquid/next';
import { signUserToken, verifyLiquidRequest, liquidCapability } from 'useliquid/node';
import { createLiquidServer, resolveConfig } from 'useliquid';
Liquid.init({ project: 'x', theme: 'auto' }).configure({ accent: '#e11d48' });
const off: () => void = Liquid.expose('cart', { get: () => [1] });
const t: string = signUserToken({ id: 'u1', tenant: 'acme' });
const who = verifyLiquidRequest(new Headers(), '', ['a', 'b']);
if (who) console.log(who.userId);
void [LiquidProvider, useLiquidExpose, LiquidPlugin, initLiquid, LiquidScript, signLiquidToken, liquidCapability, off, t, createLiquidServer, resolveConfig];
`);
    // node10 ("moduleResolution": "node", and "module": "commonjs" without one) reads subpath types from typesVersions;
    // TypeScript 6 deprecates it (still supported).
    const legacy = /^6\./.test(JSON.parse(fs.readFileSync(path.join(path.dirname(tscPath), '..', 'package.json'), 'utf8')).version) ? { ignoreDeprecations: '6.0' } : {};
    for (const [module, moduleResolution] of [['esnext', 'bundler'], ['node16', 'node16'], ['commonjs', 'node'], ['commonjs', undefined]]) {
      fs.writeFileSync(path.join(tsDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module, ...(moduleResolution ? { moduleResolution } : {}), ...(module === 'commonjs' ? legacy : {}), target: 'es2022', lib: ['es2022', 'dom'], types: [] }, files: ['app.ts'] }));
      const tc = spawnSync(process.execPath, [tscPath, '-p', tsDir], { encoding: 'utf8' });
      assert.equal(tc.status, 0, `${module}/${moduleResolution || "default"}: ${tc.stdout}${tc.stderr}`);
    }
  }
}
step('TypeScript: every entry point has types (strict; bundler, node16 and node10 resolution)');

// 4. Old Node: a clear message, nothing installed.
const fakeBin = path.join(tmp, 'fake-bin'); fs.mkdirSync(fakeBin);
fs.writeFileSync(path.join(fakeBin, 'node'), '#!/bin/sh\necho 20.11.0\n'); fs.chmodSync(path.join(fakeBin, 'node'), 0o755);
r = spawnSync('sh', [path.join(root, 'install.sh')], { env: { ...env({ npm_config_prefix: path.join(tmp, 'never') }), PATH: `${fakeBin}:/usr/bin:/bin` }, encoding: 'utf8' });
assert.equal(r.status, 1); assert.match(r.stdout, /needs Node\.js 22\.13 or newer \(found: v20\.11\.0\)/); assert.ok(!fs.existsSync(path.join(tmp, 'never')));
step('install.sh explains an old Node version and stops');

// 5. liquid init on a fresh app.
const app = path.join(tmp, 'shop'); fs.mkdirSync(app);
fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'shop', private: true }));
fs.writeFileSync(path.join(app, 'index.html'), '<!doctype html>\n<html>\n  <head>\n    <title>Shop</title>\n  </head>\n  <body>\n    <h1>Orders</h1>\n  </body>\n</html>\n');
fs.writeFileSync(path.join(app, '.gitignore'), 'node_modules/\n');
const port = Number(process.env.LIQUID_TEST_PORT) || 4600 + Math.floor(Math.random() * 300); // LIQUID_TEST_PORT: a port of your choosing (and the next one)
const init = spawnSync(liquid, ['init', '--yes', '--server', `http://localhost:${port}`], { cwd: app, env: env({}), encoding: 'utf8' });
assert.equal(init.status, 0, init.stdout + init.stderr);
assert.match(fs.readFileSync(path.join(app, 'index.html'), 'utf8'), new RegExp(`<script src="http://localhost:${port}/liquid.js" data-project="shop"`));
const cfg = JSON.parse(fs.readFileSync(path.join(app, 'liquid.config.json'), 'utf8'));
assert.equal(cfg.project, 'shop'); assert.equal(cfg.port, port);
assert.match(fs.readFileSync(path.join(app, '.gitignore'), 'utf8'), /^\.liquid\/$/m);
assert.match(init.stdout, /Next: .*liquid dev/);
step('liquid init adds the script tag, writes liquid.config.json and ignores .liquid/');

// 6. The installed server.
const server = spawn(liquid, ['dev'], { cwd: app, env: env({ LIQUID_DATA_DIR: path.join(tmp, 'data'), LIQUID_MOCK: path.join(root, 'test/mock-agent.mjs') }), stdio: ['ignore', 'pipe', 'pipe'] });
children.push(server);
let out = ''; server.stdout.on('data', (d) => { out += d; }); server.stderr.on('data', (d) => { out += d; });
const base = `http://localhost:${port}`;
for (let i = 0; ; i++) {
  try { if ((await fetch(`${base}/health`)).ok) break; } catch (_) {}
  if (i > 100) throw new Error(`the server did not start:\n${out}`);
  await new Promise((res) => setTimeout(res, 200));
}
const health = await (await fetch(`${base}/health`)).json();
assert.equal(health.version, pkg.version); assert.equal(health.provider, undefined, 'the public health check reveals no configuration');
const adminTok = fs.readFileSync(path.join(tmp, 'data', 'admin-token'), 'utf8').trim();
const status = await (await fetch(`${base}/v1/admin/status`, { headers: { Authorization: `Bearer ${adminTok}` } })).json();
assert.equal(status.provider, 'mock'); assert.match(status.storage, /SQLite/);
assert.equal((await fetch(`${base}/ready`)).status, 200);
const js = await fetch(`${base}/liquid.js`); assert.equal(js.status, 200); assert.match(js.headers.get('content-type'), /javascript/);
assert.match(await js.text(), new RegExp(pkg.version.replace(/\./g, '\\.')), 'the browser bundle carries the package version');
const dash = await fetch(`${base}/dashboard`); assert.equal(dash.status, 200); assert.match(await dash.text(), /<html/i);
assert.equal((await fetch(`${base}/dashboard/bundle.js`)).status, 200);
const font = await fetch(`${base}/fonts/geist.woff2`); assert.equal(font.status, 200); assert.equal(font.headers.get('content-type'), 'font/woff2');
assert.match(out, new RegExp(`Liquid.*v${pkg.version.replace(/\./g, '\\.')}`)); assert.match(out, /dashboard#token=/);
assert.doesNotMatch(out, /could not rebuild/, 'the installed package must not try to rebuild its bundles');
step(`liquid dev serves health (v${health.version}), liquid.js, the dashboard, its bundle and the fonts`);

// 7. A full request in a real browser, against the app's own page.
const site = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(fs.readFileSync(path.join(app, 'index.html'))); });
await new Promise((res) => site.listen(process.env.LIQUID_TEST_PORT ? port + 1 : 0, '127.0.0.1', res));
const { chromium } = await import('playwright');
const { ready, ask, waitResult, keep, withLiquidDebug } = await import('./helpers.mjs');
// (Liquid.core, which the helpers read, exists only with debugging on: withLiquidDebug turns it on for every page)
const browser = withLiquidDebug(await chromium.launch());
try {
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:${site.address().port}/`);
  await ready(page);
  await ask(page, 'stack probe');
  await waitResult(page, 'Stack probe');
  await keep(page);
  await page.reload(); await ready(page);
  await page.locator('.lq-probe').waitFor({ timeout: 15000 });
  assert.deepEqual(errors, []);
  step('a request in Chromium: preview, Keep, and the change comes back after a reload');
} finally { await browser.close(); site.close(); }

server.kill('SIGTERM');
console.log(`package: ${passed} checks passed`);
process.exit(0);
