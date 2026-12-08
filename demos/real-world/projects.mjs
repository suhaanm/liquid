// Set up and run the two large real projects Liquid is tested on, on their own Postgres (port 5433):
//   Medusa DTC starter (apps/backend :9000 with the admin at /app, apps/storefront :8000) + Liquid on :4420
//   Wagtail bakery demo (:5210, admin at /admin) + Liquid on :4430
//
//   node demos/real-world/projects.mjs setup   first time (or after the database is gone): cluster, databases,
//                                              migrations, demo content, test logins, seeded orders
//   node demos/real-world/projects.mjs start   start everything (skips what is already running)
//   node demos/real-world/projects.mjs stop    stop everything it started
//
// Needs: Postgres 15+ binaries (initdb, pg_ctl), Python 3.12+ for the bakery, Node 22+. Test logins live in
// medusa/liquid-test-login.json and the bakery readme (admin). Logs: demos/real-world/.logs/
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIQUID = path.resolve(HERE, '..', '..');
const PGDATA = process.env.PGDATA_DIR || path.join(HERE, '.pgdata');
const LOGS = path.join(HERE, '.logs');
const PG_URL = 'postgres://liquid@localhost:5433';
const MEDUSA = path.join(HERE, 'medusa');
const BAKERY = path.join(HERE, 'bakerydemo');
const ENV = { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' };
fs.mkdirSync(LOGS, { recursive: true });

const log = (m) => console.log(`  ${m}`);
const sh = (cmd, args, opts = {}) => { const r = spawnSync(cmd, args, { encoding: 'utf8', env: ENV, ...opts }); if (r.status !== 0 && !opts.allowFail) throw new Error(`${cmd} ${args.join(' ')} failed:\n${(r.stderr || r.stdout || '').slice(-1500)}`); return r; };
const psql = (db, sql) => sh('psql', ['-h', 'localhost', '-p', '5433', '-U', 'liquid', '-d', db, '-tAc', sql]).stdout.trim();
const portOpen = (port) => new Promise((res) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
async function waitPort(port, ms = 120000) { const t = Date.now(); while (Date.now() - t < ms) { if (await portOpen(port)) return true; await new Promise((r) => setTimeout(r, 1000)); } throw new Error(`nothing listening on :${port} after ${ms / 1000}s (see ${LOGS})`); }
const pnpm = (cwd, args, opts) => sh('npx', ['--yes', 'pnpm@10', ...args], { cwd, ...opts });
const python = path.join(BAKERY, '.venv', 'bin', 'python');

function bg(name, cmd, args, cwd, extraEnv = {}) {
  const out = fs.openSync(path.join(LOGS, `${name}.log`), 'a');
  const p = spawn(cmd, args, { cwd, env: { ...ENV, ...extraEnv }, detached: true, stdio: ['ignore', out, out] });
  p.unref();
  fs.writeFileSync(path.join(LOGS, `${name}.pid`), String(p.pid));
  log(`started ${name} (pid ${p.pid})`);
}

async function postgres() {
  if (await portOpen(5433)) return;
  if (!fs.existsSync(path.join(PGDATA, 'PG_VERSION'))) { log('creating the Postgres cluster'); sh('initdb', ['-D', PGDATA, '-U', 'liquid', '--auth=trust', '-E', 'UTF8']); }
  // TCP only: a unix socket under a long folder path (with spaces) would exceed the socket path limit.
  sh('pg_ctl', ['-D', PGDATA, '-o', "-p 5433 -c listen_addresses=localhost -k ''", '-l', path.join(LOGS, 'postgres.log'), 'start']);
  await waitPort(5433);
  log('Postgres on :5433');
}

async function setup() {
  await postgres();
  for (const db of ['medusa', 'bakery']) if (!psql('postgres', `SELECT 1 FROM pg_database WHERE datname = '${db}'`)) { psql('postgres', `CREATE DATABASE ${db}`); log(`created database ${db}`); }

  // ---- bakery ----
  if (!fs.existsSync(python)) {
    const py = ['python3.13', 'python3.12', '/opt/homebrew/bin/python3.12', 'python3'].find((p) => sh(p, ['-c', 'import sys; assert sys.version_info >= (3, 12)'], { allowFail: true }).status === 0);
    if (!py) throw new Error('the bakery demo needs Python 3.12+');
    sh(py, ['-m', 'venv', '.venv'], { cwd: BAKERY });
    sh(python, ['-m', 'pip', 'install', '-q', '-r', 'requirements/development.txt', 'psycopg2-binary'], { cwd: BAKERY });
  }
  const envFile = path.join(BAKERY, '.env');
  if (!fs.existsSync(envFile)) fs.copyFileSync(path.join(BAKERY, '.env.example'), envFile);
  if (!/^DATABASE_URL=/m.test(fs.readFileSync(envFile, 'utf8'))) fs.appendFileSync(envFile, `\nDATABASE_URL=${PG_URL}/bakery\n`);
  const bakeryEnv = { DJANGO_SETTINGS_MODULE: 'bakerydemo.settings.dev' };
  sh(python, ['manage.py', 'migrate', '--noinput'], { cwd: BAKERY, env: { ...ENV, ...bakeryEnv } });
  if (Number(psql('bakery', 'SELECT count(*) FROM wagtailcore_page')) < 5) { sh(python, ['manage.py', 'load_initial_data'], { cwd: BAKERY, env: { ...ENV, ...bakeryEnv } }); log('loaded the bakery demo content'); }

  // ---- medusa ----
  if (!fs.existsSync(path.join(MEDUSA, 'node_modules', '.pnpm'))) pnpm(MEDUSA, ['install']);
  const backend = path.join(MEDUSA, 'apps', 'backend');
  const benv = path.join(backend, '.env');
  if (!fs.existsSync(benv)) fs.writeFileSync(benv, fs.readFileSync(path.join(backend, '.env.template'), 'utf8').replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${PG_URL}/medusa`).replace(/^REDIS_URL=.*$/m, 'REDIS_URL=').replace(/^STORE_CORS=.*$/m, 'STORE_CORS=http://localhost:8000'));
  // Medusa 2.23+ loads its Cloud admin plugin by default, but pnpm doesn't make it reachable from apps/backend, so
  // the admin fails to build. This local install doesn't use Cloud: switch it off.
  const mcfg = path.join(backend, 'medusa-config.ts');
  const mtext = fs.readFileSync(mcfg, 'utf8');
  if (!mtext.includes('"@medusajs/cloud"')) { fs.writeFileSync(mcfg, mtext.replace(/module\.exports = defineConfig\(\{\n/, 'module.exports = defineConfig({\n  plugins: [{ resolve: "@medusajs/cloud", options: { disabled: true } }],\n')); log('switched off the Medusa Cloud admin plugin'); }
  pnpm(backend, ['medusa', 'db:migrate']);
  const loginFile = path.join(MEDUSA, 'liquid-test-login.json');
  const logins = fs.existsSync(loginFile) ? JSON.parse(fs.readFileSync(loginFile, 'utf8')) : { email: 'liquid-owner@liquid.test', password: `Lq-${crypto.randomBytes(9).toString('base64url')}` };
  fs.writeFileSync(loginFile, JSON.stringify(logins, null, 2), { mode: 0o600 });
  if (!psql('medusa', `SELECT id FROM "user" WHERE email = '${logins.email}'`)) { pnpm(backend, ['medusa', 'user', '-e', logins.email, '-p', logins.password]); log('created the Medusa admin user'); }
  const ownerId = psql('medusa', `SELECT id FROM "user" WHERE email = '${logins.email}'`);
  const key = psql('medusa', "SELECT token FROM api_key WHERE type = 'publishable' ORDER BY created_at LIMIT 1");
  const storefront = path.join(MEDUSA, 'apps', 'storefront');
  const senvFile = path.join(storefront, '.env.local');
  const senv = fs.existsSync(senvFile) ? fs.readFileSync(senvFile, 'utf8') : fs.readFileSync(path.join(storefront, '.env.template'), 'utf8');
  fs.writeFileSync(senvFile, senv.replace(/^NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY=.*$/m, `NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY=${key}`));
  // The Liquid owner is the Medusa admin user, whose id changes when the database is recreated.
  const cfgFile = path.join(MEDUSA, 'liquid.config.json');
  if (fs.existsSync(cfgFile)) { const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); cfg.identity.owners = [ownerId]; fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n'); }
  if (Number(psql('medusa', 'SELECT count(*) FROM "order"')) === 0) {
    const wasUp = await portOpen(9000);
    if (!wasUp) { bg('medusa-backend', 'npx', ['--yes', 'pnpm@10', 'dev'], backend); await waitPort(9000, 240000); await new Promise((r) => setTimeout(r, 5000)); }
    sh(process.execPath, [path.join(HERE, 'medusa-seed.mjs')], { cwd: LIQUID, stdio: 'inherit' });
    // Spread the orders over the last month so date-based features have history.
    psql('medusa', 'UPDATE "order" SET created_at = now() - ((x.rn * 2.7) || \' days\')::interval FROM (SELECT id, row_number() OVER (ORDER BY created_at) AS rn FROM "order") x WHERE x.id = "order".id');
    log('seeded customers and orders');
  }
  log('setup done');
}

async function start() {
  await postgres();
  const backend = path.join(MEDUSA, 'apps', 'backend');
  if (!(await portOpen(9000))) bg('medusa-backend', 'npx', ['--yes', 'pnpm@10', 'dev'], backend);
  if (!(await portOpen(8000))) bg('medusa-storefront', 'npx', ['--yes', 'pnpm@10', 'dev'], path.join(MEDUSA, 'apps', 'storefront'));
  if (!(await portOpen(5210))) bg('bakery', python, ['manage.py', 'runserver', '127.0.0.1:5210'], BAKERY, { DJANGO_SETTINGS_MODULE: 'bakerydemo.settings.dev' });
  const cli = path.join(LIQUID, 'src', 'cli', 'index.js');
  if (!(await portOpen(4420))) bg('liquid-medusa', process.execPath, [cli, 'dev'], MEDUSA);
  if (!(await portOpen(4430))) bg('liquid-bakery', process.execPath, [cli, 'dev'], BAKERY);
  for (const [name, port] of [['Liquid (Medusa)', 4420], ['Liquid (bakery)', 4430], ['bakery', 5210], ['Medusa backend', 9000], ['storefront', 8000]]) { await waitPort(port, 240000); log(`${name} on :${port}`); }
  log('Storefront http://localhost:8000/dk · Medusa admin http://localhost:9000/app · Bakery http://127.0.0.1:5210 (admin at /admin)');
}

function stop() {
  for (const f of fs.readdirSync(LOGS).filter((x) => x.endsWith('.pid'))) {
    const pid = Number(fs.readFileSync(path.join(LOGS, f), 'utf8'));
    try { process.kill(-pid, 'SIGTERM'); } catch (_) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
    fs.unlinkSync(path.join(LOGS, f));
  }
  try { execFileSync('pg_ctl', ['-D', PGDATA, 'stop', '-m', 'fast'], { stdio: 'ignore', env: ENV }); } catch (_) {}
  log('stopped');
}

const cmd = process.argv[2];
try {
  if (cmd === 'setup') await setup();
  else if (cmd === 'start') await start();
  else if (cmd === 'stop') stop();
  else console.log('usage: node demos/real-world/projects.mjs setup | start | stop');
} catch (e) { console.error(`\n  ${e.message}\n`); process.exit(1); }
