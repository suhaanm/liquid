// `liquid init`: stack detection, exact edits per stack, monorepos, database detection, idempotence,
// and the CLI flow (dry run, --yes, config contents, .gitignore).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectApps, detectApp, planApp, detectDatabase, applyEdits, eolOf, configPath, importsEnd, normaliseServer, loadsLiquid } from '../src/cli/install.js';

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
  assert.match(applyAndRead(rails, 'app/views/layouts/application.html.erb'), /Current\.user if defined\?\(Current\).*current_user if defined\?\(current_user\).*data-user-id="<%= liquid_user\.id %>"/);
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

t('Windows checkouts: CRLF files stay CRLF (LF files stay LF), and config paths use forward slashes', () => {
  const crlf = (s) => s.replace(/\n/g, '\r\n');
  const d = mk('crlf-next', { 'package.json': { dependencies: { next: '16' } }, 'app/layout.tsx': crlf('import "./globals.css"\n\nexport default function RootLayout({ children }) {\n  return (\n    <html>\n      <body>\n        {children}\n      </body>\n    </html>\n  )\n}\n') });
  const out = applyAndRead(planFor(d, 'web'), 'app/layout.tsx');
  assert.ok(!/(?<!\r)\n/.test(out), `every line ends in CRLF:\n${JSON.stringify(out)}`);
  assert.match(out, /import Script from "next\/script"\r\n/); assert.match(out, /<Script [^\r\n]+\/>\r\n {6}<\/body>/);
  const h = mk('crlf-html', { 'index.html': crlf('<html>\n  <head>\n    <title>x</title>\n  </head>\n</html>\n') });
  assert.equal(applyAndRead(planFor(h, 'h'), 'index.html'), crlf('<html>\n  <head>\n    <title>x</title>\n    <script src="http://localhost:4400/liquid.js" data-project="h" async></script>\n  </head>\n</html>\n'));
  const lf = mk('lf-html', { 'index.html': '<html>\n<head>\n</head>\n</html>\n' });
  assert.ok(!applyAndRead(planFor(lf, 'l'), 'index.html').includes('\r'), 'LF files get no CR');
  assert.equal(eolOf('a\r\nb\r\n'), '\r\n'); assert.equal(eolOf('a\r\nb\n'), '\n', 'mixed: LF'); assert.equal(eolOf(''), '\n');
  assert.equal(configPath('C:\\code\\shop', 'C:\\code\\shop\\apps\\web', path.win32), 'apps/web');
  assert.equal(configPath('C:\\code\\shop', 'C:\\code\\shop\\prisma\\dev.db', path.win32), 'prisma/dev.db');
  assert.equal(configPath('C:\\code\\shop', 'C:\\code\\shop', path.win32), '.');
  // the CLI appends to a CRLF .gitignore with CRLF
  const g = mk('crlf-gitignore', { 'index.html': '<html><head></head></html>', '.gitignore': 'node_modules\r\ndist\r\n' });
  const r = spawnSync(process.execPath, [CLI, 'init', '--yes', '--no-db'], { cwd: g, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(g, '.gitignore'), 'utf8'), 'node_modules\r\ndist\r\n.liquid/\r\n');
});

