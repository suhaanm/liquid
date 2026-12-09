// `liquid init`: stack detection, exact edits per stack, monorepos, database detection, idempotence,
// and the CLI flow (dry run, --yes, config contents, .gitignore).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectApps, detectApp, planApp, detectDatabase, applyEdits } from '../src/cli/install.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli', 'index.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liquid-install-'));
let n = 0;
const t = (name, fn) => { process.stdout.write(`… ${name}\n`); try { fn(); n++; } catch (e) { console.log('FAIL', name, '\n ', String(e.message).slice(0, 600)); process.exitCode = 1; } };
const mk = (name, files) => { const d = path.join(root, name); for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), typeof c === 'string' ? c : JSON.stringify(c)); } return d; };
const S = 'http://localhost:4400';
const planFor = (d, project) => planApp(detectApp(d), { server: S, project });
const applyAndRead = (plan, file) => { applyEdits(plan.edits); return fs.readFileSync(path.join(plan.app.dir, file), 'utf8'); };

t('Next.js App Router (src/app): import + <Script> before </body>, indented like its siblings', () => {
  const d = mk('next-app', { 'package.json': { dependencies: { next: '16', react: '19' } }, 'src/app/layout.tsx': 'import "./globals.css"\n\nexport default function RootLayout({ children }) {\n  return (\n    <html lang="en">\n      <body>\n        <main>{children}</main>\n      </body>\n    </html>\n  )\n}\n' });
  const p = planFor(d, 'web');
  assert.equal(p.app.stack, 'next'); assert.equal(p.app.router, 'app');
  const out = applyAndRead(p, 'src/app/layout.tsx');
  assert.match(out, /^import "\.\/globals\.css"\nimport Script from "next\/script"\n/);
  assert.match(out, /\n        <main>\{children\}<\/main>\n        <Script src="http:\/\/localhost:4400\/liquid\.js" data-project="web" strategy="afterInteractive" \/>\n      <\/body>/);
  assert.equal(planFor(d, 'web').edits[0].skip, 'already loads Liquid', 'idempotent');
});

t('Next.js Pages Router: script inside <Head> of _document', () => {
  const d = mk('next-pages', { 'package.json': { dependencies: { next: '14' } }, 'pages/_document.tsx': 'import { Html, Head, Main, NextScript } from "next/document"\nexport default function D() {\n  return (\n    <Html>\n      <Head>\n        <link rel="icon" href="/f.ico" />\n      </Head>\n      <body><Main /><NextScript /></body>\n    </Html>\n  )\n}\n' });
  const p = planFor(d, 'pages');
  assert.equal(p.app.router, 'pages');
  assert.match(applyAndRead(p, 'pages/_document.tsx'), /<link rel="icon" href="\/f\.ico" \/>\n        <script src="http:\/\/localhost:4400\/liquid\.js" data-project="pages" async \/>\n      <\/Head>/);
});

t('Vite (React, Vue, Svelte), CRA, SvelteKit, Angular and plain HTML put the tag in <head>', () => {
  const html = '<!doctype html>\n<html>\n  <head>\n    <title>x</title>\n  </head>\n  <body></body>\n</html>\n';
  const cases = [
    ['vite-react', { 'package.json': { dependencies: { react: '19', vite: '6' } }, 'index.html': html }, 'index.html', 'vite'],
    ['vite-vue', { 'package.json': { dependencies: { vue: '3' } }, 'index.html': html }, 'index.html', 'vite'],
    ['cra', { 'package.json': { dependencies: { react: '18', 'react-scripts': '5' } }, 'public/index.html': html }, 'public/index.html', 'cra'],
    ['kit', { 'package.json': { devDependencies: { '@sveltejs/kit': '2' } }, 'src/app.html': html }, 'src/app.html', 'sveltekit'],
    ['ng', { 'package.json': { dependencies: { '@angular/core': '19' } }, 'src/index.html': html }, 'src/index.html', 'angular'],
    ['static', { 'index.html': html }, 'index.html', 'html'],
  ];
  for (const [name, files, file, stack] of cases) {
    const p = planFor(mk(name, files), name);
    assert.equal(p.app.stack, stack, name);
    assert.match(applyAndRead(p, file), new RegExp(`    <title>x</title>\\n    <script src="http://localhost:4400/liquid.js" data-project="${name}" async></script>\\n  </head>`), name);
  }
});

