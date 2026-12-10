// liquid: run the Liquid server, put it in front of any app, set up a project, check changes in CI.
// (Started by index.js, which first checks that this Node.js can run it.)
import './quiet.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfigFile, resolveConfig, projectConfig, loadEnvFiles, loadSecretFiles, shutdownPlan, adminTokenList } from '../server/config.js';
import { createLogger } from '../server/log.js';
import { signJwt } from '../server/auth.js';
import { resolveAi, aiSetupProblem } from '../server/agent/providers.js';
import { VERSION } from '../version.js';

const c = process.stdout.isTTY && !process.env.NO_COLOR ? { b: (s) => `\x1b[1m${s}\x1b[22m`, d: (s) => `\x1b[2m${s}\x1b[22m`, g: (s) => `\x1b[32m${s}\x1b[39m`, y: (s) => `\x1b[33m${s}\x1b[39m`, r: (s) => `\x1b[31m${s}\x1b[39m`, c: (s) => `\x1b[36m${s}\x1b[39m` } : new Proxy({}, { get: () => (s) => s });

// An error that stops the CLI: one JSON line (level error) with LIQUID_LOG_FORMAT=json, so the log collector shows
// why a server never started; red text otherwise.
function fatal(e) {
  const log = createLogger();
  if (log.json) log.error(e instanceof Error ? e : String(e));
  else { console.error(c.r(`\n  ${e instanceof Error ? e.message : e}\n`)); if (process.env.LIQUID_DEBUG && e instanceof Error) console.error(e); }
}