// ---------- round 5: getting Liquid into real projects ----------
const run = (dir, ...a) => spawnSync(process.execPath, [CLI, 'init', ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', LIQUID_CONFIG: '', LIQUID_CONFIG_JSON: '' } });
const html = (extra = '') => `<!doctype html>\n<html>\n  <head>\n    <title>x</title>${extra}\n  </head>\n  <body></body>\n</html>\n`;

t('server-rendered backends win over their asset package.json: Laravel (+ Inertia), Rails with vite_ruby, Django with Vite', () => {
  const lara = mk('r5-laravel', { artisan: '', 'composer.json': { require: { 'laravel/framework': '^11.0' } }, 'package.json': { devDependencies: { 'laravel-vite-plugin': '^1.0', vite: '^5.0' } }, 'vite.config.js': '', 'resources/views/layouts/app.blade.php': html('\n    @vite([])') });
  const lp = planFor(lara, 'shop');
  assert.equal(lp.app.stack, 'laravel'); assert.match(applyAndRead(lp, 'resources/views/layouts/app.blade.php'), /data-project="shop" @auth data-user-id/);
  const inertia = mk('r5-inertia', { artisan: '', 'package.json': { devDependencies: { '@inertiajs/react': '^2.0', react: '^19', vite: '^6', 'laravel-vite-plugin': '^1' } }, 'resources/views/app.blade.php': html('\n    @inertiaHead'), 'resources/views/layouts/guest.blade.php': html(), 'resources/js/app.tsx': '' });
  const ip = planFor(inertia, 'in');
  assert.equal(ip.app.label, 'Laravel + Inertia'); assert.equal(ip.edits[0].file, path.join(inertia, 'resources/views/app.blade.php'));
  const rails = mk('r5-rails-vite', { Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 8.0.1"\n', 'package.json': { devDependencies: { vite: '^5.4', 'vite-plugin-ruby': '^5.1' } }, 'app/views/layouts/application.html.erb': html() });
  assert.equal(detectApp(rails).stack, 'rails');
  const dj = mk('r5-django-vite', { 'manage.py': '', 'requirements.txt': 'Django==5.2\ndjango-vite\n', 'package.json': { devDependencies: { vite: '^5' } }, 'templates/base.html': html() });
  assert.equal(detectApp(dj).stack, 'django');
  // a backend that renders no pages, beside a SPA of its own: the SPA's index.html
  assert.equal(detectApp(mk('r5-rails-api', { Gemfile: "gem 'rails'", 'package.json': { dependencies: { react: '19', vite: '6' } }, 'index.html': html() })).stack, 'vite');
});

t('Next.js App Router: a multi-line last import, an existing next/script import under another name, a taken name, nonces', () => {
  const multi = mk('r5-next-multi', { 'package.json': { dependencies: { next: '15' } }, 'app/layout.tsx': 'import type { Metadata } from "next";\nimport {\n  ClerkProvider,\n  SignedIn, // the button\n} from "@clerk/nextjs";\n\nexport const metadata: Metadata = { title: "x" };\n\nexport default function RootLayout({ children }) {\n  return (\n    <html lang="en">\n      <body>\n        {children}\n      </body>\n    </html>\n  );\n}\n' });
  const out = applyAndRead(planFor(multi, 'm'), 'app/layout.tsx');
  assert.match(out, /\} from "@clerk\/nextjs";\nimport Script from "next\/script";\n\nexport const metadata/);
  assert.match(out, /\{children\}\n        <Script src="http:\/\/localhost:4400\/liquid\.js" data-project="m" strategy="afterInteractive" \/>/);
  const alias = mk('r5-next-alias', { 'package.json': { dependencies: { next: '15' } }, 'app/layout.tsx': 'import NextScript from "next/script";\nexport default function L({ children }) {\n  return (\n    <html>\n      <body>\n        {children}\n      </body>\n    </html>\n  );\n}\n' });
  const ao = applyAndRead(planFor(alias, 'a'), 'app/layout.tsx');
  assert.equal((ao.match(/from "next\/script"/g) || []).length, 1, 'no second import'); assert.match(ao, /<NextScript src="http:\/\/localhost:4400\/liquid\.js"/);
  const taken = mk('r5-next-taken', { 'package.json': { dependencies: { next: '15' } }, 'app/layout.jsx': 'import Script from "./Script"\nexport default function L({ children }) { return <html><body>{children}<Script /></body></html> }\n' });
  const to = applyAndRead(planFor(taken, 't'), 'app/layout.jsx');
  assert.match(to, /^import Script from "\.\/Script"\nimport LiquidNextScript from "next\/script"\n/); assert.match(to, /<LiquidNextScript src=/);
  const csp = mk('r5-next-csp', { 'package.json': { dependencies: { next: '15' } }, 'middleware.ts': 'requestHeaders.set("x-nonce", nonce); response.headers.set("Content-Security-Policy", csp);', 'app/layout.tsx': 'import { headers } from "next/headers";\nexport default async function L({ children }) {\n  const nonce = (await headers()).get("x-nonce") ?? undefined;\n  return <html><body>{children}</body></html>;\n}\n' });
  const cp = planFor(csp, 'c');
  assert.match(applyAndRead(cp, 'app/layout.tsx'), /<Script src="http:\/\/localhost:4400\/liquid\.js" data-project="c" nonce=\{nonce\} strategy="afterInteractive" \/>/);
  assert.ok(cp.manual.some((m) => /Content-Security-Policy: allow http:\/\/localhost:4400 in script-src, connect-src and font-src/.test(m)));
  const unread = mk('r5-next-csp2', { 'package.json': { dependencies: { next: '15' } }, 'middleware.ts': 'h.set("x-nonce", n)', 'app/layout.tsx': 'export default function L({ children }) { return <html><body>{children}</body></html> }\n' });
  assert.ok(planFor(unread, 'u').manual.some((m) => /pass nonce=\{\(await headers\(\)\)\.get\("x-nonce"\)/.test(m)));
  const intl = mk('r5-next-intl', { 'package.json': { dependencies: { next: '15', 'next-intl': '4' } }, 'src/app/[locale]/layout.tsx': 'export default function L({ children }) {\n  return (\n    <html>\n      <body>\n        {children}\n      </body>\n    </html>\n  );\n}\n' });
  assert.match(applyAndRead(planFor(intl, 'i'), 'src/app/[locale]/layout.tsx'), /^import Script from "next\/script";\n[\s\S]*<Script src=/);
  assert.equal(importsEnd('"use client";\nimport a from "a"\nimport "./x.css";\n// c\nconst y = <div>Don\'t</div>'), '"use client";\nimport a from "a"\nimport "./x.css";'.length);
  assert.equal(importsEnd('const x = 1;\nimport("y")'), 0);
});

t('init keeps an existing liquid.config.mjs/.js/.json and uses its project ids', () => {
  const mjs = mk('r5-cfg-mjs', { 'index.html': html(), 'liquid.config.mjs': 'export default { project: "shop-prod", identity: { mode: "signed", secret: "env:LIQUID_SECRET" } };\n' });
  const r = run(mjs, '--yes', '--no-db');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(mjs, 'liquid.config.json')), 'no JSON config next to the .mjs (it would be loaded first)');
  assert.match(fs.readFileSync(path.join(mjs, 'index.html'), 'utf8'), /data-project="shop-prod"/);
  assert.match(r.stdout, /Kept your liquid\.config\.mjs/);
  const js = mk('r5-cfg-json', { 'index.html': html(), 'liquid.config.json': JSON.stringify({ project: 'shop-prod' }) });
  run(js, '--yes', '--no-db');
  assert.match(fs.readFileSync(path.join(js, 'index.html'), 'utf8'), /data-project="shop-prod"/);
  const mono = mk('r5-cfg-mono', { 'package.json': { private: true, workspaces: ['apps/*'] }, 'apps/web/package.json': { name: 'web', dependencies: { vue: '3' } }, 'apps/web/index.html': html(), 'apps/admin/package.json': { name: 'admin', dependencies: { vue: '3' } }, 'apps/admin/index.html': html(), 'liquid.config.json': JSON.stringify({ projects: { storefront: { source: { root: 'apps/web' } }, backoffice: { source: { root: './apps/admin' } } } }) });
  run(mono, '--yes', '--no-db');
  assert.match(fs.readFileSync(path.join(mono, 'apps/web/index.html'), 'utf8'), /data-project="storefront"/);
  assert.match(fs.readFileSync(path.join(mono, 'apps/admin/index.html'), 'utf8'), /data-project="backoffice"/);
});

t('--server as typed: localhost:5000 and 5000 become http://localhost:5000, and the port goes in the config', () => {
  assert.equal(normaliseServer('localhost:5000'), 'http://localhost:5000'); assert.equal(normaliseServer('5000'), 'http://localhost:5000');
  assert.equal(normaliseServer('https://liquid.example.com/'), 'https://liquid.example.com'); assert.equal(normaliseServer('https://app.example.com/liquid/'), 'https://app.example.com/liquid');
  assert.throws(() => normaliseServer('ftp://x'), /http\(s\) URL/);
  const d = mk('r5-server', { 'index.html': html() });
  assert.equal(run(d, '--yes', '--no-db', '--server', 'localhost:5000').status, 0);
  assert.match(fs.readFileSync(path.join(d, 'index.html'), 'utf8'), /src="http:\/\/localhost:5000\/liquid\.js"/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'liquid.config.json'), 'utf8')).port, 5000);
});

