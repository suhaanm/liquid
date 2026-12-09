// `liquid init`: find every app in the folder (monorepos included), work out where Liquid's script tag
// belongs for each stack, and plan exact edits. Nothing is written until the plan is shown and accepted.
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', 'env', '__pycache__', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '.output', 'vendor', 'site-packages', '.liquid', 'coverage', 'tmp', 'public/build']);

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };
const exists = (f) => { try { fs.accessSync(f); return true; } catch (_) { return false; } };
const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const first = (dir, list) => list.map((f) => path.join(dir, f)).find(exists) || null;

function walk(dir, { match, maxDepth = 6, limit = 400 } = {}, depth = 0, out = []) {
  if (depth > maxDepth || out.length >= limit) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') && e.name !== '.env') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full, { match, maxDepth, limit }, depth + 1, out); }
    else if (match(full, e.name)) out.push(full);
    if (out.length >= limit) break;
  }
  return out;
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

function expandGlob(dir, glob) {
  const parts = glob.replace(/\/\*\*$/, '/*').split('/');
  let bases = [dir];
  for (const part of parts) {
    const next = [];
    for (const b of bases) {
      if (part === '*' || part === '**') { try { for (const e of fs.readdirSync(b, { withFileTypes: true })) if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) next.push(path.join(b, e.name)); } catch (_) {} }
      else if (exists(path.join(b, part))) next.push(path.join(b, part));
    }
    bases = next;
  }
  return bases;
}