const MULTI = new Set(['claim', 'tenantMap']);
// switches that never take a value (`--drop-tenant changes.json` keeps the file as the argument)
const FLAGS = new Set(['force', 'yes', 'json', 'dropTenant', 'repair', 'headed', 'onServer']);
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      const key = k.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      const val = v !== undefined ? a.slice(2 + k.length + 1) : !FLAGS.has(key) && argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : true;
      // options that may be given more than once (--claim a=1 --claim b=2) collect into a list
      if (MULTI.has(key)) (out[key] ||= []).push(val); else out[key] = val;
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
  liquid init [--yes] [--dry-run] [--server URL] [--project id] [--no-db]
      Find every app here (monorepos too), add Liquid's script tag in the right place, connect the
      database read-only if one is configured, and write liquid.config.json. Shows the plan first.
  liquid check --url <app-url> [--users a,b] [--repair] [--json]
      Load the app as each person in headless Chromium and verify every change still fits.
  liquid sign <user-id> [--name N] [--email E] [--owner] [--tenant T] [--claim k=v]… [--secret S] [--expires 3600]
      Print a signed user token (for testing signed identity; the secret defaults to LIQUID_SECRET).
  liquid doctor [--ai] [--json] [--server URL]
      Check your setup and exit 1 on a problem (--ai also sends one small test request to the AI provider;
      the server checked is --server, else LIQUID_URL, else this machine's port).
  liquid db copy --to <postgres-url> [--from .liquid/liquid.db]
      Copy Liquid's data from its SQLite file into PostgreSQL (to run several servers).
  liquid db backup [--to backup.db]
      A consistent copy of the SQLite database, taken while the server runs.
  liquid db restore <backup.db> [--force]
      Put a backup in place (stop Liquid first): the current database is kept aside, the backup checked.
  liquid db migrate [--database-url URL]
      Create or update Liquid's tables and indexes, then stop (with a role that owns them; see LIQUID_DB_MIGRATE).
  liquid project export [--to file.json]  |  liquid project import <file.json> [--force] [--tenant-map a=b,…] [--drop-tenant]
      Move changes for everyone between installs (staging → production). --server, --token, --project.
      Changes edited on the target since the last import are conflicts: kept, unless --force.
      --tenant-map staging-acme=acme renames tenants; "from=" or --drop-tenant makes them changes for every tenant.
  liquid project delete <id> --yes [--audit delete]
      Delete a project and everything in it (the audit log stays unless --audit delete).
  liquid tenant erase <tenant> --yes [--project id]
      Erase every person of a tenant and the tenant's changes (offboarding a customer).
  liquid pause [--scope everyone|all] [--project id|"*"] [--reason "…"]  |  liquid resume [--project id|"*"]
      The emergency switch: stop changes for everyone (or all changes) in every browser at once.
  liquid token         Print the dashboard link.
      Admin commands use --token, --token-name <name>, LIQUID_ADMIN_TOKEN(S), adminTokens, or the generated token.
  liquid --version     Print the version.

${c.b('Options')}
  --config <file>   Use a specific config file (default: liquid.config.{json,mjs,js})
  --project <name>  Project id (default: folder name)

Docs: https://github.com/suhaanm/liquid#readme
`;

// The folder of the config file in use (--config, or LIQUID_CONFIG from the environment or from this folder's .env):
// its .env files are read, as documented. The current folder's are read too, after them, for setups that relied on
// that (a variable set in both keeps the value next to the config; one already in the environment always wins).
function configDir(args) {
  const cwd = process.cwd();
  let explicit = args.config || process.env.LIQUID_CONFIG || null;
  if (!explicit) { const peek = {}; loadEnvFiles(cwd, peek); explicit = peek.LIQUID_CONFIG || null; }
  return explicit && !process.env.LIQUID_CONFIG_JSON ? path.dirname(path.resolve(cwd, String(explicit))) : cwd;
}

// warnUnknown: log options Liquid doesn't know as the config is read (off where the command shows them itself).
// The admin commands only talk to a server over HTTP: settings only the server itself uses (its database URL, the
// secrets that verify sign-ins) may be unset where they run, in CI. When the configuration doesn't resolve as a whole,
// they resolve it without those (an error that remains is reported, with exit code 2).
const ADMIN_COMMANDS = new Set(['check', 'project', 'tenant', 'pause', 'resume', 'token']);
const isRef = (v) => typeof v === 'string' && /^(env|file):/.test(v.trim());
// The `db` commands keep the database (it is what they work on) and drop only the sign-in settings (keepDatabase).
function withoutServerOnly(config, env, { keepDatabase = false } = {}) {
  const out = { ...config };
  const db = typeof out.database === 'string' ? { url: out.database } : out.database;
  if (!keepDatabase && db && typeof db === 'object' && isRef(db.url) && !secretRef(db.url)) delete out.database;
  // (sign-ins are verified by the server, never by these commands)
  if (out.identity && typeof out.identity === 'object') { const { secret, secrets, ...rest } = out.identity; out.identity = { ...rest, mode: 'open' }; }
  const e = { ...env }; delete e.LIQUID_IDENTITY;
  if (!keepDatabase && e.LIQUID_DATABASE_URL && isRef(e.LIQUID_DATABASE_URL) && !secretRef(e.LIQUID_DATABASE_URL)) delete e.LIQUID_DATABASE_URL;
  return { config: out, env: e };
}

// `liquid db …` (migrate in an init container, backup, restore, copy) needs the storage settings only: a deploy step
// that has the database URL but not the secrets that verify sign-ins must work too.
async function load(args, { warnUnknown = true, lenient = ADMIN_COMMANDS.has(args._[0]) || args._[0] === 'db' } = {}) {
  const dir = configDir(args);
  loadEnvFiles(dir);
  if (dir !== process.cwd()) loadEnvFiles(process.cwd());
  loadSecretFiles(process.env);
  const { file, config } = await loadConfigFile(process.cwd(), args.config || process.env.LIQUID_CONFIG || null);
  // envFiles in the config are relative to the config's folder (that is where `liquid init` writes them from)
  if (Array.isArray(config.envFiles)) loadEnvFiles(file && file !== 'LIQUID_CONFIG_JSON' ? path.dirname(file) : process.cwd(), process.env, config.envFiles);
  if (args.project) config.project = args.project;
  let cfg;
  try { cfg = resolveConfig(config, { cwd: process.cwd(), warnUnknown }); }
  catch (e) {
    if (!lenient) throw e;
    const loose = withoutServerOnly(config, process.env, { keepDatabase: args._[0] === 'db' });
    cfg = resolveConfig(loose.config, { cwd: process.cwd(), env: loose.env, warnUnknown: false });
  }
  if (args.port && ['dev', 'serve', 'start'].includes(args._[0])) cfg.port = Number(args.port);
  if (args.host && ['dev', 'serve', 'start'].includes(args._[0])) cfg.host = String(args.host);
  return { file, cfg };
}

// A secret given as "env:VAR" or "file:/path" (like the server's other secrets), else the value itself.
const secretRef = (v) => {
  const t = String(v == null ? '' : v).trim();
  if (t.startsWith('env:')) return String(process.env[t.slice(4)] || '').trim();
  if (t.startsWith('file:')) { try { return fs.readFileSync(t.slice(5), 'utf8').trim(); } catch (_) { return ''; } }
  return t;
};

// Every admin token configured, read exactly as the server reads them (config.js adminTokenList): LIQUID_ADMIN_TOKEN
// ("admin"), LIQUID_ADMIN_TOKENS ("name:token,…"; an entry without a name is "token-N"), adminToken and adminTokens
// (strings, or objects { name, token, role, projects, from } with env:/file: values) — plus where each came from.
function configuredAdminTokens(cfg, env = process.env) {
  return adminTokenList(cfg, env).map((t) => ({ ...t, source: t.token === String(env.LIQUID_ADMIN_TOKEN || '').trim() ? 'LIQUID_ADMIN_TOKEN' : String(env.LIQUID_ADMIN_TOKENS || '').split(',').some((e) => e.trim() === t.token || e.trim().endsWith(`:${t.token}`)) ? 'LIQUID_ADMIN_TOKENS' : 'the config' }));
}

// The admin token for a command: --token, or --token-name <name> among those configured, else the first configured one
// with the admin role (the CLI's commands need it), else the token the server generated. A server that generated one
// keeps only its hash in the database; the token itself is in <dataDir>/admin-token on the machine that created it
// (older servers also kept it in the database).
async function adminTokenFor(cfg, { stored = true, name = null } = {}) {
  const all = configuredAdminTokens(cfg);
  if (name) return all.find((t) => t.name === name) || null;
  const pick = all.find((t) => t.role === 'admin' && !t.projects) || all.find((t) => t.role === 'admin') || all[0];
  if (pick) return pick;
  if (!stored) return null;
  let hashOnly = false;
  try {
    if (cfg.database && cfg.database.url) {
      const { openDb } = await import('../server/db.js');
      const db = await openDb({ ...cfg.database, startupWaitMs: 5000, indexes: false }, { migrate: false, log: { warn() {}, log() {} } });
      try { const token = await db.kvGet('admin_token'); if (token) return { name: 'admin', source: 'stored', token }; hashOnly = !!(await db.kvGet('admin_token_sha256')); } finally { await db.close(); }
    } else {
      const file = cfg.dataFile || path.join(cfg.dataDir, 'liquid.db');
      if (fs.existsSync(file)) {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const r = db.prepare("SELECT key, value FROM kv WHERE key IN ('admin_token', 'admin_token_sha256')").all();
          const plain = r.find((x) => x.key === 'admin_token');
          if (plain && plain.value) return { name: 'admin', source: 'stored', token: plain.value };
          hashOnly = r.some((x) => x.key === 'admin_token_sha256');
        } finally { db.close(); }
      }
    }
  } catch (_) { /* fall back to the file */ }
  const f = path.join(cfg.dataDir, 'admin-token');
  if (fs.existsSync(f)) return { name: 'admin', source: 'stored', token: fs.readFileSync(f, 'utf8').trim() };
  return hashOnly ? { hashOnly: true, file: f } : null;
}
const noTokenMessage = (found) => (found && found.hashOnly
  ? `The server generated its admin token and keeps only its hash: the token is in the admin-token file of the data folder on the server that created it (${found.file} if that was this machine). Pass it with --token, or set LIQUID_ADMIN_TOKENS (name:token).`
  : 'No admin token: pass --token, set LIQUID_ADMIN_TOKEN / LIQUID_ADMIN_TOKENS, or start the server once with `liquid dev`.');

// Calls to a running server's admin API (--server, LIQUID_URL, or this machine's port), with the admin token.
async function adminClient(args, cfg) {
  const server = String(args.server || process.env.LIQUID_URL || `http://localhost:${cfg.port}${cfg.basePath || ''}`).replace(/\/+$/, '');
  const found = args.token ? { token: String(args.token) } : await adminTokenFor(cfg, { name: args.tokenName ? String(args.tokenName) : null });
  if (!found || !found.token) { console.error(c.r(args.tokenName ? `No admin token named "${args.tokenName}" is configured.` : noTokenMessage(found))); process.exit(2); }
  const call = async (method, p, body, query = {}) => {
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null && v !== '')).toString();
    let res;
    try { res = await fetch(`${server}${p}${qs ? `${p.includes('?') ? '&' : '?'}${qs}` : ''}`, { method, headers: { Authorization: `Bearer ${found.token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { console.error(c.r(`Cannot reach the Liquid server at ${server}: ${e.message}`)); process.exit(2); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 202) { const e = new Error(`${server} answered ${res.status}: ${data.error || res.statusText}${data.code ? ` (${data.code})` : ''}`); e.status = res.status; e.data = data; throw e; }
    return data;
  };
  // A background job on the server (erasing a tenant, deleting a project), followed until it ends.
  // (jobs are kept under the project they work on: a deleted project's id, or the tenant's project)
  const follow = async (job, what, project) => {
    const id = typeof job === 'string' ? job : job && (job.id || job.jobId);
    if (!id) return job;
    let last = '';
    for (;;) {
      const st = await call('GET', `/v1/admin/jobs/${encodeURIComponent(id)}`, undefined, { project });
      const line = st.total ? `${what}: ${st.done || 0} of ${st.total}` : `${what}…`;
      if (process.stdout.isTTY && line !== last) { process.stdout.write(`\r  ${c.d(line)}\x1b[K`); last = line; }
      if (st.status === 'done' || st.status === 'error') { if (process.stdout.isTTY) process.stdout.write('\r\x1b[K'); return st; }
      await new Promise((r) => setTimeout(r, 1000));
    }
  };
  return { server, call, follow };
}

// True when run through `npx useliquid …` rather than an installed `liquid` command.
const viaNpx = () => process.env.npm_command === 'exec';

function snippet(server, project) {
  return `<script src="${server}/liquid.js" data-project="${project}" async></script>`;
}

async function cmdDev(args) {
  // the banner lists unknown options itself; JSON logs get them as warnings while the config is read
  const { file, cfg } = await load(args, { warnUnknown: String(process.env.LIQUID_LOG_FORMAT || '').toLowerCase() === 'json' });
  const { createLiquidServer } = await import('../server/app.js');
  const log = createLogger();
  // Output that went away (the terminal closed, a log pipe broke) must not take the server down with it.
  for (const s of [process.stdout, process.stderr]) s.on('error', () => {});
  // A server should not die on one stray promise; it logs it. A thrown exception leaves unknown state, so it exits
  // (non-zero) after closing what it can, and the process manager restarts it.
  process.on('unhandledRejection', (e) => log.error('[liquid] unhandled rejection:', e));
  const app = await createLiquidServer(cfg, { log });
  process.on('uncaughtException', async (e) => { log.error('[liquid] crashed:', e); try { await Promise.race([app.close({ delayMs: 0, timeoutMs: 3000, runDrainMs: 0 }), new Promise((r) => setTimeout(r, 4000))]); } catch (_) {} process.exit(1); });
  // A graceful stop fits inside the platform's grace period (Cloud Run 10 s, Fly.io 5 s, or LIQUID_SHUTDOWN_GRACE_MS),
  // and exits before the platform's SIGKILL would cut it off mid-write.
  // (set up before listening: a signal that arrives as soon as the server says it started is never missed)
  let stopping = false; let proxy = null;
  const stop = async (signal) => {
    if (stopping) { log.warn('[liquid] stopping now'); process.exit(1); }
    stopping = true;
    const plan = shutdownPlan({ shared: app.db.shared });
    if (!log.json) console.log(c.d('\n  stopping…')); else log.event('info', 'liquid stopping', { signal, platform: plan.platform, graceMs: plan.graceMs, delayMs: plan.delayMs, runDrainMs: plan.runDrainMs, timeoutMs: plan.timeoutMs });
    if (plan.overBudget) log.warn(`[liquid] the shutdown steps set (${plan.delayMs + plan.runDrainMs + plan.timeoutMs} ms) are longer than the ${plan.graceMs} ms the platform allows`);
    if (plan.graceMs) setTimeout(() => { log.warn('[liquid] shutdown is taking too long; stopping now'); process.exit(1); }, Math.max(500, plan.graceMs - 300)).unref();
    if (proxy) await proxy.close();
    await app.close({ delayMs: plan.delayMs, timeoutMs: plan.timeoutMs, runDrainMs: plan.runDrainMs });
    process.exit(0);
  };
  // SIGHUP (the terminal closed; Windows: the console window closed) stops gracefully too, instead of dying with 129.
  // Windows has no SIGTERM: Ctrl+Break sends SIGBREAK.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) process.on(sig, () => stop(sig));
  let url;
  try { url = await app.listen(cfg.port, cfg.host); }
  catch (e) {
    // "::" (every interface, IPv6 too) on a machine or container with IPv6 turned off: every IPv4 interface instead.
    if (cfg.host === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL', 'EPROTONOSUPPORT'].includes(e.code)) {
      log.warn(`[liquid] IPv6 is not available here (${e.code}); listening on 0.0.0.0 (IPv4) instead`);
      try { url = await app.listen(cfg.port, '0.0.0.0'); } catch (e2) { e = e2; }
    }
    if (!url && e.code === 'EADDRINUSE') { fatal(`Port ${cfg.port} is in use. Is Liquid already running? Use --port to pick another.`); process.exit(1); }
    if (!url) throw e;
  }
  const target = args.proxy || (cfg.proxy && cfg.proxy.target);
  let proxyUrl = null;
  if (target) {
    const { createProxy } = await import('../server/proxy.js');
    proxy = createProxy({ target, liquidServer: url, project: cfg.project, port: Number(args.proxyPort || (cfg.proxy && cfg.proxy.port) || 4401), host: cfg.host });
    proxyUrl = await proxy.listen();
  }
  const ai = (app.cfgFor(cfg.project) || cfg).ai;
  const live = resolveAi(ai);
  const problem = aiSetupProblem(ai);
  const tokenFromEnv = configuredAdminTokens(cfg).length > 0;
  const shown = cfg.publicUrl || url;
  const unknown = file ? await unknownConfigOptions((await loadConfigFile(process.cwd(), args.config || process.env.LIQUID_CONFIG || null)).config) : [];
  if (log.json) {
    log.event('info', 'liquid started', { version: VERSION, url, publicUrl: cfg.publicUrl || null, project: cfg.project, configFile: file || null, storage: app.db.label, server: app.cluster.id, provider: problem ? null : live.provider, model: problem ? null : live.model || null, aiProblem: problem || null });
  } else {
  console.log(`\n  ${c.b('Liquid')} ${c.d(`v${VERSION}${problem ? '' : ` · ${live.provider}${live.model ? ` · ${live.model}` : ''}${ai.aiSource ? ' (dashboard)' : ''}`}`)}\n`);
  console.log(`  Server      ${c.c(shown)}${shown !== url ? c.d(`  (listening on ${url})`) : ''}`);
  // A token set in the environment is never printed: logs on a server are read by more people than its secrets.
  // A generated token is shown on this server only (another server sharing the database keeps just its hash).
  const dashLink = tokenFromEnv || !app.adminToken ? `${shown}/dashboard` : `${shown}/dashboard#token=${app.adminToken}`;
  console.log(`  Dashboard   ${c.c(dashLink)}${tokenFromEnv ? c.d('  (sign in with your admin token)') : !app.adminToken ? c.d('  (`liquid token` on the server that created the token)') : ''}`);
  // always: where the data lives is the first question after a deploy that lost it (the server logs a warning of its
  // own when that disk is wiped on deploy: SQLite on Heroku or Cloud Run, or without a volume on Render, Railway, Fly.io)
  console.log(`  Storage     ${app.db.label}`);
  if (problem) console.log(`  AI          ${c.y(`${/^No AI provider/.test(problem) ? 'not set up yet' : problem.replace(/\.$/, '')}: open the dashboard → Settings → AI provider`)}`);
  if (proxyUrl) console.log(`  Your app    ${c.c(proxyUrl)}  ${c.d(`(proxy for ${target}, Liquid injected)`)}`);
  console.log(`  Project     ${cfg.project}${file ? c.d(`  (${file === 'LIQUID_CONFIG_JSON' ? file : path.relative(process.cwd(), file)})`) : c.d('  (no config file; defaults)')}`);
  for (const u of unknown) console.log(`  Config      ${c.y(unknownOptionText(u))}`);
  if (!proxyUrl && !file) console.log(`\n  Add to your app's HTML (or run ${c.b('liquid init')}):\n  ${c.g(snippet(url, cfg.project))}`);
  console.log(c.d(`\n  Press Alt+L (⌥L) in the app to open Liquid. Ctrl+C to stop.\n`));
  }
}

async function cmdProxy(args) {
  const target = args._[1];
  if (!target) { console.error('Usage: liquid proxy <app-url>'); process.exit(2); }
  const { cfg } = await load(args);
  const server = args.server || `http://localhost:${cfg.port}`;
  try { await fetch(`${server}/health`); } catch (_) { console.log(c.y(`  Note: no Liquid server answering at ${server}. Start it with \`liquid dev\` (or use \`liquid dev --proxy ${target}\` to run both).`)); }
  const { createProxy } = await import('../server/proxy.js');
  const proxy = createProxy({ target, liquidServer: server, project: args.project || cfg.project, port: Number(args.port || 4401), host: cfg.host });
  const url = await proxy.listen();
  console.log(`\n  ${c.b('Liquid proxy')}  ${c.c(url)}  →  ${target}\n  ${c.d('Open the proxy URL instead of your app. Ctrl+C to stop.')}\n`);
  const stopProxy = async () => { await proxy.close(); process.exit(0); };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) process.on(sig, stopProxy);
}

async function confirm(question, def = true) {
  if (!process.stdin.isTTY) return def;
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`  ${question} ${c.d(def ? '[Y/n]' : '[y/N]')} `)).trim().toLowerCase();
  rl.close();
  return a ? a.startsWith('y') : def;
}