t('Remix / React Router root.tsx gets a JSX script tag', () => {
  const p = planFor(mk('remix', { 'package.json': { dependencies: { '@remix-run/react': '2' } }, 'app/root.tsx': 'export default function App() {\n  return (\n    <html>\n      <head>\n        <Meta />\n      </head>\n    </html>\n  )\n}\n' }), 'rmx');
  assert.match(applyAndRead(p, 'app/root.tsx'), /<Meta \/>\n        <script src="http:\/\/localhost:4400\/liquid\.js" data-project="rmx" async \/>\n      <\/head>/);
});

t('Astro: a shared head component is edited once; otherwise every page with <head>', () => {
  const shared = mk('astro-shared', { 'package.json': { dependencies: { astro: '5' } }, 'src/components/BaseHead.astro': '---\n---\n<meta charset="utf-8" />\n', 'src/pages/index.astro': '<html><head><BaseHead /></head><body/></html>', 'src/layouts/Post.astro': '<html><head>\n<BaseHead title="x" />\n</head></html>' });
  const p = planFor(shared, 'blog');
  assert.equal(p.edits.length, 1); assert.match(p.edits[0].file, /BaseHead\.astro$/);
  const loose = planFor(mk('astro-loose', { 'package.json': { dependencies: { astro: '5' } }, 'src/pages/a.astro': '<html><head></head></html>', 'src/pages/b.astro': '<html><head></head></html>' }), 'b');
  assert.equal(loose.edits.length, 2);
});

t('Django + Wagtail: base template passes the signed-in user; admin hooks with an identity endpoint', () => {
  const d = mk('dj', { 'manage.py': 'os.environ.setdefault("DJANGO_SETTINGS_MODULE", "site1.settings.dev")\n', 'requirements.txt': 'Django>=5\nwagtail>=6\n', 'site1/templates/base.html': '<html>\n    <head>\n        <title>t</title>\n    </head>\n</html>\n', 'site1/home/wagtail_hooks.py': 'from wagtail import hooks\n' });
  const p = planFor(d, 'site');
  assert.equal(p.app.stack, 'django'); assert.equal(p.app.wagtail, true);
  applyEdits(p.edits);
  const base = fs.readFileSync(path.join(d, 'site1/templates/base.html'), 'utf8');
  assert.match(base, /        <title>t<\/title>\n        <script src="http:\/\/localhost:4400\/liquid\.js" data-project="site" \{% if request\.user\.is_authenticated %\}data-user-id="\{\{ request\.user\.pk \}\}"/);
  const hooks = fs.readFileSync(path.join(d, 'site1/home/wagtail_hooks.py'), 'utf8');
  assert.match(hooks, /register_admin_urls/); assert.match(hooks, /insert_global_admin_js/); assert.match(hooks, /"site-admin"/);
  assert.equal(p.edits.find((e) => e.extraProject).extraProject, 'site-admin');
});

