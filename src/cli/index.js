#!/usr/bin/env node
// liquid: run the Liquid server, put it in front of any app, set up a project, check changes in CI.
import './quiet.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfigFile, resolveConfig, projectConfig, loadEnvFiles, loadSecretFiles } from '../server/config.js';
import { signJwt } from '../server/auth.js';
import { resolveAi, aiSetupProblem } from '../server/agent/providers.js';
import { VERSION } from '../version.js';

const c = process.stdout.isTTY && !process.env.NO_COLOR ? { b: (s) => `\x1b[1m${s}\x1b[22m`, d: (s) => `\x1b[2m${s}\x1b[22m`, g: (s) => `\x1b[32m${s}\x1b[39m`, y: (s) => `\x1b[33m${s}\x1b[39m`, r: (s) => `\x1b[31m${s}\x1b[39m`, c: (s) => `\x1b[36m${s}\x1b[39m` } : new Proxy({}, { get: () => (s) => s });

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      const key = k.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (v !== undefined) out[key] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) out[key] = argv[++i];
      else out[key] = true;
    } else if (a.startsWith('-') && a.length === 2) { out[a.slice(1)] = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : true; }
    else out._.push(a);
  }
  return out;
}

const HELP = `${c.b('liquid')} — let each person reshape your web app by asking

${c.b('Usage')}
  liquid dev [--port 4400] [--proxy http://localhost:3000 [--proxy-port 4401]]
      Start the Liquid server (and optionally the zero-setup proxy in front of your app).
  liquid proxy <app-url> [--port 4401] [--server http://localhost:4400] [--project name]
      Put Liquid in front of any running web app without touching its code.
  liquid init [--yes] [--dry-run] [--server URL] [--no-db]
      Find every app here (monorepos too), add Liquid's script tag in the right place, connect the
      database read-only if one is configured, and write liquid.config.json. Shows the plan first.
  liquid check --url <app-url> [--users a,b] [--repair] [--json]
      Load the app as each person in headless Chromium and verify every change still fits.
  liquid sign <user-id> [--name N] [--email E] [--owner] [--secret S] [--expires 3600]
      Print a signed user token (for testing signed identity).
  liquid doctor [--ai] [--json]
      Check your setup and exit 1 on a problem (--ai also sends one small test request to the AI provider).
  liquid db copy --to <postgres-url> [--from .liquid/liquid.db]
      Copy Liquid's data from its SQLite file into PostgreSQL (to run several servers).
  liquid db backup [--to backup.db]
      A consistent copy of the SQLite database, taken while the server runs.
  liquid project export [--to file.json]  |  liquid project import <file.json>
      Move changes for everyone between installs (staging → production). --server, --token, --project.
  liquid token         Print the dashboard link.
  liquid --version     Print the version.

${c.b('Options')}
  --config <file>   Use a specific config file (default: liquid.config.{json,mjs,js})
  --project <name>  Project id (default: folder name)

Docs: https://github.com/suhaanm/liquid#readme
`;

async function load(args) {
  loadEnvFiles(process.cwd());
  loadSecretFiles(process.env);
  const { file, config } = await loadConfigFile(process.cwd(), args.config || null);
  if (Array.isArray(config.envFiles)) loadEnvFiles(process.cwd(), process.env, config.envFiles);
  if (args.project) config.project = args.project;
  const cfg = resolveConfig(config, { cwd: process.cwd() });
  if (args.port && ['dev', 'serve', 'start'].includes(args._[0])) cfg.port = Number(args.port);
  if (args.host && ['dev', 'serve', 'start'].includes(args._[0])) cfg.host = String(args.host);
  return { file, cfg };
}

// True when run through `npx useliquid …` rather than an installed `liquid` command.
const viaNpx = () => process.env.npm_command === 'exec';

function snippet(server, project) {
  return `<script src="${server}/liquid.js" data-project="${project}" async></script>`;
}