async function cmdInit(args) {
  const { detectApps, planApp, detectDatabase, applyEdits, configPath, eolOf, normaliseServer } = await import('./install.js');
  const root = process.cwd();
  const server = normaliseServer(args.server); // "localhost:5000" or "5000" work too
  const rel = (f) => path.relative(root, f) || '.';
  const cfgRel = (f) => configPath(root, f); // forward slashes in liquid.config.json, on Windows too
  const { monorepo, apps } = detectApps(root);
  // An existing configuration of any kind (liquid.config.json, .mjs or .js, LIQUID_CONFIG, LIQUID_CONFIG_JSON) is kept,
  // and its project ids are used in the tags: a liquid.config.json written next to a .mjs would be loaded first and
  // quietly replace it (signed identity included).
  let existing = null;
  try { const found = await loadConfigFile(root, args.config || process.env.LIQUID_CONFIG || null); if (found.file) existing = found; }
  catch (e) {
    const file = ['liquid.config.json', 'liquid.config.mjs', 'liquid.config.js'].map((f) => path.join(root, f)).find((f) => fs.existsSync(f));
    if (!file) throw e;
    existing = { file, config: {} };
    console.log(c.y(`  Could not read ${path.basename(file)} (${e.message}); keeping it as it is.`));
  }
  const ecfg = (existing && existing.config) || {};
  const sameDir = (a, b) => path.resolve(root, a) === path.resolve(b);
  const projectFor = (app) => {
    for (const [id, p] of Object.entries(ecfg.projects || {})) if (p && p.source && p.source.root && sameDir(p.source.root, app.dir)) return id;
    if (ecfg.project && ((ecfg.source && ecfg.source.root && sameDir(ecfg.source.root, app.dir)) || apps.length === 1 || sameDir('.', app.dir))) return String(ecfg.project);
    return null;
  };
  const taken = new Set();
  // apps whose packages share a name (both "@acme/web") are told apart by their folders
  const shared = new Set(apps.map((a) => a.name).filter((n, i, all) => all.indexOf(n) !== i));
  // --project names the app (with several, each is <project>-<app>)
  const asked = args.project ? String(args.project) : null;
  const plans = apps.map((app) => {
    const fixed = asked && apps.length === 1 ? asked : asked ? null : projectFor(app);
    const folder = path.basename(app.dir).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
    const own = shared.has(app.name) && folder ? folder : app.name;
    const start = asked ? `${asked}-${own}` : own;
    let name = fixed || start; let i = 2;
    while (!fixed && taken.has(name)) name = `${start}-${i++}`;
    taken.add(name);
    return planApp(app, { server, project: name });
  });
  const db = args.noDb || args.db === false ? null : detectDatabase([root, ...apps.map((a) => a.dir)]);
  const cfgFile = path.join(root, 'liquid.config.json');
  const hasCfg = !!existing;
  const cfgName = existing ? (existing.file === 'LIQUID_CONFIG_JSON' ? 'LIQUID_CONFIG_JSON' : path.relative(root, existing.file)) : 'liquid.config.json';

  console.log(`\n  ${c.b('Liquid setup')}${monorepo ? c.d(`  ·  monorepo with ${apps.length} app${apps.length === 1 ? '' : 's'}`) : ''}\n`);
  for (const p of plans) {
    console.log(`  ${c.b(p.app.label)}  ${c.d(`${rel(p.app.dir)} · project "${p.project}"`)}`);
    for (const e of p.edits) {
      if (e.skip) { console.log(`    ${c.d('·')} ${rel(e.file)} ${c.d(e.skip)}`); continue; }
      console.log(`    ${c.g('+')} ${rel(e.file)} ${c.d(`— ${e.description}`)}`);
      if (e.create) console.log(`        ${c.d('(new file)')}`);
      for (const line of e.added) console.log(`        ${c.g(line.length > 110 ? line.slice(0, 107) + '…' : line)}`);
    }
    for (const m of p.manual) console.log(`    ${c.y('→')} ${m}`);
    console.log('');
  }
  if (db) {
    const where = db.file ? rel(db.file) : `${db.variable} in ${rel(db.envFile)}`;
    console.log(`  ${c.b('Data')}  ${c.d(`found a ${db.type} database (${where})`)}`);
    console.log(c.d(`    A connector lets changes read real data: read-only, owners only, credential tables and columns hidden.`));
    if (hasCfg) console.log(c.d(`    Your ${cfgName} is kept: add the connector there (see docs/data-connectors.md).`));
    else if (!db.file) console.log(c.d(`    liquid.config.json will say "env:${db.variable}", so the URL itself never goes in the file.`));
    console.log('');
  }
  if (!hasCfg) console.log(`  ${c.g('+')} liquid.config.json ${c.d('— projects, identity, data and code access for the agent')}\n`);
  else console.log(`  ${c.d('·')} ${cfgName} ${c.d('kept as it is (its project ids are used above)')}\n`);

  const edits = plans.flatMap((p) => p.edits.filter((e) => e.next));
  if (args.dryRun) { console.log(c.d('  Dry run: nothing was written.\n')); return; }
  const yes = args.yes || args.y || args.write;
  if (!yes && !process.stdin.isTTY) { console.log(`  Run ${c.b('liquid init --yes')} to apply this, or ${c.b('--dry-run')} to only look.\n`); return; }
  if (!yes && !(await confirm(edits.length ? `Apply ${edits.length} edit${edits.length === 1 ? '' : 's'} and write the config?` : 'Write the config?'))) { console.log(c.d('  Nothing written.\n')); return; }
  const useDb = !hasCfg && db && (yes || await confirm('Connect the database (read-only, owners only)?'));

  const written = applyEdits(edits);
  if (!hasCfg) {
    const isGit = (() => { try { execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, stdio: 'ignore' }); return true; } catch (_) { return false; } })();
    const projects = {};
    for (const p of plans) {
      projects[p.project] = { source: { root: cfgRel(p.app.dir) } };
      for (const e of p.edits) if (e.extraProject) projects[e.extraProject] = { source: { root: cfgRel(p.app.dir) } };
    }
    const names = Object.keys(projects);
    // "$schema": the JSON Schema of the config (editor autocompletion and checks), when this app has useliquid installed
    const schema = configSchemaRef(root);
    const cfg = { ...(schema ? { $schema: schema } : {}), project: names[0], identity: { mode: 'open', owners: [] }, functions: { allowHosts: [] } };
    try { const u = new URL(server); if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) && u.port && u.port !== '4400') cfg.port = Number(u.port); } catch (_) {}
    if (names.length === 1) cfg.source = projects[names[0]].source; else cfg.projects = projects;
    if (!isGit) cfg.promote = { enabled: false };
    if (useDb) {
      cfg.connectors = { app: db.file ? { file: cfgRel(db.file), description: `${plans[0].app.label.replace(/ \(.*\)$/, '')} database` } : { url: `env:${db.variable}`, description: `${(plans.find((p) => p.app.dir === db.dir) || plans[0]).app.label.replace(/ \(.*\)$/, '')} database` } };
      if (db.envFile && path.dirname(db.envFile) !== root) cfg.envFiles = [cfgRel(db.envFile)];
    }
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n');
  }
  const gi = path.join(root, '.gitignore');
  const giText = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : null;
  if (giText !== null && !/^\/?\.liquid\/?\r?$/m.test(giText)) { const nl = eolOf(giText); fs.appendFileSync(gi, `${giText.endsWith('\n') || !giText ? '' : nl}.liquid/${nl}`); }
  console.log(`  ${c.g('Done.')} ${written.length ? `Edited ${written.map(rel).join(', ')}. ` : ''}${hasCfg ? `Kept your ${cfgName}.` : 'Wrote liquid.config.json.'}`);
  console.log(`\n  Next: ${c.b(`${viaNpx() ? 'npx useliquid' : 'liquid'} dev`)}, open your app and press ${c.b('Alt+L')}.`);
  console.log(c.d(`  Owner tools (apply for everyone, promote to code) show for ids in identity.owners; the dashboard's People page lists ids.\n`));
}