t('static site generators: Hugo and Jekyll templates, a Hexo injector; never generated or gitignored output', () => {
  const hugo = mk('r5-hugo', { 'hugo.toml': "theme = 'ananke'\n", '.gitignore': '/public/\n', 'public/index.html': html(), 'content/a.md': '', 'layouts/_default/baseof.html': html('\n    {{ partial "head.html" . }}'), 'layouts/partials/head.html': '<meta charset="utf-8">\n' });
  const hp = planFor(hugo, 'h');
  assert.equal(hp.app.stack, 'hugo'); assert.deepEqual(hp.edits.map((e) => path.relative(hugo, e.file)), [path.join('layouts', '_default', 'baseof.html')]);
  const themeOnly = mk('r5-hugo-theme', { 'hugo.toml': 'theme = "ananke"\n', 'content/a.md': '' });
  const tp = planFor(themeOnly, 'h');
  assert.equal(path.relative(themeOnly, tp.edits[0].file), path.join('layouts', 'partials', 'head-additions.html')); assert.ok(tp.edits[0].create);
  applyEdits(tp.edits); assert.match(fs.readFileSync(tp.edits[0].file, 'utf8'), /liquid\.js/);
  const unknownTheme = planFor(mk('r5-hugo-other', { 'hugo.toml': 'theme = "zen"\n', 'content/a.md': '', archetypes: '' }), 'h');
  assert.match(unknownTheme.edits[0].file, /liquid\.html$/); assert.match(unknownTheme.manual[0], /partial "liquid\.html"/);
  const hexo = mk('r5-hexo', { 'package.json': { dependencies: { hexo: '^7' } }, '_config.yml': 'theme: landscape\n', 'public/index.html': html() });
  const xp = planFor(hexo, 'x');
  assert.equal(xp.app.stack, 'hexo'); assert.match(xp.edits[0].next, /hexo\.extend\.injector\.register\('head_end', '<script src="http:\/\/localhost:4400\/liquid\.js" data-project="x" async><\/script>', 'default'\)/);
  const jek = mk('r5-jekyll', { '_config.yml': 'theme: minima\n', Gemfile: 'gem "jekyll"\n', '_site/index.html': html(), '_layouts/default.html': html(), 'index.html': '---\nlayout: default\n---\n' });
  const jp = planFor(jek, 'j');
  assert.equal(jp.app.stack, 'jekyll'); assert.deepEqual(jp.edits.map((e) => path.relative(jek, e.file)), [path.join('_layouts', 'default.html')]);
  assert.match(planFor(mk('r5-jekyll-minima', { '_config.yml': 'theme: minima\n', '_posts/a.md': '' }), 'j').edits[0].file, /_includes[\\/]custom-head\.html$/);
  // plain HTML whose public/ is build output (gitignored)
  const st = planFor(mk('r5-static-ignored', { '.gitignore': 'public\n', 'public/index.html': html() }), 's');
  assert.equal(st.edits.length, 0);
});