async function cmdDev(args) {
  const { file, cfg } = await load(args);
  const { createLiquidServer } = await import('../server/app.js');
  const { createLogger } = await import('../server/log.js');
  const log = createLogger();
  // A server should not die on one stray promise; it logs it. A thrown exception leaves unknown state, so it exits
  // (non-zero) after closing what it can, and the process manager restarts it.
  process.on('unhandledRejection', (e) => log.error('[liquid] unhandled rejection:', e));
  const app = await createLiquidServer(cfg, { log });
  process.on('uncaughtException', async (e) => { log.error('[liquid] crashed:', e); try { await Promise.race([app.close({ delayMs: 0, timeoutMs: 3000 }), new Promise((r) => setTimeout(r, 4000))]); } catch (_) {} process.exit(1); });
  let url;
  try { url = await app.listen(); }
  catch (e) { if (e.code === 'EADDRINUSE') { console.error(c.r(`Port ${cfg.port} is in use. Is Liquid already running? Use --port to pick another.`)); process.exit(1); } throw e; }
  const target = args.proxy || (cfg.proxy && cfg.proxy.target);
  let proxyUrl = null; let proxy = null;
  if (target) {
    const { createProxy } = await import('../server/proxy.js');
    proxy = createProxy({ target, liquidServer: url, project: cfg.project, port: Number(args.proxyPort || (cfg.proxy && cfg.proxy.port) || 4401), host: cfg.host });
    proxyUrl = await proxy.listen();
  }
  const ai = (app.cfgFor(cfg.project) || cfg).ai;
  const live = resolveAi(ai);
  const problem = aiSetupProblem(ai);
  const tokenFromEnv = !!(process.env.LIQUID_ADMIN_TOKEN || process.env.LIQUID_ADMIN_TOKENS || cfg.adminToken);
  const shown = cfg.publicUrl || url;
  if (log.json) {
    log.event('info', 'liquid started', { version: VERSION, url, publicUrl: cfg.publicUrl || null, project: cfg.project, storage: app.db.label, server: app.cluster.id, provider: problem ? null : live.provider, model: problem ? null : live.model || null, aiProblem: problem || null });
  } else {
  console.log(`\n  ${c.b('Liquid')} ${c.d(`v${VERSION}${problem ? '' : ` · ${live.provider}${live.model ? ` · ${live.model}` : ''}${ai.aiSource ? ' (dashboard)' : ''}`}`)}\n`);
  console.log(`  Server      ${c.c(shown)}${shown !== url ? c.d(`  (listening on ${url})`) : ''}`);
  // A token set in the environment is never printed: logs on a server are read by more people than its secrets.
  console.log(`  Dashboard   ${c.c(tokenFromEnv ? `${shown}/dashboard` : `${shown}/dashboard#token=${app.adminToken}`)}${tokenFromEnv ? c.d('  (sign in with your LIQUID_ADMIN_TOKEN)') : ''}`);
  if (app.db.dialect !== 'sqlite') console.log(`  Storage     ${app.db.label}`);
  if (problem) console.log(`  AI          ${c.y(`${/^No AI provider/.test(problem) ? 'not set up yet' : problem.replace(/\.$/, '')}: open the dashboard → Settings → AI provider`)}`);
  if (proxyUrl) console.log(`  Your app    ${c.c(proxyUrl)}  ${c.d(`(proxy for ${target}, Liquid injected)`)}`);
  console.log(`  Project     ${cfg.project}${file ? c.d(`  (${path.relative(process.cwd(), file)})`) : c.d('  (no config file; defaults)')}`);
  if (!proxyUrl && !file) console.log(`\n  Add to your app's HTML (or run ${c.b('liquid init')}):\n  ${c.g(snippet(url, cfg.project))}`);
  console.log(c.d(`\n  Press Alt+L (⌥L) in the app to open Liquid. Ctrl+C to stop.\n`));
  }
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) { log.warn('[liquid] stopping now'); process.exit(1); }
    stopping = true;
    if (!log.json) console.log(c.d('\n  stopping…')); else log.event('info', 'liquid stopping', { signal });
    if (proxy) await proxy.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT')); process.on('SIGTERM', () => stop('SIGTERM'));
}

async function cmdProxy(args) {
  const target = args._[1];
  if (!target) { console.error('Usage: liquid proxy <app-url>'); process.exit(1); }
  const { cfg } = await load(args);
  const server = args.server || `http://localhost:${cfg.port}`;
  try { await fetch(`${server}/health`); } catch (_) { console.log(c.y(`  Note: no Liquid server answering at ${server}. Start it with \`liquid dev\` (or use \`liquid dev --proxy ${target}\` to run both).`)); }
  const { createProxy } = await import('../server/proxy.js');
  const proxy = createProxy({ target, liquidServer: server, project: args.project || cfg.project, port: Number(args.port || 4401), host: cfg.host });
  const url = await proxy.listen();
  console.log(`\n  ${c.b('Liquid proxy')}  ${c.c(url)}  →  ${target}\n  ${c.d('Open the proxy URL instead of your app. Ctrl+C to stop.')}\n`);
  const stopProxy = async () => { await proxy.close(); process.exit(0); };
  process.on('SIGINT', stopProxy); process.on('SIGTERM', stopProxy);
}

async function confirm(question, def = true) {
  if (!process.stdin.isTTY) return def;
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`  ${question} ${c.d(def ? '[Y/n]' : '[y/N]')} `)).trim().toLowerCase();
  rl.close();
  return a ? a.startsWith('y') : def;
}