async function cmdCheck(args) {
  const { cfg } = await load(args);
  if (!args.url) { console.error('Usage: liquid check --url <app-url> [--server <liquid-url>] [--on-server] [--repair] [--json]'); process.exit(2); }
  // the same server and token as every admin command: --server, LIQUID_URL or this machine (with basePath)
  const admin = await adminClient(args, cfg);
  const server = admin.server;
  const project = String(args.project || cfg.project);
  const users = args.users ? String(args.users).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const call = (method, p, body) => admin.call(method, p, body, { project });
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
  } catch (e) { console.error(c.r(e.message)); process.exit(e.status === 403 ? 3 : 2); }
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
  const secret = secretRef(args.secret || cfg.identity.secret || [].concat(cfg.identity.secrets || [])[0] || '');
  const user = args._[1];
  if (!user) { console.error('Usage: liquid sign <user-id> [--name N] [--email E] [--owner] [--tenant T] [--claim key=value]… [--secret S] [--expires 3600]'); process.exit(2); }
  if (!secret) { console.error(c.r('No secret: set LIQUID_SECRET or identity.secret, or pass --secret')); process.exit(2); }
  // --claim key=value (any number): a value that reads as JSON (a number, true, ["a","b"]) is used as such.
  const claims = {};
  for (const kv of [].concat(args.claim || [])) {
    const i = String(kv).indexOf('=');
    if (i <= 0) { console.error(c.r(`--claim needs key=value (got "${kv}")`)); process.exit(2); }
    const v = String(kv).slice(i + 1); let parsed = v; try { parsed = JSON.parse(v); } catch (_) {}
    claims[String(kv).slice(0, i)] = parsed;
  }
  // the tenant goes in the claim the server reads it from (identity.claims.tenant, default "tenant")
  const tenantClaim = (cfg.identity.claims && cfg.identity.claims.tenant) || cfg.identity.tenantClaim || 'tenant';
  console.log(signJwt({ ...claims, sub: user, name: args.name || user, ...(args.email ? { email: args.email } : {}), ...(args.owner ? { liquid_role: 'owner' } : {}), ...(args.tenant ? { [tenantClaim]: String(args.tenant) } : {}) }, secret, { expiresIn: Number(args.expires || 3600) }));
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

// Options in the config Liquid doesn't know (most likely typos), from the server's own list of accepted keys
// (config.js unknownOptions), with a suggestion. A Liquid without that list checks nothing rather than guess.
async function unknownConfigOptions(raw) {
  const conf = await import('../server/config.js');
  if (typeof conf.unknownOptions !== 'function') return [];
  try { return conf.unknownOptions(raw || {}) || []; } catch (_) { return []; }
}
const unknownOptionText = (u) => `"${u.path}" is not a Liquid option${u.suggestion ? ` (did you mean "${u.suggestion}"?)` : ''}. It is ignored.`; // the server's own words (config.js unknownMessage)
// A PostgreSQL URL through a transaction pooler: Supabase's port 6543, "pooler"/"pgbouncer" in the host or parameters.
const looksPooled = (url) => { try { const u = new URL(String(url)); return u.port === '6543' || /pooler|pgbouncer/i.test(`${u.hostname}?${u.search}`); } catch (_) { return false; } };
const isLoopbackHost = (h) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(h || '127.0.0.1')) || /^127\./.test(String(h || ''));

async function doctorChecks(args, { ok, warn, bad }) {
  if (!args.json) console.log('');
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj > 22 || (maj === 22 && min >= 13)) ok(`Node ${process.versions.node}`); else bad(`Node ${process.versions.node}: Liquid needs 22.13 or newer (built-in SQLite)`);
  let cfg;
  let rawConfig = {};
  try { ({ cfg } = await load(args, { warnUnknown: false })); rawConfig = (await loadConfigFile(process.cwd(), args.config || process.env.LIQUID_CONFIG || null)).config || {}; cfg = projectConfig(cfg, args.project || cfg.project) || cfg; ok(`config for project "${args.project || cfg.project}"`); } catch (e) { bad(`config: ${e.message}`); return; }
  for (const u of await unknownConfigOptions(rawConfig)) bad(unknownOptionText(u));
  const { identityProblems } = await import('../server/identity.js');
  // (unknown identity keys are already listed above, from the same list the server uses)
  for (const p of identityProblems(cfg.identity || {})) if (!/^identity\.[^ ]+ is not a known option/.test(p)) bad(p);
  for (const u of [].concat(cfg.identity.jwksUrl || [])) {
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(6000), headers: { Accept: 'application/json' } });
      const body = await res.json().catch(() => null);
      if (res.ok && body && Array.isArray(body.keys) && body.keys.length) ok(`sign-in keys at ${u}: ${body.keys.length}`); else bad(`sign-in keys at ${u}: ${res.status}${body && !Array.isArray(body.keys) ? ', not a JWKS document' : ''}`);
    } catch (e) { bad(`sign-in keys at ${u}: ${e.message}`); }
  }
  if (cfg.identity.claims && cfg.identity.claims.tenant && !cfg.identity.tenantOptional) ok(`tenants from the "${cfg.identity.claims.tenant}" claim (tokens without it are refused)`);
  await doctorAi(cfg, args, { ok, warn, bad });
  await doctorStorage(cfg, { ok, warn, bad });
  await doctorServer(args, cfg, { ok, warn, bad });
  if (cfg.source.root) {
    if (!fs.existsSync(cfg.source.root)) bad(`source.root ${cfg.source.root} does not exist`);
    else { ok(`source code readable by the agent: ${cfg.source.root}`); try { execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cfg.source.root, stdio: 'ignore' }); ok('git repository with commits (promote to code works)'); } catch (_) { warn('source.root is not a git repository with commits: promote to code is unavailable'); } }
  } else warn('no source.root: the agent cannot read your code and promote is unavailable');
  if (cfg.identity.mode === 'open' && !isLoopbackHost(cfg.host)) bad(`identity is open and Liquid listens on every interface (${cfg.host}): anyone who can reach it can claim to be anyone, an owner included. Set LIQUID_IDENTITY=signed with LIQUID_SECRET/LIQUID_JWKS_URL, or LIQUID_HOST=127.0.0.1.`);
  else if (cfg.identity.mode === 'open') warn('identity.mode is "open": fine for local use; use "signed" with LIQUID_SECRET for real users (see docs/production.md)');
  else ok('signed identity');
  if (cfg.database && cfg.database.url && !cfg.database.directUrl && !process.env.LIQUID_DATABASE_DIRECT_URL && looksPooled(cfg.database.url)) warn('the database URL looks like a connection pooler (PgBouncer, Supabase :6543, Neon -pooler): set LIQUID_DATABASE_DIRECT_URL to the direct address too, for migrations, index builds and instant messages between servers (see docs/deploying.md)');
  if (cfg.database && cfg.database.url && !process.env.LIQUID_SESSION_SECRETS && !process.env.LIQUID_SESSION_SECRET) warn('LIQUID_SESSION_SECRETS is not set: anyone who can read Liquid\'s database can sign sessions. Set it (openssl rand -hex 32).');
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