t('WordPress (classic, block, a whole install), Shopify, ASP.NET, Spring, Eleventy, Ember, TanStack Start, SolidStart', () => {
  const wp = mk('r5-wp', { 'style.css': '/*\nTheme Name: Acme\n*/\n', 'functions.php': "<?php\nadd_action('init', 'x');\n?>\n", 'header.php': html(), 'package.json': { devDependencies: { '@wordpress/scripts': '30' } } });
  const wpp = planFor(wp, 'acme');
  assert.equal(wpp.app.stack, 'wordpress');
  const fn = applyAndRead(wpp, 'functions.php');
  assert.match(fn, /add_action\('init', 'x'\);\n\n\/\/ Liquid[\s\S]*wp_enqueue_script\('liquid', 'http:\/\/localhost:4400\/liquid\.js', \[\], null, \['strategy' => 'async'\]\);[\s\S]*data-project="acme"[\s\S]*\}, 10, 2\);\n\?>\n$/);
  assert.equal(planFor(wp, 'acme').edits[0].skip, 'already loads Liquid');
  const block = mk('r5-wp-block', { 'style.css': '/*\nTheme Name: Blocks\n*/', 'theme.json': '{}', 'templates/index.html': '' });
  const bp = planFor(block, 'b');
  assert.equal(bp.app.label, 'WordPress (block theme)'); assert.ok(bp.edits[0].create); assert.match(bp.edits[0].next, /^<\?php\n\n\/\/ Liquid/);
  const site = planFor(mk('r5-wp-site', { 'wp-config.php': '<?php', 'wp-content/themes/x/style.css': '' }), 's');
  assert.match(site.edits[0].file, /wp-content[\\/]mu-plugins[\\/]liquid\.php$/); assert.match(site.edits[0].next, /Plugin Name: Liquid/);
  const shop = mk('r5-shopify', { 'layout/theme.liquid': html('\n    {{ content_for_header }}'), 'config/settings_schema.json': '[]', 'sections/header.liquid': '' });
  const sp = planFor(shop, 'store');
  assert.match(applyAndRead(sp, 'layout/theme.liquid'), /data-project="store"\{% if customer %\} data-user-id="\{\{ customer\.id \}\}" data-user-email="\{\{ customer\.email \}\}"\{% endif %\} async><\/script>/);
  const asp = mk('r5-aspnet', { 'Acme.Web.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>', 'Views/Shared/_Layout.cshtml': html(), 'Components/App.razor': html('\n    <HeadOutlet />') });
  const ap = planFor(asp, 'acme');
  assert.equal(ap.edits.length, 2);
  assert.match(applyAndRead(ap, 'Views/Shared/_Layout.cshtml'), /data-user-id="@\(User\.FindFirst\(System\.Security\.Claims\.ClaimTypes\.NameIdentifier\)\?\.Value\)"/);
  assert.match(fs.readFileSync(path.join(asp, 'Components/App.razor'), 'utf8'), /<HeadOutlet \/>\n    <script src="http:\/\/localhost:4400\/liquid\.js" data-project="acme" async><\/script>/);
  const spring = mk('r5-spring', { 'pom.xml': '<artifactId>spring-boot-starter-thymeleaf</artifactId>', 'src/main/resources/templates/layout.html': html(), 'src/main/resources/templates/index.html': '<html layout:decorate="~{layout}"><head><title>Home</title></head><body></body></html>', 'target/classes/templates/layout.html': html() });
  assert.deepEqual(planFor(spring, 'sp').edits.map((e) => path.relative(spring, e.file)), [path.join('src', 'main', 'resources', 'templates', 'layout.html')]);
  const ele = mk('r5-eleventy', { 'package.json': { devDependencies: { '@11ty/eleventy': '3' } }, '_includes/layouts/base.njk': html(), '_site/index.html': html() });
  assert.deepEqual(planFor(ele, 'e').edits.map((e) => path.relative(ele, e.file)), [path.join('_includes', 'layouts', 'base.njk')]);
  assert.equal(planFor(mk('r5-ember', { 'package.json': { devDependencies: { 'ember-cli': '6', 'ember-source': '6' } }, 'app/index.html': html('\n    {{content-for "head"}}') }), 'em').edits.length, 1);
  const tss = mk('r5-tanstack', { 'package.json': { dependencies: { '@tanstack/react-start': '1', react: '19' }, devDependencies: { vite: '7' } }, 'src/routes/__root.tsx': 'function D() {\n  return (\n    <html>\n      <head>\n        <HeadContent />\n      </head>\n    </html>\n  )\n}\n' });
  assert.match(applyAndRead(planFor(tss, 'ts'), 'src/routes/__root.tsx'), /<HeadContent \/>\n        <script src="http:\/\/localhost:4400\/liquid\.js" data-project="ts" async \/>/);
  const solid = mk('r5-solidstart', { 'package.json': { dependencies: { '@solidjs/start': '1', 'solid-js': '1' } }, 'src/entry-server.tsx': 'x(<html>\n  <head>\n    {assets}\n  </head>\n</html>)\n' });
  assert.equal(planFor(solid, 'so').app.stack, 'solidstart'); assert.equal(planFor(solid, 'so').edits.length, 1);
});

