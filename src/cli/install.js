// `liquid init`: find every app in the folder (monorepos included), work out where Liquid's script tag
// belongs for each stack, and plan exact edits. Nothing is written until the plan is shown and accepted.
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';

// Dependencies, build output and caches: never searched, never edited (a static site generator's public/ is handled per
// stack, and anything the project's .gitignore lists is skipped too).
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', 'env', '__pycache__', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '.output', 'vendor', 'site-packages', '.liquid', 'coverage', 'tmp', 'public/build', '_site', 'deps', '_build', 'target', 'bin', 'obj', 'out', '.cache', '.docusaurus', '.vercel', '.netlify', '.turbo', 'storybook-static', 'resources/_gen']);

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };
const exists = (f) => { try { fs.accessSync(f); return true; } catch (_) { return false; } };
const isDir = (f) => { try { return fs.statSync(f).isDirectory(); } catch (_) { return false; } };
const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const first = (dir, list) => list.map((f) => path.join(dir, f)).find(exists) || null;
const ls = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; } };

function walk(dir, { match, maxDepth = 6, limit = 400 } = {}, depth = 0, out = []) {
  if (depth > maxDepth || out.length >= limit) return out;
  for (const e of ls(dir)) {
    if (e.name.startsWith('.') && e.name !== '.env') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full, { match, maxDepth, limit }, depth + 1, out); }
    else if (match(full, e.name)) out.push(full);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- .gitignore ----------
// Files the project ignores are generated (a static site's public/, _site/) or private: Liquid never edits them.
// A small reading of .gitignore (patterns, directories, anchors, * and **), in the app's folder and its parents up to
// the repository root.
function ignoreRules(base) {
  const text = read(path.join(base, '.gitignore'));
  if (!text) return [];
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('!')).map((l) => {
    const dirOnly = l.endsWith('/'); let p = l.replace(/\/+$/, '');
    const anchored = p.includes('/'); p = p.replace(/^\//, '');
    const re = new RegExp(`^${p.split('**').map((s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('.*')}$`);
    return { base, re, anchored, dirOnly };
  });
}
export function ignoredIn(dir) {
  const rules = [];
  let d = path.resolve(dir);
  for (let i = 0; i < 6; i++) {
    rules.push(...ignoreRules(d));
    if (exists(path.join(d, '.git'))) break;
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return (file) => rules.some((r) => {
    const rel = path.relative(r.base, file).split(path.sep);
    if (rel[0] === '..' || path.isAbsolute(rel[0])) return false;
    for (let i = 0; i < rel.length; i++) {
      const dirPart = i < rel.length - 1;
      if (r.dirOnly && !dirPart) continue;
      if (r.anchored ? r.re.test(rel.slice(0, i + 1).join('/')) : r.re.test(rel[i])) return true;
    }
    return false;
  });
}

// ---------- monorepos ----------
function workspaceGlobs(dir) {
  const pkg = json(path.join(dir, 'package.json'));
  let globs = [];
  if (pkg && pkg.workspaces) globs = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces.packages || [];
  const pnpm = read(path.join(dir, 'pnpm-workspace.yaml'));
  if (pnpm) for (const m of pnpm.matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*$/gm)) globs.push(m[1]);
  if (!globs.length && (exists(path.join(dir, 'turbo.json')) || exists(path.join(dir, 'nx.json')) || exists(path.join(dir, 'lerna.json')))) globs = ['apps/*', 'packages/*'];
  return globs.filter((g) => !g.startsWith('!'));
}