// The server the admin commands would reach (--server, LIQUID_URL, else this machine's port and basePath): is it up, and
// ready? Since 0.5 /ready stays 200 while the database has trouble (pages keep liquid.js and their cached changes) and
// says so in `degraded`; LIQUID_READY_STRICT=1 makes it 503 instead.
async function doctorServer(args, cfg, { ok, warn }) {
  const server = String(args.server || process.env.LIQUID_URL || `http://localhost:${cfg.port}${cfg.basePath || ''}`).replace(/\/+$/, '');
  let h;
  try { const r = await fetch(`${server}/health`, { signal: AbortSignal.timeout(3000) }); h = await r.json(); }
  catch (_) { warn(`no Liquid server answers at ${server} (start it with \`liquid dev\`${args.server || process.env.LIQUID_URL ? '' : ', or point LIQUID_URL / --server at a running one'})`); return; }
  ok(`server running at ${server} (Liquid ${h && h.version ? h.version : 'of an unknown version'})`);
  try {
    const r = await fetch(`${server}/ready`, { signal: AbortSignal.timeout(5000) });
    const body = await r.json().catch(() => ({}));
    const degraded = [].concat(body.degraded || []).filter(Boolean);
    if (r.ok && degraded.length) warn(`server ready, but degraded: ${degraded.join(', ')}. Pages keep Liquid and their cached changes; new requests, sign-ins and saves fail until it recovers (LIQUID_READY_STRICT=1 reports not-ready instead)`);
    else if (!r.ok) warn(`server not ready (${r.status}: ${body.reason || body.error || 'starting, shutting down, or its database does not answer'})${degraded.length ? `; ${degraded.join(', ')}` : ''}`);
  } catch (_) { /* an older server without /ready, or a proxy that doesn't route it: /health above is enough */ }
}

// Live servers registered in a SQLite file (heartbeat within ALIVE_MS; on this machine, only while the process exists).
// `liquid db restore` refuses while there is one; doctor reports more than one: SQLite takes one server at a time.
async function liveSqliteServers(file) {
  if (!fs.existsSync(file)) return [];
  const { ALIVE_MS } = await import('../server/cluster.js');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const now = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
    const out = [];
    for (const i of db.prepare(`SELECT host, pid, version, ${now} - seen_at AS age FROM instances WHERE seen_at > ${now} - ?`).all(ALIVE_MS)) {
      let alive = true;
      if (i.host === os.hostname()) { try { process.kill(Number(i.pid), 0); } catch (e) { alive = e.code === 'EPERM'; } }
      if (alive) out.push({ ...i, text: `a server${i.host === os.hostname() ? ` (process ${i.pid})` : ` on ${i.host}`} used it ${Math.round(Number(i.age) / 1000)} s ago` });
    }
    return out;
  } finally { db.close(); }
}

// Storage that is about to lose data or be shared: SQLite on a platform whose disk is wiped on deploy (the server's own
// rule, ephemeralStorage, when this Liquid has it), several live servers on one SQLite file, a data folder
// this user can't write.
async function doctorStorage(cfg, { ok, warn, bad }) {
  if (cfg.database && cfg.database.url) return;
  const conf = await import('../server/config.js');
  const ephemeralStorage = conf.ephemeralStorage || (await import('../server/db.js')).ephemeralStorage;
  if (typeof ephemeralStorage === 'function') {
    let w = null; try { w = ephemeralStorage(cfg, process.env); } catch (_) {}
    if (w && w.message) (w.level === 'loud' ? bad : warn)(String(w.message).replace(/^\[liquid\] /, ''));
  }
  const file = path.resolve(String(cfg.dataFile || path.join(cfg.dataDir, 'liquid.db')));
  try {
    const live = await liveSqliteServers(file);
    if (live.length > 1) bad(`${live.length} Liquid servers use the SQLite file ${file} at once (${live.map((s) => s.text).join('; ')}). SQLite takes one server: the others' runs are marked interrupted and settings and pushes never cross. Run one server, or move to PostgreSQL (\`liquid db copy\`) for several`);
  } catch (_) { /* an older or damaged database: reported by the storage check */ }
  // the folder (or the nearest one that exists) must be writable by the user Liquid runs as
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const who = typeof process.getuid === 'function' ? `user ${process.getuid()}, group ${process.getgid()}` : 'this user';
  try { fs.accessSync(dir, fs.constants.W_OK); if (fs.existsSync(file)) fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK); }
  catch (_) {
    let owner = ''; try { const st = fs.statSync(fs.existsSync(file) ? file : dir); owner = ` (owned by user ${st.uid}, group ${st.gid})`; } catch (_) {}
    warn(`Liquid's data folder can't be written by ${who} (the user running doctor; the server needs the same): ${fs.existsSync(file) ? file : dir}${owner}. Give it to that user (\`chown -R ${typeof process.getuid === 'function' ? `${process.getuid()}:${process.getgid()}` : '<user>'} ${path.dirname(file)}\`, or fsGroup in Kubernetes), or point LIQUID_DATA_DIR at a writable folder`);
  }
}