async function cmdInit(args) {
  const { detectApps, planApp, detectDatabase, applyEdits } = await import('./install.js');
  const root = process.cwd();
  const server = String(args.server || 'http://localhost:4400').replace(/\/$/, '');
  const rel = (f) => path.relative(root, f) || '.';
  const { monorepo, apps } = detectApps(root);
  const taken = new Set();
  const plans = apps.map((app) => {
    let name = app.name; let i = 2;
    while (taken.has(name)) name = `${app.name}-${i++}`;
    taken.add(name);
    return planApp(app, { server, project: name });
  });
  const db = args.noDb || args.db === false ? null : detectDatabase([root, ...apps.map((a) => a.dir)]);
  const cfgFile = path.join(root, 'liquid.config.json');
  const hasCfg = fs.existsSync(cfgFile);

  console.log(`\n  ${c.b('Liquid setup')}${monorepo ? c.d(`  ·  monorepo with ${apps.length} app${apps.length === 1 ? '' : 's'}`) : ''}\n`);
  for (const p of plans) {
    console.log(`  ${c.b(p.app.label)}  ${c.d(`${rel(p.app.dir)} · project "${p.project}"`)}`);
    for (const e of p.edits) {
      if (e.skip) { console.log(`    ${c.d('·')} ${rel(e.file)} ${c.d(e.skip)}`); continue; }
      console.log(`    ${c.g('+')} ${rel(e.file)} ${c.d(`— ${e.description}`)}`);
      for (const line of e.added) console.log(`        ${c.g(line.length > 110 ? line.slice(0, 107) + '…' : line)}`);
    }
    for (const m of p.manual) console.log(`    ${c.y('→')} ${m}`);
    console.log('');
  }
  if (db) {
    const where = db.file ? rel(db.file) : `${db.variable} in ${rel(db.envFile)}`;
    console.log(`  ${c.b('Data')}  ${c.d(`found a ${db.type} database (${where})`)}`);
    console.log(c.d(`    A connector lets changes read real data: read-only, owners only, credential tables and columns hidden.`));
    if (!db.file) console.log(c.d(`    liquid.config.json will say "env:${db.variable}", so the URL itself never goes in the file.`));
    console.log('');
  }
  if (!hasCfg) console.log(`  ${c.g('+')} liquid.config.json ${c.d('— projects, identity, data and code access for the agent')}\n`);

  const edits = plans.flatMap((p) => p.edits.filter((e) => e.next));
  if (args.dryRun) { console.log(c.d('  Dry run: nothing was written.\n')); return; }
  const yes = args.yes || args.y || args.write;
  if (!yes && !process.stdin.isTTY) { console.log(`  Run ${c.b('liquid init --yes')} to apply this, or ${c.b('--dry-run')} to only look.\n`); return; }
  if (!yes && !(await confirm(edits.length ? `Apply ${edits.length} edit${edits.length === 1 ? '' : 's'} and write the config?` : 'Write the config?'))) { console.log(c.d('  Nothing written.\n')); return; }
  const useDb = db && (yes || await confirm('Connect the database (read-only, owners only)?'));

  const written = applyEdits(edits);
  if (!hasCfg) {
    const isGit = (() => { try { execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, stdio: 'ignore' }); return true; } catch (_) { return false; } })();
    const projects = {};
    for (const p of plans) {
      projects[p.project] = { source: { root: rel(p.app.dir) } };
      for (const e of p.edits) if (e.extraProject) projects[e.extraProject] = { source: { root: rel(p.app.dir) } };
    }
    const names = Object.keys(projects);
    const cfg = { project: names[0], identity: { mode: 'open', owners: [] }, functions: { allowHosts: [] } };
    try { const u = new URL(server); if (/^(localhost|127\.0\.0\.1)$/.test(u.hostname) && u.port && u.port !== '4400') cfg.port = Number(u.port); } catch (_) {}
    if (names.length === 1) cfg.source = projects[names[0]].source; else cfg.projects = projects;
    if (!isGit) cfg.promote = { enabled: false };
    if (useDb) {
      cfg.connectors = { app: db.file ? { file: rel(db.file), description: `${plans[0].app.label.replace(/ \(.*\)$/, '')} database` } : { url: `env:${db.variable}`, description: `${(plans.find((p) => p.app.dir === db.dir) || plans[0]).app.label.replace(/ \(.*\)$/, '')} database` } };
      if (db.envFile && path.dirname(db.envFile) !== root) cfg.envFiles = [rel(db.envFile)];
    }
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n');
  }
  const gi = path.join(root, '.gitignore');
  const giText = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : null;
  if (giText !== null && !/^\/?\.liquid\/?$/m.test(giText)) fs.appendFileSync(gi, `${giText.endsWith('\n') || !giText ? '' : '\n'}.liquid/\n`);
  console.log(`  ${c.g('Done.')} ${written.length ? `Edited ${written.map(rel).join(', ')}. ` : ''}${hasCfg ? 'Kept your liquid.config.json.' : 'Wrote liquid.config.json.'}`);
  console.log(`\n  Next: ${c.b(`${viaNpx() ? 'npx useliquid' : 'liquid'} dev`)}, open your app and press ${c.b('Alt+L')}.`);
  console.log(c.d(`  Owner tools (apply for everyone, promote to code) show for ids in identity.owners; the dashboard's People page lists ids.\n`));
}