t('Medusa: an admin Vite plugin in medusa-config, never touching an existing admin block', () => {
  const d = mk('medusa', { 'package.json': { dependencies: { '@medusajs/medusa': '2', '@medusajs/framework': '2' } }, 'medusa-config.ts': "import { defineConfig } from '@medusajs/framework/utils'\n\nmodule.exports = defineConfig({\n  projectConfig: {}\n})\n" });
  const p = planFor(d, 'admin');
  const out = applyAndRead(p, 'medusa-config.ts');
  assert.match(out, /const liquidAdmin = \{ name: "liquid", transformIndexHtml: \(html: string\) => html\.replace\("<\/head>", '<script src="http:\/\/localhost:4400\/liquid\.js" data-project="admin" data-identity="\/admin\/users\/me" async><\/script><\/head>'\) \}\n\nmodule\.exports/);
  assert.match(out, /defineConfig\(\{\n  admin: \{\n    vite: \(config: any\) => \(\{ \.\.\.config, plugins: \[\.\.\.\(config\.plugins \|\| \[\]\), liquidAdmin\] \}\),\n  \},\n  projectConfig/);
  const busy = mk('medusa2', { 'package.json': { dependencies: { '@medusajs/medusa': '2' } }, 'medusa-config.ts': 'module.exports = defineConfig({ admin: { disable: false } })' });
  const p2 = planFor(busy, 'x');
  assert.equal(p2.edits.length, 0); assert.match(p2.manual[0], /already has an "admin" block/);
});

t('Rails, Laravel and Phoenix layouts', () => {
  const rails = planFor(mk('rails', { Gemfile: "gem 'rails'", 'app/views/layouts/application.html.erb': '<html>\n  <head>\n    <%= csrf_meta_tags %>\n  </head>\n</html>' }), 'r');
  assert.match(applyAndRead(rails, 'app/views/layouts/application.html.erb'), /current_user\.id/);
  const lara = planFor(mk('laravel', { artisan: '', 'resources/views/layouts/app.blade.php': '<html>\n  <head>\n    @vite([])\n  </head>\n</html>' }), 'l');
  assert.match(applyAndRead(lara, 'resources/views/layouts/app.blade.php'), /@auth data-user-id="\{\{ auth\(\)->id\(\) \}\}"/);
  const phx = planFor(mk('phx', { 'mix.exs': '', 'lib/app_web/components/layouts/root.html.heex': '<html>\n  <head>\n  </head>\n</html>' }), 'p');
  assert.match(applyAndRead(phx, 'lib/app_web/components/layouts/root.html.heex'), /data-project="p"/);
});

t('Stacks without a safe place to edit get one precise manual step', () => {
  assert.match(planFor(mk('nuxt', { 'package.json': { dependencies: { nuxt: '3' } } }), 'n').manual[0], /nuxt\.config/);
  assert.match(planFor(mk('docu', { 'package.json': { dependencies: { '@docusaurus/core': '3' } } }), 'd').manual[0], /docusaurus\.config/);
  assert.match(planFor(mk('st', { 'requirements.txt': 'streamlit\n' }), 's').manual[0], /--proxy/);
  assert.match(planFor(mk('empty', { 'README.md': '' }), 'e').manual[0], /--proxy/);
});

t('monorepos: workspaces and pnpm-workspace.yaml find every app', () => {
  const d = mk('mono', { 'package.json': { private: true, workspaces: ['apps/*', 'packages/*'] }, 'apps/web/package.json': { name: '@acme/web', dependencies: { next: '16' } }, 'apps/web/app/layout.tsx': '<html><body></body></html>', 'apps/admin/package.json': { name: 'admin', dependencies: { vue: '3' } }, 'apps/admin/index.html': '<html><head></head></html>', 'packages/ui/package.json': { name: 'ui', dependencies: {} } });
  const r = detectApps(d);
  assert.equal(r.monorepo, true);
  assert.deepEqual(r.apps.map((a) => `${a.name}:${a.stack}`).sort(), ['admin:vite', 'web:next']);
  const pn = mk('pnpm', { 'package.json': { private: true }, 'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n', 'apps/shop/package.json': { dependencies: { '@sveltejs/kit': '2' } }, 'apps/shop/src/app.html': '<html><head></head></html>' });
  assert.deepEqual(detectApps(pn).apps.map((a) => a.stack), ['sveltekit']);
});

t('Nx and Angular CLI workspaces: apps come from project.json / angular.json; shared libraries are not apps', () => {
  const nx = mk('nxws', { 'nx.json': {}, 'package.json': { private: true, dependencies: { next: '16', '@angular/core': '21', react: '19' } },
    'apps/web/project.json': { name: 'web', projectType: 'application', targets: { build: { executor: '@nx/next:build' } } }, 'apps/web/app/layout.tsx': '<html><body></body></html>',
    'apps/admin/project.json': { name: 'admin', projectType: 'application', targets: { build: { executor: '@angular/build:application' } } }, 'apps/admin/src/index.html': '<html><head></head></html>', 'apps/admin/src/main.ts': '',
    'apps/web-e2e/project.json': { name: 'web-e2e', projectType: 'application' }, 'libs/ui/project.json': { name: 'ui', projectType: 'library' } });
  assert.deepEqual(detectApps(nx).apps.map((a) => `${a.name}:${a.stack}`).sort(), ['admin:angular', 'web:next']);
  const ng = mk('ngws', { 'package.json': { dependencies: { '@angular/core': '21' } }, 'angular.json': { projects: { shop: { projectType: 'application', root: 'projects/shop' }, kit: { projectType: 'library', root: 'projects/kit' } } }, 'projects/shop/src/index.html': '<html><head></head></html>', 'projects/shop/src/main.ts': '' });
  assert.deepEqual(detectApps(ng).apps.map((a) => a.stack), ['angular']);
  const turbo = mk('turbows', { 'package.json': { private: true, workspaces: ['apps/*', 'packages/*'] }, 'apps/web/package.json': { name: 'web', scripts: { dev: 'next dev' }, dependencies: { next: '16' } }, 'apps/web/app/layout.tsx': '<html><body></body></html>',
    'packages/ui/package.json': { name: '@t/ui', main: 'index.js', dependencies: { react: '19' } }, 'packages/config/package.json': { name: '@t/config', dependencies: { react: '19' } } });
  assert.deepEqual(detectApps(turbo).apps.map((a) => a.name), ['web']);
});

t('databases: DATABASE_URL-style variables and SQLite files are found; values are never read into config', () => {
  const a = mk('dbenv', { '.env': 'SECRET=x\nexport DATABASE_URL="postgres://u:p@h:5432/db"\n' });
  assert.deepEqual(detectDatabase([a]), { dir: a, envFile: path.join(a, '.env'), variable: 'DATABASE_URL', type: 'postgres' });
  const b = mk('dbmysql', { '.env.local': 'MYSQL_URL=mysql://root@localhost/shop\n' });
  assert.equal(detectDatabase([b]).type, 'mysql');
  const c = mk('dbsqlite', { 'db.sqlite3': '' });
  assert.equal(detectDatabase([c]).type, 'sqlite');
  assert.equal(detectDatabase([mk('nodb', { '.env': 'API_URL=https://x' })]), null);
});

t('CLI: dry run writes nothing; --yes edits, writes config with port, connector by env name and .gitignore', () => {
  const d = mk('cli-app', { 'package.json': { dependencies: { react: '19', vite: '6' } }, 'index.html': '<html>\n  <head>\n  </head>\n</html>\n', '.env': 'DATABASE_URL=postgres://user:supersecret@db/app\n', '.gitignore': 'node_modules\n' });
  const run = (...a) => spawnSync(process.execPath, [CLI, 'init', ...a], { cwd: d, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const dry = run('--dry-run');
  assert.match(dry.stdout, /Dry run: nothing was written/);
  assert.ok(!fs.existsSync(path.join(d, 'liquid.config.json')));
  assert.ok(!fs.readFileSync(path.join(d, 'index.html'), 'utf8').includes('liquid.js'));
  const noTty = run();
  assert.match(noTty.stdout, /Run liquid init --yes/);
  const yes = run('--yes', '--server', 'http://localhost:4455');
  assert.equal(yes.status, 0, yes.stderr);
  const cfg = JSON.parse(fs.readFileSync(path.join(d, 'liquid.config.json'), 'utf8'));
  assert.equal(cfg.port, 4455);
  assert.deepEqual(cfg.connectors.app, { url: 'env:DATABASE_URL', description: 'React database' });
  assert.ok(!JSON.stringify(cfg).includes('supersecret'), 'the database URL is never copied into the config');
  assert.match(fs.readFileSync(path.join(d, 'index.html'), 'utf8'), /localhost:4455\/liquid\.js" data-project="cli-app"/);
  assert.match(fs.readFileSync(path.join(d, '.gitignore'), 'utf8'), /^\.liquid\/$/m);
  const again = run('--yes');
  assert.match(again.stdout, /already loads Liquid/);
  assert.match(again.stdout, /Kept your liquid\.config\.json/);
  const nodb = mk('cli-nodb', { 'index.html': '<html><head></head></html>', '.env': 'DATABASE_URL=postgres://x/y' });
  spawnSync(process.execPath, [CLI, 'init', '--yes', '--no-db'], { cwd: nodb, encoding: 'utf8' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(nodb, 'liquid.config.json'), 'utf8')).connectors, undefined);
});

console.log(`install: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