// Which AI provider is in effect: a setting saved in the dashboard (stored in Liquid's database) wins over the
// config file. `--ai` also sends one small request to prove the key and model work (it costs a few tokens).
async function doctorAi(cfg, args, { ok, warn, bad }) {
  const { resolveAi, presetFor, testProvider } = await import('../server/agent/providers.js');
  const project = args.project || cfg.project;
  let ai = cfg.ai || {}; let from = 'the config file';
  // true when Liquid's storage exists but its saved settings couldn't be read: an AI provider saved in the dashboard may
  // be there, so "not set up" is only a warning then (a database before `liquid db migrate`, an unreachable one)
  let unread = false;
  const dbFile = cfg.dataFile || path.join(cfg.dataDir, 'liquid.db');
  const { createSettings } = await import('../server/settings.js');
  const savedAi = async (db) => {
    const secret = await db.kvGet('server_secret');
    const saved = secret ? (await createSettings({ db, secret, log: { warn: (m) => warn(String(m).replace('[liquid] ', '')) } })).ai(project) : null;
    if (saved) { ai = { ...ai, ...saved }; from = saved.source === 'server' ? 'the dashboard for every project' : 'the dashboard for this project'; }
  };
  if ((cfg.database && cfg.database.url) || fs.existsSync(dbFile)) {
    let db;
    try {
      const { openDb } = await import('../server/db.js');
      // a check never changes anything: no migration (a database that needs one is reported instead)
      db = await openDb(cfg.database && cfg.database.url ? { ...cfg.database, startupWaitMs: 5000, indexes: false } : dbFile, { migrate: false, log: { warn() {}, log() {} } });
      ok(`storage: ${db.label}`);
      await savedAi(db);
    } catch (e) {
      unread = true;
      if (e && e.code === 'LIQUID_SCHEMA_OUT_OF_DATE') {
        // with LIQUID_DB_MIGRATE=off the server refuses to start until someone migrates; otherwise its next start does it
        if (cfg.database && cfg.database.migrate === false) bad('storage: schema out of date: run `liquid db migrate` (with a role that owns the tables); servers with LIQUID_DB_MIGRATE=off refuse to start until then');
        else warn('storage: schema out of date: run `liquid db migrate`, or the server migrates it when it next starts');
        // the settings an older version saved are still readable (SQLite: read-only, nothing is changed)
        if (!(cfg.database && cfg.database.url)) {
          try {
            const { DatabaseSync } = await import('node:sqlite');
            const raw = new DatabaseSync(dbFile, { readOnly: true });
            try {
              await savedAi({ kvGet: async (k) => { const r = raw.prepare('SELECT value FROM kv WHERE key = ?').get(k); return r ? r.value : null; }, all: async (sql, ...a) => raw.prepare(sql).all(...a) });
              unread = false;
            } finally { raw.close(); }
          } catch (_) { /* no settings table yet: the warning below says so */ }
        }
      }
      else (cfg.database && cfg.database.url ? bad : warn)(`could not read Liquid's storage: ${e.message}`);
    }
    finally { try { if (db) await db.close(); } catch (_) {} }
  }
  const auto = !ai.provider || ai.provider === 'auto';
  const r = resolveAi(ai); const preset = presetFor(r.provider);
  const label = preset ? preset.label : r.provider;
  const unreadNote = 'AI settings saved in the dashboard can\'t be read until the storage problem above is fixed, so this may already be set up there';
  if (auto && aiSetupProblem(ai)) { if (unread) warn(`AI: none in the config file (${unreadNote})`); else bad('AI: not set up yet. Open the dashboard → Settings → AI provider and add an API key, or install Claude Code here and sign in'); return; }
  ok(`AI: ${label}${r.model ? ` · ${r.model}` : ''} (set in ${from}${auto ? ', provider chosen automatically' : ''})`);
  // Budgets and the per-request cost cap count dollars: a model without a price costs "0" and is never stopped.
  try {
    const providers = await import('../server/agent/providers.js');
    const models = typeof providers.unpricedModels === 'function' ? providers.unpricedModels({ ...cfg, ai }) || [] : [];
    if (models.length) warn(typeof providers.unpricedWarning === 'function' ? providers.unpricedWarning(models) : `AI budgets are not enforced: Liquid has no prices for model ${models.map((m) => `"${m}"`).join(', ')}. Enter them in Settings → AI provider → Advanced and limits (ai.prices).`);
  } catch (_) {}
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
    (unread ? warn : bad)(`${label} needs an API key: save one in the dashboard (Settings → AI provider)${preset.keyEnv ? ` or set ${preset.keyEnv}` : ''}${unread ? ` (${unreadNote})` : ''}`);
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
  if (sub === 'restore') return dbRestore(args);
  if (sub === 'migrate') return dbMigrate(args);
  if (sub !== 'copy') { console.error('Usage: liquid db copy --to <postgres-url> [--from .liquid/liquid.db]\n       liquid db backup [--to backup.db]\n       liquid db restore <backup.db> [--force]\n       liquid db migrate [--database-url <url>]'); process.exit(2); }
  const { cfg } = await load(args);
  const from = path.resolve(String(args.from || cfg.dataFile || path.join(cfg.dataDir, 'liquid.db')));
  const to = String(args.to || process.env.LIQUID_DATABASE_URL || (cfg.database && cfg.database.url) || '');
  if (!fs.existsSync(from)) { console.error(c.r(`No SQLite database at ${from}`)); process.exit(2); }
  if (!/^postgres(ql)?:\/\//.test(to)) { console.error(c.r('Pass the PostgreSQL URL: liquid db copy --to postgres://…')); process.exit(2); }
  const { openDb } = await import('../server/db.js');
  const quiet = { log() {}, warn: (...a) => console.warn(...a) };
  const src = await openDb(from, { log: quiet });
  const dst = await openDb({ ...(cfg.database || {}), url: to }, { log: quiet });
  console.log(`\n  Copying ${c.b(from)}\n       to ${c.b(dst.label)}\n`);
  const theirs = await dst.kvGet('server_secret'); const ours = await src.kvGet('server_secret');
  if (theirs && ours && theirs !== ours) console.log(c.y('  The target already has its own secrets (a Liquid server started on it before). They are kept, so API keys\n  saved in the old dashboard must be entered again, and people sign in again.\n'));
  // Every table Liquid has (db.js's own list, in copy order), so nothing is left behind: revoked sessions, the audit log
  // and queued hook deliveries move too.
  const dbm = await import('../server/db.js');
  const tables = Array.isArray(dbm.TABLES) ? dbm.TABLES : Array.from(dbm.BASE_COLUMNS.keys());
  const ephemeral = new Set(dbm.EPHEMERAL_TABLES || []); // which servers are up, presence, the message bus, claims: only meaningful while they run
  const srcTables = new Set((await src.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
  // Many rows per INSERT (one round trip per chunk, not per row: over a real network link that is minutes instead of
  // hours), each chunk in a transaction of its own. A chunk stays under the bind-parameter limits (PostgreSQL 65535,
  // SQLite 32766) and a few MB of data.
  const MAX_PARAMS = 30000; const MAX_BYTES = 8 * 1024 * 1024;
  const started = Date.now(); let total = 0; const short = [];
  for (const t of tables) {
    if (ephemeral.has(t)) { console.log(`  ${c.d('·')} ${t.padEnd(14)} ${c.d('skipped: it only describes servers running now')}`); continue; }
    if (!srcTables.has(t)) { console.log(`  ${c.d('·')} ${t.padEnd(14)} ${c.d('not in the source (an older Liquid): nothing to copy')}`); continue; }
    const want = Number((await src.get(`SELECT COUNT(*) AS n FROM ${t}`)).n);
    let last = 0; let n = 0;
    for (;;) {
      const rows = await src.all(`SELECT rowid AS _rid, * FROM ${t} WHERE rowid > ? ORDER BY rowid LIMIT 5000`, last);
      if (!rows.length) break;
      last = rows[rows.length - 1]._rid;
      const cols = Object.keys(rows[0]).filter((k) => k !== '_rid');
      const per = Math.max(1, Math.floor(MAX_PARAMS / cols.length));
      const chunks = []; let cur = []; let bytes = 0;
      for (const r of rows) {
        const size = cols.reduce((sum, k) => sum + (typeof r[k] === 'string' ? r[k].length : r[k] && r[k].length ? r[k].length : 8), 0);
        if (cur.length && (cur.length >= per || bytes + size > MAX_BYTES)) { chunks.push(cur); cur = []; bytes = 0; }
        cur.push(r); bytes += size;
      }
      if (cur.length) chunks.push(cur);
      for (const chunk of chunks) {
        const sql = `INSERT INTO ${t} (${cols.join(', ')}) VALUES ${chunk.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')} ON CONFLICT DO NOTHING`;
        const res = await dst.tx((q) => q.run(sql, ...chunk.flatMap((r) => cols.map((k) => r[k]))));
        n += res.changes;
      }
      if (process.stdout.isTTY && want > 20000) process.stdout.write(`\r  ${c.d('…')} ${t.padEnd(14)} ${n} of ${want} rows`);
    }
    // Every row of the source must be there now (copied just now, or by an earlier copy).
    const have = Number((await dst.get(`SELECT COUNT(*) AS n FROM ${t}`)).n);
    if (have < want) short.push(`${t}: ${have} of ${want}`);
    total += n;
    if (process.stdout.isTTY && want > 20000) process.stdout.write('\r\x1b[K');
    console.log(`  ${have < want ? c.r('✕') : c.g('✓')} ${t.padEnd(14)} ${n} row${n === 1 ? '' : 's'}${n < want && have >= want ? c.d(` (${want - n} already there)`) : ''}`);
  }
  // ids copied as they were: move every table's id sequence past them
  const copiedTables = tables.filter((t) => srcTables.has(t) && !ephemeral.has(t));
  for (const t of copiedTables) {
    const seq = await dst.get(`SELECT pg_get_serial_sequence('${t}', 'id') AS s`).catch(() => null);
    if (seq && seq.s) await dst.run(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), COALESCE((SELECT MAX(id) FROM ${t}), 0) + 1, false)`);
  }
  await src.close(); await dst.close();
  const secs = (Date.now() - started) / 1000;
  if (short.length) { console.error(c.r(`\n  Some rows are missing in the target: ${short.join(', ')}. Run the copy again (it skips what is there).\n`)); process.exit(1); }
  console.log(`\n  Copied ${total} rows from all ${copiedTables.length} tables${ephemeral.size ? ` (${Array.from(ephemeral).join(', ')} skipped: they only describe running servers)` : ''} in ${secs.toFixed(1)} s; the row counts match. Start Liquid with ${c.b('LIQUID_DATABASE_URL')} set to that database.\n`);
}

// liquid db migrate: creates or updates Liquid's tables, columns and indexes, then stops. For databases where the
// servers' own role may only read and write rows (LIQUID_DB_MIGRATE=off): run this with a role that owns the tables
// (--database-url) before starting a new version.
async function dbMigrate(args) {
  const { cfg } = await load(args);
  process.env.LIQUID_DB_MIGRATE = 'on'; // this command is the migration
  const dbm = await import('../server/db.js');
  const url = args.databaseUrl ? String(args.databaseUrl) : cfg.database && cfg.database.url;
  // --database-url (an owner role's URL) is used for everything, migrations included: a configured directUrl (the
  // servers' own role, behind their pooler) must not take over the schema work it was given for
  const target = url ? { ...(cfg.database || {}), url, ...(args.databaseUrl ? { directUrl: null } : {}) } : (cfg.dataFile || path.join(cfg.dataDir, 'liquid.db'));
  const notes = [];
  const t0 = Date.now();
  // tables and columns are brought up to date as it opens; migrate() then builds every index now, not in the background
  const db = await dbm.openDb(target, { migrate: true, indexes: false, log: { log: (...a) => notes.push(a.join(' ')), info: (...a) => notes.push(a.join(' ')), warn: (...a) => notes.push(a.join(' ')) } });
  try {
    const res = typeof dbm.migrate === 'function' ? (await dbm.migrate(db)) || {} : {};
    const indexes = res.indexesReady !== undefined ? res.indexesReady : db.indexesReady ? await db.indexesReady : true;
    const tables = res.tables || (Array.isArray(dbm.TABLES) ? dbm.TABLES.length : dbm.BASE_COLUMNS.size);
    for (const n of notes) console.log(c.d(`  ${String(n).replace(/^\[liquid\]\s*/, '')}`));
    console.log(`  ${c.g('✓')} ${db.label}: schema up to date (${tables} tables${indexes ? ', every index in place' : '; some indexes are still being built by a running server'}) in ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
  } finally { await db.close(); }
}

// A consistent copy of the SQLite database while the server keeps running (VACUUM INTO includes what is still in the
// WAL file, which copying liquid.db alone would miss). PostgreSQL installs use pg_dump or their provider's backups.
async function dbBackup(args) {
  const { cfg } = await load(args);
  if (cfg.database && cfg.database.url) { console.error(c.y('This install stores its data in PostgreSQL: back it up with pg_dump or your provider\'s snapshots.')); process.exit(2); }
  const from = path.resolve(String(args.from || cfg.dataFile || path.join(cfg.dataDir, 'liquid.db')));
  if (!fs.existsSync(from)) { console.error(c.r(`No SQLite database at ${from}`)); process.exit(2); }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const to = path.resolve(String(args.to || path.join(cfg.dataDir, `backup-${stamp}.db`)));
  if (fs.existsSync(to)) { console.error(c.r(`${to} already exists`)); process.exit(2); }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(from, { readOnly: true });
  try { db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`); } finally { db.close(); }
  console.log(`  ${c.g('✓')} ${to} (${(fs.statSync(to).size / 1024).toFixed(0)} KB). Restore it with ${c.b(`liquid db restore ${path.relative(process.cwd(), to) || to}`)} (stop Liquid first).`);
}

// liquid db restore <backup>: puts a backup in place of the SQLite database, safely. Copying it over liquid.db by hand
// after an unclean stop is how databases get ruined: SQLite then replays the old liquid.db-wal (meant for the database
// it replaced) into the backup. So: refuse while a server uses the database; move the current liquid.db and its -wal and
// -shm aside, together, under a dated name (nothing is deleted); copy the backup to a temporary file next to it, check
// it, and rename it into place.
async function dbRestore(args) {
  const { cfg } = await load(args);
  if (cfg.database && cfg.database.url) { console.error(c.y('This install stores its data in PostgreSQL: restore it with pg_restore or your provider\'s snapshots.')); process.exit(2); }
  const backup = args._[2] || args.from;
  if (!backup) { console.error('Usage: liquid db restore <backup.db> [--force]'); process.exit(2); }
  const from = path.resolve(String(backup));
  const target = path.resolve(String(cfg.dataFile || path.join(cfg.dataDir, 'liquid.db')));
  if (!fs.existsSync(from)) { console.error(c.r(`No backup at ${from}`)); process.exit(2); }
  if (from === target) { console.error(c.r(`${from} is the database itself: name a backup file`)); process.exit(2); }
  const { DatabaseSync } = await import('node:sqlite');
  const check = (file) => {
    const db = new DatabaseSync(file);
    try {
      const ok = db.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]);
      if (ok.length !== 1 || ok[0] !== 'ok') return `integrity check failed: ${ok.slice(0, 3).join('; ')}`;
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'changes'").get()) return 'not a Liquid database (no changes table)';
      return null;
    } catch (e) { return e.message; } finally { try { db.close(); } catch (_) {} }
  };
  // Is a server using it? One answering on the configured port, or one that registered itself in the database recently
  // (its heartbeat is every 10 s) and is still running, when it ran on this machine.
  if (!args.force) {
    const busy = [];
    try { const r = await fetch(`http://127.0.0.1:${cfg.port}/health`, { signal: AbortSignal.timeout(1500) }); if (r.ok) busy.push(`a Liquid server answers on port ${cfg.port}`); } catch (_) {}
    try { for (const s of await liveSqliteServers(target)) busy.push(s.text); }
    catch (_) { /* an older or damaged database: the port check stands */ }
    if (busy.length) { console.error(c.r(`  Stop Liquid first: ${busy.join('; ')}.`) + c.d('\n  (If it is stopped and this is wrong, run again with --force.)')); process.exit(2); }
  }
  const problem = check(from);
  if (problem) { console.error(c.r(`  ${from}: ${problem}. Nothing was changed.`)); process.exit(1); }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const aside = `${target}.before-restore-${stamp}`;
  const temp = `${target}.restoring-${process.pid}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // the backup, checked again where it will live (a copy is only as good as the disk it landed on)
  fs.copyFileSync(from, temp);
  const fd = fs.openSync(temp, 'r+'); fs.fsyncSync(fd); fs.closeSync(fd);
  const copied = check(temp);
  for (const x of ['-wal', '-shm', '-journal']) fs.rmSync(`${temp}${x}`, { force: true });
  if (copied) { fs.rmSync(temp, { force: true }); console.error(c.r(`  The copy of the backup failed its check (${copied}). Nothing was changed.`)); process.exit(1); }
  const moved = [];
  for (const x of ['', '-wal', '-shm', '-journal']) if (fs.existsSync(`${target}${x}`)) { fs.renameSync(`${target}${x}`, `${aside}${x}`); moved.push(`${path.basename(target)}${x}`); }
  fs.renameSync(temp, target);
  const db = new DatabaseSync(target, { readOnly: true });
  let counts = '';
  try { counts = ['changes', 'users', 'runs'].map((t) => { try { return `${db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n} ${t}`; } catch (_) { return null; } }).filter(Boolean).join(', '); } finally { db.close(); }
  for (const x of ['-wal', '-shm']) fs.rmSync(`${target}${x}`, { force: true });
  console.log(`  ${c.g('✓')} Restored ${target} from ${from} (integrity check ok; ${counts}).`);
  if (moved.length) console.log(c.d(`    The previous ${moved.join(', ')} ${moved.length === 1 ? 'is' : 'are'} kept as ${path.basename(aside)}${moved.length > 1 ? '[-wal, -shm]' : ''}; delete ${moved.length === 1 ? 'it' : 'them'} once Liquid runs well.`));
  console.log(c.d('    Start Liquid again. Browsers pick up the restored changes on their next page load.'));
}

// Changes for everyone, from one install to another (staging → production): export to a file, import from it.
// A destructive command goes ahead with --yes, or when the person types the name at the prompt.
async function confirmName(args, what, name) {
  if (args.yes || args.y) return true;
  if (!process.stdin.isTTY) { console.error(c.r(`  This ${what}. Add --yes to go ahead.`)); process.exit(2); }
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`  This ${what}. Type "${name}" to go ahead: `)).trim();
  rl.close();
  return a === name;
}
const failed = (e) => { console.error(c.r(`  ${e.message}`)); process.exit(e.status === 403 ? 3 : 1); };

// Changes for everyone, from one install to another (staging → production): export to a file, import from it. And
// retiring a project: delete it, with everything in it (the audit log stays unless --audit delete).
async function cmdProject(args) {
  const sub = args._[1];
  const { cfg } = await load(args);
  if (!['export', 'import', 'delete'].includes(sub)) { console.error('Usage: liquid project export [--to file.json] | liquid project import <file.json> [--force] | liquid project delete <id> --yes [--audit delete]   [--server <liquid-url>] [--token <admin-token>] [--project <id>]'); process.exit(2); }
  const { call, follow } = await adminClient(args, cfg);
  if (sub === 'delete') {
    const id = args._[2] ? String(args._[2]) : null;
    if (!id) { console.error('Usage: liquid project delete <id> --yes [--audit delete]'); process.exit(2); }
    if (!(await confirmName(args, `deletes the project "${id}" for good: every change, version, run, person and setting in it${args.audit === 'delete' ? ', and its audit log' : ' (its audit log is kept)'}`, id))) { console.log(c.d('  Nothing deleted.')); return; }
    const r = await call('DELETE', `/v1/admin/projects/${encodeURIComponent(id)}`, undefined, { confirm: id, audit: args.audit === 'delete' ? 'delete' : null }).catch(failed);
    const st = await follow(r.job, `deleting ${id}`, id);
    if (st && st.status === 'error') { console.error(c.r(`  Deleting ${id} failed: ${st.error}`)); process.exit(1); }
    const n = st && st.total != null ? Number(st.total) : null; // the job counts the project's changes
    console.log(`  ${c.g('✓')} Project "${id}" deleted${n != null ? ` (${n} change${n === 1 ? '' : 's'} and everything else in it)` : ''}.${args.audit === 'delete' ? '' : c.d(' Its audit log is kept.')}`);
    return;
  }
  const project = String(args.project || cfg.project);
  if (sub === 'export') {
    const data = await call('GET', '/v1/admin/project/export', undefined, { project }).catch(failed);
    const to = args.to ? path.resolve(String(args.to)) : null;
    if (to) { fs.writeFileSync(to, JSON.stringify(data, null, 2)); console.log(`  ${c.g('✓')} ${data.changes.length} change${data.changes.length === 1 ? '' : 's'} for everyone → ${to}`); }
    else process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  const file = args._[2] || args.from;
  if (!file) { console.error('Usage: liquid project import <file.json> [--force] [--tenant-map from=to[,from2=to2]] [--drop-tenant]'); process.exit(2); }
  const data = JSON.parse(fs.readFileSync(path.resolve(String(file)), 'utf8'));
  // Tenant ids differ between installs (staging's "acme-test" is production's "acme"): --tenant-map renames them,
  // "from=" or --drop-tenant makes a change limited to a tenant one for every tenant (the server allows that to admins).
  let tenantMap;
  try { tenantMap = importTenantMap(args, data); } catch (e) { console.error(c.r(e.message)); process.exit(2); }
  const inFile = tenantsInExport(data);
  if (tenantMap) {
    for (const from of Object.keys(tenantMap)) if (!inFile.includes(from)) console.log(c.y(`  ! No change in ${file} names tenant "${from}" (as its tenant or in its rollout audience).`));
    for (const [from, to] of Object.entries(tenantMap)) if (inFile.includes(from)) console.log(c.d(`    tenant "${from}" → ${to === null ? 'every tenant' : `"${to}"`}`));
  } else if (inFile.length) console.log(c.d(`    The export names tenant${inFile.length === 1 ? '' : 's'} ${inFile.map((t) => `"${t}"`).join(', ')} (a change's tenant or rollout audience). If the ids differ here, run again with --tenant-map from=to (or --drop-tenant).`));
  // A change that moved on here since it was last imported (fixed or repaired on this install) is a conflict, left as
  // it is; --force replaces it with the imported version.
  const force = !!args.force;
  const body = { ...data, ...(force ? { force: true } : {}), ...(tenantMap ? { tenantMap } : {}) };
  const r = await call('POST', '/v1/admin/project/import', body, { project }).catch(failed);
  const conflicts = r.conflicts || []; const rejected = r.rejected || [];
  // (pending: waiting for approval on this install; audience: changes whose rollout audience was applied)
  const extra = `${r.pending ? `, ${c.y(`${r.pending} waiting for approval`)}` : ''}${r.audience ? `, ${r.audience} rollout audience${r.audience === 1 ? '' : 's'} applied` : ''}`;
  console.log(`  ${c.g('✓')} ${r.created || 0} created, ${r.updated || 0} updated, ${r.unchanged || 0} unchanged${extra}${conflicts.length ? `, ${c.y(`${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'}`)}` : ''}${rejected.length ? `, ${c.r(`${rejected.length} rejected`)}` : ''}`);
  for (const x of conflicts) console.log(`    ${c.y('!')} ${x.title || x.id}${x.changeId ? c.d(` (${x.changeId})`) : ''}: ${x.reason || 'changed here since the last import'}`);
  if (conflicts.length) console.log(c.d(`    Kept as they are here. Run again with --force to replace them with the imported versions.`));
  for (const x of rejected) console.log(`    ${c.r('✕')} ${x.title || x.id}: ${[].concat(x.errors || x.reason || []).join('; ')}`);
  if (rejected.length || (conflicts.length && !force)) process.exitCode = 1;
}

// The config's JSON Schema in the app's node_modules (here or in a parent folder: workspaces), as a path relative to
// the config; also when package.json depends on useliquid and it isn't installed yet.
function configSchemaRef(root) {
  const rel = 'node_modules/useliquid/docs/liquid.config.schema.json';
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, rel))) { const r = path.relative(root, path.join(dir, rel)).split(path.sep).join('/'); return r.startsWith('.') ? r : `./${r}`; }
    if (path.dirname(dir) === dir) break;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if ((pkg.dependencies && pkg.dependencies.useliquid) || (pkg.devDependencies && pkg.devDependencies.useliquid)) return `./${rel}`;
  } catch (_) {}
  return null;
}