async function cmdCheck(args) {
  const { cfg } = await load(args);
  const server = String(args.server || `http://localhost:${cfg.port}`).replace(/\/+$/, '');
  const tokenFile = path.join(cfg.dataDir, 'admin-token');
  const token = args.token || process.env.LIQUID_ADMIN_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : null);
  if (!args.url) { console.error('Usage: liquid check --url <app-url> [--server <liquid-url>] [--on-server] [--repair] [--json]'); process.exit(2); }
  if (!token) { console.error(c.r('No admin token. Start the server once with `liquid dev`, or pass --token.')); process.exit(2); }
  const project = args.project || cfg.project;
  const users = args.users ? String(args.users).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const call = async (method, p, body) => {
    let res;
    try { res = await fetch(`${server}${p}${p.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { console.error(c.r(`Cannot reach the Liquid server at ${server}: ${e.message}`)); process.exit(2); }
    let data = null; try { data = await res.json(); } catch (_) {}
    if (!res.ok && res.status !== 202) { const e = new Error((data && data.error) || `${p} failed (${res.status})`); e.status = res.status; throw e; }
    return data;
  };
  const progress = args.json ? () => {} : (m) => process.stderr.write(c.d(`  ${m}\n`));
  let data;
  try {
    // The browser runs here (in CI, where Playwright is installed) unless --on-server or Playwright is missing:
    // the server plans who sees which pages, and records what this machine found.
    let chromium = null;
    if (!args.onServer && !args['on-server']) { try { const { loadPlaywright } = await import('../server/check.js'); chromium = await loadPlaywright(); } catch (_) {} }
    if (chromium) {
      const { executeCheck } = await import('../server/check.js');
      const plan = await call('POST', '/v1/admin/check/plan', { users });
      progress(`checking ${plan.targets.reduce((n, t) => n + t.changes.length, 0)} changes for ${plan.targets.length} people in a browser here`);
      const results = await executeCheck({ plan, baseUrl: args.url, server, chromium, headless: !args.headed, repair: !!args.repair, timeoutMs: Number(args.timeout || 20000), log: progress });
      data = await call('POST', '/v1/admin/check/results', { results, repair: !!args.repair });
    } else {
      // On the Liquid server, as a background job (no proxy timeout can cut it off), polled until done.
      progress(args.onServer || args['on-server'] ? 'checking on the Liquid server' : 'Playwright is not installed here, so the check runs on the Liquid server');
      const job = await call('POST', '/v1/admin/check', { url: args.url, users, repair: !!args.repair, async: true });
      if (job && job.jobId) {
        for (;;) {
          await new Promise((r) => setTimeout(r, 1500));
          const st = await call('GET', `/v1/admin/jobs/${job.jobId}`);
          if (st.status === 'done') { data = st.result; break; }
          if (st.status === 'error') throw new Error(st.error || 'the check failed');
        }
      } else data = job;
    }
  } catch (e) { console.error(c.r(e.message)); process.exit(2); }
  if (args.json) { console.log(JSON.stringify(data, null, 2)); process.exit(data.ok ? 0 : 1); }
  const icon = { ok: c.g('✓'), warning: c.y('!'), broken: c.r('✕'), crashed: c.r('✕'), error: c.r('✕'), skipped: c.d('–') };
  console.log('');
  for (const r of data.results) {
    console.log(`  ${icon[r.status] || '?'} ${r.title} ${c.d(`· ${r.userId}${r.url ? ` · ${new URL(r.url).pathname}` : ''}`)}`);
    if (r.reason) console.log(c.d(`      ${r.reason}`));
    for (const m of r.missing || []) console.log(c.r(`      missing ${m.selector}${m.description ? ` (${m.description})` : ''}`));
    for (const k of r.failedChecks || []) console.log(c.y(`      check failed: ${k.type} ${k.selector || ''} ${k.detail || ''}`));
    for (const e of r.errors || []) console.log(c.r(`      error: ${e.message}`));
    if (r.repairRun) console.log(c.c(`      repair started (${r.repairRun})`));
  }
  console.log(`\n  ${data.ok ? c.g(`All ${data.checked} changes fit this build.`) : c.r(`${data.broken} of ${data.checked} changes no longer fit.`)}\n`);
  process.exit(data.ok ? 0 : 1);
}

async function cmdSign(args) {
  const { cfg } = await load(args);
  const secret = args.secret || cfg.identity.secret;
  const user = args._[1];
  if (!user) { console.error('Usage: liquid sign <user-id> [--name] [--email] [--owner]'); process.exit(1); }
  if (!secret) { console.error(c.r('No secret: set LIQUID_SECRET or identity.secret, or pass --secret')); process.exit(1); }
  console.log(signJwt({ sub: user, name: args.name || user, ...(args.email ? { email: args.email } : {}), ...(args.owner ? { liquid_role: 'owner' } : {}) }, secret, { expiresIn: Number(args.expires || 3600) }));
}

async function cmdDoctor(args) {
  // Every finding is kept, so --json can print them and a problem makes the exit code 1 (for CI and deploy checks).
  const results = []; const json = !!args.json;
  const say = (level, sym, m) => { results.push({ level, message: m }); if (!json) console.log(`  ${sym} ${m}`); };
  const ok = (m) => say('ok', c.g('✓'), m); const warn = (m) => say('warning', c.y('!'), m); const bad = (m) => say('problem', c.r('✕'), m);
  try { await doctorChecks(args, { ok, warn, bad }); } finally {
    if (json) process.stdout.write(JSON.stringify({ ok: !results.some((r) => r.level === 'problem'), results }, null, 2) + '\n');
    if (results.some((r) => r.level === 'problem')) process.exitCode = 1;
  }
}

// Top-level options Liquid knows (anything else in liquid.config.json is most likely a typo).
const KNOWN_OPTIONS = new Set(['port', 'host', 'project', 'dataDir', 'dataFile', 'database', 'publicUrl', 'basePath', 'origins', 'allowAnyProject', 'identity', 'ai', 'source', 'runtime', 'functions', 'capabilities', 'email', 'repair', 'retention', 'limits', 'promote', 'proxy', 'alerts', 'trustProxy', 'cors', 'projects', 'connectors', 'dataAccess', 'privacy', 'metrics', 'context', 'adminToken', 'backendSecret', 'envFiles', '$schema']);

async function doctorChecks(args, { ok, warn, bad }) {
  if (!args.json) console.log('');
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj > 22 || (maj === 22 && min >= 13)) ok(`Node ${process.versions.node}`); else bad(`Node ${process.versions.node}: Liquid needs 22.13 or newer (built-in SQLite)`);
  let cfg;
  let rawConfig = {};
  try { ({ cfg } = await load(args)); rawConfig = (await loadConfigFile(process.cwd(), args.config || null)).config || {}; cfg = projectConfig(cfg, args.project || cfg.project) || cfg; ok(`config for project "${args.project || cfg.project}"`); } catch (e) { bad(`config: ${e.message}`); return; }
  for (const k of Object.keys(rawConfig)) if (!KNOWN_OPTIONS.has(k)) bad(`"${k}" is not a Liquid option (a typo?${/origin/i.test(k) ? ' did you mean "origins"?' : /ident/i.test(k) ? ' did you mean "identity"?' : ''})`);
  const { identityProblems } = await import('../server/identity.js');
  for (const p of identityProblems(cfg.identity || {})) bad(p);
  for (const u of [].concat(cfg.identity.jwksUrl || [])) {
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } });
      const body = await res.json().catch(() => null);
      if (res.ok && body && Array.isArray(body.keys) && body.keys.length) ok(`sign-in keys at ${u}: ${body.keys.length}`); else bad(`sign-in keys at ${u}: ${res.status}${body && !Array.isArray(body.keys) ? ', not a JWKS document' : ''}`);
    } catch (e) { bad(`sign-in keys at ${u}: ${e.message}`); }
  }
  if (cfg.identity.claims && cfg.identity.claims.tenant && !cfg.identity.tenantOptional) ok(`tenants from the "${cfg.identity.claims.tenant}" claim (tokens without it are refused)`);
  await doctorAi(cfg, args, { ok, warn, bad });
  try { const r = await fetch(`http://localhost:${cfg.port}/health`, { signal: AbortSignal.timeout(3000) }); const h = await r.json(); ok(`server running on :${cfg.port} (Liquid ${h.version})`); } catch (_) { warn(`no server on :${cfg.port} (start it with \`liquid dev\`)`); }
  if (cfg.source.root) {
    if (!fs.existsSync(cfg.source.root)) bad(`source.root ${cfg.source.root} does not exist`);
    else { ok(`source code readable by the agent: ${cfg.source.root}`); try { execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cfg.source.root, stdio: 'ignore' }); ok('git repository with commits (promote to code works)'); } catch (_) { warn('source.root is not a git repository with commits: promote to code is unavailable'); } }
  } else warn('no source.root: the agent cannot read your code and promote is unavailable');
  if (cfg.identity.mode === 'open') warn('identity.mode is "open": fine for local use; use "signed" with LIQUID_SECRET for real users');
  else ok('signed identity');
  if (cfg.functions.enabled !== false) { if ((cfg.functions.allowHosts || []).length) ok(`server functions may fetch: ${cfg.functions.allowHosts.join(', ')}`); else warn('server functions have no allowed hosts (outside data is unavailable)'); }
  if (cfg.dataAccess === 'app-api-only') ok('data: app API only (direct database connectors are off)');
  else if (cfg.connectors && Object.keys(cfg.connectors).length) {
    const { createData } = await import('../server/data/index.js');
    const { openDb } = await import('../server/db.js');
    const data = createData({ cfgFor: () => cfg, db: await openDb(':memory:'), isLoopback: () => true, log: { warn() {}, error() {} } });
    const st = await data.status(args.project || cfg.project);
    for (const conn of st.connectors) {
      if (conn.ok) ok(`data "${conn.name}" (${conn.type}): ${conn.tables} tables, ${conn.readOnly ? 'read-only' : `writable: ${conn.writable.join(', ') || 'none'}`}, ${conn.who === 'everyone' ? `everyone (per-person: ${conn.perPerson.join(', ') || 'none'})` : 'owners only'}, ${conn.hiddenColumns} sensitive columns hidden`);
      else bad(`data "${conn.name}": ${conn.error}`);
    }
    await data.closeAll();
    if (cfg.identity.mode !== 'signed' && !['127.0.0.1', 'localhost', '::1'].includes(String(cfg.host || '127.0.0.1'))) warn('data connectors are refused while identity is open and Liquid listens beyond this machine; use signed identity');
  }
  try { await import('playwright'); ok('Playwright installed (liquid check works)'); } catch (_) { warn('Playwright not installed: `liquid check` needs `npm i -D playwright`'); }
  if (!args.json) console.log('');
}