// "apps/*" is one level; "packages/**" is every folder below that holds a package.json (pnpm's nested layouts).
function expandGlob(dir, glob) {
  const subdirs = (b) => ls(b).filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')).map((e) => path.join(b, e.name));
  let bases = [dir];
  for (const part of glob.split('/').filter((p) => p && p !== '.')) {
    const next = [];
    for (const b of bases) {
      if (part === '**') {
        const all = []; const deep = (x, n) => { for (const s of subdirs(x)) { all.push(s); if (n < 4) deep(s, n + 1); } };
        deep(b, 0); next.push(...all.filter((x) => exists(path.join(x, 'package.json'))));
      } else if (part.includes('*')) {
        const re = new RegExp(`^${part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
        next.push(...subdirs(b).filter((x) => re.test(path.basename(x))));
      } else if (exists(path.join(b, part))) next.push(path.join(b, part));
    }
    bases = next;
  }
  return bases;
}

// ---------- stack detection ----------
const NX_API = /@nx\/js:node|@nrwl\/js:node|@nx\/node|@nrwl\/node|@nx\/nest|@nrwl\/nest|"target":\s*"node"/;
const HTML_TEMPLATE = /\.(html?|jinja2?|j2|tmpl|gohtml|njk|liquid|hbs|ejs|ftlh?|mustache|jte|peb|webc|pug)$/;

export function detectApp(dir, inherited = null) {
  const pkg = json(path.join(dir, 'package.json'));
  const has = (f) => exists(path.join(dir, f));
  const text = (f) => read(path.join(dir, f)) || '';
  // Nx and Angular CLI workspaces keep dependencies in the root package.json, not in each app's folder.
  const deps = { ...(inherited || {}), ...(pkg ? { ...pkg.dependencies, ...pkg.devDependencies } : {}) };
  if (inherited && !pkg) {
    // Root dependencies list every framework in the workspace: this folder's own files say which one it is.
    const looksNext = ['next.config.js', 'next.config.mjs', 'next.config.ts'].some(has) || ((has('app') || has('pages') || has('src/app') || has('src/pages')) && !has('src/index.html') && !has('index.html'));
    if (!looksNext) delete deps.next;
    if (!(has('angular.json') || has('src/app/app.module.ts') || has('src/app/app.config.ts') || has('src/app/app.component.ts') || (has('src/main.ts') && has('src/index.html')))) delete deps['@angular/core'];
  }
  const name = (pkg && pkg.name ? String(pkg.name).split('/').pop() : path.basename(dir)).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'app';
  const base = { dir, name };
  const nxProject = json(path.join(dir, 'project.json'));
  if (nxProject && nxProject.projectType === 'application') {
    const executors = JSON.stringify(nxProject.targets || {});
    // An API (Node, Nest) has no pages to put a script tag in, whatever the workspace's front-end dependencies say.
    if (NX_API.test(executors) && !/@nx\/(next|angular|vite|remix|react|vue)|@angular/.test(executors)) return { ...base, stack: 'api', label: deps['@nestjs/core'] ? 'NestJS API' : 'Node API' };
    if (/@nx\/next|@nrwl\/next/.test(executors)) deps.next ||= '*';
    else if (/@nx\/angular|@angular-devkit\/build-angular|@angular\/build/.test(executors)) deps['@angular/core'] ||= '*';
    else if (/@nx\/remix/.test(executors)) deps['@remix-run/react'] ||= '*';
    else if (/@nx\/vite|@nx\/webpack|@nx\/rspack/.test(executors)) deps.vite ||= '*';
  }
  const pyText = ['requirements.txt', 'requirements/base.txt', 'requirements/production.txt', 'pyproject.toml', 'Pipfile'].map((f) => text(f)).join('\n').toLowerCase();
  // A JS front end of its own (a Vite/SPA entry page) beside a backend: used when the backend renders no pages.
  const ownsHtml = has('index.html') || has('src/index.html');

  // 1. Server-rendered backends own the page even when they also have a package.json for their assets
  //    (laravel-vite-plugin, vite-plugin-ruby, django-vite, esbuild, Tailwind): the tag goes in their layouts.
  const composer = json(path.join(dir, 'composer.json'));
  if (has('artisan') || (composer && composer.require && composer.require['laravel/framework'])) {
    if (has('resources/views') || !ownsHtml) return { ...base, stack: 'laravel', label: deps['@inertiajs/react'] || deps['@inertiajs/vue3'] || deps['@inertiajs/svelte'] ? 'Laravel + Inertia' : 'Laravel', inertia: !!(deps['@inertiajs/react'] || deps['@inertiajs/vue3'] || deps['@inertiajs/svelte'] || /@inertia\b/.test(text('resources/views/app.blade.php'))) };
  }
  if (/^\s*gem\s+['"]rails['"]/m.test(text('Gemfile'))) {
    if (has('app/views/layouts') || !ownsHtml) return { ...base, stack: 'rails', label: 'Rails' };
  }
  if (has('manage.py') || /\bdjango\b/.test(pyText)) {
    const templates = walk(dir, { match: (f) => f.endsWith('.html') && f.includes(`${path.sep}templates${path.sep}`), maxDepth: 5, limit: 1 });
    if (templates.length || !ownsHtml) return { ...base, stack: 'django', label: pyText.includes('wagtail') ? 'Django + Wagtail' : 'Django', wagtail: pyText.includes('wagtail') };
  }
  if (has('mix.exs')) return { ...base, stack: 'phoenix', label: 'Phoenix' };
  if (/Theme Name\s*:/i.test(text('style.css').slice(0, 2000))) return { ...base, stack: 'wordpress', label: has('theme.json') && (has('templates') || has('parts')) ? 'WordPress (block theme)' : 'WordPress (theme)', kind: 'theme' };
  if (has('wp-config.php') || has('wp-content/themes')) return { ...base, stack: 'wordpress', label: 'WordPress', kind: 'site' };
  if (has('layout/theme.liquid') && (has('config/settings_schema.json') || has('sections') || has('templates'))) return { ...base, stack: 'shopify', label: 'Shopify theme' };
  const csproj = ls(dir).find((e) => e.isFile() && e.name.endsWith('.csproj'));
  if (csproj && /Microsoft\.NET\.Sdk\.(Web|Razor|BlazorWebAssembly)/.test(text(csproj.name))) return { ...base, stack: 'aspnet', label: has('Components/App.razor') ? 'ASP.NET Core (Blazor)' : 'ASP.NET Core' };
  if (/spring-boot|thymeleaf/.test(text('pom.xml') + text('build.gradle') + text('build.gradle.kts'))) return { ...base, stack: 'spring', label: 'Spring Boot' };
  // 2. Static site generators: their templates, never the generated output.
  if (['hugo.toml', 'hugo.yaml', 'hugo.yml', 'hugo.json'].some(has) || (['config.toml', 'config.yaml', 'config.yml'].some(has) && (has('archetypes') || (has('content') && (has('layouts') || has('themes')))))) return { ...base, stack: 'hugo', label: 'Hugo' };
  if (deps.hexo || (has('_config.yml') && has('scaffolds') && has('source'))) return { ...base, stack: 'hexo', label: 'Hexo' };
  if (has('_config.yml') && (/jekyll|github-pages/.test(text('Gemfile')) || has('_layouts') || has('_includes') || has('_posts'))) return { ...base, stack: 'jekyll', label: 'Jekyll' };
  if (deps['@11ty/eleventy']) return { ...base, stack: 'eleventy', label: 'Eleventy' };
  // 3. JavaScript frameworks.
  if (deps['@medusajs/medusa'] || deps['@medusajs/framework']) return { ...base, stack: 'medusa', label: 'Medusa (admin)' };
  if (deps.next) return { ...base, stack: 'next', label: has('app') || has('src/app') ? 'Next.js (App Router)' : 'Next.js (Pages Router)', router: has('app') || has('src/app') ? 'app' : 'pages' };
  if (deps.nuxt) return { ...base, stack: 'nuxt', label: 'Nuxt' };
  if (deps['@sveltejs/kit']) return { ...base, stack: 'sveltekit', label: 'SvelteKit' };
  if (deps['@remix-run/react'] || deps['@react-router/dev']) return { ...base, stack: 'remix', label: deps['@react-router/dev'] ? 'React Router' : 'Remix' };
  if (deps['@tanstack/react-start'] || deps['@tanstack/start'] || deps['@tanstack/solid-start']) return { ...base, stack: 'tanstack', label: 'TanStack Start' };
  if (deps['@solidjs/start']) return { ...base, stack: 'solidstart', label: 'SolidStart' };
  if (deps['@docusaurus/core']) return { ...base, stack: 'docusaurus', label: 'Docusaurus' };
  if (deps.gatsby) return { ...base, stack: 'gatsby', label: 'Gatsby' };
  if (deps.astro) return { ...base, stack: 'astro', label: 'Astro' };
  if ((deps['ember-cli'] || deps['ember-source']) && has('app/index.html')) return { ...base, stack: 'ember', label: 'Ember' };
  if (deps['@angular/core']) return { ...base, stack: 'angular', label: 'Angular' };
  if (deps['@builder.io/qwik']) return { ...base, stack: 'vite', label: 'Qwik' };
  if (deps['solid-js'] || deps.vue || deps.svelte || deps.lit || deps.preact || deps.react || deps.vite) {
    const fw = deps['solid-js'] ? 'Solid' : deps.vue ? 'Vue' : deps.svelte ? 'Svelte' : deps.lit ? 'Lit' : deps.preact ? 'Preact' : deps.react ? 'React' : 'Vite';
    if (deps['react-scripts']) return { ...base, stack: 'cra', label: 'Create React App' };
    if (has('index.html') || has('src/index.html')) return { ...base, stack: 'vite', label: fw === 'Vite' ? 'Vite' : `${fw} (Vite)` };
    if (has('public/index.html')) return { ...base, stack: 'cra', label: fw };
    if (deps.express || deps.fastify || deps.koa || deps.hono) return { ...base, stack: 'node', label: `${fw} + Node server` };
    return { ...base, stack: 'vite', label: fw };
  }
  if (deps.express || deps.fastify || deps.koa || deps.hono || deps['@nestjs/core']) return { ...base, stack: 'node', label: deps['@nestjs/core'] ? 'NestJS' : 'Node server' };
  if (pyText.includes('streamlit')) return { ...base, stack: 'streamlit', label: 'Streamlit' };
  if (pyText.includes('flask')) return { ...base, stack: 'flask', label: 'Flask' };
  if (pyText.includes('fastapi')) return { ...base, stack: 'fastapi', label: 'FastAPI' };
  if (/^\s*gem\s+['"]rails['"]/m.test(text('Gemfile'))) return { ...base, stack: 'rails', label: 'Rails' };
  if (has('go.mod')) return { ...base, stack: 'go', label: 'Go' };
  if (has('index.html') || has('public/index.html')) return { ...base, stack: 'html', label: 'Static HTML' };
  return { ...base, stack: 'unknown', label: 'Unknown' };
}

// A package that is a library (a design system, shared components) rather than an app someone opens in a browser:
// it publishes entry points and has no way to run itself.
function isLibrary(dir) {
  const pkg = json(path.join(dir, 'package.json'));
  const nx = json(path.join(dir, 'project.json'));
  if (nx && nx.projectType === 'library') return true;
  if (nx && nx.projectType === 'application') return false;
  if (!pkg) return false;
  const scripts = pkg.scripts || {};
  const runs = /\b(next|vite|nuxt|astro|remix|react-scripts|ng|webpack(-dev-server)?|parcel|rsbuild|svelte-kit|gatsby|docusaurus|react-router)\b[^&|;]*\b(dev|start|serve|develop)\b|\b(dev|start|serve)\b.*\b(server|serve)\b/.test(`${scripts.dev || ''} ${scripts.start || ''} ${scripts.serve || ''}`);
  const entry = pkg.main || pkg.module || pkg.exports || pkg.types || pkg.typings;
  const page = ['index.html', 'src/index.html', 'public/index.html', 'app', 'src/app', 'pages', 'src/pages', 'src/app.html', 'app.vue', 'src/routes', 'routes'].some((f) => exists(path.join(dir, f)))
    || /^(next|nuxt|astro|svelte|vite|remix|gatsby|docusaurus|angular|react-router)\.config\.|^angular\.json$/.test((() => { try { return fs.readdirSync(dir).join('\n'); } catch (_) { return ''; } })().split('\n').find((f) => /^(next|nuxt|astro|svelte|vite|remix|gatsby|docusaurus|react-router)\.config\.|^angular\.json$/.test(f)) || '');
  if (!scripts.dev && !scripts.start && !scripts.serve && !page) return true; // nothing to run and no page: shared code
  return !!entry && !runs && !(page && (scripts.dev || scripts.start));
}

// Nx integrated repos (apps/*/project.json) and Angular CLI workspaces (angular.json "projects") list their apps
// themselves; the dependencies live in the root package.json.
function workspaceProjects(root) {
  const rootPkg = json(path.join(root, 'package.json')) || {};
  const rootDeps = { ...rootPkg.dependencies, ...rootPkg.devDependencies };
  const dirs = new Set();
  if (exists(path.join(root, 'nx.json'))) {
    for (const base of ['apps', 'packages', 'projects', '.']) {
      for (const d of expandGlob(root, base === '.' ? '*' : `${base}/*`)) { const pj = json(path.join(d, 'project.json')); if (pj && pj.projectType === 'application' && !/-e2e$/.test(path.basename(d))) dirs.add(d); }
    }
  }
  const ng = json(path.join(root, 'angular.json'));
  if (ng && ng.projects) for (const p of Object.values(ng.projects)) if (p && p.projectType === 'application') dirs.add(path.join(root, p.root || ''));
  return { dirs: Array.from(dirs), rootDeps };
}

const hasPages = (a) => !['unknown', 'api'].includes(a.stack) && (a.stack !== 'node' || exists(path.join(a.dir, 'index.html')));

export function detectApps(root) {
  const ws = workspaceProjects(root);
  if (ws.dirs.length > 1 || (ws.dirs.length === 1 && path.resolve(ws.dirs[0]) !== path.resolve(root))) {
    const apps = ws.dirs.map((d) => detectApp(d, ws.rootDeps)).filter(hasPages);
    if (apps.length) return { monorepo: true, apps };
  }
  const globs = workspaceGlobs(root);
  if (globs.length) {
    const dirs = Array.from(new Set(globs.flatMap((g) => expandGlob(root, g)))).filter((d) => !isLibrary(d));
    const apps = dirs.map((d) => detectApp(d)).filter(hasPages);
    if (apps.length) return { monorepo: true, apps };
  }
  const app = detectApp(root);
  // Nothing recognisable at the top (frontend/ + backend/, a .sln with its projects in folders): look one level down.
  if (app.stack === 'unknown') {
    const apps = ls(root).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name) && !['docs', 'scripts', 'test', 'tests', 'e2e', 'infra', 'deploy', 'config'].includes(e.name)).map((e) => detectApp(path.join(root, e.name))).filter(hasPages);
    if (apps.length) return { monorepo: true, apps };
  }
  return { monorepo: false, apps: [app] };
}

// ---------- edits ----------
const scriptTag = (server, project, extra = '') => `<script src="${server}/liquid.js" data-project="${project}"${extra} async></script>`;
const jsxTag = (server, project, extra = '') => `<script src="${server}/liquid.js" data-project="${project}"${extra} async />`;

function insertBefore(file, re, text, description) {
  const src = read(file);
  if (src == null) return null;
  if (loadsLiquid(src)) return { file, skip: 'already loads Liquid' };
  const m = src.match(re);
  if (!m) return null;
  const lineStart = src.lastIndexOf('\n', m.index) + 1;
  const indent = (src.slice(lineStart, m.index).match(/^\s*/) || [''])[0];
  // Match the indentation of the line above when it is deeper (the block's children), else indent one step.
  const prevLine = src.slice(0, Math.max(0, lineStart - 1)).split('\n').reverse().find((l) => l.trim()) || '';
  const prevIndent = (prevLine.match(/^\s*/) || [''])[0];
  const inner = prevIndent.length > indent.length ? prevIndent : indent + '  ';
  const before = src.slice(0, m.index);
  const onOwnLine = before.slice(lineStart).trim() === '';
  const insertion = onOwnLine ? `${inner.slice(indent.length)}${text}\n${indent}` : `${text}`;
  const next = before + insertion + src.slice(m.index);
  return { file, description, added: [text], next };
}

function htmlHead(file, tag, description = 'adds the script tag inside <head>') {
  return insertBefore(file, /<\/head>/i, tag, description);
}

// Appends to a partial that is rendered inside <head> (it has no </head> of its own).
function appendTo(file, tag, description) {
  const src = read(file);
  if (src == null) return null;
  if (loadsLiquid(src)) return { file, skip: 'already loads Liquid' };
  if (/<\/head>/i.test(src)) return htmlHead(file, tag, description);
  return { file, description, added: [tag], next: `${src.replace(/\s*$/, '\n')}${tag}\n` };
}

// Already loads Liquid: a script whose URL ends in liquid.js (not a mention in a comment), or the framework adapters.
export const loadsLiquid = (src) => /\/liquid(\.min)?\.m?js(\?[^'"\s>]*)?['"`]/.test(String(src).replace(/<!--[\s\S]*?-->/g, '')) || /from\s+['"]useliquid(\/[\w-]+)?['"]|<LiquidScript\b/.test(src);

const createFile = (file, content, description, added) => (exists(file) ? null : { file, create: true, description, added, next: content });

// Where the import declarations at the top of a module end ("use client" directives included), or 0. A tokenizer, so
// an import spanning lines (`import {\n  a,\n  b,\n} from "x"`) or followed by a comment is measured right; it stops
// at the first statement that isn't an import, before any JSX or TypeScript it couldn't read.
export function importsEnd(src) {
  const T = acorn.tokTypes; let end = 0;
  try {
    const it = acorn.tokenizer(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    let t = it.getToken(); const next = () => { t = it.getToken(); };
    while (t.type === T.string) { end = t.end; next(); if (t.type === T.semi) { end = t.end; next(); } }
    while (t.type === T._import) {
      next();
      if (t.type === T.parenL || t.type === T.dot) break; // import() or import.meta: not a declaration
      let depth = 0; let spec = null;
      while (t.type !== T.eof) {
        if (t.type === T.braceL) depth++; else if (t.type === T.braceR) depth--;
        else if (t.type === T.string && depth === 0) { spec = t; next(); break; }
        next();
      }
      if (!spec) break;
      end = spec.end;
      if (t.type === T.parenR) { end = t.end; next(); } // TypeScript's import x = require("y")
      if (t.type === T._with || (t.type === T.name && t.value === 'assert')) { next(); if (t.type === T.braceL) { while (t.type !== T.eof && t.type !== T.braceR) next(); end = t.end; next(); } }
      if (t.type === T.semi) { end = t.end; next(); }
    }
  } catch (_) { /* the import section was read up to here */ }
  return end;
}

// A Content-Security-Policy the app sets: Liquid's server must be allowed in script-src, connect-src and font-src.
function cspHint(dir, server) {
  const origin = (() => { try { return new URL(server).origin; } catch (_) { return server; } })();
  const files = ['middleware.ts', 'middleware.js', 'src/middleware.ts', 'src/middleware.js', 'next.config.js', 'next.config.mjs', 'next.config.ts', 'svelte.config.js', 'svelte.config.ts', 'config/initializers/content_security_policy.rb', 'nuxt.config.ts', 'astro.config.mjs', 'appsettings.json'];
  const found = files.some((f) => {
    const s = read(path.join(dir, f)) || '';
    if (f.endsWith('.rb')) return /^\s*Rails\.application\.configure do[\s\S]*^\s*config\.content_security_policy do/m.test(s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'));
    if (f.startsWith('svelte.config')) return /\bcsp\s*:/.test(s);
    return /Content-Security-Policy|contentSecurityPolicy/i.test(s);
  }) || /helmet/.test(JSON.stringify((json(path.join(dir, 'package.json')) || {}).dependencies || {}));
  return found ? `your app sets a Content-Security-Policy: allow ${origin} in script-src, connect-src and font-src` : null;
}

function nextAppRouter(app, server, project) {
  // The root layout; with a dynamic segment at the top (next-intl's app/[locale]/layout.tsx), the layout that renders <html>.
  const file = first(app.dir, ['src/app/layout.tsx', 'src/app/layout.jsx', 'src/app/layout.js', 'src/app/layout.ts', 'app/layout.tsx', 'app/layout.jsx', 'app/layout.js'])
    || ['src/app', 'app'].flatMap((a) => walk(path.join(app.dir, a), { match: (f, n) => /^layout\.[jt]sx?$/.test(n) && /<html[\s>]/.test(read(f) || ''), maxDepth: 2 })).sort((a, b) => a.length - b.length)[0];
  if (!file) return null;
  const src = read(file);
  if (loadsLiquid(src)) return { file, skip: 'already loads Liquid' };
  const head = src.slice(0, importsEnd(src));
  // next/script may already be imported under another name (import NextScript from "next/script"): use that name.
  const existing = (head.match(/import\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\})?\s*from\s*['"]next\/script(?:\.js)?['"]/) || head.match(/import\s*\{[^}]*\bdefault\s+as\s+([A-Za-z_$][\w$]*)[^}]*\}\s*from\s*['"]next\/script(?:\.js)?['"]/) || [])[1];
  const taken = new RegExp(`(?:import\\b[^;]*?\\bScript\\b[^;]*?from|(?:function|const|let|var|class)\\s+Script\\b)`).test(src);
  const local = existing || (taken ? 'LiquidNextScript' : 'Script');
  // A CSP nonce from middleware (the x-nonce pattern of Next's docs), when the layout reads it.
  const nonceVar = (src.match(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\(?\s*(?:await\s+)?headers\(\)\s*\)?\s*\.get\(\s*['"]x-nonce['"]\s*\)/) || [])[1];
  const tag = `<${local} src="${server}/liquid.js" data-project="${project}"${nonceVar ? ` nonce={${nonceVar}}` : ''} strategy="afterInteractive" />`;
  const edit = insertBefore(file, /<\/body>/, tag, 'loads Liquid after the page becomes interactive');
  if (!edit) return null;
  if (!existing) {
    const at = importsEnd(edit.next);
    const semi = /;\s*$/.test(head) || !head;
    const line = `import ${local} from "next/script"${semi ? ';' : ''}`;
    edit.next = at ? `${edit.next.slice(0, at)}\n${line}${edit.next.slice(at)}` : `${line}\n${edit.next}`;
    edit.added.unshift(line);
  }
  const middleware = ['middleware.ts', 'middleware.js', 'src/middleware.ts', 'src/middleware.js'].map((f) => read(path.join(app.dir, f)) || '').join('\n');
  if (!nonceVar && /x-nonce/.test(middleware)) edit.manual = `your middleware sets a CSP nonce (x-nonce): pass nonce={(await headers()).get("x-nonce") ?? undefined} to the <${local}> in ${path.relative(app.dir, file)}`;
  return edit;
}

// Pages Router: the script goes in pages/_document's <Head>; a self-closing <Head /> is opened up, and an app without a
// _document gets Next's standard one.
function nextPagesDocument(app, server, project) {
  const d = app.dir;
  const tag = jsxTag(server, project);
  const doc = first(d, ['pages/_document.tsx', 'pages/_document.jsx', 'pages/_document.js', 'src/pages/_document.tsx', 'src/pages/_document.jsx', 'src/pages/_document.js']);
  if (doc) {
    const src = read(doc);
    if (loadsLiquid(src)) return { file: doc, skip: 'already loads Liquid' };
    const m = src.match(/<Head\s*\/>/);
    if (m) {
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      const indent = src.slice(lineStart, m.index);
      const alone = /^[ \t]*$/.test(indent) && /^[ \t]*(\r?\n|$)/.test(src.slice(m.index + m[0].length));
      const open = alone ? `<Head>\n${indent}  ${tag}\n${indent}</Head>` : `<Head>${tag}</Head>`;
      return { file: doc, description: 'adds the script tag inside <Head> (opening up <Head />)', added: [tag], next: src.slice(0, m.index) + open + src.slice(m.index + m[0].length) };
    }
    return insertBefore(doc, /<\/Head>|<\/head>/, tag, 'adds the script tag inside <Head>');
  }
  const pagesDir = exists(path.join(d, 'src/pages')) ? 'src/pages' : 'pages';
  const appFile = ['tsx', 'jsx', 'js'].find((x) => exists(path.join(d, pagesDir, `_app.${x}`)));
  const ext = appFile || (exists(path.join(d, 'tsconfig.json')) ? 'tsx' : 'js');
  const file = path.join(d, pagesDir, `_document.${ext}`);
  const content = `import { Html, Head, Main, NextScript } from "next/document";\n\nexport default function Document() {\n  return (\n    <Html lang="en">\n      <Head>\n        ${tag}\n      </Head>\n      <body>\n        <Main />\n        <NextScript />\n      </body>\n    </Html>\n  );\n}\n`;
  return createFile(file, content, `creates ${pagesDir}/_document.${ext} (Next's standard one) with the script tag`, [tag]);
}

function jsxHead(file, server, project, extra = '') {
  return insertBefore(file, /<\/Head>|<\/head>/, jsxTag(server, project, extra), 'adds the script tag inside <head>');
}

function medusaConfig(app, server, project) {
  const file = first(app.dir, ['medusa-config.ts', 'medusa-config.js', 'medusa-config.mjs']);
  if (!file) return null;
  const src = read(file);
  if (loadsLiquid(src)) return { file, skip: 'already loads Liquid' };
  if (/\badmin\s*:/.test(src)) return { file, manual: 'medusa-config already has an "admin" block: add a Vite plugin whose transformIndexHtml puts the script tag before </head>' };
  const m = src.match(/defineConfig\(\s*\{/);
  const exp = src.match(/^(module\.exports\s*=|export\s+default)\s*defineConfig/m);
  if (!m || !exp) return null;
  const ts = file.endsWith('.ts');
  const tag = scriptTag(server, project, ' data-identity="/admin/users/me"');
  const plugin = `// Liquid in the admin: each person can reshape it by asking (added by \`liquid init\`)\nconst liquidAdmin = { name: "liquid", transformIndexHtml: (html${ts ? ': string' : ''}) => html.replace("</head>", '${tag}</head>') }\n\n`;
  const block = `\n  admin: {\n    vite: (config${ts ? ': any' : ''}) => ({ ...config, plugins: [...(config.plugins || []), liquidAdmin] }),\n  },`;
  let next = src.slice(0, exp.index) + plugin + src.slice(exp.index);
  const m2 = next.match(/defineConfig\(\s*\{/);
  next = next.slice(0, m2.index + m2[0].length) + block + next.slice(m2.index + m2[0].length);
  return { file, description: 'adds a small Vite plugin that loads Liquid in the Medusa admin (the admin knows who is signed in)', added: ['const liquidAdmin = { … transformIndexHtml … }', 'admin: { vite: … plugins: [liquidAdmin] }'], next };
}

// The page template every other one builds on: the one most templates extend ({% extends "base.html" %}, Go's
// {{template "base"}}), else one named base/layout; e-mail templates never count.
function baseTemplate(files, all) {
  const pages = files.filter((f) => !/[\\/](emails?|mail|mails|mailers?|notifications)[\\/]/i.test(f) && !/[\\/]admin[\\/]/.test(f));
  if (pages.length <= 1) return pages[0] || null;
  const refs = new Map();
  for (const f of all) for (const m of (read(f) || '').matchAll(/\{%-?\s*extends\s+['"]([^'"]+)['"]|\{\{-?\s*template\s+"([^"]+)"/g)) { const n = m[1] || m[2]; refs.set(n, (refs.get(n) || 0) + 1); }
  const score = (f) => { let s = 0; for (const [n, c] of refs) if (f.split(path.sep).join('/').endsWith(`/${n}`) || path.basename(f, path.extname(f)) === n) s += c; return s; };
  const named = (f) => (/^(base|layout|_base|base_site|_layout|default)\.\w+$/.test(path.basename(f)) ? 2 : /^(base|layout)/.test(path.basename(f)) ? 1 : 0);
  const ranked = pages.map((f) => [f, score(f), named(f)]).sort((a, b) => b[1] - a[1] || b[2] - a[2] || a[0].split(path.sep).length - b[0].split(path.sep).length);
  return ranked[0][1] || ranked[0][2] ? ranked[0][0] : null;
}

function djangoEdits(app, server, project) {
  const edits = [];
  const ignored = ignoredIn(app.dir);
  const all = walk(app.dir, { match: (f) => f.endsWith('.html') && f.includes(`${path.sep}templates${path.sep}`) && !ignored(f), maxDepth: 6 });
  const base = baseTemplate(all.filter((f) => /<\/head>/i.test(read(f) || '')), all);
  const user = ' {% if request.user.is_authenticated %}data-user-id="{{ request.user.pk }}" data-user-name="{{ request.user.get_full_name|default:request.user.get_username }}" data-user-email="{{ request.user.email }}"{% endif %}';
  if (base) { const e = htmlHead(base, scriptTag(server, project, user), 'adds the script tag, passing the signed-in user from Django'); if (e) edits.push(e); }
  if (app.wagtail) {
    const hooks = walk(app.dir, { match: (f, n) => n === 'wagtail_hooks.py', maxDepth: 4 });
    const settings = read(first(app.dir, ['manage.py']) || '') || '';
    const pkg = (settings.match(/DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w]+)\./) || [])[1];
    const target = hooks.sort((a, b) => a.length - b.length)[0];
    const code = `

# Liquid in the Wagtail admin: each editor can reshape it by asking (added by \`liquid init\`)
from django.http import JsonResponse as _LiquidJson
from django.urls import path as _liquid_path, reverse as _liquid_reverse
from django.utils.html import format_html as _liquid_html
from wagtail import hooks as _liquid_hooks


def _liquid_identity(request):
    u = request.user
    return _LiquidJson({"id": str(u.pk), "name": u.get_full_name() or u.get_username(), "email": u.email or None})


@_liquid_hooks.register("register_admin_urls")
def _liquid_urls():
    return [_liquid_path("liquid/identity/", _liquid_identity, name="liquid_identity")]


@_liquid_hooks.register("insert_global_admin_js")
def _liquid_script():
    return _liquid_html('<script src="{}/liquid.js" data-project="{}" data-identity="{}" async></script>', "${server}", "${project}-admin", _liquid_reverse("liquid_identity"))
`;
    if (target) {
      const src = read(target);
      if (loadsLiquid(src)) edits.push({ file: target, skip: 'already loads Liquid' });
      else edits.push({ file: target, description: 'loads Liquid in the Wagtail admin, with a tiny endpoint that tells it who is signed in', added: ['register_admin_urls → /admin/liquid/identity/', 'insert_global_admin_js → script tag'], next: src.replace(/\s*$/, '') + code, extraProject: `${project}-admin` });
    } else if (pkg) edits.push({ manual: `create a wagtail_hooks.py in one of your apps with the Liquid hooks (see README "Wagtail")` });
  }
  if (!edits.length) edits.push({ manual: `no base template of your own was found (only Django's admin?): add ${scriptTag(server, project)} to your base template's <head>, or for the admin, in templates/admin/base_site.html: {% extends "admin/base.html" %}{% block extrahead %}{{ block.super }}<script …>{% endblock %} (keep its title and branding blocks)` });
  return edits;
}

// WordPress: the theme's functions.php enqueues the script (classic and block themes alike), passing who is signed in;
// a WordPress install without a theme of its own here gets a tiny must-use plugin.
function wordpressEdit(app, server, project) {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const code = `// Liquid: each person can reshape the site by asking (added by \`liquid init\`)
add_action('wp_enqueue_scripts', function () {
    wp_enqueue_script('liquid', '${esc(server)}/liquid.js', [], null, ['strategy' => 'async']);
});
add_filter('script_loader_tag', function ($tag, $handle) {
    if ($handle !== 'liquid') return $tag;
    $attrs = ' data-project="${esc(project)}"';
    $user = wp_get_current_user();
    if ($user->exists()) $attrs .= sprintf(' data-user-id="%d" data-user-name="%s" data-user-email="%s"', $user->ID, esc_attr($user->display_name), esc_attr($user->user_email));
    return str_replace(' src=', $attrs . ' src=', $tag);
}, 10, 2);
`;
  const added = ["wp_enqueue_script('liquid', …/liquid.js)", 'script_loader_tag → data-project, signed-in user'];
  if (app.kind === 'site') {
    const file = path.join(app.dir, 'wp-content/mu-plugins/liquid.php');
    if (exists(file)) return { file, skip: 'already loads Liquid' };
    return createFile(file, `<?php\n/**\n * Plugin Name: Liquid\n * Description: Each person can reshape the site by asking.\n */\n\n${code}`, 'adds a tiny must-use plugin that loads Liquid on every page, passing the signed-in user', added);
  }
  const file = path.join(app.dir, 'functions.php');
  const src = read(file);
  if (src == null) return createFile(file, `<?php\n\n${code}`, "creates the theme's functions.php, which loads Liquid on every page", added);
  if (loadsLiquid(src)) return { file, skip: 'already loads Liquid' };
  const close = src.match(/\?>\s*$/);
  const next = close ? `${src.slice(0, close.index).replace(/\s*$/, '\n\n')}${code}${src.slice(close.index)}` : `${src.replace(/\s*$/, '\n\n')}${code}`;
  return { file, description: 'loads Liquid on every page of the theme (wp_enqueue_script), passing the signed-in user', added, next };
}

// Hugo: the site's own base layout, or the head partial it renders; a theme-only site gets the partial its theme
// includes for additions (or one to include). Never public/, which Hugo generates.
const HUGO_THEME_HOOKS = { ananke: 'head-additions.html', papermod: 'extend_head.html', 'hugo-papermod': 'extend_head.html', blowfish: 'extend-head.html', congo: 'extend-head.html', docsy: 'hooks/head-end.html', 'hugo-book': 'docs/inject/head.html', 'hugo-theme-stack': 'head/custom.html', stack: 'head/custom.html', hextra: 'custom/head-end.html' };
function hugoEdits(app, tag) {
  const d = app.dir;
  const baseof = first(d, ['layouts/_default/baseof.html', 'layouts/baseof.html']);
  if (baseof && /<\/head>/i.test(read(baseof))) return [htmlHead(baseof, tag)];
  const head = first(d, ['layouts/partials/head.html', 'layouts/_partials/head.html']);
  if (head) return [appendTo(head, tag, 'adds the script tag to the head partial every page renders')];
  const cfg = ['hugo.toml', 'hugo.yaml', 'hugo.yml', 'config.toml', 'config.yaml', 'config.yml'].map((f) => read(path.join(d, f)) || '').join('\n');
  const theme = ((cfg.match(/^\s*theme\s*[=:]\s*\[?\s*['"]?([^'"\]\n,]+)/m) || [])[1] || '').trim().split('/').pop().toLowerCase();
  const hook = HUGO_THEME_HOOKS[theme];
  const partials = exists(path.join(d, 'layouts/_partials')) ? 'layouts/_partials' : 'layouts/partials';
  const partial = (file, description) => (exists(file) ? appendTo(file, tag, description) : createFile(file, `${tag}\n`, description, [tag]));
  if (hook) return [partial(path.join(d, partials, hook), `the partial the ${theme} theme renders in <head>: the script tag`)];
  const own = path.join(d, partials, 'liquid.html');
  return [partial(own, 'a partial with the script tag'), exists(own) && loadsLiquid(read(own) || '') ? null : { manual: `render it in your theme's <head>: {{ partial "liquid.html" . }} (or add the script tag to layouts/_default/baseof.html)` }];
}

// Jekyll: the head include, or the default layout; never _site/.
function jekyllEdits(app, tag) {
  const d = app.dir;
  const head = first(d, ['_includes/head.html']);
  if (head) return [appendTo(head, tag, 'adds the script tag to the head include every page renders')];
  const layout = [path.join(d, '_layouts/default.html'), path.join(d, '_layouts/base.html')].find((f) => /<\/head>/i.test(read(f) || ''));
  if (layout) return [htmlHead(layout, tag)];
  const cfg = read(path.join(d, '_config.yml')) || '';
  const custom = path.join(d, '_includes/custom-head.html');
  if (/^\s*theme:\s*minima/m.test(cfg)) return [exists(custom) ? appendTo(custom, tag, 'adds the script tag to _includes/custom-head.html') : createFile(custom, `${tag}\n`, "creates _includes/custom-head.html (minima includes it in every page's <head>)", [tag])];
  return [{ manual: `copy your theme's _includes/head.html into the site and add ${tag} to it` }];
}

// Vite multi-page apps: every HTML entry in build.rollupOptions.input, or every page at the top level.
function htmlEntries(d, ignored) {
  const cfg = ['vite.config.js', 'vite.config.ts', 'vite.config.mjs', 'vite.config.mts'].map((f) => read(path.join(d, f)) || '').join('\n');
  const input = cfg.match(/rollupOptions[\s\S]*?input\s*:\s*([\s\S]*?)(?:\}\s*\}|\]\s*[,}])/);
  const fromCfg = input ? Array.from(input[1].matchAll(/['"`]([^'"`]+\.html)['"`]/g), (m) => path.join(d, m[1].replace(/^\.?\//, ''))).filter(exists) : [];
  const top = ls(d).filter((e) => e.isFile() && e.name.endsWith('.html')).map((e) => path.join(d, e.name));
  const list = Array.from(new Set(fromCfg.length ? fromCfg : top)).filter((f) => !ignored(f) && /<\/head>/i.test(read(f) || ''));
  if (list.length) return list.sort((a, b) => (path.basename(a) === 'index.html' ? -1 : 0) - (path.basename(b) === 'index.html' ? -1 : 0));
  const one = ['src/index.html', 'public/index.html'].map((f) => path.join(d, f)).find((f) => exists(f) && !ignored(f));
  return one ? [one] : [];
}

function railsNonce(d) {
  const s = (read(path.join(d, 'config/initializers/content_security_policy.rb')) || '').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  return /content_security_policy_nonce_generator\s*=/.test(s);
}

function svelteNonce(d) {
  const s = ['svelte.config.js', 'svelte.config.ts', 'svelte.config.mjs'].map((f) => read(path.join(d, f)) || '').join('\n');
  return /\bcsp\s*:/.test(s) && !/mode\s*:\s*['"]hash['"]/.test(s);
}

export function planApp(app, { server = 'http://localhost:4400', project }) {
  const p = project || app.name;
  const tag = scriptTag(server, p);
  const d = app.dir;
  const ignored = ignoredIn(d);
  const plan = { app, project: p, edits: [], manual: [] };
  const push = (e, fallback) => {
    if (e) { if (e.manual && !e.next && !e.skip) plan.manual.push(e.manual); else { plan.edits.push(e); if (e.manual) plan.manual.push(e.manual); } } else if (fallback) plan.manual.push(fallback);
  };
  const pick = (list) => list.map((f) => path.join(d, f)).find((f) => exists(f) && !ignored(f)) || null;
  switch (app.stack) {
    case 'next':
      if (app.router === 'app') push(nextAppRouter(app, server, p), `add <Script src="${server}/liquid.js" data-project="${p}" strategy="afterInteractive" /> to your root layout`);
      else push(nextPagesDocument(app, server, p), `add <script src="${server}/liquid.js" data-project="${p}" async /> inside <Head> in pages/_document`);
      break;
    case 'medusa': push(medusaConfig(app, server, p), 'add a Vite plugin to medusa-config (admin.vite) that inserts the script tag'); break;
    case 'remix': { const f = pick(['app/root.tsx', 'app/root.jsx', 'app/root.js']); push(f && jsxHead(f, server, p), 'add the script tag to app/root.tsx <head>'); break; }
    case 'tanstack': { const f = pick(['src/routes/__root.tsx', 'app/routes/__root.tsx', 'src/routes/__root.jsx', 'app/routes/__root.jsx']); push(f && jsxHead(f, server, p), `add ${jsxTag(server, p)} to the <head> of your root route (src/routes/__root.tsx)`); break; }
    case 'solidstart': { const f = pick(['src/entry-server.tsx', 'src/entry-server.jsx']); push(f && jsxHead(f, server, p), `add ${jsxTag(server, p)} to the <head> in src/entry-server.tsx`); break; }
    case 'sveltekit': { const f = pick(['src/app.html']); push(f && htmlHead(f, scriptTag(server, p, svelteNonce(d) ? ' nonce="%sveltekit.nonce%"' : '')), `add ${tag} to src/app.html`); break; }
    case 'angular': { const f = pick(['src/index.html']); push(f && htmlHead(f, tag), `add ${tag} to src/index.html`); break; }
    case 'ember': { const f = pick(['app/index.html']); push(f && htmlHead(f, tag), `add ${tag} to app/index.html`); break; }
    case 'vite': case 'html': {
      const before = plan.edits.length;
      for (const f of htmlEntries(d, ignored)) push(htmlHead(f, tag));
      if (plan.edits.length === before) plan.manual.push(`add ${tag} to your index.html`);
      break;
    }
    case 'cra': { const f = pick(['public/index.html']); push(f && htmlHead(f, tag), `add ${tag} to public/index.html`); break; }
    case 'astro': {
      const files = walk(path.join(d, 'src'), { match: (f) => f.endsWith('.astro') && /<\/head>/i.test(read(f) || ''), maxDepth: 5 });
      // Prefer a shared head component (e.g. BaseHead.astro) that every page with a <head> renders.
      const heads = walk(path.join(d, 'src'), { match: (f, n) => /head/i.test(n) && n.endsWith('.astro') && !/<\/head>/i.test(read(f) || ''), maxDepth: 4 });
      const shared = heads.find((h) => { const comp = path.basename(h, '.astro'); return files.length && files.every((f) => new RegExp(`<${comp}[\\s/>]`).test(read(f) || '')); });
      if (shared) {
        const src = read(shared);
        if (loadsLiquid(src)) plan.edits.push({ file: shared, skip: 'already loads Liquid' });
        else plan.edits.push({ file: shared, description: 'adds the script tag to the head component every page renders', added: [tag], next: src.replace(/\s*$/, '\n') + `${tag}\n` });
      } else if (files.length) for (const f of files) push(htmlHead(f, tag));
      else plan.manual.push(`add ${tag} to the <head> of your base layout (or the component that renders <head>)`);
      break;
    }
    case 'eleventy': {
      const cfg = ['eleventy.config.js', 'eleventy.config.mjs', 'eleventy.config.cjs', '.eleventy.js'].map((f) => read(path.join(d, f)) || '').join('\n');
      const input = (cfg.match(/input\s*:\s*['"]([^'"]+)['"]/) || [])[1] || '.';
      const includes = (cfg.match(/includes\s*:\s*['"]([^'"]+)['"]/) || [])[1] || '_includes';
      const files = walk(path.join(d, input, includes), { match: (f) => HTML_TEMPLATE.test(f) && /<\/head>/i.test(read(f) || '') && !ignored(f), maxDepth: 4 }).slice(0, 5);
      if (files.length) for (const f of files) push(htmlHead(f, tag)); else plan.manual.push(`add ${tag} to the <head> of your base layout in ${includes}/`);
      break;
    }
    case 'django': for (const e of djangoEdits(app, server, p)) push(e); break;
    case 'flask': case 'fastapi': case 'go': {
      const all = walk(d, { match: (f, n) => HTML_TEMPLATE.test(n) && !ignored(f), maxDepth: 5 });
      const f = baseTemplate(all.filter((x) => /<\/head>/i.test(read(x) || '')), all);
      if (f) push(htmlHead(f, tag)); else plan.manual.push(`add ${tag} to the <head> of your base template`);
      break;
    }
    case 'rails': {
      const f = pick(['app/views/layouts/application.html.erb']);
      // The signed-in user from Rails 8's built-in authentication (Current.user) or Devise and friends (current_user).
      const user = ' <% liquid_user = (Current.user if defined?(Current) && Current.respond_to?(:user)) || (current_user if defined?(current_user)) %><% if liquid_user %> data-user-id="<%= liquid_user.id %>" data-user-email="<%= liquid_user.try(:email_address) || liquid_user.try(:email) %>"<% end %>';
      const nonce = railsNonce(d) ? ' nonce="<%= content_security_policy_nonce %>"' : '';
      const haml = !f && pick(['app/views/layouts/application.html.haml', 'app/views/layouts/application.html.slim']);
      push(f && htmlHead(f, scriptTag(server, p, `${nonce}${user}`)), haml ? `add %script{ src: "${server}/liquid.js", data: { project: "${p}" }, async: true } inside %head in ${path.relative(d, haml)}` : `add ${tag} to app/views/layouts/application.html.erb`);
      break;
    }
    case 'laravel': {
      const views = path.join(d, 'resources/views');
      const files = walk(views, { match: (f) => f.endsWith('.blade.php') && /<\/head>/i.test(read(f) || ''), maxDepth: 4 });
      // Inertia renders every page through resources/views/app.blade.php.
      const f = (app.inertia && files.find((x) => x === path.join(views, 'app.blade.php'))) || files.find((x) => /layouts/.test(x)) || files[0];
      push(f && htmlHead(f, scriptTag(server, p, ' @auth data-user-id="{{ auth()->id() }}" data-user-name="{{ auth()->user()->name }}" data-user-email="{{ auth()->user()->email }}" @endauth')), `add ${tag} to your main Blade layout`);
      break;
    }
    case 'phoenix': {
      const lib = ls(path.join(d, 'lib')).filter((e) => e.isDirectory() && e.name.endsWith('_web')).map((e) => e.name);
      const f = lib.flatMap((w) => [`lib/${w}/components/layouts/root.html.heex`, `lib/${w}/templates/layout/root.html.heex`, `lib/${w}/templates/layout/root.html.leex`]).map((x) => path.join(d, x)).find(exists)
        || walk(path.join(d, 'lib'), { match: (x, n) => n === 'root.html.heex', maxDepth: 6 })[0] || walk(d, { match: (x, n) => n === 'root.html.heex', maxDepth: 6 })[0];
      push(f && htmlHead(f, tag), `add ${tag} to root.html.heex`);
      break;
    }
    case 'wordpress': push(wordpressEdit(app, server, p)); break;
    case 'shopify': {
      push(htmlHead(path.join(d, 'layout/theme.liquid'), scriptTag(server, p, '{% if customer %} data-user-id="{{ customer.id }}" data-user-email="{{ customer.email }}"{% endif %}'), 'adds the script tag to layout/theme.liquid, passing the signed-in customer'));
      plan.manual.push('the store is served over https: before publishing the theme, run init again with --server set to your https Liquid server');
      break;
    }
    case 'aspnet': {
      // Razor leaves out an attribute whose value is null, so signed-out visitors simply get none.
      const user = ' data-user-id="@(User.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value)" data-user-name="@(User.Identity?.Name)" data-user-email="@(User.FindFirst(System.Security.Claims.ClaimTypes.Email)?.Value)"';
      const files = ['Views/Shared/_Layout.cshtml', 'Pages/Shared/_Layout.cshtml', 'Components/App.razor', 'Pages/_Host.cshtml', 'Pages/_Layout.cshtml', 'wwwroot/index.html'].map((f) => path.join(d, f)).filter(exists);
      for (const f of files) push(htmlHead(f, scriptTag(server, p, f.endsWith('.cshtml') ? user : '')));
      if (!files.length) plan.manual.push(`add ${tag} to the <head> of your layout (Views/Shared/_Layout.cshtml or Components/App.razor)`);
      break;
    }
    case 'spring': {
      const roots = ['src/main/resources/templates', 'src/main/resources/views', 'src/main/webapp/WEB-INF'].map((x) => path.join(d, x)).filter(isDir);
      const all = roots.flatMap((r) => walk(r, { match: (f) => HTML_TEMPLATE.test(f) || f.endsWith('.jsp'), maxDepth: 6 }));
      const withHead = all.filter((f) => /<\/head>/i.test(read(f) || ''));
      // Thymeleaf Layout Dialect: the template others decorate (layout:decorate="~{layout}").
      const decorated = new Set(all.flatMap((f) => Array.from((read(f) || '').matchAll(/layout:decorate="~\{\s*([\w/.-]+)/g), (m) => m[1])));
      const f = withHead.find((x) => Array.from(decorated).some((n) => x.split(path.sep).join('/').endsWith(`/${n}.html`))) || baseTemplate(withHead, all) || (withHead.length === 1 ? withHead[0] : null);
      push(f && htmlHead(f, tag), `add ${tag} to the <head> of your layout template${withHead.length ? ` (candidates: ${withHead.slice(0, 4).map((x) => path.relative(d, x)).join(', ')})` : ''}`);
      break;
    }
    case 'hugo': for (const e of hugoEdits(app, tag)) push(e); break;
    case 'hexo': {
      // Hexo's injector puts it in every page's <head>, whatever the theme (scripts/*.js run at build time).
      push(createFile(path.join(d, 'scripts/liquid.js'), `// Liquid: each reader can reshape the site by asking (added by \`liquid init\`)\nhexo.extend.injector.register('head_end', '${tag.replace(/'/g, "\\'")}', 'default');\n`, 'adds a Hexo script that injects the tag into every page', [tag]) || { file: path.join(d, 'scripts/liquid.js'), skip: 'already loads Liquid' });
      break;
    }
    case 'jekyll': for (const e of jekyllEdits(app, tag)) push(e); break;
    case 'nuxt': plan.manual.push(`in nuxt.config: app: { head: { script: [{ src: '${server}/liquid.js', 'data-project': '${p}', async: true }] } }`); break;
    case 'docusaurus': plan.manual.push(`in docusaurus.config: scripts: [{ src: '${server}/liquid.js', 'data-project': '${p}', async: true }]`); break;
    case 'gatsby': plan.manual.push(`in gatsby-ssr.js: export const onRenderBody = ({ setHeadComponents }) => setHeadComponents([<script key="liquid" src="${server}/liquid.js" data-project="${p}" async />])`); break;
    case 'streamlit': plan.manual.push(`Streamlit cannot take a script tag: run \`liquid dev --proxy http://localhost:8501\` and open the proxy URL`); break;
    case 'api': plan.manual.push('an API without pages: nothing to add here'); break;
    default: plan.manual.push(`add ${tag} to your HTML <head>, or run \`liquid dev --proxy http://localhost:<port>\` to inject it without code changes`);
  }
  const csp = cspHint(d, server);
  if (csp) plan.manual.push(csp);
  return plan;
}

// ---------- databases ----------
const DB_VARS = ['DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_PRISMA_URL', 'POSTGRES_URL_NON_POOLING', 'SUPABASE_DB_URL', 'MYSQL_URL', 'DB_URL', 'PG_URL'];
export function detectDatabase(dirs) {
  for (const dir of dirs) {
    for (const f of ['.env', '.env.local', '.env.development', '.env.development.local']) {
      const text = read(path.join(dir, f));
      if (!text) continue;
      for (const v of DB_VARS) {
        const m = text.match(new RegExp(`^\\s*(?:export\\s+)?${v}\\s*=\\s*["']?([^"'\\s#]+)`, 'm'));
        if (m && /^(postgres(ql)?|mysql2?|mariadb):\/\//i.test(m[1])) return { dir, envFile: path.join(dir, f), variable: v, type: /^mysql|^mariadb/i.test(m[1]) ? 'mysql' : 'postgres' };
      }
    }
    const sqlite = first(dir, ['db.sqlite3', 'db.sqlite', 'database.sqlite', 'dev.db', 'prisma/dev.db', 'database/database.sqlite']);
    if (sqlite) return { dir, file: sqlite, type: 'sqlite' };
  }
  return null;
}

// A path for liquid.config.json, relative to the config's folder with forward slashes on every OS (a config written
// on Windows with backslashes would not work on the Linux server or a colleague's Mac).
export function configPath(root, file, p = path) {
  return p.relative(root, file).split(p.sep).join('/') || '.';
}

// The line ending a file uses: CRLF when every line break in it is CRLF (Windows checkouts), LF otherwise.
export const eolOf = (text) => (/\r\n/.test(text) && !/(?<!\r)\n/.test(text) ? '\r\n' : '\n');

// Each file keeps its own line endings: edits are planned with \n, which becomes \r\n in a CRLF file. New files (a
// Next _document, a Hugo partial, a WordPress plugin) get their folder created.
export function applyEdits(edits) {
  const done = [];
  for (const e of edits) {
    if (!e.next) continue;
    const before = read(e.file);
    if (before == null) fs.mkdirSync(path.dirname(e.file), { recursive: true });
    fs.writeFileSync(e.file, before != null && eolOf(before) === '\r\n' ? e.next.replace(/(?<!\r)\n/g, '\r\n') : e.next);
    done.push(e.file);
  }
  return done;
}

// --server as people type it: "localhost:5000", "5000", "https://liquid.example.com/" → a full origin (and path).
export function normaliseServer(value) {
  let s = String(value || 'http://localhost:4400').trim();
  if (/^\d+$/.test(s)) s = `localhost:${s}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u; try { u = new URL(s); } catch (_) { throw new Error(`--server must be a URL such as http://localhost:4400 (got "${value}")`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`--server must be an http(s) URL (got "${value}")`);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}