// Tenant ids an export names: a change's tenant, and the tenants of its rollout audience (both are mapped on import).
function tenantsInExport(data) {
  const out = new Set();
  for (const x of (data && data.changes) || []) {
    if (!x) continue;
    if (x.tenant) out.add(String(x.tenant));
    for (const t of (x.audience && Array.isArray(x.audience.tenants) ? x.audience.tenants : [])) if (t) out.add(String(t));
  }
  return [...out];
}

// --tenant-map a=b,c=d (an empty target, "c=", drops the tenant) and --drop-tenant (every tenant in the file).
function importTenantMap(args, data) {
  const map = {};
  const given = [].concat(args.tenantMap === undefined ? [] : args.tenantMap);
  for (const v of given) {
    if (v === true) throw new Error('--tenant-map needs from=to pairs: --tenant-map staging-acme=acme,demo=');
    for (const pair of String(v).split(',').map((x) => x.trim()).filter(Boolean)) {
      const i = pair.indexOf('=');
      if (i <= 0) throw new Error(`--tenant-map needs from=to (got "${pair}"); an empty "to" drops the tenant`);
      const to = pair.slice(i + 1).trim();
      map[pair.slice(0, i).trim()] = to === '' ? null : to;
    }
  }
  if (args.dropTenant) {
    if (args.dropTenant !== true) throw new Error('--drop-tenant takes no value: it applies to every tenant in the file (drop one with --tenant-map <tenant>=)');
    for (const t of tenantsInExport(data)) if (!(t in map)) map[t] = null;
  }
  return Object.keys(map).length ? map : null;
}