// Which AI provider is in effect: a setting saved in the dashboard (stored in Liquid's database) wins over the
// config file. `--ai` also sends one small request to prove the key and model work (it costs a few tokens).
async function doctorAi(cfg, args, { ok, warn, bad }) {
  const { resolveAi, presetFor, testProvider } = await import('../server/agent/providers.js');
  const project = args.project || cfg.project;
  let ai = cfg.ai || {}; let from = 'the config file';
  const dbFile = cfg.dataFile || path.join(cfg.dataDir, 'liquid.db');
  if ((cfg.database && cfg.database.url) || fs.existsSync(dbFile)) {
    let db;
    try {
      const { openDb } = await import('../server/db.js'); const { createSettings } = await import('../server/settings.js');
      db = await openDb(cfg.database && cfg.database.url ? { ...cfg.database, startupWaitMs: 5000 } : dbFile, { log: { warn() {}, log() {} } });
      ok(`storage: ${db.label}`);
      const secret = await db.kvGet('server_secret');
      const saved = secret ? (await createSettings({ db, secret, log: { warn: (m) => warn(String(m).replace('[liquid] ', '')) } })).ai(project) : null;
      if (saved) { ai = { ...ai, ...saved }; from = saved.source === 'server' ? 'the dashboard for every project' : 'the dashboard for this project'; }
    } catch (e) { (cfg.database && cfg.database.url ? bad : warn)(`could not read Liquid's storage: ${e.message}`); }
    finally { try { if (db) await db.close(); } catch (_) {} }
  }
  const auto = !ai.provider || ai.provider === 'auto';
  const r = resolveAi(ai); const preset = presetFor(r.provider);
  const label = preset ? preset.label : r.provider;
  if (auto && aiSetupProblem(ai)) { bad('AI: not set up yet. Open the dashboard → Settings → AI provider and add an API key, or install Claude Code here and sign in'); return; }
  ok(`AI: ${label}${r.model ? ` · ${r.model}` : ''} (set in ${from}${auto ? ', provider chosen automatically' : ''})`);
  if (r.provider === 'mock') return;
  if (!preset || preset.engine === 'agent-sdk') {
    const { claudeExecutable } = await import('../server/agent/providers.js');
    const exe = claudeExecutable();
    if (exe) ok(`Claude Code: ${exe}${process.env.LIQUID_CLAUDE_PATH ? ' (LIQUID_CLAUDE_PATH)' : ' (from PATH)'}`);
    try {
      // Windows installs `claude.cmd`, which only starts through a shell.
      const out = execFileSync(exe || 'claude', ['auth', 'status'], { encoding: 'utf8', timeout: 15000, shell: process.platform === 'win32' });
      if (/"loggedIn":\s*true/.test(out)) ok('Claude Code is signed in on this machine');
      else warn('Claude Code is installed but not signed in: run `claude` and log in, or pick an API provider in Settings');
    } catch (_) { bad('Claude Code is not installed here: on a server, choose an API provider in the dashboard (Settings → AI provider)'); }
  } else if (preset.needsKey && !r.apiKey) {
    bad(`${label} needs an API key: save one in the dashboard (Settings → AI provider)${preset.keyEnv ? ` or set ${preset.keyEnv}` : ''}`);
  } else if (r.apiKey) ok(`${label} API key present${ai.apiKey ? '' : ` (from ${preset.keyEnv})`}`);
  if (preset && preset.engine === 'openai' && !r.model) warn('no model chosen: pick one in Settings → AI provider');
  if (preset && preset.engine === 'openai' && r.baseUrl && /localhost|127\.0\.0\.1/.test(r.baseUrl)) {
    try { const res = await fetch(`${r.baseUrl.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(3000) }); if (res.ok) ok(`${label} is running at ${r.baseUrl}`); else warn(`${label} answered ${res.status} at ${r.baseUrl}`); }
    catch (e) { if (e && e.cause && /ECONNREFUSED|ENOTFOUND/.test(String(e.cause.code))) bad(`${label} is not running at ${r.baseUrl}`); else warn(`${label} at ${r.baseUrl} did not answer /models in 3 s (some servers don't list models; requests may still work)`); }
  }
  if (args.ai) {
    const t = await testProvider(ai);
    if (t.ok) ok(`test request worked: called a tool in ${t.ms < 1000 ? `${t.ms} ms` : `${(t.ms / 1000).toFixed(1)} s`}${t.usage ? ` (${t.usage.input + t.usage.output} tokens)` : ''}`);
    else bad(`test request failed: ${t.error}`);
  } else if (!args.json) console.log(`  ${c.d('  run `liquid doctor --ai` to send one small test request')}`);
}

// liquid db copy: everything from the SQLite file into a PostgreSQL database (empty, or partly copied before).
async function cmdDb(args) {
  const sub = args._[1];
  if (sub === 'backup') return dbBackup(args);
  if (sub !== 'copy') { console.error('Usage: liquid db copy --to <postgres-url> [--from .liquid/liquid.db]\n       liquid db backup [--to backup.db]'); process.exit(1); }
  const { cfg } = await load(args);
  const from = path.resolve(String(args.from || cfg.dataFile || path.join(cfg.dataDir, 'liquid.db')));
  const to = String(args.to || process.env.LIQUID_DATABASE_URL || (cfg.database && cfg.database.url) || '');
  if (!fs.existsSync(from)) { console.error(c.r(`No SQLite database at ${from}`)); process.exit(1); }
  if (!/^postgres(ql)?:\/\//.test(to)) { console.error(c.r('Pass the PostgreSQL URL: liquid db copy --to postgres://…')); process.exit(1); }
  const { openDb } = await import('../server/db.js');
  const quiet = { log() {}, warn: (...a) => console.warn(...a) };
  const src = await openDb(from, { log: quiet });
  const dst = await openDb({ ...(cfg.database || {}), url: to }, { log: quiet });
  console.log(`\n  Copying ${c.b(from)}\n       to ${c.b(dst.label)}\n`);
  const theirs = await dst.kvGet('server_secret'); const ours = await src.kvGet('server_secret');
  if (theirs && ours && theirs !== ours) console.log(c.y('  The target already has its own secrets (a Liquid server started on it before). They are kept, so API keys\n  saved in the old dashboard must be entered again, and people sign in again.\n'));
  const tables = ['users', 'changes', 'versions', 'hidden', 'runs', 'store', 'health', 'snapshots', 'requests', 'notifications', 'outbox', 'fn_runs', 'promotions', 'kv', 'data_log', 'settings'];
  let total = 0;
  for (const t of tables) {
    let last = 0; let n = 0;
    for (;;) {
      const rows = await src.all(`SELECT rowid AS _rid, * FROM ${t} WHERE rowid > ? ORDER BY rowid LIMIT 500`, last);
      if (!rows.length) break;
      last = rows[rows.length - 1]._rid;
      await dst.tx(async (q) => {
        for (const r of rows) {
          delete r._rid;
          const cols = Object.keys(r);
          const res = await q.run(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`, ...cols.map((k) => r[k]));
          n += res.changes;
        }
      });
    }
    total += n;
    console.log(`  ${c.g('✓')} ${t.padEnd(14)} ${n} row${n === 1 ? '' : 's'}`);
  }
  // ids copied as they were: move the sequences past them
  for (const t of ['health', 'data_log']) await dst.run(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), COALESCE((SELECT MAX(id) FROM ${t}), 0) + 1, false)`);
  await src.close(); await dst.close();
  console.log(`\n  Copied ${total} rows. Start Liquid with ${c.b('LIQUID_DATABASE_URL')} set to that database.\n`);
}

// A consistent copy of the SQLite database while the server keeps running (VACUUM INTO includes what is still in the
// WAL file, which copying liquid.db alone would miss). PostgreSQL installs use pg_dump or their provider's backups.
async function dbBackup(args) {
  const { cfg } = await load(args);
  if (cfg.database && cfg.database.url) { console.error(c.y('This install stores its data in PostgreSQL: back it up with pg_dump or your provider\'s snapshots.')); process.exit(1); }
  const from = path.resolve(String(args.from || cfg.dataFile || path.join(cfg.dataDir, 'liquid.db')));
  if (!fs.existsSync(from)) { console.error(c.r(`No SQLite database at ${from}`)); process.exit(1); }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const to = path.resolve(String(args.to || path.join(cfg.dataDir, `backup-${stamp}.db`)));
  if (fs.existsSync(to)) { console.error(c.r(`${to} already exists`)); process.exit(1); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(from, { readOnly: true });
  try { db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`); } finally { db.close(); }
  console.log(`  ${c.g('✓')} ${to} (${(fs.statSync(to).size / 1024).toFixed(0)} KB). Restore by stopping Liquid and putting it in place of ${path.basename(from)}.`);
}

// Changes for everyone, from one install to another (staging → production): export to a file, import from it.
async function cmdProject(args) {
  const sub = args._[1];
  const { cfg } = await load(args);
  const server = String(args.server || process.env.LIQUID_URL || `http://localhost:${cfg.port}`).replace(/\/+$/, '');
  const tokenFile = path.join(cfg.dataDir, 'admin-token');
  const token = args.token || process.env.LIQUID_ADMIN_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : null);
  const project = String(args.project || cfg.project);
  if (!['export', 'import'].includes(sub)) { console.error('Usage: liquid project export [--to file.json] | liquid project import <file.json>   [--server <liquid-url>] [--token <admin-token>] [--project <id>]'); process.exit(2); }
  if (!token) { console.error(c.r('No admin token: pass --token or set LIQUID_ADMIN_TOKEN.')); process.exit(2); }
  const call = async (method, p, body) => {
    let res;
    try { res = await fetch(`${server}${p}?project=${encodeURIComponent(project)}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { console.error(c.r(`Cannot reach the Liquid server at ${server}: ${e.message}`)); process.exit(2); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { console.error(c.r(`${server} answered ${res.status}: ${data.error || ''}`)); process.exit(1); }
    return data;
  };
  if (sub === 'export') {
    const data = await call('GET', '/v1/admin/project/export');
    const to = args.to ? path.resolve(String(args.to)) : null;
    if (to) { fs.writeFileSync(to, JSON.stringify(data, null, 2)); console.log(`  ${c.g('✓')} ${data.changes.length} change${data.changes.length === 1 ? '' : 's'} for everyone → ${to}`); }
    else process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const file = args._[2] || args.from;
  if (!file) { console.error('Usage: liquid project import <file.json>'); process.exit(2); }
  const data = JSON.parse(fs.readFileSync(path.resolve(String(file)), 'utf8'));
  const r = await call('POST', '/v1/admin/project/import', data);
  console.log(`  ${c.g('✓')} ${r.created} created, ${r.updated} updated, ${r.unchanged} unchanged${r.rejected.length ? `, ${c.r(`${r.rejected.length} rejected`)}` : ''}`);
  for (const x of r.rejected) console.log(`    ${c.r('✕')} ${x.title || x.id}: ${x.errors.join('; ')}`);
  if (r.rejected.length) process.exitCode = 1;
}

async function cmdToken(args) {
  const { cfg } = await load(args);
  const where = cfg.publicUrl || `http://localhost:${cfg.port}${cfg.basePath || ''}`;
  if (process.env.LIQUID_ADMIN_TOKEN) { console.log(`${where}/dashboard  (the token is LIQUID_ADMIN_TOKEN)`); return; }
  let token = null;
  if (cfg.database && cfg.database.url) {
    const { openDb } = await import('../server/db.js');
    const db = await openDb({ ...cfg.database, startupWaitMs: 5000 }, { log: { warn() {}, log() {} } });
    try { token = await db.kvGet('admin_token'); } finally { await db.close(); }
  } else {
    const f = path.join(cfg.dataDir, 'admin-token');
    if (fs.existsSync(f)) token = fs.readFileSync(f, 'utf8').trim();
  }
  if (!token) { console.error('No token yet: start the server once with `liquid dev`.'); process.exit(1); }
  console.log(`${where}/dashboard#token=${token}`);
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
if (cmd === 'version' || args.version || args.v) { console.log(VERSION); process.exit(0); }
const run = { dev: cmdDev, serve: cmdDev, start: cmdDev, proxy: cmdProxy, init: cmdInit, check: cmdCheck, sign: cmdSign, doctor: cmdDoctor, token: cmdToken, db: cmdDb, project: cmdProject }[cmd];
if (!run || args.help || args.h) { console.log(HELP); process.exit(run || !cmd ? 0 : 1); }
run(args).catch((e) => { console.error(c.r(`\n  ${e.message}\n`)); if (process.env.LIQUID_DEBUG) console.error(e); process.exit(1); });