t('an unrecognised top level with frontend/ and backend/ folders: each is looked at', () => {
  const d = mk('r5-polyglot', { 'README.md': '', 'docker-compose.yml': '', 'frontend/package.json': { name: 'frontend', dependencies: { react: '19' }, devDependencies: { vite: '6' } }, 'frontend/index.html': html(), 'backend/manage.py': '', 'backend/requirements.txt': 'Django\n' });
  const r = detectApps(d);
  assert.equal(r.monorepo, true); assert.deepEqual(r.apps.map((a) => `${path.basename(a.dir)}:${a.stack}`).sort(), ['backend:django', 'frontend:vite']);
});

t('Next.js Pages Router: <Head /> is opened up; without a _document, Next\'s standard one is created', () => {
  const p = mk('r5-pages', { 'package.json': { dependencies: { next: '15' } }, 'pages/_document.tsx': 'export default function D() {\n  return (\n    <Html>\n      <Head />\n      <body />\n    </Html>\n  );\n}\n' });
  assert.match(applyAndRead(planFor(p, 'pg'), 'pages/_document.tsx'), /\n      <Head>\n        <script src="http:\/\/localhost:4400\/liquid\.js" data-project="pg" async \/>\n      <\/Head>\n      <body \/>/);
  const none = mk('r5-pages-nodoc', { 'package.json': { dependencies: { next: '15' } }, 'pages/_app.tsx': 'export default function App() {}', 'pages/index.tsx': '' });
  const np = planFor(none, 'nd');
  assert.ok(np.edits[0].create); assert.equal(np.edits[0].file, path.join(none, 'pages/_document.tsx'));
  assert.match(applyAndRead(np, 'pages/_document.tsx'), /import \{ Html, Head, Main, NextScript \} from "next\/document";[\s\S]*<Head>\n        <script src="http:\/\/localhost:4400\/liquid\.js" data-project="nd" async \/>\n      <\/Head>[\s\S]*<NextScript \/>/);
  assert.equal(planFor(none, 'nd').edits[0].skip, 'already loads Liquid');
  assert.match(planFor(mk('r5-pages-js', { 'package.json': { dependencies: { next: '15' } }, 'src/pages/index.js': '' }), 'j').edits[0].file, /src[\\/]pages[\\/]_document\.js$/);
});