// Offboarding a customer: every person of the tenant is erased (as "erase" on the People page) with the tenant's
// changes, as a background job on the server.
async function cmdTenant(args) {
  const sub = args._[1]; const tenant = args._[2] ? String(args._[2]) : null;
  if (sub !== 'erase' || !tenant) { console.error('Usage: liquid tenant erase <tenant> --yes [--project <id>]   [--server <liquid-url>] [--token <admin-token>]'); process.exit(2); }
  const { cfg } = await load(args);
  const { call, follow } = await adminClient(args, cfg);
  const project = String(args.project || cfg.project);
  if (!(await confirmName(args, `erases every person of tenant "${tenant}" in project "${project}" (their changes, history and data) and the tenant's changes for everyone, for good`, tenant))) { console.log(c.d('  Nothing erased.')); return; }
  const r = await call('DELETE', `/v1/admin/tenants/${encodeURIComponent(tenant)}`, undefined, { project }).catch(failed);
  const st = await follow(r.job, `erasing tenant ${tenant}`, project);
  if (st && st.status === 'error') { console.error(c.r(`  Erasing tenant ${tenant} failed: ${st.error}`)); process.exit(1); }
  const res = (st && st.result) || {};
  const counts = res.people != null ? ` (${res.people} ${res.people === 1 ? 'person' : 'people'}, ${res.changes || 0} change${res.changes === 1 ? '' : 's'})` : '';
  console.log(`  ${c.g('✓')} Tenant "${tenant}" erased in project "${project}"${counts}. The audit log records it.`);
}

// The emergency switch: stop changes for everyone ("everyone") or every change, personal ones too ("all"), in every
// browser at once, without a deploy; `liquid resume` undoes it. --project "*" is every project.
async function cmdPause(args, resume = false) {
  // the default project, before --project replaces it: hints name --project only when it differs
  const { cfg } = await load({ ...args, project: undefined });
  const { call } = await adminClient(args, cfg);
  const project = String(args.project || cfg.project);
  const flag = project === cfg.project ? '' : ` --project ${project === '*' ? '"*"' : project}`;
  const where = project === '*' ? 'every project' : `project "${project}"`;
  if (resume) {
    const r = await call('DELETE', '/v1/admin/pause', undefined, { project }).catch(failed);
    // Still paused: by a pause on every project ("*"), or by LIQUID_PAUSED in the servers' environment.
    if ((r && r.paused) || (r && r.note)) {
      const why = r.note || 'a pause on every project is lifted only by `liquid resume --project "*"`';
      console.error(c.y(`  ${project === '*' ? 'Every project' : `Project "${project}"`} is still paused${r.paused ? ` (scope ${r.paused})` : ''}: ${why}.`));
      if (r.note && /LIQUID_PAUSED/.test(r.note)) console.error(c.d('  Remove LIQUID_PAUSED from the servers\' environment and restart them.'));
      process.exit(1);
    }
    console.log(`  ${c.g('✓')} Resumed ${where}: changes apply again from each browser's next page load (open pages update at once).`);
    return;
  }
  const scope = String(args.scope || 'everyone');
  if (!['everyone', 'all'].includes(scope)) { console.error('Usage: liquid pause [--scope everyone|all] [--project <id>|"*"] [--reason "…"]'); process.exit(2); }
  await call('POST', '/v1/admin/pause', { scope, ...(args.reason ? { reason: String(args.reason) } : {}) }, { project }).catch(failed);
  console.log(`  ${c.y('⏸')} Paused ${scope === 'all' ? 'every change (personal ones too)' : 'changes for everyone'} in ${where}. Open pages drop them now; nobody can make new ones${scope === 'all' ? '' : ' for everyone'} until ${c.b(`liquid resume${flag}`)}.`);
}

async function cmdToken(args) {
  const { cfg } = await load(args);
  const where = cfg.publicUrl || `http://localhost:${cfg.port}${cfg.basePath || ''}`;
  const found = await adminTokenFor(cfg, { name: args.tokenName ? String(args.tokenName) : null });
  // A token set in the environment or the config is never printed: it is already where it belongs.
  if (found && found.token && found.source !== 'stored') { console.log(`${where}/dashboard  (sign in with the admin token "${found.name}" from ${found.source})`); return; }
  if (!found || !found.token) { console.error(args.tokenName ? `No admin token named "${args.tokenName}" is configured.` : found && found.hashOnly ? noTokenMessage(found) : 'No token yet: start the server once with `liquid dev`.'); process.exit(2); }
  console.log(`${where}/dashboard#token=${found.token}`);
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
if (cmd === 'version' || args.version || args.v) { console.log(VERSION); process.exit(0); }
const run = { dev: cmdDev, serve: cmdDev, start: cmdDev, proxy: cmdProxy, init: cmdInit, check: cmdCheck, sign: cmdSign, doctor: cmdDoctor, token: cmdToken, db: cmdDb, project: cmdProject, tenant: cmdTenant, pause: (a) => cmdPause(a), resume: (a) => cmdPause(a, true) }[cmd];
if (!run || args.help || args.h) { console.log(HELP); process.exit(run || !cmd ? 0 : 2); }
// A command that could not run exits 2, as errors.md says (1 is "it ran and found a problem"); the server itself
// (dev, start, serve) exits 1 whenever it can't start or stops on an error, as supervisors expect.
run(args).catch((e) => { fatal(e); process.exit(['dev', 'serve', 'start'].includes(args._[0]) ? 1 : 2); });