// ---------- stack detection ----------
export function detectApp(dir, inherited = null) {
  const pkg = json(path.join(dir, 'package.json'));
  // Nx and Angular CLI workspaces keep dependencies in the root package.json, not in each app's folder.
  const deps = { ...(inherited || {}), ...(pkg ? { ...pkg.dependencies, ...pkg.devDependencies } : {}) };
  if (inherited && !pkg) {
    // Root dependencies list every framework in the workspace: this folder's own files say which one it is.
    const h = (f) => exists(path.join(dir, f));
    const looksNext = ['next.config.js', 'next.config.mjs', 'next.config.ts'].some(h) || ((h('app') || h('pages') || h('src/app') || h('src/pages')) && !h('src/index.html') && !h('index.html'));
    if (!looksNext) delete deps.next;
    if (!(h('src/main.ts') || h('angular.json') || h('src/app/app.module.ts') || h('src/app/app.config.ts'))) delete deps['@angular/core'];
  }
  const nxProject = json(path.join(dir, 'project.json'));
  if (nxProject && nxProject.projectType === 'application') {
    const executors = JSON.stringify(nxProject.targets || {});
    if (/@nx\/next|@nrwl\/next/.test(executors)) deps.next ||= '*';
    else if (/@nx\/angular|@angular-devkit\/build-angular|@angular\/build/.test(executors)) deps['@angular/core'] ||= '*';
    else if (/@nx\/remix/.test(executors)) deps['@remix-run/react'] ||= '*';
    else if (/@nx\/vite|@nx\/webpack|@nx\/rspack/.test(executors)) deps.vite ||= '*';
  }
  const has = (f) => exists(path.join(dir, f));
  const pyText = ['requirements.txt', 'requirements/base.txt', 'requirements/production.txt', 'pyproject.toml', 'Pipfile'].map((f) => read(path.join(dir, f)) || '').join('\n').toLowerCase();
  const name = (pkg && pkg.name ? String(pkg.name).split('/').pop() : path.basename(dir)).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'app';
  const base = { dir, name };
  if (deps['@medusajs/medusa'] || deps['@medusajs/framework']) return { ...base, stack: 'medusa', label: 'Medusa (admin)' };
  if (deps.next) return { ...base, stack: 'next', label: has('app') || has('src/app') ? 'Next.js (App Router)' : 'Next.js (Pages Router)', router: has('app') || has('src/app') ? 'app' : 'pages' };
  if (deps.nuxt) return { ...base, stack: 'nuxt', label: 'Nuxt' };
  if (deps['@sveltejs/kit']) return { ...base, stack: 'sveltekit', label: 'SvelteKit' };
  if (deps['@remix-run/react'] || deps['@react-router/dev']) return { ...base, stack: 'remix', label: deps['@react-router/dev'] ? 'React Router' : 'Remix' };
  if (deps['@docusaurus/core']) return { ...base, stack: 'docusaurus', label: 'Docusaurus' };
  if (deps.gatsby) return { ...base, stack: 'gatsby', label: 'Gatsby' };
  if (deps.astro) return { ...base, stack: 'astro', label: 'Astro' };
  if (deps['@angular/core']) return { ...base, stack: 'angular', label: 'Angular' };
  if (deps['@builder.io/qwik']) return { ...base, stack: 'vite', label: 'Qwik' };
  if (deps['solid-js'] || deps.vue || deps.svelte || deps.lit || deps.preact || deps.react || deps.vite) {
    const fw = deps['solid-js'] ? 'Solid' : deps.vue ? 'Vue' : deps.svelte ? 'Svelte' : deps.lit ? 'Lit' : deps.preact ? 'Preact' : deps.react ? 'React' : 'Vite';
    if (deps['react-scripts']) return { ...base, stack: 'cra', label: 'Create React App' };
    if (has('index.html') || has('src/index.html')) return { ...base, stack: 'vite', label: `${fw} (Vite)` };
    if (has('public/index.html')) return { ...base, stack: 'cra', label: fw };
    if (deps.express || deps.fastify || deps.koa || deps.hono) return { ...base, stack: 'node', label: `${fw} + Node server` };
    return { ...base, stack: 'vite', label: fw };
  }
  if (deps.express || deps.fastify || deps.koa || deps.hono || deps['@nestjs/core']) return { ...base, stack: 'node', label: deps['@nestjs/core'] ? 'NestJS' : 'Node server' };
  if (has('manage.py') || pyText.includes('django')) return { ...base, stack: 'django', label: pyText.includes('wagtail') ? 'Django + Wagtail' : 'Django', wagtail: pyText.includes('wagtail') };
  if (pyText.includes('streamlit')) return { ...base, stack: 'streamlit', label: 'Streamlit' };
  if (pyText.includes('flask')) return { ...base, stack: 'flask', label: 'Flask' };
  if (pyText.includes('fastapi')) return { ...base, stack: 'fastapi', label: 'FastAPI' };
  if (has('Gemfile') && /rails/.test(read(path.join(dir, 'Gemfile')) || '')) return { ...base, stack: 'rails', label: 'Rails' };
  if (has('artisan')) return { ...base, stack: 'laravel', label: 'Laravel' };
  if (has('mix.exs')) return { ...base, stack: 'phoenix', label: 'Phoenix' };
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

export function detectApps(root) {
  const ws = workspaceProjects(root);
  if (ws.dirs.length > 1 || (ws.dirs.length === 1 && path.resolve(ws.dirs[0]) !== path.resolve(root))) {
    const apps = ws.dirs.map((d) => detectApp(d, ws.rootDeps)).filter((a) => a.stack !== 'unknown');
    if (apps.length) return { monorepo: true, apps };
  }
  const globs = workspaceGlobs(root);
  if (globs.length) {
    const dirs = Array.from(new Set(globs.flatMap((g) => expandGlob(root, g)))).filter((d) => !isLibrary(d));
    const apps = dirs.map((d) => detectApp(d)).filter((a) => !['unknown', 'node'].includes(a.stack) || exists(path.join(a.dir, 'index.html')));
    if (apps.length) return { monorepo: true, apps };
  }
  return { monorepo: false, apps: [detectApp(root)] };
}

// ---------- edits ----------
const scriptTag = (server, project, extra = '') => `<script src="${server}/liquid.js" data-project="${project}"${extra} async></script>`;

function insertBefore(file, re, text, description) {
  const src = read(file);
  if (src == null) return null;
  if (src.includes('/liquid.js')) return { file, skip: 'already loads Liquid' };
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

function nextAppRouter(app, server, project, identity) {
  const file = first(app.dir, ['src/app/layout.tsx', 'src/app/layout.jsx', 'src/app/layout.js', 'src/app/layout.ts', 'app/layout.tsx', 'app/layout.jsx', 'app/layout.js']);
  if (!file) return null;
  const src = read(file);
  if (src.includes('/liquid.js')) return { file, skip: 'already loads Liquid' };
  const tag = `<Script src="${server}/liquid.js" data-project="${project}"${identity ? ` data-identity="${identity}"` : ''} strategy="afterInteractive" />`;
  const edit = insertBefore(file, /<\/body>/, tag, 'loads Liquid after the page becomes interactive');
  if (!edit) return null;
  if (!/from\s+['"]next\/script['"]/.test(src)) {
    const imports = [...edit.next.matchAll(/^import[^\n]*\n/gm)];
    const at = imports.length ? imports[imports.length - 1].index + imports[imports.length - 1][0].length : 0;
    const line = 'import Script from "next/script"\n';
    edit.next = edit.next.slice(0, at) + line + edit.next.slice(at);
    edit.added.unshift(line.trim());
  }
  return edit;
}

function jsxHead(file, server, project) {
  return insertBefore(file, /<\/Head>|<\/head>/, `<script src="${server}/liquid.js" data-project="${project}" async />`, 'adds the script tag inside <head>');
}

function medusaConfig(app, server, project) {
  const file = first(app.dir, ['medusa-config.ts', 'medusa-config.js', 'medusa-config.mjs']);
  if (!file) return null;
  const src = read(file);
  if (src.includes('/liquid.js')) return { file, skip: 'already loads Liquid' };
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

function djangoEdits(app, server, project) {
  const edits = [];
  const templates = walk(app.dir, { match: (f, n) => /^(base|layout|_base|base_site)\.html$/.test(n) && f.includes(`${path.sep}templates${path.sep}`) && !f.includes(`${path.sep}admin${path.sep}`), maxDepth: 6 });
  templates.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
  const base = templates.find((f) => /<\/head>/i.test(read(f) || ''));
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
      if (src.includes('/liquid.js')) edits.push({ file: target, skip: 'already loads Liquid' });
      else edits.push({ file: target, description: 'loads Liquid in the Wagtail admin, with a tiny endpoint that tells it who is signed in', added: ['register_admin_urls → /admin/liquid/identity/', 'insert_global_admin_js → script tag'], next: src.replace(/\s*$/, '') + code, extraProject: `${project}-admin` });
    } else if (pkg) edits.push({ manual: `create a wagtail_hooks.py in one of your apps with the Liquid hooks (see README "Wagtail")` });
  }
  return edits;
}

export function planApp(app, { server = 'http://localhost:4400', project }) {
  const p = project || app.name;
  const tag = scriptTag(server, p);
  const d = app.dir;
  const plan = { app, project: p, edits: [], manual: [] };
  const push = (e, fallback) => { if (e) { if (e.manual) plan.manual.push(e.manual); else plan.edits.push(e); } else if (fallback) plan.manual.push(fallback); };
  switch (app.stack) {
    case 'next':
      if (app.router === 'app') push(nextAppRouter(app, server, p), `add <Script src="${server}/liquid.js" data-project="${p}" strategy="afterInteractive" /> to your root layout`);
      else { const doc = first(d, ['pages/_document.tsx', 'pages/_document.jsx', 'pages/_document.js', 'src/pages/_document.tsx', 'src/pages/_document.jsx', 'src/pages/_document.js']); push(doc && jsxHead(doc, server, p), `add <script src="${server}/liquid.js" data-project="${p}" async /> inside <Head> in pages/_document`); }
      break;
    case 'medusa': push(medusaConfig(app, server, p), 'add a Vite plugin to medusa-config (admin.vite) that inserts the script tag'); break;
    case 'remix': { const f = first(d, ['app/root.tsx', 'app/root.jsx', 'app/root.js']); push(f && jsxHead(f, server, p), `add the script tag to app/root.tsx <head>`); break; }
    case 'sveltekit': push(first(d, ['src/app.html']) && htmlHead(first(d, ['src/app.html']), tag), `add ${tag} to src/app.html`); break;
    case 'angular': push(first(d, ['src/index.html']) && htmlHead(first(d, ['src/index.html']), tag), `add ${tag} to src/index.html`); break;
    case 'vite': case 'html': { const f = first(d, ['index.html', 'src/index.html', 'public/index.html']); push(f && htmlHead(f, tag), `add ${tag} to your index.html`); break; }
    case 'cra': { const f = first(d, ['public/index.html']); push(f && htmlHead(f, tag), `add ${tag} to public/index.html`); break; }
    case 'astro': {
      const files = walk(path.join(d, 'src'), { match: (f) => f.endsWith('.astro') && /<\/head>/i.test(read(f) || ''), maxDepth: 5 });
      // Prefer a shared head component (e.g. BaseHead.astro) that every page with a <head> renders.
      const heads = walk(path.join(d, 'src'), { match: (f, n) => /head/i.test(n) && n.endsWith('.astro') && !/<\/head>/i.test(read(f) || ''), maxDepth: 4 });
      const shared = heads.find((h) => { const comp = path.basename(h, '.astro'); return files.length && files.every((f) => new RegExp(`<${comp}[\\s/>]`).test(read(f) || '')); });
      if (shared) {
        const src = read(shared);
        if (src.includes('/liquid.js')) plan.edits.push({ file: shared, skip: 'already loads Liquid' });
        else plan.edits.push({ file: shared, description: 'adds the script tag to the head component every page renders', added: [tag], next: src.replace(/\s*$/, '\n') + `${tag}\n` });
      } else if (files.length) for (const f of files) push(htmlHead(f, tag));
      else plan.manual.push(`add ${tag} to the <head> of your base layout (or the component that renders <head>)`);
      break;
    }
    case 'django': for (const e of djangoEdits(app, server, p)) push(e); if (!plan.edits.length) plan.manual.push(`add ${tag} to your base template's <head>`); break;
    case 'flask': case 'fastapi': case 'go': {
      const files = walk(d, { match: (f, n) => /\.(html|jinja2?|j2|tmpl|gohtml)$/.test(n) && /<\/head>/i.test(read(f) || ''), maxDepth: 5 });
      if (files.length === 1) push(htmlHead(files[0], tag)); else plan.manual.push(`add ${tag} to the <head> of your base template${files.length ? ` (candidates: ${files.slice(0, 4).map((f) => path.relative(d, f)).join(', ')})` : ''}`);
      break;
    }
    case 'rails': { const f = first(d, ['app/views/layouts/application.html.erb']); push(f && htmlHead(f, scriptTag(server, p, '<% if defined?(current_user) && current_user %> data-user-id="<%= current_user.id %>" data-user-email="<%= current_user.try(:email) %>"<% end %>')), `add ${tag} to app/views/layouts/application.html.erb`); break; }
    case 'laravel': {
      const files = walk(path.join(d, 'resources/views'), { match: (f) => f.endsWith('.blade.php') && /<\/head>/i.test(read(f) || ''), maxDepth: 4 });
      const f = files.find((x) => /layouts/.test(x)) || files[0];
      push(f && htmlHead(f, scriptTag(server, p, '@auth data-user-id="{{ auth()->id() }}" data-user-name="{{ auth()->user()->name }}" data-user-email="{{ auth()->user()->email }}" @endauth')), `add ${tag} to your main Blade layout`);
      break;
    }
    case 'phoenix': { const f = walk(d, { match: (x, n) => n === 'root.html.heex', maxDepth: 6 })[0]; push(f && htmlHead(f, tag), `add ${tag} to root.html.heex`); break; }
    case 'nuxt': plan.manual.push(`in nuxt.config: app: { head: { script: [{ src: '${server}/liquid.js', 'data-project': '${p}', async: true }] } }`); break;
    case 'docusaurus': plan.manual.push(`in docusaurus.config: scripts: [{ src: '${server}/liquid.js', 'data-project': '${p}', async: true }]`); break;
    case 'gatsby': plan.manual.push(`in gatsby-ssr.js: export const onRenderBody = ({ setHeadComponents }) => setHeadComponents([<script key="liquid" src="${server}/liquid.js" data-project="${p}" async />])`); break;
    case 'streamlit': plan.manual.push(`Streamlit cannot take a script tag: run \`liquid dev --proxy http://localhost:8501\` and open the proxy URL`); break;
    default: plan.manual.push(`add ${tag} to your HTML <head>, or run \`liquid dev --proxy http://localhost:<port>\` to inject it without code changes`);
  }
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

export function applyEdits(edits) {
  const done = [];
  for (const e of edits) {
    if (!e.next) continue;
    fs.writeFileSync(e.file, e.next);
    done.push(e.file);
  }
  return done;
}