t('Phoenix: deps/ and _build/ are never searched; the app\'s root layout is used', () => {
  const d = mk('r5-phx', { 'mix.exs': 'defp deps, do: [{:phoenix, "~> 1.7"}]', 'deps/ash_admin/lib/ash_admin/components/layouts/root.html.heex': html(), '_build/dev/root.html.heex': html(), 'lib/shop_web/components/layouts/root.html.heex': html() });
  assert.deepEqual(planFor(d, 'p').edits.map((e) => path.relative(d, e.file)), [path.join('lib', 'shop_web', 'components', 'layouts', 'root.html.heex')]);
});

t('monorepos and pages: pnpm packages/** at any depth, Nx APIs left alone, Vite multi-page, Django/Flask base templates', () => {
  const pn = mk('r5-pnpm', { 'package.json': { private: true }, 'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/**'\n", 'apps/api/package.json': { name: 'api', scripts: { dev: 'tsx watch src/index.ts' }, dependencies: { express: '5' } }, 'packages/frontends/storefront/package.json': { name: '@acme/storefront', scripts: { dev: 'next dev' }, dependencies: { next: '15' } }, 'packages/frontends/storefront/app/layout.tsx': '<html><body></body></html>', 'packages/shared/utils/package.json': { name: 'utils', main: 'index.js' } });
  assert.deepEqual(detectApps(pn).apps.map((a) => `${a.name}:${a.stack}`), ['storefront:next']);
  const nx = mk('r5-nx', { 'nx.json': {}, 'package.json': { dependencies: { '@angular/core': '19', '@nestjs/core': '11', next: '15' } }, 'apps/api/project.json': { projectType: 'application', targets: { build: { executor: '@nx/webpack:webpack', options: { target: 'node' } }, serve: { executor: '@nx/js:node' } } }, 'apps/api/src/main.ts': '', 'apps/admin/project.json': { projectType: 'application', targets: { build: { executor: '@angular-devkit/build-angular:application' } } }, 'apps/admin/src/index.html': html(), 'apps/admin/src/main.ts': '' });
  assert.deepEqual(detectApps(nx).apps.map((a) => `${path.basename(a.dir)}:${a.stack}`), ['admin:angular']);
  assert.equal(detectApp(path.join(nx, 'apps/api'), { '@angular/core': '19', '@nestjs/core': '11' }).label, 'NestJS API');
  const mpa = mk('r5-mpa', { 'package.json': { devDependencies: { vite: '6' } }, 'index.html': html(), 'about.html': html(), 'admin/index.html': html(), 'vite.config.js': "export default defineConfig({ build: { rollupOptions: { input: { main: resolve(__dirname, 'index.html'), admin: resolve(__dirname, 'admin/index.html'), about: resolve(__dirname, 'about.html') } } } });" });
  assert.deepEqual(planFor(mpa, 'm').edits.map((e) => path.relative(mpa, e.file)).sort(), ['about.html', path.join('admin', 'index.html'), 'index.html']);
  const pages = mk('r5-mpa2', { 'package.json': { devDependencies: { vite: '6' } }, 'index.html': html(), 'pricing.html': html() });
  assert.equal(planFor(pages, 'p').edits.length, 2);
  const dj = mk('r5-dj-generic', { 'manage.py': '', 'catalog/templates/base_generic.html': html(), 'catalog/templates/catalog/book_list.html': '{% extends "base_generic.html" %}', 'catalog/templates/catalog/print.html': html() });
  assert.deepEqual(planFor(dj, 'd').edits.map((e) => path.basename(e.file)), ['base_generic.html']);
  assert.match(planFor(mk('r5-dj-admin', { 'manage.py': '', 'requirements.txt': 'django\n', 'site/settings.py': '' }), 'd').manual[0], /admin\/base_site\.html/);
  const fl = mk('r5-flask', { 'requirements.txt': 'flask\n', 'templates/base.html': html(), 'templates/email/receipt.html': html(), 'templates/index.html': '{% extends "base.html" %}' });
  assert.deepEqual(planFor(fl, 'f').edits.map((e) => path.basename(e.file)), ['base.html']);
});

t('CSP nonces: SvelteKit %sveltekit.nonce%, the Rails nonce helper, and a reminder to allow Liquid\'s server', () => {
  const kit = mk('r5-kit-csp', { 'package.json': { devDependencies: { '@sveltejs/kit': '2' } }, 'svelte.config.js': "export default { kit: { csp: { mode: 'nonce', directives: { 'script-src': ['self'] } } } };", 'src/app.html': html('\n    %sveltekit.head%') });
  const kp = planFor(kit, 'k');
  assert.match(applyAndRead(kp, 'src/app.html'), /data-project="k" nonce="%sveltekit\.nonce%" async/); assert.ok(kp.manual.some((m) => /script-src, connect-src and font-src/.test(m)));
  assert.doesNotMatch(applyAndRead(planFor(mk('r5-kit', { 'package.json': { devDependencies: { '@sveltejs/kit': '2' } }, 'src/app.html': html() }), 'k'), 'src/app.html'), /nonce/);
  const rails = mk('r5-rails-csp', { Gemfile: "gem 'rails'", 'app/views/layouts/application.html.erb': html(), 'config/initializers/content_security_policy.rb': 'Rails.application.configure do\n  config.content_security_policy do |policy|\n    policy.script_src :self\n  end\n  config.content_security_policy_nonce_generator = ->(request) { request.session.id.to_s }\nend\n' });
  const rp = planFor(rails, 'r');
  assert.match(applyAndRead(rp, 'app/views/layouts/application.html.erb'), /data-project="r" nonce="<%= content_security_policy_nonce %>"/); assert.ok(rp.manual.some((m) => /Content-Security-Policy/.test(m)));
  const plain = mk('r5-rails-nocsp', { Gemfile: "gem 'rails'", 'app/views/layouts/application.html.erb': html(), 'config/initializers/content_security_policy.rb': '# Rails.application.configure do\n#   config.content_security_policy_nonce_generator = ->(request) { 1 }\n# end\n' });
  const pp = planFor(plain, 'r');
  assert.doesNotMatch(applyAndRead(pp, 'app/views/layouts/application.html.erb'), /nonce/); assert.equal(pp.manual.length, 0);
});

t('"already loads Liquid" means a script for it (or the adapters), not a mention in a comment', () => {
  assert.equal(loadsLiquid('<!-- TODO: evaluate /liquid.js later -->'), false);
  assert.equal(loadsLiquid('<script src="https://l.example.com/liquid.js?v=1" async></script>'), true);
  assert.equal(loadsLiquid('import { LiquidScript } from "useliquid/next"'), true);
  const d = mk('r5-comment', { 'package.json': { dependencies: { react: '19', vite: '6' } }, 'index.html': html('\n    <!-- TODO: evaluate /liquid.js later -->') });
  assert.equal(planFor(d, 'c').edits[0].added.length, 1);
});

console.log(`install: ${n} groups passed${process.exitCode ? ' (with failures)' : ''}`);
