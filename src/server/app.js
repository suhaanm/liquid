// The Liquid server: HTTP API for the widget and dashboard, static files, schedules and repair.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import v8 from 'node:v8';
import { validateChange, CHANGE_PARAMS } from './validate.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDb, uid, now, j, pj } from './db.js';
import * as clusterModule from './cluster.js';
import { signJwt, verifyJwt, randomToken } from './auth.js';
import { createIdentity, personFromClaims, isOwner, personFromTrustedHeaders, canVerifyTokens, fromTrustedProxy, resolveRef, ruleMatches } from './identity.js';
import { createRouter, readJson, send, cors, sse, HttpError, originMatches, isAdminPath, addVary } from './http.js';
import { projectConfig, shutdownPlan, adminOriginsOf } from './config.js';
import { traceFields } from './log.js';
import { createChangeStore } from './changes.js';
import { createFunctions } from './functions.js';
import * as runsModule from './runs.js';
import { createData } from './data/index.js';
import { createSettings, SERVER_SCOPE, settingsKeyFingerprints } from './settings.js';
import { createPromoter } from './promote.js';
import * as providersModule from './agent/providers.js';
import { pageDom } from './agent/pagedom.js';
import { contextBudget } from './agent/prompt.js';
import { MAX_ROUTE_CHARS } from '../shared/routes.js';
import { VERSION } from '../version.js';
import { setupOutboundProxy } from './net.js';
import { createAlerts } from './alerts.js';
import { prepareSources } from './source.js';
import { createMetrics } from './metrics.js';
import { createRedactor } from './redact.js';
import { createHooks } from './hooks.js';
import { claimsOf, askAllowed, askAllowedForPerson, budgetFor, approvalsNeeded, cleanAudience, brandOf, approversPolicy, approveRollouts, audienceWider, layoutOf, publishFrom } from './policy.js';
const { createRuns } = runsModule;
const { createProvider, resolveAi, presetFor, PROVIDERS, listModels, testProvider, CLAUDE_PRICES } = providersModule;
// (helpers from the platform side, with today's behaviour where one is missing)
const unpricedModelsOf = (pc) => { try { return typeof providersModule.unpricedModels === 'function' ? providersModule.unpricedModels(pc) || [] : []; } catch (_) { return []; } };
const ROLES = ['admin', 'deployer', 'auditor'];
// the code of an error body when nothing more specific applies (docs/errors.md lists them all)
// The version whose governance (approvals, rollouts, pauses, deprovisioning) older servers don't know: servers below it
// are named in warnings and in the status view (an older server ignores those controls).
const FEATURE_VERSION = '0.5.0';
// What a database error code says to the caller (503 + Retry-After), and what /ready says about it.
const DB_ERRORS = {
  'database-unavailable': { message: 'Liquid\'s database is unavailable right now; try again in a moment.', degraded: 'database unavailable' },
  'database-read-only': { message: 'Liquid\'s database is read-only right now (a failover); try again in a moment.', degraded: 'database is read-only' },
  'database-full': { message: 'Liquid\'s database has run out of space; try again later.', degraded: 'disk full' },
};
const STATUS_CODES = { 400: 'bad-request', 401: 'unauthorized', 403: 'forbidden', 404: 'not-found', 405: 'method-not-allowed', 409: 'conflict', 413: 'too-large', 415: 'unsupported-media-type', 426: 'client-outdated', 429: 'rate-limited', 500: 'server-error', 502: 'bad-gateway', 503: 'unavailable', 504: 'timeout' };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export { VERSION };
const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.map': 'application/json', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2' };
const COMPRESSIBLE = new Set(['.js', '.mjs', '.map', '.css', '.html', '.svg', '.json']);
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

// In a development checkout, rebuild the browser bundles when their sources are newer. An installed package (or the
// Docker image) ships them prebuilt and has no build tools, so it never tries.
async function buildClient(log) {
  if (ROOT.split(path.sep).includes('node_modules') || !fs.existsSync(path.join(ROOT, 'scripts/build.mjs'))) return;
  try {
    const src = path.join(ROOT, 'src/client');
    const dist = path.join(ROOT, 'dist/liquid.js');
    const newest = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((m, e) => Math.max(m, e.isDirectory() ? newest(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).mtimeMs), 0);
    if (fs.existsSync(dist) && fs.existsSync(path.join(ROOT, 'dist/liquid.panel.js')) && fs.existsSync(path.join(ROOT, 'dist/dashboard.js')) && fs.existsSync(src) && fs.statSync(dist).mtimeMs >= Math.max(newest(src), newest(path.join(ROOT, 'src/shared')), newest(path.join(ROOT, 'dashboard')))) return;
    if (!fs.existsSync(src)) return;
    await import(pathToFileURL(path.join(ROOT, 'scripts/build.mjs')).href);
  } catch (e) { log.warn('[liquid] could not rebuild the browser bundle:', e.message); }
}

// Static files are read once (and again when they change), with an ETag and gzip/brotli copies, so a page view
// revalidates liquid.js with a 304 instead of downloading it again.
const assets = new Map();
function asset(file) {
  let st; try { st = fs.statSync(file); } catch (_) { return null; }
  if (!st.isFile()) return null;
  const hit = assets.get(file);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit;
  const body = fs.readFileSync(file);
  const ext = path.extname(file);
  const a = { mtime: st.mtimeMs, size: st.size, body, ext, etag: `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"` };
  if (COMPRESSIBLE.has(ext) && body.length > 1024) {
    const Q = zlib.constants.BROTLI_PARAM_QUALITY;
    a.gzip = zlib.gzipSync(body, { level: 9 });
    a.br = zlib.brotliCompressSync(body, { params: { [Q]: 9 } }); // ready at once (~10 ms for liquid.js)
    // The smallest copy (quality 11: ~7 % fewer bytes for every browser) takes a few hundred ms, so it is made on
    // zlib's thread pool and replaces the first one when ready, never holding up the event loop.
    zlib.brotliCompress(body, { params: { [Q]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }, (err, out) => { if (!err && assets.get(file) === a) a.br = out; });
  }
  assets.set(file, a);
  return a;
}

function createLimiter() {
  const buckets = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, b] of buckets) if (b.reset < t) buckets.delete(k); }, 60000).unref();
  // cost: how many units this request uses (a batch of reports counts each report)
  return (key, max, message = 'Too many requests; try again in a minute', cost = 1) => {
    if (!max) return;
    const t = Date.now();
    let b = buckets.get(key);
    if (!b || b.reset < t) { b = { n: 0, reset: t + 60000 }; buckets.set(key, b); }
    if ((b.n += Math.max(1, cost)) > max) throw new HttpError(429, message, { code: 'rate-limited', headers: { 'Retry-After': String(Math.max(1, Math.ceil((b.reset - t) / 1000))) } });
  };
}

const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// (serverOpts.heap: () => { used, limit } in bytes, for tests of the memory guard)
export async function createLiquidServer(cfg, serverOpts = {}) {
  const { log = console, provider: providerOverride } = serverOpts;
  const base = cfg.basePath || '';
  await setupOutboundProxy({ log });
  const sqliteFile = cfg.dataFile || path.join(cfg.dataDir, 'liquid.db');
  const db = await openDb(cfg.database && cfg.database.url ? cfg.database : sqliteFile, { log });
  // The server secret is created once and shared by every server on the same database (insert-if-absent, then re-read,
  // so servers starting together agree). Sessions are signed with LIQUID_SESSION_SECRETS (the first; every one listed
  // is accepted, so a new secret can be rolled in), or LIQUID_SESSION_SECRET, or that server secret. A secret kept only
  // in the database lets anyone who can read the database sign sessions: Postgres deployments are told so.
  const serverSecret = await db.kvInit('server_secret', randomToken(32));
  const sessionSecrets = String(process.env.LIQUID_SESSION_SECRETS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!sessionSecrets.length && process.env.LIQUID_SESSION_SECRET) sessionSecrets.push(String(process.env.LIQUID_SESSION_SECRET));
  // (admin roles from sign-in need a secret from the environment: one in the database could be read and used to sign one)
  const sessionSecretFromEnv = sessionSecrets.length > 0;
  if (!sessionSecrets.length) {
    sessionSecrets.push(serverSecret);
    if (db.dialect === 'postgres') log.warn('[liquid] LIQUID_SESSION_SECRETS is not set: anyone who can read Liquid\'s database can sign sessions. Set it (openssl rand -hex 32).');
  }
  // Sessions are verified with every secret listed; while secrets from the environment are new (a rolling deploy that
  // adds them, servers without them still signing with the database's), sessions signed with the database secret are
  // accepted too, for sessionHours after the last moment a live server needed them (kv session_secrets_since), and
  // never with an admin role. Which secret signs is chosen by chooseKeys (further down): the first of this server's
  // that every live server accepts.
  let dbSecretUntil = 0;
  const dbSecretAccepted = () => !sessionSecretFromEnv || Date.now() < dbSecretUntil;
  const acceptedSecrets = () => (sessionSecretFromEnv && dbSecretAccepted() ? [...sessionSecrets, serverSecret] : sessionSecrets);
  let signWith = sessionSecrets[0];
  const verifySession = (t) => {
    let err;
    for (const sec of sessionSecrets) { try { return verifyJwt(t, sec); } catch (e) { err = e; if (!/signature/.test(e.message)) throw e; } }
    // (one signed with the database secret: never an owner or an admin role, and only with an expiry within
    // sessionHours: anyone who can read the database could sign one)
    if (sessionSecretFromEnv && dbSecretAccepted()) {
      let p = null;
      try { p = verifyJwt(t, serverSecret); } catch (e) { if (!/signature/.test(e.message)) throw e; }
      if (p) {
        if (!(Number(p.exp) > 0 && Number(p.iat) > 0 && Number(p.exp) - Number(p.iat) <= graceMs / 1000 + 60)) throw new Error('bad token signature');
        delete p.a; delete p.ar; delete p.ap; p.o = 0; p.viaDbSecret = true;
        return p;
      }
    }
    throw err;
  };
  // the secret a new session is signed with (an owner's or an admin role's: only a secret from the environment, as the
  // database secret's sessions carry neither)
  const sessionSecretFor = ({ admin = false } = {}) => (admin && sessionSecretFromEnv && !sessionSecrets.includes(signWith) ? sessionSecrets[0] : signWith);
  const keyFp = (sec) => (typeof clusterModule.keyFingerprint === 'function' ? clusterModule.keyFingerprint(sec) : crypto.createHash('sha256').update(`liquid-key:${sec}`).digest('hex').slice(0, 16));
  const graceMs = Math.min(Math.max(0.25, ...[cfg.identity || {}, ...Object.values(cfg.projects || {}).map((p) => p && p.identity)].filter(Boolean).map((i) => Number(i.sessionHours) || 12)), 24 * 7) * 3600000;
  if (sessionSecretFromEnv) { const since = Number(await db.kvGet('session_secrets_since').catch(() => null)) || 0; if (since) dbSecretUntil = since + graceMs; }
  // (this server registers with what it accepts, so the others never take it for an older server)
  const cluster = await clusterModule.createCluster(db, { log, keys: acceptedSecrets().map(keyFp), skeys: settingsKeyFingerprints(serverSecret) });
  // A repository to clone (source.repository) gives the agent the code on servers that don't have it checked out.
  // It is cloned in the background: a big monorepo must not keep the server from listening (a liveness probe would
  // restart it, and the clone would start over); requests meanwhile simply work without the code.
  const sourcesReady = prepareSources(cfg, { log, every: cluster.every }).catch((e) => log.warn(`[liquid] could not prepare the source: ${e.message}`));

  // Admin tokens, each with a name (the audit log and hooks say admin:<name>), a role (admin | deployer | auditor), the
  // projects it reaches (default: all) and the addresses it may be used from (default: anywhere). From the config
  // (adminTokens: strings, named token-N, or { name, token, role, projects, from }; adminToken, named "admin"),
  // LIQUID_ADMIN_TOKEN ("admin") and LIQUID_ADMIN_TOKENS (name:token,…; a bare token is token-N). A token may be
  // "env:NAME" or "file:/path".
  const adminTokens = [];
  {
    let unnamed = 0;
    const add = (e, name) => {
      const o = e && typeof e === 'object' ? e : {};
      const tok = String(resolveRef(typeof e === 'string' ? e : o.token) || '').trim();
      if (!tok) return;
      adminTokens.push({ name: String(o.name || name || `token-${++unnamed}`).slice(0, 64), token: tok, role: ROLES.includes(o.role) ? o.role : 'admin', projects: Array.isArray(o.projects) && o.projects.length ? o.projects.map(String) : null, from: Array.isArray(o.from) && o.from.length ? o.from.map(String) : null });
    };
    if (process.env.LIQUID_ADMIN_TOKEN) add(process.env.LIQUID_ADMIN_TOKEN, 'admin');
    for (const e of String(process.env.LIQUID_ADMIN_TOKENS || '').split(',').map((x) => x.trim()).filter(Boolean)) { const m = e.match(/^([A-Za-z][\w.@-]{0,63}):(.+)$/); add(m ? m[2] : e, m ? m[1] : null); }
    if (cfg.adminToken) add(cfg.adminToken, 'admin');
    for (const e of [].concat(cfg.adminTokens || [])) add(e, null);
  }
  // Without one, Liquid makes one: the database keeps only its SHA-256 (admin_token_sha256); the token itself goes to
  // <dataDir>/admin-token (0600) and is shown once, when made. A server that finds only the hash (another server made
  // it) checks tokens against the hash. A plain token stored by 0.4 is moved: hashed, written to the file, deleted.
  const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
  const tokenFile = path.join(cfg.dataDir, 'admin-token');
  const writeTokenFile = (tok) => { try { fs.mkdirSync(cfg.dataDir, { recursive: true }); let cur = null; try { cur = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (_) {} if (cur !== tok) fs.writeFileSync(tokenFile, tok, { mode: 0o600 }); } catch (e) { log.warn(`[liquid] could not write ${tokenFile}: ${e.message}`); } };
  let adminToken = adminTokens.length ? adminTokens[0].token : null;
  // a plain token a 0.4 server made after the hash was (a restart mid-upgrade): accepted while 0.4 servers are about
  let legacyPlainToken = null; let legacyWarned = false;
  let generatedToken = null; // { name: 'admin', hash, role: 'admin' } when no token is configured
  if (!adminTokens.length) {
    let hash = await db.kvGet('admin_token_sha256');
    const legacy = await db.kvGet('admin_token');
    if (!hash && legacy) hash = await db.kvInit('admin_token_sha256', sha256(legacy));
    if (!hash) {
      const fresh = randomToken(18);
      hash = await db.kvInit('admin_token_sha256', sha256(fresh));
      if (hash === sha256(fresh)) { adminToken = fresh; writeTokenFile(fresh); log.log(`[liquid] made an admin token for the dashboard (shown this once; kept in ${tokenFile}): ${fresh}\n         To choose your own, set LIQUID_ADMIN_TOKENS (see docs/security.md).`); }
    }
    // The plain copy goes once no 0.4 server can still need it: at once with SQLite (one server), otherwise when a pass
    // of the move of older records finds no 0.4 server and nothing they wrote (deleting it while one is up would make
    // that server create another token: two tokens, each working on half the servers).
    if (legacy && sha256(legacy) === hash) {
      adminToken = legacy; writeTokenFile(legacy);
      if (!db.shared) { await db.run("DELETE FROM kv WHERE key = 'admin_token'").catch(() => {}); log.log(`[liquid] the generated admin token is no longer stored in the database (only its hash); it is in ${tokenFile}`); }
    } else if (legacy) legacyPlainToken = legacy;
    if (!adminToken) { try { const f = fs.readFileSync(tokenFile, 'utf8').trim(); if (sha256(f) === hash) adminToken = f; } catch (_) {} }
    generatedToken = { name: 'admin', hash, role: 'admin', projects: null, from: null };
  }
  if (db.dialect === 'sqlite') {
    try {
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      if (!fs.existsSync(path.join(cfg.dataDir, '.gitignore'))) fs.writeFileSync(path.join(cfg.dataDir, '.gitignore'), '*\n');
    } catch (_) {}
  }
  const identity = createIdentity({ log });
  const limit = createLimiter();
  let accepting = true; // false while shutting down: /ready fails so load balancers stop sending traffic

  // allowAnyProject is now off by default once projects are configured with signed identity. A deployment that
  // already serves projects that aren't in its configuration would lose them silently: unless the setting was chosen
  // explicitly, they keep working, and the log names them.
  // (cfg.allowAnyProjectExplicit: set by resolveConfig when the config file or LIQUID_ALLOW_ANY_PROJECT chose it)
  const anyProjectChosen = typeof cfg.allowAnyProjectExplicit === 'boolean' ? cfg.allowAnyProjectExplicit : !!process.env.LIQUID_ALLOW_ANY_PROJECT;
  if (cfg.allowAnyProject === false && !anyProjectChosen) {
    try {
      const known = new Set([cfg.project, ...Object.keys(cfg.projects || {})]);
      const seen = new Set();
      for (const t of ['users', 'changes']) for (const r0 of await db.all(`SELECT DISTINCT project FROM ${t} LIMIT 1000`)) if (!known.has(r0.project)) seen.add(r0.project);
      if (seen.size) {
        cfg.allowAnyProject = true;
        const names = Array.from(seen).slice(0, 20).map((x) => `"${x}"`).join(', ');
        log.warn(`[liquid] ${seen.size === 1 ? 'project' : 'projects'} ${names}${seen.size > 20 ? ` and ${seen.size - 20} more` : ''} ${seen.size === 1 ? 'has' : 'have'} data here but ${seen.size === 1 ? 'is' : 'are'} not in "projects": ${seen.size === 1 ? 'it keeps' : 'they keep'} working (allowAnyProject stays on). Add ${seen.size === 1 ? 'it' : 'them'} to "projects", or set "allowAnyProject": false to refuse projects that aren't configured.`);
      }
    } catch (_) {}
  }
  // Project settings, cached (bounded: any project name a browser sends would otherwise add an entry forever).
  const cfgCache = new Map();
  const baseCfgFor = (project) => {
    if (cfgCache.has(project)) return cfgCache.get(project);
    const pc = PROJECT_ID.test(String(project)) ? projectConfig(cfg, project) : null;
    if (cfgCache.size > 500) cfgCache.delete(cfgCache.keys().next().value);
    cfgCache.set(project, pc);
    return pc;
  };
  const providers = new Map();
  // AI settings saved in the dashboard override the config file, live: no restart, no redeploy, on every server.
  const settings = await createSettings({ db, secret: serverSecret, log, onChange: async () => { providers.clear(); await cluster.publish('settings', {}); } });
  // Saved keys are re-encrypted with the first of LIQUID_SETTINGS_KEYS only when asked (LIQUID_SETTINGS_REKEY=1), once
  // every server runs the new keys: doing it on every start would leave servers still on the old configuration (or a
  // rollback) unable to read them.
  if (/^(1|true|yes)$/i.test(process.env.LIQUID_SETTINGS_REKEY || '')) {
    const n = await settings.rekey().catch((e) => { log.warn('[liquid] could not re-encrypt saved API keys:', e.message); return 0; });
    if (n) log.log(`[liquid] re-encrypted ${n} saved setting${n === 1 ? '' : 's'} with the new settings key; the old key can be removed now`);
  }
  cluster.on('settings', async (m, meta) => { if (!meta.local) { await settings.reload(); providers.clear(); } });

  // ---------- keys in a mixed fleet ----------
  // Each server records short fingerprints of the session secrets it accepts (instances.keys) and of the settings keys
  // it can read (instances.skeys); a server of an older version records none (it accepts only the database's secret,
  // and reads saved API keys with the server secret's key). New sessions are signed with the first of this server's
  // secrets every live server accepts, and saved API keys encrypted with a key every live server can read, so adding
  // or rotating LIQUID_SESSION_SECRETS / LIQUID_SETTINGS_KEYS is one rolling deploy. (Its own first otherwise.)
  let keysWritten = ''; let keysWrittenAt = 0; let sinceReadAt = 0; let sinceWrittenAt = 0; let weakRekeyAt = 0;
  // the other live servers, with what they accept (null: not known here, e.g. a database without the columns yet)
  const otherInstances = async () => {
    if (!cluster.shared) return [];
    const live = (await cluster.servers()).filter((x) => x.id !== cluster.id);
    if (live.length && !live.some((x) => 'keys' in x)) return null; // (a cluster module that doesn't read them)
    const list = (v) => { const a = typeof v === 'string' ? pj(v, null) : v; return Array.isArray(a) ? a : null; };
    return live.map((x) => ({ id: x.id, version: x.version, keys: list(x.keys), skeys: list(x.skeys) }));
  };
  async function chooseKeys() {
    const others = await otherInstances();
    const dbFp = keyFp(serverSecret);
    // A server of 0.4 accepts one secret: LIQUID_SESSION_SECRET when it is set (taken to be set as it is here: that
    // variable is carried over from 0.4), the database's otherwise.
    const legacyFp = process.env.LIQUID_SESSION_SECRET ? keyFp(String(process.env.LIQUID_SESSION_SECRET)) : dbFp;
    const accepts = (i, fp) => (i.keys ? i.keys.includes(fp) : fp === legacyFp);
    // A 0.4 server reads saved API keys with LIQUID_SETTINGS_KEY(S) and the server secret's key: taken to have this
    // server's settings keys from the environment (they existed in 0.4), so a key from the environment always encrypts
    // when there is one (the database-derived key never stands in for it).
    const envSfps = settings.envFingerprints ? settings.envFingerprints() : [];
    const reads = (i, fp) => (i.skeys ? i.skeys.includes(fp) : fp === settings.secretFingerprint || envSfps.includes(fp));
    if (sessionSecretFromEnv) {
      // a live server that accepts none of the secrets from the environment (it signs with the database's): sessions
      // signed with the database secret keep working for sessionHours after the last moment that was so
      const needDb = !!others && others.length > 0 && !sessionSecrets.some((sec) => others.every((i) => accepts(i, keyFp(sec)))) && others.every((i) => accepts(i, dbFp));
      if (needDb) {
        dbSecretUntil = Date.now() + graceMs;
        if (Date.now() - sinceWrittenAt > 60000) { sinceWrittenAt = Date.now(); await db.kvSet('session_secrets_since', String(Date.now())).catch(() => {}); }
      } else if (Date.now() - sinceReadAt > 30000) {
        sinceReadAt = Date.now();
        const since = Number(await db.kvGet('session_secrets_since').catch(() => null)) || 0;
        if (since) dbSecretUntil = Math.max(dbSecretUntil, since + graceMs);
      }
    }
    const mine = acceptedSecrets();
    signWith = (others && mine.find((sec) => others.every((i) => accepts(i, keyFp(sec))))) || sessionSecrets[0];
    const sfps = settings.fingerprints();
    const pool = envSfps.length ? envSfps : sfps;
    settings.useKey((others && pool.find((fp) => others.every((i) => reads(i, fp)))) || pool[0]);
    // once no older server is up and every live server reads the key in use, values saved under the server secret's
    // key are re-encrypted with it (saved before a settings key was set, or by servers without it)
    if (envSfps.length && others && others.every((i) => i.skeys && i.skeys.includes(settings.keyInUse)) && Date.now() - weakRekeyAt > 600000) {
      weakRekeyAt = Date.now();
      const n = await settings.rekey({ weakOnly: true }).catch(() => 0);
      if (n) { providers.clear(); await cluster.publish('settings', {}).catch(() => {}); }
    }
    // what this server accepts, in its own row (again when it changes, and every 10 minutes)
    const rec = JSON.stringify([mine.map(keyFp), sfps]);
    if (rec !== keysWritten || Date.now() - keysWrittenAt > 600000) {
      try {
        if (typeof cluster.setKeys === 'function') await cluster.setKeys({ keys: mine.map(keyFp), skeys: sfps });
        else await db.run('UPDATE instances SET keys = ?, skeys = ? WHERE id = ?', JSON.stringify(mine.map(keyFp)), JSON.stringify(sfps), cluster.id);
        keysWritten = rec; keysWrittenAt = Date.now();
      } catch (_) {}
    }
  }
  await chooseKeys().catch((e) => log.warn(`[liquid] could not compare keys with the other servers: ${e.message}`));
  cluster.every(15000, () => chooseKeys(), 'key choice');
  const merged = new Map();
  // The configured credentials (apiKey, headers, authHeader, extraBody) go only where they were configured for: saved
  // settings that change the provider or the base URL start without them (a key from the config file or the
  // environment is never sent to an address someone set in the dashboard).
  const normUrl = (u) => String(u || '').trim().replace(/\/+$/, '').toLowerCase();
  const configuredFor = (ai, saved) => {
    let moved = false;
    try {
      const cur = resolveAi(ai || {});
      if (saved.provider && saved.provider !== cur.provider) moved = true;
      else if (saved.baseUrl && normUrl(saved.baseUrl) !== normUrl(cur.baseUrl)) moved = true;
    } catch (_) { moved = !!(saved.provider || saved.baseUrl); }
    if (!moved) return ai;
    const out = { ...ai };
    for (const k of ['apiKey', 'headers', 'authHeader', 'extraBody']) delete out[k];
    return out;
  };
  const cfgFor = (project) => {
    const pc = baseCfgFor(project);
    if (!pc) return pc;
    const hit = merged.get(project);
    if (hit && hit.v === settings.version) return hit.cfg;
    // locked settings: configuration is the only source (anything saved earlier in the dashboard is ignored)
    const saved = cfg.ai && cfg.ai.locked ? null : settings.ai(project);
    const out = saved ? { ...pc, ai: { ...configuredFor(pc.ai, saved), ...saved, aiSource: 'dashboard' } } : pc;
    if (merged.size > 500) merged.delete(merged.keys().next().value);
    merged.set(project, { v: settings.version, cfg: out });
    return out;
  };
  // Repositories cloned in the background (source.repository) reach projects whose settings were read meanwhile.
  sourcesReady.then(() => { cfgCache.clear(); merged.clear(); }).catch(() => {});
  cluster.every(Number(process.env.LIQUID_SOURCE_REFRESH_MS) || 10 * 60000, async () => { cfgCache.clear(); merged.clear(); }, 'settings cache refresh');
  const providerFor = (project) => {
    if (providerOverride) return providerOverride;
    const ai = (cfgFor(project) || cfgFor(cfg.project) || cfg).ai;
    const sig = JSON.stringify([ai.provider, ai.apiKey, ai.baseUrl, ai.authHeader, ai.headers, ai.extraBody, ai.maxTokens, ai.prices, ai.requestTimeoutMs, ai.region, ai.projectId, ai.resource, ai.apiVersion, ai.stream, ai.streamIdleMs, ai.systemRole, ai.maxTokensParam, ai.strictSchema, ai.toolMessageName, ai.eagerInputStreaming, ai.contextTokens, ai.fallback, ai.mock && String(ai.mock)]);
    if (!providers.has(sig)) providers.set(sig, createProvider(ai));
    return providers.get(sig);
  };

  // What is wrong with a project's AI setup (null when nothing): the runs module's check (it words it for people too).
  const aiSetupProblemOf = (pc) => {
    if (runs && typeof runs.aiSetupProblem === 'function') { const r2 = runs.aiSetupProblem(pc, { owner: true }); return r2 ? r2.detail || r2.message || String(r2) : null; }
    return providersModule.aiSetupProblem(pc.ai);
  };
  // What the admin views say about the AI: provider, model and what is wrong with the setup. A mistyped provider is
  // shown there, never a 500 (it used to throw from inside the overview, status and config views).
  const aiInfo = (project, { problem = true } = {}) => {
    const pc = cfgFor(project) || cfg;
    const out = { provider: null, model: null, ...(problem ? { aiProblem: null } : {}) };
    try { out.provider = providerFor(project).name; } catch (e) { out.provider = (pc.ai && pc.ai.provider) || null; if (problem) out.aiProblem = e.message; }
    try { out.model = resolveAi(pc.ai).model || null; } catch (e) { if (problem && !out.aiProblem) out.aiProblem = e.message; }
    if (problem && !out.aiProblem && !providerOverride) { try { out.aiProblem = aiSetupProblemOf(pc) || null; } catch (e) { out.aiProblem = e.message; } }
    return out;
  };

  // ---------- live streams to people ----------
  // project -> user -> Set(stream) on this server; pushes go over the cluster bus so they reach whichever server
  // holds the person's stream.
  const streams = new Map();
  let okSeenDrop = () => {};
  cluster.on('push', ({ project, userId, tenant, type, data }) => {
    // a change for everyone changed (here or on another server): the cached list part of that project is stale
    if (userId == null && type === 'changes') changes.forget(project);
    if (type === 'changes' && data && data.id) okSeenDrop(data.id);
    const users = streams.get(project); if (!users) return;
    if (userId != null) { for (const s of users.get(userId) || []) s.send(type, data); return; }
    for (const set of users.values()) for (const s of set) if (!tenant || s.tenant === tenant) s.send(type, data);
  });
  const pushUser = (project, userId, type, data, tenant = null) => { cluster.publish('push', { project, userId: userId ?? null, tenant, type, data }).catch((e) => log.warn('[liquid] push failed:', e.message)); };
  // A change pushed to browsers: { id, scope, version, stamp (its updatedAt now), deleted?, force?, spreadMs? }. A
  // browser whose list already has this change with this stamp skips the refetch, unless force says the list changed
  // without the change itself (a rollout window opened, it was hidden); the refetch sends ?after=<stamp>&change=<id>,
  // so a server whose cached copy is older reads it again. For a change for everyone the refetches are spread over
  // spreadMs, which grows with the number of browsers connected (so thousands of them don't all ask at once).
  const openStreams = (project) => { let n = 0; for (const set of (streams.get(project) || new Map()).values()) n += set.size; return n; };
  const spreadFor = async (project) => {
    let n = openStreams(project);
    if (cluster.shared) { try { n = Math.max(n, Number(((await db.get('SELECT COALESCE(SUM(n), 0) AS n FROM presence WHERE project = ?', project)) || {}).n) || 0); } catch (_) {} }
    return Math.min(60000, Math.max(3000, n * 5)); // ~200 refetches a second at most, at least the 3 s browsers used to wait
  };
  // (row: the change as it is now, when the caller just read or wrote it: no read again)
  const pushChange = (c, { force = false, only = null, row = null } = {}) => {
    const global = c.scope === 'global' && !only;
    (async () => {
      const cur = row || await changes.get(c.id).catch(() => null);
      const data = { id: c.id, scope: c.scope, version: cur ? cur.current_version : null, stamp: cur ? cur.updated_at : null, ...(!cur ? { deleted: true } : {}), ...(force ? { force: true } : {}) };
      if (global) { changes.forget(c.project); data.spreadMs = await spreadFor(c.project); }
      pushUser(c.project, only || (global ? null : c.user_id), 'changes', data, global ? c.tenant : null);
    })().catch((e) => log.warn('[liquid] push failed:', e.message));
  };
  const hasStream = (project, userId) => cluster.presence.has(project, userId);

  // client.signedCode (default true): versions that aren't live are served only at a signed address (codeUrl); false
  // serves every version at its plain address, for browser copies older than 0.5 that build it themselves.
  const signedCode = !(cfg.client && cfg.client.signedCode === false);
  const changes = createChangeStore(db, { codeSecret: signedCode ? `code:${serverSecret}` : null });
  // Data connectors trust open (unsigned) identity only while Liquid listens on this machine alone.
  let boundHost = cfg.host || '127.0.0.1';
  const isLoopback = () => ['127.0.0.1', 'localhost', '::1'].includes(String(boundHost));
  const data = createData({ cfgFor, db, log, isLoopback });
  const userRow = (project, id) => db.get('SELECT * FROM users WHERE project = ? AND id = ?', project, id);
  const personOf = async (project, id) => { const u = await userRow(project, id); return u ? { id: u.id, name: u.name || u.id, email: u.email || null, tenant: u.tenant || null, claims: pj(u.claims, null) } : { id, name: id, email: null, tenant: null, claims: null }; };
  const alert = createAlerts({ cfgFor, log, db, cluster });
  // (LIQUID_HOOK_TIMEOUT_MS: how long a receiver may take to answer, 10 s)
  const hooks = createHooks({ db, cfgFor, cluster, log, legacyKeys: async () => olderAlive(), timeoutMs: Number(process.env.LIQUID_HOOK_TIMEOUT_MS) || 10000, enabled: !!((cfg.hooks || []).length || Object.values(cfg.projects || {}).some((p) => p && Array.isArray(p.hooks) && p.hooks.length)) });
  // Who did something, as the audit log and hooks name them.
  const who = (a) => (!a ? null : a.admin ? `admin:${a.name || 'admin'}` : a.system ? 'liquid' : (a.userId || a.id || null));
  // A lifecycle hook (never awaited: a slow receiver or database write must not hold up the request).
  const hook = (project, event, actor, change, data = {}) => { hooks.emit(project, event, { actor: who(actor), tenant: (change && change.tenant) || (actor && actor.tenant) || null, change, data }).catch(() => {}); };
  // ---------- metrics ----------
  const metrics = createMetrics();
  const mHttp = metrics.counter('liquid_http_requests_total', 'HTTP requests, by route and status');
  const mHttpTime = metrics.histogram('liquid_http_request_duration_seconds', 'HTTP request duration (event streams count when they close)', [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60]);
  const mRuns = metrics.counter('liquid_runs_total', 'Agent runs that ended, by kind and outcome');
  const mRunTime = metrics.histogram('liquid_run_duration_seconds', 'How long agent runs took, by kind', [5, 15, 30, 60, 120, 300, 600, 1800]);
  const mCost = metrics.counter('liquid_ai_cost_usd_total', 'Estimated AI spend in US dollars, by project');
  const mTokens = metrics.counter('liquid_ai_tokens_total', 'AI tokens, by direction');
  const mFns = metrics.counter('liquid_function_runs_total', 'Server function runs, by trigger and outcome');
  const onRunFinished = (run) => {
    mRuns.inc({ kind: run.kind, status: run.status });
    mRunTime.observe({ kind: run.kind }, (now() - run.startedAt) / 1000);
    // label values stay bounded: configured projects by name, any other project id as "other"
    if (run.costUsd) mCost.inc({ project: run.project === cfg.project || (cfg.projects && cfg.projects[run.project]) ? run.project : 'other' }, run.costUsd);
    if (run.inputTokens) mTokens.inc({ direction: 'input' }, run.inputTokens);
    if (run.outputTokens) mTokens.inc({ direction: 'output' }, run.outputTokens);
  };
  // ownPorts: where this server really listens, so a server function can never call Liquid itself
  const functions = createFunctions({ db, changes, cfgFor, pushUser, data, personOf, cluster, log, isPaused: (p) => pausedFor(p) === 'all', identities: () => [cfg.identity, ...Object.values(cfg.projects || {}).map((p) => p && p.identity)].filter(Boolean), ownPorts: () => { try { const ad = server.address(); return ad && typeof ad === 'object' ? [ad.port] : []; } catch (_) { return []; } } /* server is created further down */, onRun: (f) => { if (!f.dryRun) mFns.inc({ trigger: f.trigger || 'call', status: f.ok ? 'ok' : 'error' }); } });
  // privacy.redact per project (cached per configuration)
  const redactors = new Map();
  const redactorFor = (project) => {
    const pc = cfgFor(project) || cfg; const k = JSON.stringify(pc.privacy || null);
    let hit = redactors.get(project);
    if (!hit || hit.k !== k) { hit = { k, r: createRedactor(pc.privacy || {}) }; redactors.set(project, hit); }
    return hit.r;
  };
  // (publish and audit are declared further down; runs only call them once requests are being served)
  // (the whole server's run slots: ai.maxConcurrent of the configuration, or of the settings saved for every project)
  const serverLimit = () => { const saved = cfg.ai && cfg.ai.locked ? null : settings.describeAi(SERVER_SCOPE); return Number(saved && saved.maxConcurrent) || Number(cfg.ai && cfg.ai.maxConcurrent) || 0; };
  const runs = createRuns({ db, changes, functions, providerFor, cfgFor, pushUser, serverLimit, pushChange: (c) => pushChange(c), hasStream, data, personOf, cluster, alert, log, onFinish: onRunFinished, redactorFor, publish: (...a) => publish(...a), hook, audit: (...a) => audit(...a) });
  // AI spend over the last 24 hours: the whole server, and each configured project (any other project id as "other")
  metrics.gauge('liquid_ai_spend_usd', 'Estimated AI spend in US dollars over the last 24 hours, by scope', async () => {
    const rows = await db.all('SELECT project, COALESCE(SUM(cost_usd), 0) AS c FROM runs WHERE started_at > ? GROUP BY project', now() - 86400000).catch(() => []);
    const known = (p) => p === cfg.project || !!(cfg.projects && cfg.projects[p]);
    const per = new Map();
    for (const r2 of rows) { const k = known(r2.project) ? r2.project : 'other'; per.set(k, (per.get(k) || 0) + Number(r2.c || 0)); }
    return [{ labels: { scope: 'server' }, value: rows.reduce((t, r2) => t + Number(r2.c || 0), 0) }, ...Array.from(per, ([p, v]) => ({ labels: { scope: 'project', project: p }, value: v }))];
  });
  metrics.gauge('liquid_info', 'Version and storage of this server', () => [{ labels: { version: VERSION, storage: db.dialect }, value: 1 }]);
  metrics.gauge('liquid_streams_open', 'Live event streams held open by this server', () => { let n = 0; for (const users of streams.values()) for (const set of users.values()) n += set.size; return [{ value: n }]; });
  metrics.gauge('liquid_runs_active', 'Agent runs executing on this server', () => [{ value: runs.stats().active }]);
  metrics.gauge('liquid_runs_queued', 'Agent runs waiting for a free slot on this server', () => [{ value: runs.stats().queued }]);
  metrics.gauge('liquid_jobs_running', 'Background jobs running on this server', () => [{ value: runningJobs.size }]);
  metrics.gauge('liquid_bus_instant', '1 when servers reach each other instantly (LISTEN/NOTIFY), 0 when they poll', () => [{ value: cluster.shared ? (cluster.listening ? 1 : 0) : 1 }]);
  metrics.gauge('liquid_servers_up', 'Liquid servers sharing this database that are up', async () => [{ value: cluster.shared ? (await cluster.servers()).length : 1 }]);
  metrics.gauge('liquid_database_up', '1 when the database answers', async () => [{ value: await Promise.race([db.ping().then(() => 1, () => 0), new Promise((r) => setTimeout(() => r(0), 2000).unref())]) }]);
  metrics.gauge('liquid_database_read_only', '1 when the database answers but refuses writes (a failover to a replica)', async () => [{ value: await Promise.race([db.ping().then(() => 0, (e) => (e && e.readOnly ? 1 : 0)), new Promise((r) => setTimeout(() => r(0), 2000).unref())]) }]);
  const promoter = createPromoter({ db, changes, providerFor, cfgFor, log });
  await buildClient(log);
  const scheduled = await functions.scheduleAll();
  // A safety net for schedule edits a server missed (it was restarting, or a message was lost).
  cluster.every(5 * 60000, () => functions.scheduleAll(), 'schedule resync');

  // ---------- retention ----------
  // One server per hour deletes records older than the configured number of days, in small batches, giving other
  // requests a turn between batches (SQLite runs each statement on the server's only thread). A pass has a time budget
  // (LIQUID_RETENTION_BUDGET_MS, 60 s): what is left waits for the next pass, and big backlogs shrink pass by pass.
  const retentionBudget = () => Number(process.env.LIQUID_RETENTION_BUDGET_MS) || 60000;
  let retentionUntil = 0;
  const timeLeft = () => Date.now() < retentionUntil;
  async function purge(table, idCol, where, ...args) {
    while (timeLeft()) {
      const r = await db.run(`DELETE FROM ${table} WHERE ${idCol} IN (SELECT ${idCol} FROM ${table} WHERE ${where} LIMIT 1000)`, ...args);
      await db.pause();
      if (r.changes < 1000) return true;
    }
    return false;
  }
  // Keys of one kind in kv, a page at a time from where the last pass stopped (key > cursor): a kv table with a million
  // keys is read once per full pass, not from the start every hour.
  const kvCursors = new Map();
  // SQLite compares keys byte by byte, so a prefix is a key range (read from the primary key alone); PostgreSQL's
  // ordering depends on the database's collation, so there the prefix is matched with LIKE as the keys go by.
  const kvPrefixWhere = db.dialect === 'sqlite' ? 'key > ? AND key < ?' : "key > ? AND key LIKE ? ESCAPE '\\'";
  const kvPrefixArgs = (prefix, after) => (db.dialect === 'sqlite' ? [after && after > prefix ? after : prefix, prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)] : [after, `${prefix.replace(/[\\%_]/g, '\\$&')}%`]);
  async function kvSweep(prefix, drop) {
    let after = kvCursors.get(prefix) || '';
    while (timeLeft()) {
      const rows = await db.all(`SELECT key, value FROM kv WHERE ${kvPrefixWhere} ORDER BY key LIMIT 1000`, ...kvPrefixArgs(prefix, after));
      const gone = [];
      for (const r of rows) if (await drop(r)) gone.push(r.key);
      for (let i = 0; i < gone.length; i += 200) { const part = gone.slice(i, i + 200); await db.run(`DELETE FROM kv WHERE key IN (${part.map(() => '?').join(', ')})`, ...part); }
      await db.pause();
      if (rows.length < 1000) { kvCursors.delete(prefix); return true; }
      after = rows[rows.length - 1].key; kvCursors.set(prefix, after);
    }
    return false;
  }
  async function retention({ budgetMs = retentionBudget() } = {}) {
    retentionUntil = Date.now() + budgetMs;
    const rt = cfg.retention || {}; const day = 86400000; const t = now();
    const older = async (table, idCol, col, days, extra = '') => { if (Number(days) > 0) await purge(table, idCol, `${col} < ?${extra}`, t - Number(days) * day); };
    await older('runs', 'id', 'started_at', rt.runsDays, " AND status NOT IN ('queued','running','waiting')");
    await older('health', 'id', 'at', rt.healthDays);
    await older('fn_runs', 'id', 'at', rt.logsDays);
    await older('data_log', 'id', 'at', rt.logsDays);
    await older('outbox', 'id', 'created_at', rt.outboxDays);
    await older('hook_outbox', 'id', 'created_at', rt.outboxDays, " AND status <> 'pending' AND status <> 'sending'");
    await older('notifications', 'id', 'created_at', rt.notificationsDays);
    await older('requests', 'id', 'created_at', rt.requestsDays, " AND status IN ('done','declined')");
    await older('promotions', 'id', 'created_at', rt.promotionsDays);
    await older('jobs', 'id', 'started_at', rt.jobsDays ?? 7, " AND status <> 'running'");
    await older('snapshots', 'change_id', 'at', rt.snapshotsDays ?? 30);
    // Previews nobody kept or undid (a closed tab) are dropped after two days.
    while (timeLeft()) {
      const drafts = await db.all("SELECT id FROM changes WHERE status = 'draft' AND updated_at < ? LIMIT 500", t - 2 * day);
      for (const d of drafts) { if (!timeLeft()) break; await changes.remove(d.id); await db.pause(); }
      if (drafts.length < 500) break;
    }
    // Bookkeeping keys: a pending "second report" expires after a day, a session revocation once every session it could
    // cover has expired (sessions last at most a week), the language a version was built in once that version is gone.
    await kvSweep('soft-broken:', (r) => !((pj(r.value, {}) || {}).at > t - day));
    await kvSweep('decided:', (r) => !((pj(r.value, {}) || {}).at > t - 30 * day));
    await kvSweep('global-of:', (r) => !((pj(r.value, {}) || {}).at > t - 30 * day)); // (an approval's copy for everyone)
    // (revoked and revokedKey are declared further down; retention never runs before they are)
    await kvSweep('revoked:', (r) => { const old = !(Number(r.value) > t - 8 * day); if (old) revoked.delete(r.key.slice(8)); return old; });
    if (timeLeft()) {
      for (const r of await db.all('SELECT project, user_id FROM liquid_revocations WHERE at < ?', t - 8 * day)) revoked.delete(revokedKey(r.project, r.user_id));
      await db.run('DELETE FROM liquid_revocations WHERE at < ?', t - 8 * day);
    }
    for (const pre of ['lang', 'layout', 'layouts-ok']) await kvSweep(`${pre}:`, async (r) => { const m = r.key.match(/^[\w-]+:(.+):(\d+)$/); return !!m && !(await db.get('SELECT 1 AS x FROM versions WHERE change_id = ? AND version = ?', m[1], Number(m[2]))); });
    // The audit log, when retention.auditDays says so (kept by default: it is the record of who did what).
    if (Number(rt.auditDays) > 0) {
      const cut = t - Number(rt.auditDays) * day;
      await auditKeepHigh();
      await purge('liquid_audit', 'id', 'at < ?', cut);
      await kvSweep('audit:', (r) => ((pj(r.value, {}) || {}).at || t) < cut);
    }
    // Signed-out visitors (one row per device) not seen for retention.guestsDays (180): their device's changes and data go.
    if (Number(rt.guestsDays ?? 180) > 0) {
      while (timeLeft()) {
        const stale = await db.all("SELECT project, id FROM users WHERE anonymous = 1 AND last_seen < ? LIMIT 200", t - Number(rt.guestsDays ?? 180) * day);
        for (const g of stale) {
          if (!timeLeft()) break;
          for (const c of await db.all("SELECT id FROM changes WHERE project = ? AND user_id = ? AND scope = 'user'", g.project, g.id)) { await functions.unschedule(c.id).catch(() => {}); await changes.remove(c.id); await db.pause(); }
          for (const tb of ['store', 'hidden', 'runs', 'requests', 'notifications', 'outbox', 'fn_runs', 'presence']) { await db.run(`DELETE FROM ${tb} WHERE project = ? AND user_id = ?`, g.project, g.id); await db.pause(); }
          await db.run('DELETE FROM users WHERE project = ? AND id = ?', g.project, g.id);
        }
        if (stale.length < 200) break;
      }
    }
    return { done: timeLeft() };
  }
  cluster.every(10 * 60000, async () => {
    if (await db.claim(`retention:${Math.floor(now() / 3600000)}`, cluster.id)) {
      await retention();
      // fresh query planner statistics for SQLite (PRAGMA optimize; PostgreSQL's autovacuum does this itself)
      await db.optimize().catch(() => {});
    }
  }, 'retention');

  // ---------- emergency pause ----------
  // An admin can pause Liquid for a project, or every project ("*"): "everyone" stops the changes for everyone, "all"
  // every change, personal ones too (and new requests). Kept in kv (paused:<project>) and in memory on every server
  // (the page-load path reads it), spread over the bus and re-read every minute. LIQUID_PAUSED=proj1,proj2 (or *) pauses
  // those from the environment ("all"), whatever the database says.
  const paused = new Map(); // project | '*' -> { scope, reason, at, by }
  const envPaused = String(process.env.LIQUID_PAUSED || '').split(',').map((x) => x.trim()).filter(Boolean);
  const PAUSE_RANK = { everyone: 1, all: 2 };
  const loadPaused = async () => {
    const rows = await db.all(`SELECT key, value FROM kv WHERE ${kvPrefixWhere} ORDER BY key LIMIT 5000`, ...kvPrefixArgs('paused:', ''));
    paused.clear();
    for (const r2 of rows) { const v = pj(r2.value, null); if (v && PAUSE_RANK[v.scope]) paused.set(r2.key.slice(7), v); }
  };
  await loadPaused().catch(() => {});
  cluster.every(60000, () => loadPaused(), 'pause state');
  const pausedFor = (project) => {
    if (envPaused.includes('*') || envPaused.includes(project)) return 'all';
    const best = [paused.get('*'), paused.get(project)].filter(Boolean).sort((x, y) => PAUSE_RANK[y.scope] - PAUSE_RANK[x.scope])[0];
    return best ? best.scope : null;
  };
  // every browser of the project (or of every project) hears of it at once, and drops or reapplies its changes
  cluster.on('pause', ({ project, state }) => {
    if (state) paused.set(project, state); else paused.delete(project);
    changes.forget(project === '*' ? null : project);
    for (const [p, users] of streams) if (project === '*' || p === project) for (const set of users.values()) for (const st of set) st.send('changes', { scope: 'project', paused: pausedFor(p), force: true });
  });

  // ---------- auth ----------
  const bearer = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : null; };
  // the admin token entry a bearer token is, or null
  const adminTokenOf = (t) => {
    if (!t) return null;
    const hit = adminTokens.find((a) => safeEqual(t, a.token)) || (generatedToken && safeEqual(sha256(t), generatedToken.hash) ? generatedToken : null);
    if (hit) return hit;
    if (generatedToken && legacyPlainToken && safeEqual(t, legacyPlainToken) && (legacyFound || Date.now() - olderSeenAt < 120000)) {
      if (!legacyWarned) { legacyWarned = true; log.warn('[liquid] a 0.4 server made its own admin token, different from this server\'s; it is accepted until the 0.4 servers are gone. Set LIQUID_ADMIN_TOKENS on every server to have one token.'); }
      return generatedToken;
    }
    return null;
  };
  const isAdminToken = (t) => !!adminTokenOf(t);
  // Wrong admin credentials, per client address (an IPv6 address by its /64): 20 guesses within 5 minutes and that
  // address waits 5 minutes (429). Only admin-token-shaped guesses count (a session whose signature no longer verifies,
  // after a secret rotation, is not a guess), and a credential that worked from that address lately is never blocked
  // (behind a balancer without trustProxy every request shares one address: guesses must not lock the admins out).
  // Each guess is counted (liquid_admin_auth_failures_total) and logged, at most once a minute per address.
  const authFailures = new Map(); // address key -> { n, since, blockedUntil, warnedAt }
  const goodCreds = new Map(); // address key -> Map(credential hash -> last success)
  const mAuthFail = metrics.counter('liquid_admin_auth_failures_total', 'Admin requests refused for a wrong admin credential');
  const ipKey = (ip) => {
    const a = String(ip || '').replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
    if (!a.includes(':')) return a;
    const [head, tail = ''] = a.split('::'); const h = head ? head.split(':') : []; const tl = tail ? tail.split(':') : [];
    const full = [...h, ...Array(Math.max(0, 8 - h.length - tl.length)).fill('0'), ...tl];
    return `${full.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(':')}::/64`;
  };
  const credHash = (t) => sha256(`cred:${t}`).slice(0, 24);
  const tokenShaped = (t) => !!t && String(t).split('.').length !== 3; // (sessions are JWTs: three parts)
  const authBlocked = (ip, t = null) => {
    const k = ipKey(ip); const f = authFailures.get(k);
    if (!f || !(f.blockedUntil > Date.now())) return;
    const good = t && goodCreds.get(k); const at = good && good.get(credHash(t));
    if (at && Date.now() - at < 24 * 3600000) return;
    throw new HttpError(429, 'Too many failed sign-ins from this address; try again in 5 minutes', { headers: { 'Retry-After': String(Math.ceil((f.blockedUntil - Date.now()) / 1000)) } });
  };
  const authWorked = (ip, t) => {
    if (!t) return;
    const k = ipKey(ip); let m = goodCreds.get(k);
    if (!m) { m = new Map(); goodCreds.set(k, m); if (goodCreds.size > 5000) goodCreds.delete(goodCreds.keys().next().value); }
    m.set(credHash(t), Date.now()); if (m.size > 20) m.delete(m.keys().next().value);
  };
  const authFailed = (req, ip) => {
    const t = Date.now(); const k = ipKey(ip); let f = authFailures.get(k);
    if (!f || t - f.since > 5 * 60000) { f = { n: 0, since: t, blockedUntil: 0, warnedAt: f ? f.warnedAt : 0 }; authFailures.set(k, f); }
    if (++f.n >= 20) f.blockedUntil = t + 5 * 60000;
    mAuthFail.inc({});
    if (t - f.warnedAt > 60000) { f.warnedAt = t; if (log.event) log.event('warn', 'admin auth failed', { ip, path: String(req.url || '').split('?')[0] }); else log.warn(`[liquid] admin auth failed from ${ip} (${String(req.url || '').split('?')[0]})`); }
    if (authFailures.size > 10000) authFailures.delete(authFailures.keys().next().value);
  };
  setInterval(() => { const t = Date.now(); for (const [k, f] of authFailures) if (f.blockedUntil < t && t - f.since > 5 * 60000) authFailures.delete(k); }, 60000).unref();
  const fromAllowed = (list, ip) => !list || !list.length || fromTrustedProxy({ trustedProxies: list }, ip);
  // Sessions issued before someone was deprovisioned stop working on every server at once (they sign in again and get
  // what their identity says now). The list is small, kept in memory, loaded at start and spread over the bus.
  const revoked = new Map(); // JSON [project, userId] -> ms
  const revokedKey = (project, userId) => JSON.stringify([project, userId]);
  // (kept in liquid_revocations; older servers wrote revoked:<key> into kv, read until the one-time move: legacyKv)
  const legacyDone = await db.kvGet('migrated:kv-v1').catch(() => null);
  const legacyFoundAtStart = (await db.kvGet('legacy:found').catch(() => null)) === '1';
  try {
    if (!legacyDone || legacyFoundAtStart) for (const r of await db.all("SELECT key, value FROM kv WHERE key LIKE 'revoked:%'")) revoked.set(r.key.slice(8), Number(r.value) || 0);
    // (a small table: revocations are dropped once every session they could cover has expired)
    for (const r of await db.all('SELECT project, user_id, at FROM liquid_revocations')) revoked.set(revokedKey(r.project, r.user_id), Number(r.at) || 0);
  } catch (_) {}
  const revoke = async (project, userId) => {
    const key = revokedKey(project, userId); const at = Date.now();
    await db.run('INSERT INTO liquid_revocations (project, user_id, at) VALUES (?, ?, ?) ON CONFLICT (project, user_id) DO UPDATE SET at = excluded.at', project, userId, at);
    revoked.set(key, at);
    await cluster.publish('revoke', { key, at }).catch(() => {});
  };
  cluster.on('revoke', ({ key, at }) => { if (key) revoked.set(key, Number(at) || 0); });
  const authUser = (req) => {
    const t = bearer(req);
    if (!t) throw new HttpError(401, 'Missing session');
    let p;
    try { p = verifySession(t); } catch (e) { throw new HttpError(401, `Invalid session: ${e.message}`); }
    const cut = revoked.size ? revoked.get(revokedKey(p.p, p.u)) : 0;
    // (iat has whole seconds: any session issued up to the second of the revocation is revoked; signing in again works
    // from the next second)
    if (cut && Number(p.iat || 0) * 1000 <= cut) throw new HttpError(401, 'Invalid session: revoked; sign in again');
    req.liquidWho = { project: p.p, user: p.u };
    const rule = p.a ? adminRuleOf(p) : null;
    // owners.from: an owner's session used from elsewhere works as a plain person's (no owner powers)
    const ip = clientIp(req);
    const ownerAway = !!p.o && !ownersFromAllows(p.p, ip);
    return { project: p.p, id: p.u, owner: !!p.o && !ownerAway, ownerAway, tenant: p.t || null, adminRole: rule ? rule.role || 'admin' : null, adminProjects: rule && Array.isArray(rule.projects) && rule.projects.length ? rule.projects.map(String) : null, requestId: req.liquidRequestId || null, ip };
  };
  // owners.from (per project too): the addresses (CIDRs or IPs) owner sessions may use owner powers from
  const ownersFromAllows = (project, ip) => { const pc = cfgFor(project) || cfg; const list = pc.owners && Array.isArray(pc.owners.from) && pc.owners.from.length ? pc.owners.from : null; return fromAllowed(list, ip); };
  // An admin role in a session counts only while admin.rules is configured, sessions are signed with a secret from the
  // environment, and the rule it came from (its hash, ar) is still one of the rules, with that role: a session signed
  // with a database secret, or from a rule that was removed or changed, is a plain session.
  const adminRulesOn = () => !!(cfg.admin && Array.isArray(cfg.admin.rules) && cfg.admin.rules.length && sessionSecretFromEnv);
  const ruleHash = (rule) => (rule ? sha256(JSON.stringify(rule)).slice(0, 16) : null);
  const adminRuleOf = (p) => {
    if (!adminRulesOn() || !ROLES.includes(p.a) || typeof p.ar !== 'string') return null;
    const rule = cfg.admin.rules.find((r0) => r0 && ruleHash(r0) === p.ar);
    return rule && (rule.role || 'admin') === p.a ? rule : null;
  };
  if (cfg.admin && Array.isArray(cfg.admin.rules) && cfg.admin.rules.length && !sessionSecretFromEnv) log.warn('[liquid] admin.rules gives no admin roles until LIQUID_SESSION_SECRETS is set (a session secret kept in the database could be used to sign an admin\'s session)');
  // What each admin role may do. admin: everything. deployer: read every admin view except a person's data export, and
  // move changes between installs, run checks, promote. auditor: read the operational views (overview, changes, runs,
  // audit, people, data log, approvals, status, jobs) and nothing that holds secrets or personal data exports.
  const AUDITOR_READS = /^\/v1\/admin\/(projects|overview|status|changes(\/[^/]+)?|runs(\/[^/]+)?|audit|users|data\/log|approvals|hooks|jobs\/[^/]+)$/;
  const DEPLOYER_WRITES = /^\/v1\/admin\/(project\/(export|import)|check(\/plan|\/results)?|changes\/[^/]+\/promote)$/;
  const roleAllows = (role, method, p) => {
    const read = method === 'GET' || method === 'HEAD';
    if (role === 'admin') return true;
    if (role === 'deployer') return (read && !/^\/v1\/admin\/users\/[^/]+\/export$/.test(p)) || DEPLOYER_WRITES.test(p);
    if (role === 'auditor') return read && AUDITOR_READS.test(p);
    return false;
  };
  // (as the router matches it: without the base path, and without a trailing slash, which the routes accept too)
  const adminPath = (url) => { let p = url.pathname; if (base && p.startsWith(`${base}/`)) p = p.slice(base.length); return p.length > 1 ? p.replace(/\/+$/, '') : p; };
  // Admin access: an admin token (by its role and projects; ?project= picks one, * where a route allows all), a session
  // whose person matches admin.rules (the same, for the projects of the rule), or an owner's own session (only the
  // project, and in a multi-tenant app the tenant, it was issued for). admin.from limits admin tokens and admin roles to
  // those addresses.
  const authAdmin = (req, url, opts = {}) => {
    const a = authAdminInner(req, url, opts);
    if (a.project !== '*' && !cfgFor(a.project)) throw new HttpError(404, `Unknown project "${a.project}": it is not in the configuration, and allowAnyProject is off`);
    return a;
  };
  const authAdminInner = (req, url, { allowAll = false } = {}) => {
    const ip = clientIp(req);
    const t = bearer(req);
    authBlocked(ip, t);
    const asked = url.searchParams.get('project');
    const adminFrom = cfg.admin && Array.isArray(cfg.admin.from) && cfg.admin.from.length ? cfg.admin.from : null;
    const tok = adminTokenOf(t);
    const scope = (role, projects, who, home = cfg.project) => {
      if (!roleAllows(role, req.method, adminPath(url))) throw new HttpError(403, `The ${role} role can't do this`);
      const all = asked === '*';
      // (every project at once, where a route allows it: any role that reaches every project; an auditor follows the log)
      if (all && (!allowAll || projects)) throw new HttpError(403, 'Every project at once needs a token or role for every project', { code: 'forbidden' });
      const project = all ? '*' : asked || (projects && !projects.includes(home) ? projects[0] : home);
      if (!all && projects && !projects.includes(project)) throw new HttpError(403, `This ${who} doesn't reach project "${project}"`);
      return project;
    };
    if (tok) {
      if (!fromAllowed(adminFrom, ip) || !fromAllowed(tok.from, ip)) throw new HttpError(403, 'Admin access is not allowed from this address');
      req.liquidWho = { project: asked || cfg.project, user: `admin:${tok.name}` };
      const project = scope(tok.role, tok.projects, 'token'); authWorked(ip, t);
      return { project, admin: true, name: tok.name, role: tok.role, projects: tok.projects, tenant: url.searchParams.get('tenant') || null, requestId: req.liquidRequestId || null, ip };
    }
    let u;
    // (only a credential that is wrong counts: a missing one, or a session that expired or was revoked, is not a guess)
    // (only a guess at an admin token counts: not a missing credential, nor a session that expired, was revoked, or was
    // signed with a secret since rotated)
    try { u = authUser(req); } catch (e) { if (e && e.status === 401 && tokenShaped(t)) authFailed(req, ip); throw e; }
    authWorked(ip, t);
    if (u.adminRole && fromAllowed(adminFrom, ip)) {
      // an owner who also has an admin role: the role, unless it can't do what their ownership of this project can
      const ownHere = u.owner && (!asked || asked === u.project);
      if (!ownHere || roleAllows(u.adminRole, req.method, adminPath(url))) {
        try { const project = scope(u.adminRole, u.adminProjects, 'admin role', u.project); return { project, admin: false, adminRole: u.adminRole, role: u.adminRole, projects: u.adminProjects, userId: u.id, owner: ownHere && project === u.project, tenant: url.searchParams.get('tenant') || null, requestId: u.requestId, ip }; } catch (e) { if (!ownHere) throw e; }
      }
    }
    if (!u.owner) throw new HttpError(403, u.ownerAway ? 'Owner access is not allowed from this address (owners.from)' : 'Owner access required', u.ownerAway ? { code: 'forbidden' } : undefined);
    if (asked && asked !== u.project) throw new HttpError(403, 'This session is for another project');
    return { project: u.project, admin: false, userId: u.id, tenant: u.tenant, owner: true, requestId: u.requestId, ip };
  };
  // Routes only the admin role may use (an admin token or a session with the admin role; not an owner's session).
  const needAdminRole = (a) => { if (!(a.admin || a.adminRole) || a.role !== 'admin') throw new HttpError(403, 'This needs an admin token or the admin role'); };
  // " AND <col> = ?" when the caller is limited to one tenant.
  const tq = (a, col) => (a.tenant ? [` AND ${col} = ?`, [a.tenant]] : ['', []]);
  const visibleChange = async (u, id, { write = false } = {}) => {
    const c = await changes.get(id);
    if (!c || c.project !== u.project) throw new HttpError(404, 'No such change');
    if (c.scope === 'global') {
      if (c.tenant && c.tenant !== u.tenant) throw new HttpError(404, 'No such change');
      if (write && !u.owner) throw new HttpError(403, 'Only the app owner can edit this change');
      return c;
    }
    if (c.user_id !== u.id && !(u.owner && (!u.tenant || c.tenant === u.tenant))) throw new HttpError(404, 'No such change');
    return c;
  };
  // The client's address: with trustProxy (a hop count; true = 1 proxy in front), the entry the nearest trusted proxy
  // appended to X-Forwarded-For, counted from the right. Entries further left are written by the client and can't be
  // trusted (they would let anyone dodge per-address limits).
  const proxyHops = cfg.trustProxy === true ? 1 : Math.max(0, Math.floor(Number(cfg.trustProxy) || 0));
  // X-Forwarded-For is believed only when the connection comes from where a proxy can be (trustProxyFrom: private and
  // link-local addresses by default, CIDRs such as a CDN's ranges, or "any"): a client reaching Liquid directly over
  // the internet writes that header itself.
  const proxyFrom = cfg.trustProxyFrom != null ? (Array.isArray(cfg.trustProxyFrom) ? cfg.trustProxyFrom : String(cfg.trustProxyFrom).split(',')) : ['private', '169.254.0.0/16', '100.64.0.0/10', 'fe80::/10'];
  const proxyAnywhere = proxyFrom.some((p) => String(p).trim().toLowerCase() === 'any');
  const clientIp = (req) => {
    const sock = req.socket.remoteAddress || '';
    if (!proxyHops || !(proxyAnywhere || fromTrustedProxy({ trustedProxies: proxyFrom }, sock))) return sock;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    return (xff.length ? xff[Math.max(0, xff.length - proxyHops)] : '') || sock;
  };
  // The address browsers use for Liquid: publicUrl, or the forwarded host and protocol, plus the base path.
  const publicBase = (req) => {
    if (cfg.publicUrl) return cfg.publicUrl;
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
    const host = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() || req.headers.host || 'localhost';
    return `${proto}://${host}${base}`;
  };

  const r = createRouter();

  // ---------- public ----------
  // Liveness: cheap, no database, nothing about the configuration.
  r.get('/health', () => ({ ok: true, version: VERSION }));
  // Readiness: 503 while this server starts (until the database first answered) and while it shuts down. A database
  // that fails later does not take the server out of the load balancer (pages keep getting liquid.js and run the
  // changes their browsers keep): 200 { ready: true, degraded: [...] }. LIQUID_READY_STRICT=1 (ready.strict) answers
  // 503 then instead. With SQLite a tiny write is tried at most every 30 s too (a full disk still answers reads).
  const readyStrict = () => !!(cfg.ready && cfg.ready.strict) || /^(1|true|yes|on)$/i.test(process.env.LIQUID_READY_STRICT || '');
  // (createLiquidServer only returns once the database has answered: a server built around a database that connects
  // later would set this on its first successful ping)
  let dbAnsweredOnce = true;
  const dbProblem = (e) => {
    const code = typeof db.connectionError === 'function' ? db.connectionError(e) : null;
    return code && DB_ERRORS[code] ? DB_ERRORS[code].degraded : e && e.readOnly ? 'database is read-only' : 'database unavailable';
  };
  async function databaseState() {
    try {
      await Promise.race([db.ping(), new Promise((_, rej) => { const tm = setTimeout(() => rej(new Error('timeout')), 3000); tm.unref?.(); })]);
      dbAnsweredOnce = true;
    } catch (e) { return dbProblem(e); }
    // (db.writable: a tiny write at most every 30 s with SQLite, the answer cached in between)
    if (db.dialect === 'sqlite' && typeof db.writable === 'function') {
      try { const w = await db.writable(); if (w && w.ok === false) return (DB_ERRORS[w.code] || DB_ERRORS['database-unavailable']).degraded; } catch (e) { return dbProblem(e); }
    }
    return null;
  }
  r.get('/ready', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!accepting) { send(res, 503, { ok: false, ready: false, reason: 'shutting down' }); return undefined; }
    const problem = await databaseState();
    if (!dbAnsweredOnce) { send(res, 503, { ok: false, ready: false, reason: 'starting', ...(problem ? { degraded: [problem] } : {}) }); return undefined; }
    if (problem && readyStrict()) { send(res, 503, { ok: false, ready: false, reason: problem }); return undefined; }
    return { ok: true, ready: true, ...(problem ? { degraded: [problem] } : {}) };
  });

  r.post('/v1/session', async (req) => {
    // A coarse ceiling per address (a whole office behind one NAT address shares it), then one per person once they
    // are known (verified, for signed tokens).
    limit(`session:${clientIp(req)}`, cfg.limits.sessionsPerMinutePerIp, 'Too many sign-ins from this address; try again in a minute');
    const body = await readJson(req);
    const project = String(body.project || cfg.project).slice(0, 100);
    const pc = cfgFor(project);
    if (!pc) throw new HttpError(404, `Unknown project "${project}"`);
    // A project with its own origins accepts sessions only from them (the server-wide CORS list is the union of every
    // project's, so without this an origin allowed for one project could open sessions in another).
    // Projects without origins of their own accept the base "origins" only (never another project's).
    const own = cfg.projects && cfg.projects[project] && cfg.projects[project].origins;
    const allowedHere = Array.isArray(own) && own.length ? own : (cfg.origins || []);
    if (req.headers.origin && !sameOrigin(req) && !allowedHere.some((o) => originMatches(req.headers.origin, String(o)))) throw new HttpError(403, `Origin ${req.headers.origin} is not allowed for project "${project}"`);
    const idc = pc.identity || {};
    // Behind a sign-in proxy (Cloudflare Access, Google IAP, oauth2-proxy) the proxy's own token arrives in a header
    // the page can't read; identity.header names it, and it is verified like any other token.
    if (!body.token && idc.header) { const h = req.headers[String(idc.header).toLowerCase()]; if (typeof h === 'string' && h) body.token = h; }
    let user; let rawClaims = null;
    // A sign-in proxy that passes plain identity headers (oauth2-proxy, Authelia, an API gateway): only honoured when
    // the request came straight from one of identity.trustedProxies and a proxy is configured in front (trustProxy).
    let viaProxy = null;
    if (!body.token) { try { viaProxy = personFromTrustedHeaders(req.headers, idc, { remoteAddress: req.socket.remoteAddress, proxyHops }); } catch (e) { throw new HttpError(401, `Sign-in refused: ${e.message}`); } }
    if (viaProxy) user = { ...viaProxy, anonymous: false };
    else if (body.token) {
      if (!canVerifyTokens(idc)) throw new HttpError(400, 'This Liquid server cannot verify user tokens: set LIQUID_SECRET (shared secret), LIQUID_JWKS_URL (your sign-in provider), identity.publicKey, identity.keyUrl or identity.introspectionUrl.');
      let claims;
      try { claims = await identity.verify(String(body.token), idc, process.env, { client: clientIp(req) }); } catch (e) { throw new HttpError(401, `User token rejected: ${e.message}`); }
      rawClaims = claims;
      try { user = { ...personFromClaims(claims, idc), anonymous: false }; } catch (e) { throw new HttpError(401, `User token rejected: ${e.message}`); }
    } else if (idc.mode === 'signed') {
      // Signed-out visitors of a public site can still get a personal (device-bound) session when the owner allows it.
      const u = body.user || {};
      if (!idc.anonymous || !u.anonymous || typeof u.id !== 'string') throw new HttpError(401, 'This app requires a signed user token (identity.mode is "signed")');
      user = { id: `anon:${u.id.replace(/^anon:/, '').slice(0, 100)}`, name: 'Guest', email: null, owner: false, anonymous: true, tenant: null, claims: null };
    } else {
      const u = body.user || {};
      if (!u.id || typeof u.id !== 'string') throw new HttpError(400, 'user.id is required');
      user = { id: u.id.slice(0, 128), name: String(u.name || u.id).slice(0, 100), email: typeof u.email === 'string' ? u.email.slice(0, 200) : null, anonymous: !!u.anonymous, tenant: typeof u.tenant === 'string' && u.tenant ? u.tenant.slice(0, 128) : null, claims: null };
      user.owner = isOwner(user, null, idc, false);
    }
    limit(`session-user:${project}:${user.id}`, cfg.limits.sessionsPerMinutePerUser, 'Too many sign-ins for this person; try again in a minute');
    const tz = typeof body.timezone === 'string' && body.timezone.length < 64 ? body.timezone : null;
    const t = now();
    await db.run(`INSERT INTO users (project, id, name, email, owner, anonymous, timezone, claims, tenant, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project, id) DO UPDATE SET name = excluded.name, email = COALESCE(excluded.email, users.email), owner = excluded.owner, timezone = COALESCE(excluded.timezone, users.timezone), claims = excluded.claims, tenant = excluded.tenant, last_seen = excluded.last_seen`,
    project, user.id, user.name, user.email, user.owner ? 1 : 0, user.anonymous ? 1 : 0, tz, user.claims || null, user.tenant || null, t, t);
    const hours = Math.min(Math.max(Number(idc.sessionHours) || 12, 0.25), 24 * 7);
    // admin.rules: a person whose verified sign-in (a token or a trusted proxy's headers; never open identity) matches a
    // rule gets that admin role, for the rule's projects (default all): single sign-on into the dashboard, across projects
    // Only the server's own identity counts (a project with an identity of its own could otherwise mint admins for every
    // project): the token is verified again with the base identity when the project has its own. Only with a session
    // secret from the environment (see adminRuleOf). A rule may also name the token's issuer.
    let adminRole = null; let adminProjects = null; let adminRule = null;
    const adminFrom = cfg.admin && Array.isArray(cfg.admin.from) && cfg.admin.from.length ? cfg.admin.from : null;
    if ((viaProxy || rawClaims) && adminRulesOn() && fromAllowed(adminFrom, clientIp(req))) {
      const baseIdc = cfg.identity || {};
      const ownIdentity = !!(cfg.projects && cfg.projects[project] && cfg.projects[project].identity);
      let baseClaims = null; let basePerson = null;
      if (!ownIdentity) { baseClaims = rawClaims; basePerson = user; }
      else if (rawClaims) { try { baseClaims = await identity.verify(String(body.token), baseIdc, process.env, { client: clientIp(req) }); basePerson = { ...personFromClaims(baseClaims, baseIdc) }; } catch (_) { baseClaims = null; } }
      else { try { basePerson = personFromTrustedHeaders(req.headers, baseIdc, { remoteAddress: req.socket.remoteAddress, proxyHops }); } catch (_) { basePerson = null; } }
      if (baseClaims || basePerson) {
        const cl = { ...(baseClaims || {}), ...claimsOf(basePerson || {}) };
        const rule = cfg.admin.rules.find((r0) => r0 && ROLES.includes(r0.role || 'admin') && ruleMatches(r0, cl) && (!r0.issuer || [].concat(r0.issuer).map(String).includes(String(cl.iss || ''))));
        if (rule) { adminRule = rule; adminRole = rule.role || 'admin'; adminProjects = Array.isArray(rule.projects) && rule.projects.length ? rule.projects.map(String) : null; }
      }
    }
    // an admin role's session lasts an hour (the dashboard renews it through sign-in, which checks the rules again)
    const life = Math.round((adminRole ? Math.min(hours, 1) : hours) * 3600);
    const session = signJwt({ p: project, u: user.id, o: user.owner ? 1 : 0, ...(user.tenant ? { t: user.tenant } : {}), ...(adminRole ? { a: adminRole, ar: ruleHash(adminRule), ...(adminProjects ? { ap: adminProjects } : {}) } : {}) }, sessionSecretFor({ admin: !!adminRole || !!user.owner }), { expiresIn: life });
    // policy.ask: may this person ask (here: body.url, the page, when the browser sends it)? With ask.routes the
    // patterns come along (askRoutes), so the widget can tell on every page of a single-page app.
    const ownerHere = !!user.owner && ownersFromAllows(project, clientIp(req));
    const pol = pc.policy || {}; const claims = claimsOf(user);
    const ask = askAllowedForPerson(pol, { owner: ownerHere, claims }) && (typeof body.url !== 'string' || askAllowed(pol, { owner: ownerHere, claims, url: body.url }));
    const askRoutes = !ownerHere && pol.ask && Array.isArray(pol.ask.routes) && pol.ask.routes.length ? pol.ask.routes : null;
    return {
      // (an owner signing in from outside owners.from: the session still says owner, but this page gets no owner tools)
      session, expiresIn: life, user: { id: user.id, name: user.name, email: user.email }, owner: ownerHere, admin: adminRole, tenant: user.tenant || null,
      ...(user.owner && !ownerHere ? { ownerAway: true } : {}),
      paused: pausedFor(project),
      features: { serverFunctions: pc.functions.enabled !== false, promote: ownerHere && !!(pc.source && pc.source.root) && pc.promote.enabled !== false, repair: pc.repair.auto !== false, dashboard: ownerHere, ask, ...(askRoutes ? { askRoutes } : {}), approvals: ownerHere ? approvalsNeeded(pc) : 0 },
      brand: brandOf(pc),
      // how much page snapshot the model can take (from the AI's context window): the browser builds it to fit
      snapshotChars: (() => { const b = contextBudget(pc.ai, 20000); return b.tooSmall ? 3000 : b.snapshot; })(),
    };
  });

  // A version's code as a module (pages whose CSP allows no other way). The live version of a change is served at its
  // plain address; any other (a preview, an older or waiting version) only at the signed address the server sent with
  // the change (codeUrl: ?k=, an hour), and never cached by shared caches.
  r.get('/v1/code/:id/:version.mjs', async (req, res, { params, url }) => {
    const version = Number(params.version);
    const [c, v] = await Promise.all([changes.get(params.id), changes.versionOf(params.id, version)]);
    // (a 404 is never cached: the version may be kept, or the address signed, a moment later)
    const missing = () => new HttpError(404, 'not found', { headers: { 'Cache-Control': 'no-store' } });
    if (!c || !v) throw missing();
    const live = changes.isLive(c, version);
    if (signedCode && !live && !changes.codeKeyOk(params.id, version, url.searchParams.get('k'))) throw missing();
    // (the timers have the page's as defaults: a 0.4 client calls default(ctx) only)
    send(res, 200, `export default async function liquidChange(${CHANGE_PARAMS.map((p, i) => (i ? `${p} = globalThis.${p}` : p)).join(', ')}) {\n${v.js}\n}\n//# sourceURL=liquid-change-${params.id}-v${v.version}.js`, { 'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': live || !signedCode ? 'public, max-age=31536000, immutable' : 'private, max-age=3600' });
  });

  // ---------- changes ----------
  // The page-load list carries an ETag made from what the list is made of (ids and stamps: changes.listView), so a
  // revalidation (If-None-Match) answers 304 without building the body. The list most people get (the changes for
  // everyone, nothing of their own) is serialised and gzipped once per copy of the changes for everyone, off the event
  // loop; other lists' gzip is kept by ETag. "stamp" in the answer can be sent back as ?since=<stamp> (after a push):
  // the answer then has only the entries updated since (with 5 s to spare for servers' clocks), "ids" (every entry of
  // the list, in order: keep yours that are in it, take these, drop the rest; an id you don't have and didn't get means
  // refetch without since) and "delta": true. A since whose hidden digest no longer matches gets the whole list.
  const gzipped = new Map();
  const gzipAsync = (buf) => new Promise((resolve, reject) => zlib.gzip(buf, { level: 6 }, (e, out) => (e ? reject(e) : resolve(out))));
  const LIST_FORMAT = 2;
  r.get('/v1/changes', async (req, res, { url }) => {
    const u = authUser(req);
    // the person's stored claims are read only when an audience of a change for everyone has claim rules
    // after/change: the stamp and id of a push this refetch follows (a cached list older than that is read again)
    const after = Number(url.searchParams.get('after')) || null; const changed = url.searchParams.get('change') || null;
    // paused by an admin: no changes for everyone ("everyone"), or none at all ("all")
    const ps = pausedFor(u.project);
    const wantsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    res.setHeader('Cache-Control', 'private, no-cache'); addVary(res, 'Accept-Encoding');
    if (ps === 'all') { send(res, 200, '{"changes":[],"paused":"all","stamp":"0.0"}', { 'Content-Type': 'application/json; charset=utf-8' }); return undefined; }
    const view = await changes.listView(u.project, u.id, u.tenant, { owner: u.owner, claims: async () => claimsOf(await userRow(u.project, u.id)), fresh: after ? { after, change: changed } : null, skipGlobals: ps === 'everyone' });
    const tail = `"paused":${ps ? '"everyone"' : 'null'},"stamp":"${view.stamp}"`;
    // ?since=<stamp>: what changed since
    const sinceRaw = url.searchParams.get('since');
    const sm = sinceRaw ? /^(\d{1,15})\.([\w-]{1,12})$/.exec(sinceRaw) : null;
    if (sm && sm[2] === view.hiddenSig) {
      const parts = await view.json({ since: Number(sm[1]) - 5000, also: changed, after });
      send(res, 200, `{"changes":[${parts.join(',')}],"ids":${JSON.stringify(view.ids)},"delta":true,${tail}}`, { 'Content-Type': 'application/json; charset=utf-8' });
      return undefined;
    }
    const etag = `W/"${crypto.createHash('sha1').update(`${LIST_FORMAT}|${ps || ''}|${view.key}`).digest('base64url').slice(0, 27)}"`;
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) { res.statusCode = 304; res.end(); return undefined; }
    // The gzip of a list is made once (off the event loop): kept with the shared copy of the changes for everyone (per
    // paused state), or by ETag for other lists (200 of them). The body itself is joined from the serialised entries
    // when it is needed (they are cached), so only the gzip is kept.
    const bodyOf = async () => `{"changes":[${(await view.json()).join(',')}],${tail}}`;
    if (wantsGzip) {
      let packed;
      if (view.shared) {
        let entry = view.shared.get(ps || '');
        if (!entry || entry.etag !== etag) { entry = { etag, packed: bodyOf().then((b) => (b.length > 2048 ? gzipAsync(b) : b)) }; view.shared.set(ps || '', entry); entry.packed.catch(() => view.shared.delete(ps || '')); }
        packed = entry.packed;
      } else {
        packed = gzipped.get(etag);
        if (!packed) { packed = bodyOf().then((b) => (b.length > 2048 ? gzipAsync(b) : b)); gzipped.set(etag, packed); if (gzipped.size > 200) gzipped.delete(gzipped.keys().next().value); packed.catch(() => gzipped.delete(etag)); }
      }
      const out = await packed;
      if (Buffer.isBuffer(out)) { addVary(res, 'Accept-Encoding'); send(res, 200, out, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' }); return undefined; }
      send(res, 200, out, { 'Content-Type': 'application/json; charset=utf-8' });
      return undefined;
    }
    send(res, 200, await bodyOf(), { 'Content-Type': 'application/json; charset=utf-8' });
    return undefined;
  });

  // PATCH bodies are checked: an unknown key or a wrong type is a 400 (an ignored "enable": false used to answer ok, and
  // "enabled": "false" turned a change on). Answers the fields that change (only those).
  const patchBody = (body, allowed) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'The body must be a JSON object', { code: 'bad-request' });
    const bad = Object.keys(body).filter((k) => !(k in allowed));
    if (bad.length) throw new HttpError(400, `Unknown field${bad.length > 1 ? 's' : ''} ${bad.map((k) => `"${k}"`).join(', ')} (known: ${Object.keys(allowed).join(', ')})`, { code: 'bad-request' });
    for (const [k, v] of Object.entries(body)) { const why = allowed[k](v); if (why) throw new HttpError(400, `${k} ${why}`, { code: 'bad-request' }); }
  };
  const isBool = (v) => (typeof v === 'boolean' ? null : 'must be true or false');
  const isTitle = (v) => (typeof v === 'string' && v.trim() ? null : 'must be a non-empty string');
  // what a hook or an audit entry says about the fields: booleans as booleans
  const fieldsOut = (f) => ({ ...f, ...('enabled' in f ? { enabled: !!f.enabled } : {}) });
  r.patch('/v1/changes/:id', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    limit(`w:${u.project}:${u.id}`, cfg.limits.writesPerMinutePerUser);
    patchBody(body, { hidden: isBool, enabled: isBool, title: isTitle });
    const c = await visibleChange(u, params.id, { write: !('hidden' in body) || Object.keys(body).length > 1 });
    let hiddenChanged = false;
    if ('hidden' in body) {
      const was = !!(await db.get('SELECT 1 AS x FROM hidden WHERE project = ? AND user_id = ? AND change_id = ?', u.project, u.id, c.id));
      if (was !== body.hidden) { await changes.setHidden(u.project, u.id, c.id, body.hidden); hiddenChanged = true; }
    }
    const fields = {};
    if ('enabled' in body && (c.scope === 'user' || u.owner) && (body.enabled ? 1 : 0) !== Number(c.enabled)) fields.enabled = body.enabled ? 1 : 0;
    if ('title' in body && body.title.trim().slice(0, 80) !== c.title) fields.title = body.title.trim().slice(0, 80);
    // switching a change for everyone back on is publishing it (switching it off never needs more)
    if (c.scope === 'global' && fields.enabled === 1) publishGate(req, ownerActor(u), c);
    if (!Object.keys(fields).length && !hiddenChanged) return { ok: true, unchanged: true };
    await changes.update(c.id, fields);
    await functions.schedule(c.id);
    // an owner editing a change for everyone from the widget: recorded like the dashboard's edits
    if (c.scope === 'global' && Object.keys(fields).length) { await audit(ownerActor(u), 'change.update', c.id, fieldsOut(fields)); hook(u.project, 'change.updated', ownerActor(u), c, fieldsOut(fields)); }
    // hiding a change for everyone concerns this person's tabs only, and leaves its stamp as it was: forced
    if (Object.keys(fields).length) pushChange(c); else if (hiddenChanged) pushChange(c, { force: true, only: u.id });
    return { ok: true };
  });

  r.delete('/v1/changes/:id', async (req, res, { params }) => {
    const u = authUser(req); const c = await visibleChange(u, params.id, { write: true });
    await functions.unschedule(c.id); await changes.remove(c.id);
    if (c.scope === 'global') await audit(ownerActor(u), 'change.delete', c.id, { title: c.title });
    hook(u.project, 'change.deleted', ownerActor(u), c);
    pushChange(c);
    return { ok: true };
  });

  r.get('/v1/changes/:id/versions', async (req, res, { params }) => { const u = authUser(req); await visibleChange(u, params.id); return { versions: await changes.versions(params.id) }; });

  r.post('/v1/changes/:id/restore', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = await visibleChange(u, params.id, { write: true });
    const version = Number(body.version);
    if (!(await changes.versionOf(c.id, version))) throw new HttpError(404, 'No such version');
    // a version of a change for everyone goes live for everyone: through publish (approvals, audit, hooks)
    if (c.scope === 'global') { publishGate(req, ownerActor(u), c); const r2 = await publish(c, version, ownerActor(u), { kind: 'version' }); return r2.pending ? withWarnings({ ok: true, pending: true, approvalsNeeded: r2.approvalsNeeded, approvalId: r2.approvalId || null }, 'approvals') : { ok: true }; }
    await changes.activate(c.id, version);
    await functions.schedule(c.id);
    pushChange(c);
    return { ok: true };
  });

  // (what Keep reads and writes is kept small: the change and version rows once, the activation reads the row back in
  // the same statement, schedules only when the change has any)
  const touchesSchedules = (c, v) => Number(c.has_schedule) === 1 || (Array.isArray(v && v.server) && v.server.some((f) => f && f.schedule)) || functions.listSchedules(c.project).some((x) => x.changeId === c.id);
  r.post('/v1/changes/:id/keep', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = await visibleChange(u, params.id, { write: true });
    if (c.scope === 'global') publishGate(req, ownerActor(u), c);
    const version = Number(body.version);
    const v = await changes.versionOf(c.id, version);
    if (!v) throw new HttpError(404, 'No such version');
    // Kept from a run (runId): that run is this person's, and its proposal is this change at this version (a page that
    // rewrote the proposal object must not keep, or roll back, another change, or another version, in its name)
    const live = body.runId ? runs.get(body.runId) : null;
    let rec = null;
    if (body.runId) {
      const mismatch = () => new HttpError(409, 'This is not the change and version that request proposed', { code: 'proposal-mismatch' });
      if (live) {
        if (live.project !== u.project || (live.userId !== u.id && !(live.repair && live.repair.reporterId === u.id))) throw new HttpError(404, 'No such run');
        if (!live.proposal || live.proposal.id !== c.id || Number(live.proposal.version) !== version) throw mismatch();
      } else {
        rec = await runs.record(String(body.runId));
        if (!rec || rec.project !== u.project || rec.user_id !== u.id) throw new HttpError(404, 'No such run');
        if (rec.change_id && rec.change_id !== c.id) throw mismatch();
        const proposed = pj(rec.events, []).filter((e) => e && e.data && e.data.change && e.data.change.version).pop();
        if (proposed && (proposed.data.change.id !== c.id || Number(proposed.data.change.version.version) !== version)) throw mismatch();
      }
    }
    const title = live && live.proposal && live.proposal.id === c.id ? live.proposal.change.title : undefined;
    // the request it came from becomes its intent, when it has none yet
    const prompt = c.intent ? null : live ? live.prompt : rec ? rec.prompt : null;
    // the layout this version was built and tested at (the run's page, or what the browser says)
    await noteBuiltLayout(c.id, version, layoutOf(body) || layoutOf(live && live.context), u.id);
    // Keeping a new version of a change for everyone (an owner refined it in the widget) puts it live for everyone:
    // through publish, so it may wait for approvals, and it is audited.
    if (c.scope === 'global') {
      if (prompt) await changes.update(c.id, { intent: prompt });
      const r2 = await publish(c, version, ownerActor(u), { kind: 'version', activate: title ? { title } : {} });
      if (body.runId) await runs.markKept(body.runId);
      hook(u.project, 'change.kept', ownerActor(u), { ...c, current_version: version }, { pending: !!r2.pending });
      const now2 = await changes.get(c.id);
      return withWarnings({ ok: true, ...(r2.pending ? { pending: true, approvalsNeeded: r2.approvalsNeeded, approvalId: r2.approvalId || null } : {}), change: await changes.serialize(now2) }, r2.pending && 'approvals');
    }
    const cur = await changes.activate(c.id, version, { title, v, row: c, intent: prompt });
    if (touchesSchedules(c, v)) await functions.schedule(c.id);
    if (body.runId) await runs.markKept(body.runId);
    hook(u.project, 'change.kept', ownerActor(u), cur);
    pushChange(c, { row: cur });
    return { ok: true, change: changes.shape(cur, v) };
  });

  r.post('/v1/changes/:id/discard', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    const c = await changes.get(params.id);
    if (c) { await visibleChange(u, params.id, { write: true }); await changes.discard(c.id, Number(body.version) || null); }
    // (an Undo sent again after the person kept it meanwhile: the run stays kept; discard() never removes a kept version)
    if (body.runId) {
      const live = runs.get(body.runId); const rec = live ? null : await runs.record(String(body.runId));
      // (only this person's own run)
      const mine = live ? live.project === u.project && live.userId === u.id : !!rec && rec.project === u.project && rec.user_id === u.id;
      if (mine && (live ? live.status : rec.status) !== 'kept') await runs.markDiscarded(body.runId);
    }
    return { ok: true };
  });

  r.post('/v1/changes/:id/suggest', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req);
    limit(`w:${u.project}:${u.id}`, cfg.limits.writesPerMinutePerUser);
    const c = await visibleChange(u, params.id);
    await changes.update(c.id, { suggested: 1 });
    const requestId = uid('req_'); const note = body.note ? String(body.note).slice(0, 500) : '';
    await db.run('INSERT INTO requests (id, project, user_id, text, url, run_id, status, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)', requestId, u.project, u.id, `Suggested for everyone: “${c.title}”${note ? ` (${note})` : ''}`, c.last_url, 'suggested', now());
    alert(u.project, 'suggestion', { text: `${u.id} suggests “${c.title}” for everyone`, changeId: c.id, url: `${publicBase(req)}/dashboard#/changes/${c.id}` }).catch(() => {});
    hook(u.project, 'change.suggested', u, c, { changeId: c.id, userId: u.id, requestId, text: note || null });
    return { ok: true };
  });

  // Health reports are small; a page snapshot rides along only when a change broke, and is capped (parsing a huge one
  // on every report would let one person slow the server for everyone).
  const HEALTH_BODY = 1_500_000; const SNAPSHOT_MAX = 300_000;
  const trimSnapshot = (rep) => { if (rep && typeof rep.snapshot === 'string' && rep.snapshot.length > SNAPSHOT_MAX) rep.snapshot = rep.snapshot.slice(0, SNAPSHOT_MAX); return rep; };
  // (a big body is a report carrying a page snapshot: refused before it is read while memory is nearly full)
  const healthOverload = (req) => { if (overloaded() && Number(req.headers['content-length'] || 0) > 32 * 1024) refuseOverloaded('health'); };
  const snapshotOverload = (reports) => { if (reports.some((x) => x && typeof x.snapshot === 'string' && x.snapshot) && overloaded()) refuseOverloaded('health'); };
  r.post('/v1/changes/:id/health', async (req, res, { params }) => {
    const u = authUser(req); healthOverload(req);
    const body = trimSnapshot(await readJson(req, HEALTH_BODY));
    snapshotOverload([body]);
    limit(`h:${u.project}:${u.id}`, cfg.limits.healthReportsPerMinutePerUser);
    return health(u, params.id, body, req);
  });
  // All the health reports of one page view in one request (up to 50).
  r.post('/v1/health', async (req) => {
    const u = authUser(req); healthOverload(req);
    const body = await readJson(req, HEALTH_BODY);
    const reports = Array.isArray(body.reports) ? body.reports.slice(0, 50).map(trimSnapshot) : [];
    snapshotOverload(reports);
    limit(`h:${u.project}:${u.id}`, cfg.limits.healthReportsPerMinutePerUser, undefined, reports.length);
    const results = [];
    // the "ok"s not answered from memory: their rows in one go
    const pre = await healthPrefetch([...new Set(reports.filter((x) => x && typeof x.id === 'string' && reportStatus(x) === 'ok' && !freshInMemory(u, x.id, x)).map((x) => x.id))]);
    for (const rep of reports) {
      if (!rep || typeof rep.id !== 'string') { results.push({ ok: false }); continue; }
      try { results.push(await health(u, rep.id, rep, req, pre)); } catch (e) { results.push({ ok: false, error: e.message }); }
    }
    return { ok: true, results };
  });
  // Layouts a version has been seen working at: kv layouts-ok:<change>:<version> = { layout: first person seen }, and
  // layout:<change>:<version> = the layout it was built (kept) at. Remembered per server so a busy page doesn't read it
  // on every view.
  const okLayoutsSeen = new Set();
  async function noteLayoutOk(changeId, version, layout, userId) {
    const k = `${changeId}:${version}:${layout}`;
    if (okLayoutsSeen.has(k)) return false;
    okLayoutsSeen.add(k); if (okLayoutsSeen.size > 20000) okLayoutsSeen.delete(okLayoutsSeen.keys().next().value);
    const key = `layouts-ok:${changeId}:${version}`;
    // the first layout of a version: one insert (a version already seen at other layouts: read, add, write)
    if ((await db.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', key, j({ [layout]: String(userId) }))).changes) return true;
    const cur = pj(await db.kvGet(key), {}) || {};
    if (cur[layout]) return false;
    await db.kvSet(key, j({ ...cur, [layout]: String(userId) }));
    return true;
  }
  async function noteBuiltLayout(changeId, version, layout, userId) {
    if (!layout) return;
    const seen = `${changeId}:${version}:${layout}`;
    // usually both keys are new (a version just kept): one statement for the two
    if (!okLayoutsSeen.has(seen)) {
      const r0 = await db.run('INSERT INTO kv (key, value) VALUES (?, ?), (?, ?) ON CONFLICT (key) DO NOTHING', `layout:${changeId}:${version}`, layout, `layouts-ok:${changeId}:${version}`, j({ [layout]: String(userId) })).catch(() => ({ changes: 0 }));
      if (r0.changes === 2) { okLayoutsSeen.add(seen); if (okLayoutsSeen.size > 20000) okLayoutsSeen.delete(okLayoutsSeen.keys().next().value); return; }
    }
    await db.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', `layout:${changeId}:${version}`, layout).catch(() => {});
    await noteLayoutOk(changeId, version, layout, userId).catch(() => {});
  }
  // A change broken at a layout it has never worked at, that works (or was built) at another one: the page is laid out
  // differently there (a phone's), not changed. Repairing it for this layout would break the other one, and back again.
  // For a change for everyone the "works elsewhere" evidence must come from someone other than the reporter (or be the
  // layout an owner kept it at), so one person can't switch repairs off.
  // The browser marks each missing anchor established (seen at this layout in this browser before) or not: one that was
  // there at this layout and is gone is a breakage whatever the other layouts say.
  async function layoutVariant(c, version, layout, u, missing = []) {
    if (Array.isArray(missing) && missing.some((a) => a && a.established === true)) return false;
    const ok = pj(await db.kvGet(`layouts-ok:${c.id}:${version}`), {}) || {};
    if (ok[layout]) return false;
    const built = await db.kvGet(`layout:${c.id}:${version}`);
    if (built && built !== layout) return true;
    const shared = c.scope === 'global';
    return Object.entries(ok).some(([l, by]) => l !== layout && (!shared || (by !== u.id && !String(by).startsWith('anon:'))));
  }
  // Environment problems a page reports (Trusted Types or CSP refusing changes, storage blocked): the page's setup, not
  // a broken change. Informational: never a repair, never "crashed"; the latest are kept (kv environment:<project>, for
  // the dashboard) and the owners get one alert (event "environment") a day per project.
  const envSeen = new Map(); // project -> day already handled on this server
  const environmentOf = (body) => (Array.isArray(body.environment) ? body.environment : []).slice(0, 10).map((x) => (typeof x === 'string' ? { kind: x.slice(0, 40) } : x && typeof x === 'object' ? { kind: String(x.kind || x.type || 'environment').slice(0, 40), ...(x.message ? { message: String(x.message).slice(0, 300) } : {}), ...(x.directive ? { directive: String(x.directive).slice(0, 100) } : {}), ...(x.policy ? { policy: String(x.policy).slice(0, 100) } : {}) } : null)).filter(Boolean);
  async function noteEnvironment(u, c, items, body, req) {
    const day = Math.floor(now() / 86400000);
    if (envSeen.get(u.project) === day) return;
    envSeen.set(u.project, day); if (envSeen.size > 1000) envSeen.delete(envSeen.keys().next().value);
    await db.kvSet(`environment:${u.project}`, j({ at: now(), items, changeId: c.id, url: String(body.url || '').slice(0, 500) || null }));
    if (!(await db.claim(`environment-alert:${u.project}:${day}`, cluster.id))) return;
    const kinds = [...new Set(items.map((x) => x.kind))].join(', ');
    alert(u.project, 'environment', { text: `Pages report that the browser stops changes from running (${kinds}): the page's setup (Content Security Policy, Trusted Types, storage), not a broken change. Nothing is repaired; see docs/security.md.`, changeId: c.id, url: `${publicBase(req)}/dashboard#/changes/${c.id}` }).catch(() => {});
  }
  // A healthy page view only records anything when it changes the picture (below). Which changes are known healthy is
  // kept in memory (okSeen: id -> { project, scope, tenant, user_id, version, status, until }), so the usual report, an
  // "ok" for a change seen working in the last minutes, is answered without a query. An entry is dropped when the change
  // is pushed (edited, a new version, a status change: here or on another server), when a report that it is not ok is
  // written (here, or on another server: the "health-bad" message), and after a minute at most.
  const okSeen = new Map();
  const OK_FRESH_MS = 10 * 60000;
  const okSeenSet = (c, version, status, lastOk) => {
    if (['broken', 'needs-attention'].includes(status) || !lastOk) { okSeen.delete(c.id); return; }
    okSeen.set(c.id, { project: c.project, scope: c.scope, tenant: c.tenant || null, user_id: c.user_id, version, status, until: Math.min(Number(lastOk) + OK_FRESH_MS, now() + 60000) });
    if (okSeen.size > 50000) okSeen.delete(okSeen.keys().next().value);
  };
  cluster.on('health-bad', ({ id }) => { okSeen.delete(id); });
  okSeenDrop = (id) => okSeen.delete(id);
  const reportStatus = (body) => {
    let status = ['ok', 'broken', 'crashed'].includes(body.status) ? body.status : 'ok';
    // a "crash" that is only the environment (no error of the change's own): informational, never repaired
    if (status === 'crashed' && Array.isArray(body.environment) && body.environment.length && !(Array.isArray(body.errors) && body.errors.length) && !body.error) status = 'ok';
    return status;
  };
  // visible to this person (as visibleChange, on a row already read)
  const visibleRow = (u, c) => c && c.project === u.project && (c.scope === 'global' ? !c.tenant || c.tenant === u.tenant : c.user_id === u.id || (u.owner && (!u.tenant || c.tenant === u.tenant)));
  const freshInMemory = (u, id, body) => {
    const e = okSeen.get(id); if (!e) return false;
    if (e.until < now()) { okSeen.delete(id); return false; }
    if (reportStatus(body) !== 'ok' || (Number(body.version) || e.version) !== e.version || !visibleRow(u, e)) return false;
    const layout = layoutOf(body);
    if (body.overridden === true && !overriddenNoted.has(`${id}:${e.version}`)) return false;
    return !layout || okLayoutsSeen.has(`${id}:${e.version}:${layout}`);
  };
  const overriddenNoted = new Set(); // change:version whose "overridden" report is stored (once per server)
  // POST /v1/health: what the reports that aren't answered from memory need, read at once (the change rows, only the
  // columns an "ok" needs, and the latest report that wasn't ok of each version in the last 10 minutes)
  const OK_COLS = 'id, project, scope, tenant, user_id, status, current_version, last_ok_at, repair_attempts';
  async function healthPrefetch(ids) {
    if (!ids.length) return null;
    const marks = ids.map(() => '?').join(', ');
    const [rows, bad] = await Promise.all([
      db.all(`SELECT ${OK_COLS} FROM changes WHERE id IN (${marks})`, ...ids),
      db.all(`SELECT change_id, version, MAX(at) AS at FROM health WHERE change_id IN (${marks}) AND status != 'ok' AND at > ? GROUP BY change_id, version`, ...ids, now() - OK_FRESH_MS),
    ]);
    return { rows: new Map(rows.map((r2) => [r2.id, r2])), bad: new Map(bad.map((b) => [`${b.change_id}:${b.version}`, Number(b.at)])) };
  }
  async function health(u, id, body, req, pre = null) {
    let status = reportStatus(body);
    const environment = environmentOf(body);
    if (freshInMemory(u, id, body)) { if (environment.length) noteEnvironment(u, { id }, environment, body, req).catch(() => {}); return { ok: true }; }
    // an "ok" can go with the columns read for the whole batch; anything else reads the whole row
    let c = status === 'ok' && pre ? pre.rows.get(id) : null;
    if (c) { if (!visibleRow(u, c)) throw new HttpError(404, 'No such change'); } else c = await visibleChange(u, id);
    // A repair waiting for an owner's review: the change stays as it is until an owner picks a version. (Only a report
    // that isn't ok, or an ok for a broken change, needs to know.)
    const heldNow = async () => c.scope === 'global' && Number(await db.kvGet(`repair-held:${c.id}`)) > (c.current_version || 0);
    if (environment.length) noteEnvironment(u, c, environment, body, req).catch(() => {});
    const version = Number(body.version) || c.current_version;
    if (version !== c.current_version) return { ok: true, stale: true };
    const held = status === 'ok' ? null : await heldNow();
    if (held && status !== 'ok') return { ok: true, held: true };
    // the layout of this page view (phone, tablet, desktop) and its pointer: a change built on a desktop may not fit a
    // phone's layout without anything being broken (see layoutVariant)
    const layout = layoutOf(body); const pointer = ['coarse', 'fine'].includes(body.pointer) ? body.pointer : null;
    // overridden: something outside keeps rewriting what the change writes (an A/B tool, a translator): kept for the
    // dashboard, not a breakage
    const overridden = body.overridden === true ? (Array.isArray(body.overriddenSelectors) ? body.overriddenSelectors : []).slice(0, 10).map((x) => String(x).slice(0, 300)) : null;
    const viewDetails = { ...(typeof body.language === 'string' && body.language ? { language: body.language.slice(0, 20) } : {}), ...(layout ? { layout } : {}), ...(pointer ? { pointer } : {}), ...(environment.length ? { environment } : {}), ...(overridden ? { overridden: true, overriddenSelectors: overridden } : {}) };
    if (status === 'ok') {
      // A healthy page view only records anything when it changes the picture, so busy apps don't write a row per view.
      let fresh = c.last_ok_at && now() - c.last_ok_at < 10 * 60000 && !['broken', 'needs-attention'].includes(c.status);
      // ...unless it was reported broken since: this "ok" is what tells a variant (works for some) from a breakage
      if (fresh && (pre ? (pre.bad.get(`${c.id}:${version}`) || 0) > Number(c.last_ok_at) : await db.get("SELECT 1 AS x FROM health WHERE change_id = ? AND version = ? AND status != 'ok' AND at > ? LIMIT 1", c.id, version, c.last_ok_at))) fresh = false;
      // ...or it is the first time this version is seen working at this layout
      if (layout && await noteLayoutOk(c.id, version, layout, u.id)) fresh = false;
      // ...or something outside is first seen rewriting what it writes (kept for the dashboard)
      if (overridden && !overriddenNoted.has(`${c.id}:${version}`)) { fresh = false; overriddenNoted.add(`${c.id}:${version}`); if (overriddenNoted.size > 20000) overriddenNoted.delete(overriddenNoted.keys().next().value); }
      if (fresh) { okSeenSet(c, version, c.status, c.last_ok_at); return { ok: true }; }
      await db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, version, u.id, status, Object.keys(viewDetails).length ? j(viewDetails) : null, String(body.url || '').slice(0, 500), now());
      const fields = { last_ok_at: now(), last_url: String(body.url || '').slice(0, 500) };
      // a day without breakage clears the repair count (old failures don't switch auto-repair off for good)
      if (c.repair_attempts && !(await db.get("SELECT 1 AS x FROM health WHERE change_id = ? AND status != 'ok' AND at > ? LIMIT 1", c.id, now() - 86400000))) fields.repair_attempts = 0;
      if (['broken', 'needs-attention'].includes(c.status) && !(await heldNow())) {
        // a change for everyone comes back to "active" on an owner's word, or when two different signed-in people saw it
        // working since it was reported broken (one person's "ok" can't hide a breakage from the owners)
        let back = c.scope !== 'global' || !!u.owner;
        if (!back) {
          const since = await db.get("SELECT MAX(id) AS id FROM health WHERE change_id = ? AND status != 'ok'", c.id);
          const ok = await db.get("SELECT COUNT(DISTINCT user_id) AS n FROM health WHERE change_id = ? AND version = ? AND status = 'ok' AND user_id NOT LIKE 'anon:%' AND id > ?", c.id, version, (since && since.id) || 0);
          back = ((ok && ok.n) || 0) >= 2;
        }
        if (back) fields.status = 'active';
      }
      // bookkeeping (when it was last seen working, where) is not an edit: it leaves updatedAt, so the change list's ETag
      // and the browsers' copies stay as they are; a status change is an edit (and is pushed)
      if (fields.status) { await changes.update(c.id, fields); pushChange(c); }
      else {
        const cols = Object.keys(fields);
        await db.run(`UPDATE changes SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...cols.map((k) => fields[k]), c.id);
        okSeenSet(c, version, c.status, fields.last_ok_at);
      }
      return { ok: true };
    }
    // Many browsers report the same breakage at once (a change for everyone after an app release): one row and one
    // snapshot per change every 15 seconds is plenty.
    const quiet = (brokenSeen.get(c.id) || 0) > now() - 15000;
    if (quiet && (c.status === 'repairing' || c.status === 'needs-attention')) return { ok: true };
    brokenSeen.set(c.id, now()); if (brokenSeen.size > 5000) brokenSeen.delete(brokenSeen.keys().next().value);
    // What a browser reports is bounded before it is stored: anchors and implicit selectors (selectors the change's
    // code and CSS use that held on this page before), checks that passed before and fail now, and "dead" (nothing
    // the change relies on is left).
    const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : v == null ? undefined : String(v).slice(0, n));
    const missingIn = (Array.isArray(body.missing) ? body.missing : []).slice(0, 30).filter((a) => a && typeof a.selector === 'string').map((a) => ({ selector: clip(a.selector, 300), text: clip(a.text, 200), description: clip(a.description, 200), ...(a.implicit ? { implicit: true, kind: clip(a.kind, 20) } : {}), ...(typeof a.established === 'boolean' ? { established: a.established } : {}) }));
    const failedChecks = (Array.isArray(body.failedChecks) ? body.failedChecks : []).slice(0, 20).filter((x) => x && typeof x === 'object').map((x) => ({ type: clip(x.type, 20), selector: clip(x.selector, 300), property: clip(x.property, 60), name: clip(x.name, 60), equals: clip(x.equals, 200), contains: clip(x.contains, 200), min: Number.isFinite(Number(x.min)) ? Number(x.min) : undefined, description: clip(x.description, 200) }));
    const dead = body.dead === true;
    body.missing = missingIn;
    okSeen.delete(c.id);
    if (!quiet) cluster.publish('health-bad', { id: c.id }).catch(() => {});
    if (!quiet) await db.run('INSERT INTO health (change_id, version, user_id, status, details, url, at) VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, version, u.id, status, j({ missing: missingIn, errors: body.errors, ...(failedChecks.length ? { failedChecks } : {}), ...(dead ? { dead } : {}), ...viewDetails }), String(body.url || '').slice(0, 500), now());
    const context = { url: body.url, route: body.route, title: body.title, snapshot: body.snapshot, frameworks: body.frameworks, endpoints: body.endpoints, viewport: body.viewport, language: body.language };
    if (status === 'broken' && body.snapshot && body.missing.length && !failedChecks.length) {
      // Ignore reports where the "missing" anchors are in fact present in the snapshot (they loaded late). A snapshot is
      // parsed once per change per quiet period; the reports in between reuse that verdict.
      const seen = shortcutSeen.get(c.id);
      let present;
      if (quiet && seen && now() - seen.at < 15000) present = seen.present;
      else {
        const dom = pageDom(body.snapshot);
        present = body.missing.every((a) => dom.count(a.selector, a.text) > 0);
        shortcutSeen.set(c.id, { at: now(), present }); if (shortcutSeen.size > 5000) shortcutSeen.delete(shortcutSeen.keys().next().value);
      }
      if (present) return { ok: true, ignored: 'anchors present in snapshot' };
    }
    // who supplied the snapshot is kept with it: a repair an owner starts from the dashboard is trusted only when the
    // page it works from came from an owner (anyone's page text could carry instructions for the agent)
    // (who supplied it goes in the columns and, as servers of 0.4.x read and write it, in the JSON: see snapshotSupplier)
    if (body.snapshot && !quiet) await db.run('INSERT INTO snapshots (change_id, url, context, at, supplied_by, supplied_by_owner) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (change_id) DO UPDATE SET url = excluded.url, context = excluded.context, at = excluded.at, supplied_by = excluded.supplied_by, supplied_by_owner = excluded.supplied_by_owner', c.id, body.url || '', j({ ...redactorFor(c.project).context(context), suppliedBy: u.id, suppliedByOwner: !!u.owner }), now(), u.id, u.owner ? 1 : 0);
    if (c.status === 'repairing') return { ok: true, repairing: true };
    if (held) return { ok: true, held: true };
    // A crash in a browser running an older Liquid than this server (a cached or bundled copy) is not the change's
    // fault: no paid repair for it.
    if (status === 'crashed' && olderClient(req)) return { ok: true, outdated: true };
    if (status === 'broken') {
      // Works for some, not for others: this version was reported working within the last half hour in another
      // language, or (a change for everyone) by someone else. That is a variant of the page (a locale, a role, a
      // layout), not an app update: repairing it for this view would break the other one, and the next report would
      // repair it back, paying each time. Recorded (above), and the change is left alone.
      const lang = (s) => String(s || '').toLowerCase().split(/[-_]/)[0];
      const built = await db.kvGet(`lang:${c.id}:${version}`);
      const textual = Array.isArray(body.missing) && body.missing.length > 0 && body.missing.every((a) => a && a.text);
      if (textual && built && body.language && lang(built) !== lang(body.language)) return { ok: true, variant: 'language' };
      if (layout && await layoutVariant(c, version, layout, u, body.missing)) return { ok: true, variant: 'layout' };
      // The signature of a variant is broken, then working again for someone, then broken again: a single "ok" before
      // the first broken report is just the page before an app update, and that update is exactly what repairs are for.
      // (ordered by row id, not time: reports can share a millisecond)
      // The evidence must come from two different signed-in people (a broken report from one, working for another): one
      // person, or guests, could otherwise send "broken, then ok" to switch repairs off for everyone.
      // (A personal change has one viewer, its owner: their own reports in two languages or on two pages are evidence.)
      const shared = c.scope === 'global';
      const lastOk = await db.get(`SELECT id, user_id, details, url FROM health WHERE change_id = ? AND version = ? AND status = 'ok' AND at > ?${shared ? " AND user_id NOT LIKE 'anon:%'" : ''} ORDER BY id DESC LIMIT 1`, c.id, version, now() - 30 * 60000);
      const brokenBefore = lastOk && await db.get(`SELECT 1 AS x FROM health WHERE change_id = ? AND version = ? AND status != 'ok' AND id < ? AND at > ?${shared ? " AND user_id != ? AND user_id NOT LIKE 'anon:%'" : ''} LIMIT 1`, c.id, version, lastOk.id, now() - 86400000, ...(shared ? [lastOk.user_id] : []));
      if (lastOk && brokenBefore) {
        const okLang = (pj(lastOk.details) || {}).language;
        if (okLang && body.language && lang(okLang) !== lang(body.language)) return { ok: true, variant: 'language' };
        const okLayout = (pj(lastOk.details) || {}).layout;
        if (okLayout && layout && okLayout !== layout) return { ok: true, variant: 'layout' };
        if (c.scope === 'global' && lastOk.user_id !== u.id) return { ok: true, variant: 'people' };
        // working on another page of the same change right now (an order without that column, a different tab)
        const pathOf = (x) => { try { return new URL(x).pathname; } catch (_) { return String(x || ''); } };
        if (lastOk.url && body.url && pathOf(lastOk.url) !== pathOf(body.url)) return { ok: true, variant: 'page' };
      }
      // Only implicit selectors or checks failing (not the anchors the agent chose), and something is still there:
      // one browser's view may be a passing state, so a second report (another page view or person, within a day)
      // is needed before a paid repair.
      if (!dead && (body.missing.length ? body.missing.every((a) => a.implicit) : failedChecks.length > 0)) {
        const key = `soft-broken:${c.id}:${version}`;
        const first = pj(await db.kvGet(key));
        if (!first || now() - first.at > 86400000) { await db.kvSet(key, j({ at: now(), user: u.id })); return { ok: true, pending: 'needs a second report' }; }
        if (first.user === u.id && now() - first.at < 60000) return { ok: true, pending: 'needs a second report' };
      }
    }
    const pc = cfgFor(u.project);
    const details = status === 'crashed' ? (body.errors || []).map((e) => `${e.message}${e.stack ? `\n${e.stack}` : ''}`).join('\n') || 'it threw an error' : [body.missing.length ? `missing: ${body.missing.map((a) => `${a.selector}${a.text ? ` containing "${a.text}"` : ''}${a.description ? ` (${a.description})` : ''}${a.implicit ? ` [used by the change's ${a.kind || 'code'}]` : ''}`).join(', ')}` : '', failedChecks.length ? `checks that passed before and fail now: ${failedChecks.map((x) => `${x.type} ${x.selector || ''}${x.property ? ` ${x.property}` : ''}${x.description ? ` (${x.description})` : ''}`).join(', ')}` : '', dead ? 'nothing the change relies on is on the page any more' : ''].filter(Boolean).join('; ') || 'it no longer fits the page';
    const maxAttempts = pc.repair.maxAttempts || 2;
    // Repairs cost money: a change gets a few per day at most, however many browsers report it.
    const repairsToday = ((await db.get("SELECT COUNT(*) AS n FROM runs WHERE change_id = ? AND kind = 'repair' AND started_at > ?", c.id, now() - 86400000)) || {}).n || 0;
    // (the app's and the whole server's daily limits stop paid repairs too)
    const overBudget = typeof runs.spendCheck === 'function'
      ? !((await runs.spendCheck({ cfg: pc, project: u.project, userId: u.id, tenant: c.tenant || null, owner: true, scopes: ['app', 'server'] }).catch(() => ({ ok: true }))) || { ok: true }).ok
      : pc.ai.budgetPerProjectPerDayUsd && (await runs.spentTodayProject(u.project)) >= pc.ai.budgetPerProjectPerDayUsd;
    if (pc.repair.auto !== false && (c.repair_attempts || 0) < maxAttempts && repairsToday < (pc.repair.maxPerChangePerDay ?? 6) && !overBudget && body.snapshot) {
      // only one repair at a time, even when many browsers report the same breakage at once
      if (!(await db.claim(`repair:${c.id}:${Math.floor(now() / 60000)}`, cluster.id))) {
        // another report started a repair this minute; if that one already finished (and its version broke again), the
        // change must not look healthy meanwhile
        // (conditional, so it can never overwrite the "repairing" status the other report is about to set)
        await db.run("UPDATE changes SET status = 'broken', updated_at = ? WHERE id = ? AND status = 'active' AND current_version = ? AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.change_id = changes.id AND runs.kind = 'repair' AND runs.status IN ('queued', 'running', 'waiting'))", now(), c.id, version);
        pushChange(c);
        return { ok: true, repairing: true };
      }
      // one repair per change at a time, across servers and minutes
      if (await db.get("SELECT 1 AS x FROM runs WHERE change_id = ? AND kind = 'repair' AND status IN ('queued', 'running', 'waiting')", c.id)) return { ok: true, repairing: true };
      const reporter = (await userRow(u.project, u.id)) || { id: u.id, name: u.id };
      // An owner's report makes a trusted repair (it may go live for everyone at once) only where this request could
      // publish for everyone itself (policy.everyone.publishFrom): from the app's pages under "dashboard" or "admin",
      // the page (and its snapshot) may be a script's, so the repair waits for review like anyone's.
      const trustedReporter = !!u.owner && (c.scope !== 'global' || mayPublish(req, ownerActor(u)));
      await runs.startRepair({ change: c, reporter, context, reason: status === 'crashed' ? 'it crashed with an error' : 'elements it relies on are missing from the page', details, reporterOwner: trustedReporter, requestedBy: trustedReporter ? u.id : null, liquidUrl: publicBase(req) });
      pushChange(c);
      return { ok: true, repairing: true };
    }
    const status2 = (c.repair_attempts || 0) >= maxAttempts || repairsToday >= (pc.repair.maxPerChangePerDay ?? 6) ? 'needs-attention' : 'broken';
    if (status2 === c.status) return { ok: true }; // nothing new: no write, and no push to every browser
    await changes.update(c.id, { status: status2 });
    hook(u.project, 'change.broken', null, c, { status: status2, details: details.slice(0, 500) });
    if (status2 === 'needs-attention') alert(u.project, 'needs-attention', { text: `“${c.title}” stopped fitting the app and could not be repaired automatically`, changeId: c.id, url: `${publicBase(req)}/dashboard#/changes/${c.id}` }).catch(() => {});
    pushChange(c);
    return { ok: true };
  }

  // ---------- runs ----------
  // A request's answer can be lost on the way back (a flaky network): the browser sends the same requestId again and
  // gets the same run (from the runs table's request_id, or this server's memory where the column isn't there yet).
  const runByRequest = new Map(); // `${project}\u0000${user}\u0000${requestId}` -> runId (bounded)
  const runFor = async (project, userId, requestId) => {
    const k = `${project}\u0000${userId}\u0000${requestId}`;
    if (runByRequest.has(k)) return runByRequest.get(k);
    try { const r2 = await db.get('SELECT id FROM runs WHERE project = ? AND user_id = ? AND request_id = ?', project, userId, requestId); return r2 ? r2.id : null; } catch (_) { return null; }
  };
  const spendRefusal = (s2) => new HttpError(429, s2.message || 'You have reached today\'s limit for changes. Try again tomorrow.', { code: s2.code || 'budget-person', messageKey: s2.message, headers: { 'Retry-After': '3600' }, ...(s2.limitUsd != null ? { messageVars: { limitUsd: s2.limitUsd } } : {}) });
  // Every paid run for a person asks first: the platform's spendCheck (per person across projects, project, tenant,
  // owners, guests, the whole server) when there is one, otherwise the per-person / guests / project limits.
  async function spendGate({ pc, project, u, row, claims }) {
    const guest = !!(row.anonymous || String(u.id).startsWith('anon:'));
    const check = typeof runs.spendCheck === 'function' ? runs.spendCheck : typeof runsModule.spendCheck === 'function' ? runsModule.spendCheck : null;
    if (check) {
      const s2 = await check({ cfg: pc, project, userId: u.id, tenant: u.tenant || null, owner: !!u.owner, guest, claims, row });
      if (s2 && s2.ok === false) throw spendRefusal(s2); // (it sends the budget alerts itself)
      return;
    }
    const budget = budgetFor(pc, claims);
    if (!u.owner && budget != null && (await runs.spentToday(project, u.id)) >= budget) throw spendRefusal({ code: 'budget-person', message: 'You have reached today\'s limit for changes. Try again tomorrow.' });
    // Guests (signed-out visitors) pick their own ids, so they share one daily budget instead of one each.
    if (!u.owner && guest && pc.ai.budgetGuestsPerDayUsd != null && (await runs.spentTodayGuests(project)) >= Number(pc.ai.budgetGuestsPerDayUsd)) throw spendRefusal({ code: 'budget-guests', message: 'Guests have reached today\'s limit for changes. Sign in, or try again tomorrow.' });
    if (pc.ai.budgetPerProjectPerDayUsd && (await runs.spentTodayProject(project)) >= pc.ai.budgetPerProjectPerDayUsd) { alert(project, 'budget', { text: `Today's AI limit for the app ($${pc.ai.budgetPerProjectPerDayUsd}) is used up; new requests wait until tomorrow` }).catch(() => {}); throw spendRefusal({ code: 'budget-app', message: 'This app has reached today\'s limit for changes. Try again tomorrow.' }); }
  }
  // Memory: when this server's heap is over 85 % of its limit, new runs and health reports carrying a page snapshot are
  // refused (503 overloaded, Retry-After: 10) instead of taking the process down with them.
  let heapAt = 0; let heapHigh = false;
  const heapStats = typeof serverOpts.heap === 'function' ? serverOpts.heap : () => { const h = v8.getHeapStatistics(); return { used: h.used_heap_size, limit: h.heap_size_limit }; };
  const overloaded = () => {
    if (Date.now() - heapAt > 1000) { heapAt = Date.now(); try { const h = heapStats(); heapHigh = h.limit > 0 && h.used / h.limit > 0.85; } catch (_) { heapHigh = false; } }
    return heapHigh;
  };
  const mOverload = metrics.counter('liquid_overload_refusals_total', 'Requests refused because this server\'s memory was nearly full');
  const refuseOverloaded = (what) => { mOverload.inc({ what }); throw new HttpError(503, 'This Liquid server is very busy right now. Try again in a moment.', { code: 'overloaded', expected: true, headers: { 'Retry-After': '10' } }); };
  // (a run's page context is capped: limits.runContextKb, 512 KB)
  const contextLimit = () => Math.max(16, Number(cfg.limits && cfg.limits.runContextKb) || 512) * 1024;
  r.post('/v1/runs', async (req) => {
    const u = authUser(req);
    if (overloaded()) refuseOverloaded('run');
    const body = await readJson(req, 6 * 1024 * 1024);
    limit(`run:${u.project}:${u.id}`, 20, 'Too many requests in a minute; wait a moment');
    const requestId = body.requestId == null || body.requestId === '' ? null : String(body.requestId);
    if (requestId && !/^[A-Za-z0-9_-]{16,64}$/.test(requestId)) throw new HttpError(400, 'requestId must be 16 to 64 letters, digits, "_" or "-"', { code: 'bad-request-id' });
    // the same request again (its answer was lost): the run it started
    if (requestId) { const prior = await runFor(u.project, u.id, requestId); if (prior) return { runId: prior, existing: true }; }
    const prompt = String(body.prompt || '').trim();
    if (!prompt) throw new HttpError(400, 'Describe the change you want');
    if (prompt.length > 4000) throw new HttpError(400, 'That request is too long (4000 characters max)');
    if (body.context != null && Buffer.byteLength(JSON.stringify(body.context)) > contextLimit()) throw new HttpError(413, `The page context is too large (limit ${Math.round(contextLimit() / 1024)} KB)`, { code: 'context-too-large' });
    const pc = cfgFor(u.project);
    if (!accepting) throw new HttpError(503, 'This Liquid server is restarting; try again in a moment.', { expected: true, headers: { 'Retry-After': '3' } });
    if (pausedFor(u.project) === 'all') { const m = 'Liquid is paused for this app by an admin.'; throw new HttpError(503, m, { code: 'paused', messageKey: m, expected: true }); }
    // policy.ask: who may ask, and on which pages (owners always may)
    const rowNow = (await userRow(u.project, u.id)) || {};
    const claims = claimsOf({ id: u.id, tenant: u.tenant, ...rowNow });
    if (!askAllowed(pc.policy, { owner: u.owner, claims, url: body.context && body.context.url })) { const m = 'Asking for changes isn\'t available to you here. The app\'s owner decides who can ask, and where.'; throw new HttpError(403, m, { code: 'policy-ask', messageKey: m }); }
    // No AI model set up: said before anything is queued (it used to fail later with a generic message)
    if (!providerOverride) {
      let problem = null;
      if (typeof runs.aiSetupProblem === 'function') problem = runs.aiSetupProblem(pc, { owner: !!u.owner, loopback: isLoopback() });
      else { let d = null; try { d = providersModule.aiSetupProblem(pc.ai); } catch (e) { d = e.message; } if (d) problem = { code: 'ai-not-set-up', message: u.owner || isLoopback() ? 'No AI model is set up yet. Open the dashboard (Settings → AI provider) to choose one and paste its key, or run `claude` once on this machine and log in.' : 'Liquid isn\'t ready yet: the app\'s owner still has to choose an AI model.' }; }
      if (problem) throw new HttpError(503, problem.message, { code: problem.code || 'ai-not-set-up', messageKey: problem.message, expected: true });
    }
    const active = await runs.activeFor(u.project, u.id);
    const busy = active.find((x) => ['queued', 'running', 'waiting'].includes(x.status));
    if (busy) throw new HttpError(409, 'You already have a request in progress. Wait for it or cancel it first.', { code: 'run-active', runId: busy.id });
    await spendGate({ pc, project: u.project, u, row: rowNow, claims });
    if (runs.queued(u.project) >= (Number(pc.ai.maxQueued) || 200)) throw new HttpError(503, 'Liquid is very busy right now. Try again in a minute.', { expected: true, headers: { 'Retry-After': '30' } });
    let changeId = null;
    if (body.changeId) { const c = await visibleChange(u, String(body.changeId), { write: true }); changeId = c.id; }
    // a new request replaces any proposal still waiting for keep/undo
    for (const old of active) if (old.status === 'ready' && old.changeId && old.changeId !== changeId) { const c = await changes.get(old.changeId); if (c && c.status === 'draft') await changes.discard(c.id); await runs.markDiscarded(old.id); }
    const row = rowNow; // (the person's row, read once for the whole request)
    let run;
    try {
      const user = { id: u.id, name: row.name || u.id, email: row.email, owner: u.owner, timezone: row.timezone, tenant: u.tenant };
      if (typeof runs.startRun === 'function') {
        // (started at most once per requestId, and one at a time per person, in one database transaction)
        const started = await runs.startRun({ project: u.project, user, prompt, changeId, context: body.context || {}, requestId, row, ip: u.ip, guest: !!(row.anonymous || String(u.id).startsWith('anon:')), liquidUrl: publicBase(req) });
        run = started.existing ? { ...started.run, existing: true } : started.run;
      } else run = await runs.create({ project: u.project, user, prompt, changeId, context: body.context || {} });
    } catch (e) {
      // the database's own guards (another server started one for this person meanwhile; this requestId just ran)
      if (e && e.code === 'run-active') throw new HttpError(409, e.message || 'You already have a request in progress. Wait for it or cancel it first.', { code: 'run-active', runId: e.runId || null });
      if (requestId) { const prior = await runFor(u.project, u.id, requestId); if (prior) return { runId: prior, existing: true }; }
      throw e;
    }
    if (requestId) { runByRequest.set(`${u.project}\u0000${u.id}\u0000${requestId}`, run.id); if (runByRequest.size > 5000) runByRequest.delete(runByRequest.keys().next().value); }
    return run.existing ? { runId: run.id, existing: true } : { runId: run.id };
  });

  r.get('/v1/runs', async (req) => {
    const u = authUser(req);
    return { runs: (await runs.activeFor(u.project, u.id)).map((x) => ({ id: x.id, prompt: x.prompt, status: x.status, changeId: x.changeId })) };
  });

  // A run of this person in this project (a person id names someone else in another project), or a repair they reported.
  const ownRun = async (u, id) => {
    const live = runs.get(id);
    if (live) { if (live.project !== u.project || (live.userId !== u.id && !(live.repair && live.repair.reporterId === u.id))) throw new HttpError(404, 'No such run'); return live; }
    const rec = await runs.record(id);
    if (!rec || rec.project !== u.project || rec.user_id !== u.id) throw new HttpError(404, 'No such run');
    return rec;
  };
  const isLiveRun = (x) => !!x && x.subscribers instanceof Set; // (a live run object, not a database record)

  r.get('/v1/runs/:id/events', async (req, res, { params, url }) => {
    const u = authUser(req); await ownRun(u, params.id);
    const stream = sse(req, res);
    const after = Number(url.searchParams.get('after') || req.headers['last-event-id'] || 0);
    if (!(await runs.subscribe(params.id, stream, after))) { stream.send('error', { message: 'No such run' }); stream.close(); }
    return undefined;
  });
  // The same events as plain JSON, for networks that buffer or block event streams: the browser polls this instead.
  // A run on another server: its saved row can lag behind (the database was away when it ended there) or belong to a
  // server that stopped. While it looks open, the owning server is asked (runs.remoteStatus, through the bus; a dead
  // owner's run is reaped), at most every 5 s per run.
  const remoteAsked = new Map(); // run id -> { at, p }
  const askOwner = (id) => {
    if (typeof runs.remoteStatus !== 'function') return Promise.resolve(null);
    const hit = remoteAsked.get(id);
    if (hit && Date.now() - hit.at < 5000) return hit.p;
    const p = Promise.resolve().then(() => runs.remoteStatus(id, { after: 0 })).catch(() => null);
    remoteAsked.set(id, { at: Date.now(), p }); if (remoteAsked.size > 2000) remoteAsked.delete(remoteAsked.keys().next().value);
    return p;
  };
  const DONE = ['error', 'cancelled', 'cannot', 'answered', 'expired', 'failed', 'repaired', 'kept', 'discarded'];
  const OPEN_RUN = ['queued', 'running', 'waiting', 'ready'];
  r.get('/v1/runs/:id/poll', async (req, res, { params, url }) => {
    const u = authUser(req); const got = await ownRun(u, params.id);
    const after = Number(url.searchParams.get('after') || 0);
    if (isLiveRun(got)) return { events: got.events.filter((e) => e.id > after), status: got.status, done: DONE.includes(got.status) };
    const rec = got;
    // (a run another server ended as interrupted saved no error event: withInterruption adds the one browsers show)
    let status = rec.status; let events = typeof runsModule.withInterruption === 'function' ? runsModule.withInterruption(rec) : pj(rec.events, []);
    if (OPEN_RUN.includes(status) && db.shared) {
      const st = await askOwner(rec.id);
      if (st && typeof st.status === 'string') {
        status = st.status;
        if (Array.isArray(st.events)) { const seen = new Set(events.map((e) => e && e.id)); for (const e of st.events) if (e && !seen.has(e.id)) events.push(e); events.sort((x, y) => x.id - y.id); }
        if (st.done === true && OPEN_RUN.includes(status)) status = 'error';
      }
    }
    const open = OPEN_RUN.includes(status);
    return { events: events.filter((e) => e && e.id > after), status, done: !open, remote: open };
  });

  // A browser whose report's answer was lost sends it again: the same proposal gets the same answer, once delivered.
  // (A repair's "could not test it on this page" is not an answer: another tab may still test it.)
  const verified = new Map(); // `${runId}:${proposalId}` -> ok
  r.post('/v1/runs/:id/verify', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req); await ownRun(u, params.id);
    const key = body.proposalId ? `${params.id}:${body.proposalId}` : null;
    if (key && verified.has(key)) return { ok: verified.get(key), duplicate: true };
    const ok = await runs.verify(params.id, body.proposalId, body.report);
    if (key && ok && !(body.report && body.report.offPage)) { verified.set(key, ok); if (verified.size > 5000) verified.delete(verified.keys().next().value); }
    // a passing test tells the layout this version was built at (unless the page changed layout during the test)
    const rep = body.report; const live = runs.get(params.id);
    if (ok && rep && rep.ok && !rep.offPage && !rep.layoutChanged && live && live.proposal && layoutOf(rep)) await noteBuiltLayout(live.proposal.id, live.proposal.version, layoutOf(rep), u.id).catch(() => {});
    return { ok };
  });
  r.post('/v1/runs/:id/reply', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req); await ownRun(u, params.id);
    if (!(await runs.reply(params.id, body.text || ''))) throw new HttpError(409, 'This request is not waiting for an answer');
    return { ok: true };
  });
  r.post('/v1/runs/:id/cancel', async (req, res, { params }) => { const u = authUser(req); await ownRun(u, params.id); return { ok: await runs.cancel(params.id) }; });

  // ---------- per-person store ----------
  // With a version per key (store.version, when the database has it) a write may carry the version it was made on
  // (baseVersion): a write replayed late, after a newer one, is refused (409 stale-write, with what is stored now)
  // instead of overwriting it. Writes without baseVersion stay unconditional.
  const storeVersioned = await db.get('SELECT version FROM store LIMIT 1').then(() => true, () => false);
  const storeWhere = 'project = ? AND user_id = ? AND change_id = ? AND key = ?';
  // Several changes' stores in one request (the browser loads them when a change first reads its store):
  // GET /v1/store?changes=<id>,<id>… (up to 200) -> { stores: { <id>: { entries, versions? } } }, every id asked for
  // present (an empty store: { entries: {} }).
  r.get('/v1/store', async (req, res, { url }) => {
    const u = authUser(req);
    const ids = [...new Set(String(url.searchParams.get('changes') || '').split(',').map((x) => x.trim()).filter(Boolean))];
    if (!ids.length || ids.length > 200 || ids.some((x) => x.length > 100)) throw new HttpError(400, 'changes is a comma-separated list of 1-200 change ids', { code: 'bad-request' });
    const rows = await db.all(`SELECT change_id, key, value${storeVersioned ? ', version' : ''} FROM store WHERE project = ? AND user_id = ? AND change_id IN (${ids.map(() => '?').join(', ')})`, u.project, u.id, ...ids);
    const stores = Object.fromEntries(ids.map((id) => [id, { entries: {}, ...(storeVersioned ? { versions: {} } : {}) }]));
    for (const x of rows) { const st = stores[x.change_id]; st.entries[x.key] = pj(x.value); if (storeVersioned) st.versions[x.key] = Number(x.version || 0); }
    return { stores };
  });
  r.get('/v1/store/:changeId', async (req, res, { params }) => {
    const u = authUser(req);
    const rows = await db.all(`SELECT key, value${storeVersioned ? ', version' : ''} FROM store WHERE project = ? AND user_id = ? AND change_id = ?`, u.project, u.id, params.changeId);
    return { entries: Object.fromEntries(rows.map((x) => [x.key, pj(x.value)])), ...(storeVersioned ? { versions: Object.fromEntries(rows.map((x) => [x.key, Number(x.version || 0)])) } : {}) };
  });
  r.put('/v1/store/:changeId/:key', async (req, res, { params }) => {
    const u = authUser(req); const body = await readJson(req, 256 * 1024);
    limit(`w:${u.project}:${u.id}`, cfg.limits.writesPerMinutePerUser);
    if (params.key.length > 200) throw new HttpError(400, 'Key too long');
    const val = j(body.value ?? null);
    if (val.length > 100_000) throw new HttpError(413, 'Store values are limited to 100 KB');
    const keyArgs = [u.project, u.id, params.changeId, params.key];
    // At most 2000 keys per change and person: the check is part of the write (a new key goes in only while the change
    // has fewer), and the version comes back from the write itself, so a write is one statement (two for a new key
    // with baseVersion). (PostgreSQL types a SELECT's parameters as text: the numbers are cast.)
    const roomFor = '(SELECT COUNT(*) FROM store WHERE project = ? AND user_id = ? AND change_id = ?) <= 2000';
    const roomArgs = [u.project, u.id, params.changeId];
    const full = () => new HttpError(413, 'Too many keys for this change');
    if (!storeVersioned) {
      const done = await db.run(`INSERT INTO store (project, user_id, change_id, key, value, updated_at) SELECT ?, ?, ?, ?, ?, CAST(? AS BIGINT) WHERE ${roomFor} ON CONFLICT (project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, ...keyArgs, val, now(), ...roomArgs);
      if (!done.changes) throw full();
      return { ok: true };
    }
    const base = body.baseVersion == null || body.baseVersion === '' ? null : Number(body.baseVersion);
    const stale = async () => { const cur = await db.get(`SELECT value, version FROM store WHERE ${storeWhere}`, ...keyArgs); return cur ? new HttpError(409, 'This value changed since; the write was not applied', { code: 'stale-write', current: { value: pj(cur.value), version: Number(cur.version || 0) } }) : full(); };
    let row;
    if (base == null || !Number.isFinite(base)) {
      row = await db.get(`INSERT INTO store (project, user_id, change_id, key, value, updated_at, version) SELECT ?, ?, ?, ?, ?, CAST(? AS BIGINT), 1 WHERE ${roomFor} ON CONFLICT (project, user_id, change_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, version = COALESCE(store.version, 0) + 1 RETURNING version`, ...keyArgs, val, now(), ...roomArgs);
      if (!row) throw full();
    } else {
      row = await db.get(`UPDATE store SET value = ?, updated_at = ?, version = COALESCE(version, 0) + 1 WHERE ${storeWhere} AND COALESCE(version, 0) = ? RETURNING version`, val, now(), ...keyArgs, base);
      if (!row) {
        // Another version is there: stale. Nothing is there (never written, or deleted since): the write goes in, with a
        // version past the one it was based on (so a later write based on what it answers still matches); only a row
        // that appeared meanwhile makes it stale.
        row = await db.get(`INSERT INTO store (project, user_id, change_id, key, value, updated_at, version) SELECT ?, ?, ?, ?, ?, CAST(? AS BIGINT), CAST(? AS BIGINT) WHERE ${roomFor} ON CONFLICT (project, user_id, change_id, key) DO NOTHING RETURNING version`, ...keyArgs, val, now(), Math.max(0, Math.floor(base)) + 1, ...roomArgs);
        if (!row) throw await stale();
      }
    }
    return { ok: true, version: Number((row && row.version) || 0) };
  });
  // ?baseVersion=: delete only what that version was (a delete replayed late must not remove a newer value)
  r.delete('/v1/store/:changeId/:key', async (req, res, { params, url }) => {
    const u = authUser(req);
    const keyArgs = [u.project, u.id, params.changeId, params.key];
    const base = url.searchParams.get('baseVersion');
    // (it answers the version the deletion stands for: the deleted one + 1; a write based on it goes in)
    if (storeVersioned && base != null && base !== '' && Number.isFinite(Number(base))) {
      const del = await db.run(`DELETE FROM store WHERE ${storeWhere} AND COALESCE(version, 0) = ?`, ...keyArgs, Number(base));
      if (!del.changes) {
        const cur = await db.get(`SELECT value, version FROM store WHERE ${storeWhere}`, ...keyArgs);
        if (cur) throw new HttpError(409, 'This value changed since; it was not deleted', { code: 'stale-write', current: { value: pj(cur.value), version: Number(cur.version || 0) } });
      }
      return { ok: true, version: Math.floor(Number(base)) + 1 };
    }
    const prior = storeVersioned ? await db.get(`SELECT version FROM store WHERE ${storeWhere}`, ...keyArgs) : null;
    await db.run(`DELETE FROM store WHERE ${storeWhere}`, ...keyArgs);
    return storeVersioned ? { ok: true, version: prior ? Number(prior.version || 0) + 1 : null } : { ok: true };
  });

  // ---------- server functions ----------
  let fnActive = 0;
  // paused "all" by an admin: no server functions, no data connectors (the changes that use them don't run either)
  const notPaused = (project) => { if (pausedFor(project) === 'all') { const m = 'Liquid is paused for this app by an admin.'; throw new HttpError(503, m, { code: 'paused', messageKey: m, expected: true }); } };
  r.post('/v1/fn/:changeId/:name', async (req, res, { params }) => {
    const u = authUser(req); notPaused(u.project); const body = await readJson(req, 512 * 1024);
    limit(`fn:${u.project}:${u.id}`, cfg.limits.functionCallsPerMinutePerUser);
    const c = await visibleChange(u, params.changeId);
    // A preview runs a version that is not current yet; allow any version of a change the person can see.
    const version = Number(body.version) && (await changes.versionOf(c.id, Number(body.version))) ? Number(body.version) : null;
    if (fnActive >= (cfg.limits.maxConcurrentFunctions || 16)) throw new HttpError(503, 'The server is busy running other functions; try again in a moment');
    fnActive++;
    try {
      const result = await functions.invoke({ project: u.project, userId: u.id, changeId: c.id, name: params.name, input: body.input ?? null, trigger: version && version !== c.current_version ? 'preview' : 'call', version });
      if (!result.ok) throw new HttpError(500, `Server function "${params.name}" failed: ${result.error}`);
      return { result: result.result };
    } finally { fnActive--; }
  });

  // ---------- data connectors ----------
  r.get('/v1/data', async (req) => {
    const u = authUser(req); notPaused(u.project);
    return data.available(u.project, { user: await personOf(u.project, u.id), owner: u.owner });
  });
  r.post('/v1/data/:name', async (req, res, { params }) => {
    const u = authUser(req); notPaused(u.project); const body = await readJson(req, 256 * 1024);
    let changeId = null; let dryRun = !!body.preview;
    if (body.changeId) {
      const c = await visibleChange(u, String(body.changeId));
      changeId = c.id;
      // Writes from a version that is not live yet (a preview being tested) never touch real data.
      if (body.version && Number(body.version) !== c.current_version) dryRun = true;
      if (c.status === 'draft') dryRun = true;
    }
    const op = { ...body, kind: body.kind || body.op };
    delete op.changeId; delete op.preview; delete op.version;
    return data.run(u.project, { user: await personOf(u.project, u.id), owner: u.owner, changeId, dryRun, source: 'change' }, params.name, op);
  });

  // ---------- notifications, requests, user stream ----------
  r.get('/v1/notifications', async (req) => {
    const u = authUser(req);
    return { notifications: (await db.all('SELECT * FROM notifications WHERE project = ? AND user_id = ? ORDER BY created_at DESC LIMIT 100', u.project, u.id)).map((n) => ({ id: n.id, title: n.title, body: n.body, source: n.source, changeId: n.change_id, read: !!n.read, createdAt: n.created_at })) };
  });
  r.post('/v1/notifications/:id/read', async (req, res, { params }) => { const u = authUser(req); await db.run('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ? AND project = ?', params.id, u.id, u.project); return { ok: true }; });
  r.post('/v1/requests', async (req) => {
    const u = authUser(req); const body = await readJson(req);
    limit(`req:${u.project}:${u.id}`, 20);
    const text = String(body.text || '').trim().slice(0, 4000);
    if (!text) throw new HttpError(400, 'Empty request');
    const requestId = uid('req_'); const reqUrl = String(body.url || '').slice(0, 500); const runId = typeof body.runId === 'string' ? body.runId.slice(0, 64) : null;
    await db.run('INSERT INTO requests (id, project, user_id, text, url, run_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', requestId, u.project, u.id, text, reqUrl, runId, 'open', now());
    alert(u.project, 'request', { text: `New request from ${u.id}: ${text.slice(0, 300)}`, url: `${publicBase(req)}/dashboard#/requests` }).catch(() => {});
    hook(u.project, 'request.created', u, null, { requestId, userId: u.id, runId, url: reqUrl || null, text });
    return { ok: true, id: requestId };
  });
  r.get('/v1/stream', async (req, res) => {
    const u = authUser(req);
    const stream = sse(req, res);
    stream.tenant = u.tenant;
    if (!streams.has(u.project)) streams.set(u.project, new Map());
    const users = streams.get(u.project);
    if (!users.has(u.id)) users.set(u.id, new Set());
    users.get(u.id).add(stream);
    // Set before anything is awaited: a browser that leaves while the database is slow must not leave the stream behind.
    let added = null;
    stream.onclose = () => {
      const set = users.get(u.id); if (set) { set.delete(stream); if (!set.size) users.delete(u.id); }
      if (!users.size) streams.delete(u.project);
      Promise.resolve(added).then(() => cluster.presence.remove(u.project, u.id)).catch(() => {});
    };
    added = cluster.presence.add(u.project, u.id).catch(() => {});
    await added;
    return undefined;
  });

  // ---------- owner / dashboard ----------
  const adminChange = async (a, id) => {
    const c = await changes.get(id);
    if (!c || c.project !== a.project || (a.tenant && c.tenant !== a.tenant)) throw new HttpError(404, 'No such change');
    return c;
  };

  r.get('/v1/admin/projects', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    if (!a.admin && !a.adminRole) return { default: a.project, projects: [{ id: a.project }], scoped: true, limited: true, nextAfter: null };
    const reach = a.projects || null; // a token or role for some projects lists only those
    const rows = await db.all("SELECT project, COUNT(*) AS changes, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active FROM changes WHERE status != 'draft' GROUP BY project");
    const users = await db.all('SELECT project, COUNT(*) AS n FROM users GROUP BY project');
    const all = new Set([cfg.project, ...Object.keys(cfg.projects || {}), ...rows.map((x) => x.project), ...users.map((x) => x.project)].filter((p) => !reach || reach.includes(p)));
    const byP = new Map(rows.map((x) => [x.project, x])); const usersBy = new Map(users.map((x) => [x.project, x.n]));
    const pg = pageList(Array.from(all).sort().map((p) => ({ id: p, changes: Number((byP.get(p) || {}).changes || 0), active: Number((byP.get(p) || {}).active || 0), users: Number(usersBy.get(p) || 0) })), url, 1000, (x) => [x.id, x.id], false);
    // limited: the credential reaches some projects only (so "every project at once" is not for it)
    return { default: reach && !reach.includes(cfg.project) ? reach[0] : cfg.project, ...(a.role ? { role: a.role } : {}), limited: !!reach, projects: pg.items, nextAfter: pg.nextAfter };
  });

  r.get('/v1/admin/overview', async (req, res, { url }) => {
    const a = authAdmin(req, url); const p = a.project; const day = now() - 86400000; const week = now() - 7 * 86400000;
    const [tu, tuArgs] = tq(a, 'u.tenant'); const [tc, tcArgs] = tq(a, 'c.tenant');
    const count = async (sql, ...args) => ((await db.get(sql, ...args)) || {}).n || 0;
    const runsFrom = `FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ?${tu}`;
    const [byStatus, users, activeUsers, changeCount, global, runsToday, runsWeek, keptWeek, cost, repairsWeek, repairedWeek, openRequests, daily, recent] = await Promise.all([
      db.all(`SELECT status, COUNT(*) AS n FROM changes c WHERE project = ? AND status != 'draft'${tc} GROUP BY status`, p, ...tcArgs),
      count(`SELECT COUNT(*) AS n FROM users u WHERE project = ?${tu}`, p, ...tuArgs),
      count(`SELECT COUNT(*) AS n FROM users u WHERE project = ? AND last_seen > ?${tu}`, p, week, ...tuArgs),
      count(`SELECT COUNT(*) AS n FROM changes c WHERE project = ? AND status != 'draft'${tc}`, p, ...tcArgs),
      count(`SELECT COUNT(*) AS n FROM changes c WHERE project = ? AND scope = 'global' AND status != 'draft'${tc}`, p, ...tcArgs),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.started_at > ?`, p, ...tuArgs, day),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.started_at > ? AND r.status = 'kept'`, p, ...tuArgs, week),
      db.get(`SELECT COALESCE(SUM(r.cost_usd), 0) AS c ${runsFrom} AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.kind = 'repair' AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n ${runsFrom} AND r.kind = 'repair' AND r.status = 'repaired' AND r.started_at > ?`, p, ...tuArgs, week),
      count(`SELECT COUNT(*) AS n FROM requests q LEFT JOIN users u ON u.project = q.project AND u.id = q.user_id WHERE q.project = ? AND q.status IN ('open','suggested')${tu}`, p, ...tuArgs),
      db.all(`SELECT CAST((r.started_at / 86400000) AS INTEGER) AS d, COUNT(*) AS runs, SUM(CASE WHEN r.status = 'kept' THEN 1 ELSE 0 END) AS kept ${runsFrom} AND r.started_at > ? AND r.kind = 'generate' GROUP BY CAST((r.started_at / 86400000) AS INTEGER) ORDER BY d`, p, ...tuArgs, now() - 14 * 86400000),
      db.all(`SELECT r.id, r.kind, r.status, r.prompt, r.started_at, r.cost_usd, r.user_id, u.name AS user_name, c.title AS change_title FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id LEFT JOIN changes c ON c.id = r.change_id WHERE r.project = ?${tu} ORDER BY r.started_at DESC LIMIT 12`, p, ...tuArgs),
    ]);
    return {
      project: p, tenant: a.tenant, ...aiInfo(p), paused: pausedFor(p), olderServers: await olderServers(),
      // budgets: are the AI limits enforced (every model in use has a price), and which models have none
      budgets: (() => { const unpriced = unpricedModelsOf(cfgFor(p)); return { enforced: !unpriced.length, unpriced }; })(),
      users, activeUsers, changes: changeCount, byStatus: Object.fromEntries(byStatus.map((x) => [x.status, x.n])), global,
      runsToday, runsWeek, keptWeek, costWeek: (cost || {}).c || 0, repairsWeek, repairedWeek, openRequests, daily, recent: recent.map(runOut),
      // what pages last reported about their environment (CSP / Trusted Types / storage refusing changes), the last 7 days
      environment: await (async () => { const e = pj(await db.kvGet(`environment:${p}`), null); return e && e.at > now() - 7 * 86400000 ? e : null; })(),
      schedules: functions.countSchedules(p),
      // this project's brand (it may be set per project, which the page's meta tags, from the base config, can't show)
      brand: brandOf(cfgFor(p)),
    };
  });

  // ---------- admin lists: paging and response shapes ----------
  // Every admin list takes ?limit= (1..1000; a default per list) and ?after=<cursor> (the nextAfter of the page before:
  // opaque), newest first, and answers nextAfter whenever more exist (null on the last page). Entries are shaped like
  // changes: camelCase, booleans, parsed JSON, epoch milliseconds.
  const encCursor = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const decCursor = (raw) => { try { const v = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8')); return Array.isArray(v) && v.length === 2 ? v : null; } catch (_) { return null; } };
  const listLimit = (url, def) => Math.min(Math.max(Math.floor(Number(url.searchParams.get('limit'))) || def, 1), 1000);
  // " AND (t < ? OR (t = ? AND id < ?))" after the cursor (newest-first lists)
  const afterClause = (url, tcol, idcol) => {
    const raw = url.searchParams.get('after'); if (!raw) return ['', []];
    const c = decCursor(raw); if (!c) throw new HttpError(400, 'Unknown "after" cursor: pass the nextAfter of the page before', { code: 'bad-request' });
    return [` AND (${tcol} < ? OR (${tcol} = ? AND ${idcol} < ?))`, [c[0], c[0], c[1]]];
  };
  const pageOf = (rows, lim, tkey, idkey = 'id') => { const more = rows.length > lim; const items = more ? rows.slice(0, lim) : rows; const last = items[items.length - 1]; return { items, nextAfter: more && last ? encCursor([last[tkey], last[idkey]]) : null }; };
  const num = (v) => (v == null ? null : Number(v));
  // a short list built in memory (projects, approvals): the same ?limit= / ?after= (cursor: the last item's id)
  // The list is sorted by keyOf(x) = [key, id] (desc: newest first; else ascending); the cursor is the last item's
  // [key, id], so an item that left the list between two pages (an approval decided) doesn't lose the place.
  const pageList = (list, url, def, keyOf, desc = true) => {
    const lim = listLimit(url, def); const raw = url.searchParams.get('after');
    let start = 0;
    if (raw) {
      const c = decCursor(raw); if (!c) throw new HttpError(400, 'Unknown "after" cursor: pass the nextAfter of the page before', { code: 'bad-request' });
      const after = (x) => { const [k, id] = keyOf(x); return desc ? k < c[0] || (k === c[0] && String(id) < String(c[1])) : k > c[0] || (k === c[0] && String(id) > String(c[1])); };
      start = list.findIndex(after); if (start < 0) start = list.length;
    }
    const items = list.slice(start, start + lim);
    return { items, nextAfter: start + lim < list.length && items.length ? encCursor(keyOf(items[items.length - 1])) : null };
  };
  const userOut = (u) => ({ id: u.id, project: u.project, name: u.name || null, email: u.email || null, owner: !!Number(u.owner), anonymous: !!Number(u.anonymous), timezone: u.timezone || null, tenant: u.tenant || null, claims: pj(u.claims, null), firstSeen: num(u.first_seen), lastSeen: num(u.last_seen), ...(u.changes != null ? { changes: Number(u.changes) } : {}) });
  const runOut = (r0) => ({ id: r0.id, kind: r0.kind, status: r0.status, prompt: r0.prompt || '', error: r0.error || null, costUsd: Number(r0.cost_usd || 0), turns: Number(r0.turns || 0), ...('model' in r0 ? { model: r0.model || null } : {}), startedAt: num(r0.started_at), finishedAt: num(r0.finished_at), ...('change_id' in r0 ? { changeId: r0.change_id || null } : {}), ...('change_title' in r0 ? { changeTitle: r0.change_title || null } : {}), ...('user_id' in r0 ? { userId: r0.user_id } : {}), ...('user_name' in r0 ? { userName: r0.user_name || null } : {}) });
  const requestOut = (q) => ({ id: q.id, project: q.project, userId: q.user_id || null, userName: q.user_name || null, text: q.text, url: q.url || null, runId: q.run_id || null, status: q.status, createdAt: num(q.created_at) });
  const outboxOut = (o) => ({ id: o.id, project: o.project, userId: o.user_id || null, to: o.to_addr || null, subject: o.subject || '', text: o.text || '', html: o.html || '', changeId: o.change_id || null, status: o.status, error: o.error || null, attempts: Number(o.attempts || 0), createdAt: num(o.created_at) });
  const fnRunOut = (f) => ({ id: f.id, userId: f.user_id || null, changeId: f.change_id || null, ...('change_title' in f ? { changeTitle: f.change_title || null } : {}), name: f.name, trigger: f.trigger, status: f.status, ms: num(f.ms), logs: pj(f.logs, []), error: f.error || null, result: pj(f.result, f.result == null ? null : f.result), at: num(f.at) });
  const healthOut = (h) => ({ id: h.id, changeId: h.change_id, version: num(h.version), userId: h.user_id || null, status: h.status, details: pj(h.details, null), url: h.url || null, at: num(h.at) });
  const promotionOut = (x) => ({ id: x.id, branch: x.branch || null, status: x.status, summary: x.summary || '', diffstat: x.diffstat || '', error: x.error || null, prUrl: x.pr_url || null, createdAt: num(x.created_at) });
  const serverOut = (x) => ({ id: x.id, host: x.host, pid: num(x.pid), version: x.version, startedAt: num(x.started_at), seenAt: num(x.seen_at) });

  r.get('/v1/admin/changes', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tc, tcArgs] = tq(a, 'c.tenant');
    // filters: ?scope=user|global, ?userId=, ?status=, ?updatedSince=<ms>
    const f = []; const fa = [];
    const scope = url.searchParams.get('scope'); if (scope) { if (!['user', 'global'].includes(scope)) throw new HttpError(400, 'scope must be "user" or "global"', { code: 'bad-request' }); f.push('c.scope = ?'); fa.push(scope); }
    if (url.searchParams.get('userId')) { f.push('c.user_id = ?'); fa.push(url.searchParams.get('userId')); }
    if (url.searchParams.get('status')) { f.push('c.status = ?'); fa.push(url.searchParams.get('status')); }
    if (url.searchParams.get('updatedSince')) { const t0 = Number(url.searchParams.get('updatedSince')); if (!Number.isFinite(t0)) throw new HttpError(400, 'updatedSince is a time in milliseconds', { code: 'bad-request' }); f.push('c.updated_at >= ?'); fa.push(t0); }
    // newest edit first; updatedAt moves while you page, so a complete walk uses ?order=id (by id, which never moves)
    const byId = url.searchParams.get('order') === 'id';
    const lim = listLimit(url, 1000);
    let ac = ''; let aa = [];
    if (byId) { const raw = url.searchParams.get('after'); if (raw) { const c = decCursor(raw); if (!c) throw new HttpError(400, 'Unknown "after" cursor: pass the nextAfter of the page before', { code: 'bad-request' }); ac = ' AND c.id > ?'; aa = [String(c[1])]; } }
    else [ac, aa] = afterClause(url, 'c.updated_at', 'c.id');
    const rows = await db.all(`SELECT c.*, u.name AS user_name, v.version AS v_version, v.css AS v_css, v.js AS v_js, v.routes AS v_routes, v.anchors AS v_anchors, v.checks AS v_checks, v.server AS v_server, v.summary AS v_summary, v.verified AS v_verified,
      (SELECT COUNT(*) FROM versions v2 WHERE v2.change_id = c.id) AS versions,
      (SELECT status FROM health h WHERE h.change_id = c.id ORDER BY at DESC LIMIT 1) AS last_health
      FROM changes c LEFT JOIN users u ON u.project = c.project AND u.id = c.user_id LEFT JOIN versions v ON v.change_id = c.id AND v.version = c.current_version
      WHERE c.project = ? AND c.status != 'draft'${tc}${f.map((x) => ` AND ${x}`).join('')}${ac} ORDER BY ${byId ? 'c.id ASC' : 'c.updated_at DESC, c.id DESC'} LIMIT ?`, a.project, ...tcArgs, ...fa, ...aa, lim + 1);
    const { items, nextAfter } = byId ? (() => { const more = rows.length > lim; const it = rows.slice(0, lim); const last = it[it.length - 1]; return { items: it, nextAfter: more && last ? encCursor([last.id, last.id]) : null }; })() : pageOf(rows, lim, 'updated_at');
    const pending = await pendingFor(a.project);
    return { changes: items.map((c) => ({ ...changes.shape(c, changes.joinedVersion(c)), userName: c.user_name, versions: c.versions, lastHealth: c.last_health, repairAttempts: c.repair_attempts, lastOkAt: c.last_ok_at, audience: pj(c.audience, null), pending: pending.has(c.id) ? pendingView(pending.get(c.id)) : null })), nextAfter };
  });

  r.get('/v1/admin/changes/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    const [versions, who, health, runList, fnRuns, storeKeys, promotions, globalCopies] = await Promise.all([
      changes.allVersions(c.id),
      userRow(c.project, c.user_id),
      db.all('SELECT * FROM health WHERE change_id = ? ORDER BY at DESC LIMIT 40', c.id),
      db.all('SELECT id, kind, status, prompt, error, cost_usd, turns, started_at, finished_at FROM runs WHERE change_id = ? ORDER BY started_at DESC LIMIT 30', c.id),
      db.all('SELECT * FROM fn_runs WHERE change_id = ? ORDER BY at DESC LIMIT 30', c.id),
      db.get('SELECT COUNT(*) AS n FROM store WHERE change_id = ?', c.id),
      db.all('SELECT id, branch, status, summary, diffstat, error, pr_url, created_at FROM promotions WHERE change_id = ? ORDER BY created_at DESC', c.id),
      db.all("SELECT id, title FROM changes WHERE source_change = ? AND status != 'draft'", c.id),
    ]);
    return {
      change: { ...(await changes.serialize(c)), userName: (who || {}).name, repairAttempts: c.repair_attempts, audience: pj(c.audience, null), pending: (await pendingOf(c.id)) ? pendingView(await pendingOf(c.id)) : null },
      versions,
      health: health.map(healthOut),
      runs: runList.map(runOut),
      fnRuns: fnRuns.map(fnRunOut),
      schedules: functions.listSchedules(c.project).filter((s) => s.changeId === c.id),
      storeKeys: (storeKeys || {}).n || 0,
      promotions: promotions.map(promotionOut), globalCopies,
    };
  });

  r.patch('/v1/admin/changes/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id); const body = await readJson(req);
    patchBody(body, { enabled: isBool, title: isTitle, status: (v) => (['active', 'broken', 'needs-attention'].includes(v) ? null : 'must be "active", "broken" or "needs-attention"'), audience: (v) => (v === null || (typeof v === 'object' && !Array.isArray(v)) ? null : 'must be an object or null') });
    // only what changes (a request that changes nothing: no audit entry, no hook, no push)
    const fields = {};
    if ('enabled' in body && (body.enabled ? 1 : 0) !== Number(c.enabled)) fields.enabled = body.enabled ? 1 : 0;
    if ('title' in body && body.title.trim().slice(0, 80) !== c.title) fields.title = body.title.trim().slice(0, 80);
    if ('status' in body && body.status !== c.status) fields.status = body.status;
    // Ramping a rollout: who a change for everyone reaches (audience; null or {} = everyone it is for)
    let audience; let ramped = false;
    if ('audience' in body) {
      if (c.scope !== 'global') throw new HttpError(400, 'Only a change for everyone has an audience; apply it for everyone first', { code: 'bad-request' });
      try { audience = cleanAudience(body.audience, { tenant: a.tenant }); } catch (e) { throw new HttpError(e.status || 400, e.message, { code: 'bad-request' }); }
      if (JSON.stringify(audience || null) !== JSON.stringify(pj(c.audience, null))) { fields.audience = audience ? j(audience) : null; ramped = true; }
    }
    if (!Object.keys(fields).length) return { ok: true, unchanged: true };
    // What makes a change for everyone reach more people (switching it on, back to active, a wider audience) is
    // publishing (policy.everyone.publishFrom); switching off, narrowing and renaming are not (emergency controls)
    if (c.scope === 'global' && (fields.enabled === 1 || fields.status === 'active' || (ramped && audienceWider(pj(c.audience, null), audience)))) publishGate(req, a, c);
    // policy.everyone.approveRollouts: reaching more people waits for approval like a new version (narrowing doesn't)
    let rolloutPending = null;
    if (ramped && approveRollouts(cfgFor(a.project)) && audienceWider(pj(c.audience, null), audience)) {
      delete fields.audience; ramped = false;
      rolloutPending = await publish(c, c.current_version, a, { kind: 'audience', audience });
    }
    if (rolloutPending && !Object.keys(fields).length) return withWarnings({ ok: true, pending: true, approvalsNeeded: rolloutPending.approvalsNeeded, approvalId: rolloutPending.approvalId || null }, 'rollouts', 'approvals');
    await changes.update(c.id, fields); await functions.schedule(c.id);
    const plain = fieldsOut(fields); delete plain.audience;
    if (Object.keys(plain).length) { await audit(a, 'change.update', c.id, plain); hook(a.project, 'change.updated', a, await changes.get(c.id), plain); }
    if (ramped) { await audit(a, 'change.rollout', c.id, { from: pj(c.audience, null), to: audience }); hook(a.project, 'change.rollout', a, await changes.get(c.id), { from: pj(c.audience, null), to: audience }); }
    pushChange(c);
    return withWarnings({ ok: true, ...(ramped ? { audience } : {}), ...(rolloutPending ? { pending: true, approvalsNeeded: rolloutPending.approvalsNeeded, approvalId: rolloutPending.approvalId || null } : {}) }, (ramped || rolloutPending) && 'rollouts', rolloutPending && 'approvals');
  });
  r.delete('/v1/admin/changes/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    await functions.unschedule(c.id); await changes.remove(c.id);
    await audit(a, 'change.delete', c.id, { title: c.title });
    hook(a.project, 'change.deleted', a, c);
    pushChange(c);
    return { ok: true };
  });
  r.post('/v1/admin/changes/:id/global', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    if (c.scope === 'global') throw new HttpError(400, 'This change already applies to everyone');
    if (!c.current_version) throw new HttpError(400, 'Only kept changes can be applied for everyone');
    publishGate(req, a, c);
    const body = await readJson(req).catch(() => ({}));
    // Anything else in the body is refused rather than ignored (an ignored "tenants" used to widen to everyone).
    const bad = Object.keys(body || {}).filter((k) => !['tenant', 'audience'].includes(k));
    if (bad.length) throw new HttpError(400, `Unknown field${bad.length > 1 ? 's' : ''} ${bad.join(', ')} (known: tenant, audience)`);
    if (body.tenant != null && typeof body.tenant !== 'string') throw new HttpError(400, 'tenant must be a tenant id');
    // A tenant's owner can only apply it to their own tenant; others may target one tenant or everyone.
    if (a.tenant && body.tenant && body.tenant !== a.tenant) throw new HttpError(403, 'You can only apply changes for your own tenant');
    const tenant = a.tenant || (body.tenant ? body.tenant.slice(0, 128) : null);
    let audience; try { audience = cleanAudience(body.audience, { tenant: a.tenant }); } catch (e) { throw new HttpError(e.status || 400, e.message); }
    // Applying the same change again (a retried request, a second click) gives the copy that already exists.
    const existing = await db.get("SELECT * FROM changes WHERE source_change = ? AND scope = 'global' AND COALESCE(tenant, '') = ? AND status != 'draft' ORDER BY created_at LIMIT 1", c.id, tenant || '');
    if (existing) return { ok: true, existing: true, change: await changes.serialize(existing) };
    const r2 = await publish(c, c.current_version, a, { kind: 'global', tenant, audience });
    if (r2.pending) return withWarnings({ ok: true, pending: true, approvalsNeeded: r2.approvalsNeeded, approvalId: r2.approvalId || null, ...(r2.existing ? { existing: true } : {}) }, 'approvals', audience && 'rollouts');
    return withWarnings({ ok: true, change: await changes.serialize(r2.change) }, audience && 'rollouts');
  });
  // ---------- publishing to everyone, and approvals ----------
  // Every path that changes what everyone gets goes through publish(): "apply for everyone" (kind 'global': a person's
  // change is copied as a change for everyone), and a version of a change for everyone going live (kind 'version':
  // keep or restore in the widget, "use this version" in the dashboard, imports, automatic repairs). With
  // policy.everyone.approvals = n > 0 the request is recorded instead (kv pending:<changeId>) and applied once n owners
  // other than the requester approved it; meanwhile the change stays as it is (still personal, or its current version
  // keeps running for everyone). A new request for the same change replaces the one waiting.
  const ownerActor = (u) => ({ project: u.project, admin: false, userId: u.id, tenant: u.tenant || null });
  // policy.everyone.publishFrom "dashboard": what changes what everyone gets (applying for everyone, approving, keeping
  // or restoring a version of a change for everyone, activating one, importing) needs the dashboard's own origin or an
  // admin token. An owner's session used from the app's pages (code running there included) gets 403
  // publish-from-dashboard, with the dashboard's address. (Liquid on the app's own origin can't tell the two apart:
  // docs/security.md.)
  // "admin": an admin token only (an owner's session never, whatever its origin: a session lifted from a page, and
  // an Origin header written by a non-browser client, can't publish).
  const mayPublish = (req, a) => { const mode = publishFrom(cfgFor(a.project)); return mode === 'anywhere' || !!a.admin || (mode === 'dashboard' && dashboardOrigin(req)); };
  const publishGate = (req, a, c = null) => {
    if (mayPublish(req, a)) return;
    const url = `${publicBase(req)}/dashboard${c ? `#/changes/${encodeURIComponent(c.id)}` : ''}`;
    if (publishFrom(cfgFor(a.project)) === 'admin') throw new HttpError(403, 'Changes for everyone are published only with an admin token here (policy.everyone.publishFrom is "admin").', { code: 'publish-needs-admin', url });
    throw new HttpError(403, 'Changes for everyone are published from the dashboard here (policy.everyone.publishFrom is "dashboard"). Open the dashboard to do this.', { code: 'publish-from-dashboard', url });
  };
  const pendingKey = (id) => `pending:${id}`;
  const pendingOf = async (id) => pj(await db.kvGet(pendingKey(id)), null);
  // every request waiting in a project (SQLite reads the key range; PostgreSQL matches the prefix)
  async function pendingFor(project) {
    const out = new Map();
    for (let after = ''; ;) {
      const rows = await db.all(`SELECT key, value FROM kv WHERE ${kvPrefixWhere} ORDER BY key LIMIT 1000`, ...kvPrefixArgs('pending:', after));
      for (const r of rows) { const rec = pj(r.value, null); if (rec && rec.project === project) out.set(r.key.slice(8), rec); }
      if (rows.length < 1000) return out;
      after = rows[rows.length - 1].key;
    }
  }
  // approvalId names one request exactly: approving a request that was replaced since it was shown (another audience,
  // tenant or version under the same change) would apply something nobody looked at
  const pendingView = (rec) => ({ approvalId: rec.approvalId || null, version: rec.version, kind: rec.kind, requestedBy: rec.requestedBy, requestedAt: rec.requestedAt, approvals: rec.approvals || [], approvalsNeeded: approvalsNeeded(cfgFor(rec.project)), audience: rec.audience || null, tenant: rec.tenant || null, applyFailed: rec.applyFailed || null, ...(rec.state === 'applying' ? { state: 'applying' } : {}) });
  async function publish(c, version, actor, { kind = c.scope === 'global' ? 'version' : 'global', tenant = null, audience = null, activate = {}, audit: audited = true, reason = null } = {}) {
    const need = approvalsNeeded(cfgFor(c.project));
    if (need > 0) {
      // the same request again (a retry): left as it is, approvals given so far included
      const cur = await pendingOf(c.id);
      // an approved request still being applied is finished first (it was approved; a new request must not replace it)
      if (cur && cur.state === 'applying') await applyApproved(c.id, cur).catch(() => null);
      if (cur && cur.state === 'applying' && (await pendingOf(c.id))) throw new HttpError(409, 'An approved request for this change is still being applied; try again in a minute', { code: 'approval-applying' });
      if (cur && cur.state !== 'applying' && cur.version === version && cur.kind === kind && (cur.tenant || null) === (kind === 'global' ? tenant : (c.tenant || null)) && JSON.stringify(cur.audience || null) === JSON.stringify(audience || null)) return { pending: true, approvalsNeeded: need, existing: true, approvalId: cur.approvalId || null };
      const rec = { approvalId: uid('apr_'), project: c.project, version, kind, requestedBy: who(actor), requestedAt: now(), audience: audience || null, approvals: [], tenant: kind === 'global' ? tenant : (c.tenant || null), activate: activate || {}, ...(reason ? { reason } : {}), ...(cur && cur.state !== 'applying' ? { replaces: cur.approvalId || true } : {}) };
      await db.kvSet(pendingKey(c.id), j(rec));
      await audit(actor, 'change.approval_requested', c.id, { version, kind, tenant: rec.tenant, ...(audience ? { audience } : {}), ...(reason ? { reason } : {}) });
      hook(c.project, 'change.approval_requested', actor, { ...c, current_version: version }, { version, kind, approvalsNeeded: need, tenant: rec.tenant, audience: rec.audience });
      return { pending: true, approvalsNeeded: need, approvalId: rec.approvalId };
    }
    return applyPublish(c, version, actor, { kind, tenant, audience, activate, audited });
  }
  async function applyPublish(c, version, actor, { kind, tenant = null, audience = null, activate = {}, audited = true, approvedBy = null, approvalId = null }) {
    const extra = approvedBy ? { approvedBy } : {};
    if (kind === 'audience') {
      const from = pj(c.audience, null);
      await changes.update(c.id, { audience: audience ? j(audience) : null });
      if (audited) await audit(actor, 'change.rollout', c.id, { from, to: audience || null, ...extra });
      const cur = await changes.get(c.id);
      hook(c.project, 'change.rollout', actor, cur, { from, to: audience || null, ...extra });
      pushChange(c);
      return { applied: true, change: cur };
    }
    if (kind === 'global') {
      // (an approval applied again finds the copy it made: makeGlobal keys it by the approval's id)
      const g = await changes.makeGlobal(c.id, { tenant, version, audience, key: approvalId });
      // what is known about the layouts the copied version works at goes with it (it is the same code)
      for (const pre of ['layout', 'layouts-ok']) { const v0 = await db.kvGet(`${pre}:${c.id}:${version}`); if (v0) await db.kvSet(`${pre}:${g.id}:1`, v0); }
      await functions.unschedule(c.id);
      if (audited) await audit(actor, 'change.global', c.id, { globalId: g.id, tenant, version, ...(audience ? { audience } : {}), ...extra });
      hook(c.project, 'change.global', actor, g, { sourceChange: c.id, tenant, audience: audience || null, ...extra });
      pushChange(g);
      return { applied: true, change: g };
    }
    await changes.activate(c.id, version, activate || {});
    await functions.schedule(c.id);
    if (audited) await audit(actor, 'change.activate', c.id, { version, ...extra });
    const cur = await changes.get(c.id);
    hook(c.project, 'change.updated', actor, cur, { version, ...extra });
    pushChange(c);
    return { applied: true, change: cur };
  }

  r.get('/v1/admin/approvals', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    const out = [];
    for (const [id, rec] of await pendingFor(a.project)) {
      if (a.tenant && (rec.tenant || null) !== a.tenant) continue;
      const c = await changes.get(id);
      if (!c) { await db.run('DELETE FROM kv WHERE key = ?', pendingKey(id)); continue; } // the change was deleted meanwhile
      const v = await changes.versionOf(id, rec.version);
      const cur = c.scope === 'global' && c.current_version && c.current_version !== rec.version ? await changes.versionOf(id, c.current_version) : null;
      const code = (x) => (x ? { css: x.css, js: x.js, routes: x.routes, server: (x.server || []).map((f) => ({ name: f.name, description: f.description || '', code: f.code, ...(f.schedule ? { schedule: f.schedule } : {}) })) } : null);
      out.push({ changeId: id, title: c.title, scope: c.scope, ...pendingView(rec), code: code(v), current: code(cur), ...(rec.kind === 'audience' ? { currentAudience: pj(c.audience, null) } : {}) });
    }
    out.sort((x, y) => y.requestedAt - x.requestedAt || (y.changeId < x.changeId ? -1 : y.changeId > x.changeId ? 1 : 0));
    const pg = pageList(out, url, 1000, (x) => [Number(x.requestedAt) || 0, x.changeId]);
    return { approvals: pg.items, nextAfter: pg.nextAfter };
  });
  // Approving takes a different owner than the one who asked (the admin token counts as one approver, never for its
  // own request), of the same tenant when the request reaches only one.
  // A decided request leaves a note (kv decided:<change>, 30 days) so the same decision sent again (a retry) is answered
  // { already: true } and a different one 409 approval-decided, instead of "nothing is waiting".
  const decidedKey = (id) => `decided:${id}`;
  async function decide(a, c, body, fn, action) {
    // serialised: two owners approving at once must not both apply it, or lose one approval
    return db.tx(async (q) => {
      const row = await q.get(`SELECT value FROM kv WHERE key = ?${db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`, pendingKey(c.id));
      const rec = row ? pj(row.value, null) : null;
      if (!rec) {
        const note = pj((await q.get('SELECT value FROM kv WHERE key = ?', decidedKey(c.id)) || {}).value, null);
        const same = note && (body.approvalId != null ? body.approvalId === note.approvalId : Number(body.version) === note.version);
        if (same && note.decision === action && (note.by || []).includes(who(a))) return { already: true, note };
        if (same) throw new HttpError(409, `This request was already ${note.decision === 'approve' ? 'approved' : 'rejected'}`, { code: 'approval-decided' });
        throw new HttpError(404, 'Nothing is waiting for approval on this change');
      }
      if (a.tenant && (rec.tenant || null) !== a.tenant) throw new HttpError(403, 'This request reaches beyond your tenant; an owner for every tenant has to decide it');
      // approvalId (from GET /v1/admin/approvals) must be the request waiting now; without one (an older dashboard) only
      // a request that never replaced another is decided by its version
      const changed = 'This request changed since it was shown; reload the approvals to see what is waiting now';
      if (body.approvalId != null) { if (rec.approvalId && body.approvalId !== rec.approvalId) throw new HttpError(409, changed, { code: 'approval-changed' }); }
      else if (rec.replaces) throw new HttpError(409, changed, { code: 'approval-changed' });
      if (body.version != null && Number(body.version) !== rec.version) throw new HttpError(409, `Version ${body.version} is not the one waiting for approval (version ${rec.version} is)`, { code: 'approval-changed' });
      if (body.version == null && body.approvalId == null) throw new HttpError(400, 'Say which request: approvalId (or version)');
      return fn(rec, q);
    });
  }
  // Approving: in the transaction the request becomes "applying" (with who approved it); once applyPublish has applied
  // it, the request goes and the "decided" note is written. If applying fails (or the database goes away, or the server
  // stops, between the two), the request stays "applying": approving again applies it again, and so does a cleanup
  // pass for requests applying for over a minute. Applying twice changes nothing (the copy for everyone is keyed by
  // the approval's id; activating a version or setting an audience twice is the same as once).
  const requesterOf = (rec, project) => (/^admin(:|$| token)/.test(rec.requestedBy) ? { project, admin: true, name: String(rec.requestedBy).replace(/^admin:?/, '').replace(/^ token$/, '') || 'admin', tenant: rec.tenant } : rec.requestedBy === 'liquid' ? { project, system: true, tenant: rec.tenant } : { project, userId: rec.requestedBy, tenant: rec.tenant });
  async function applyApproved(changeId, rec) {
    const c = await changes.get(changeId);
    if (!c) { await db.run('DELETE FROM kv WHERE key = ?', pendingKey(changeId)).catch(() => {}); return null; }
    // (the copy for everyone this approval made was deleted since: it was applied; deleting it was someone's choice)
    const madeAndGone = rec.kind === 'global' && rec.approvalId && typeof changes.globalRecord === 'function' && (await changes.globalRecord(rec.approvalId)) && !(await changes.globalOf(rec.approvalId));
    const out = madeAndGone ? null : await applyPublish(c, rec.version, requesterOf(rec, c.project), { kind: rec.kind, tenant: rec.tenant, audience: rec.audience, activate: rec.activate, approvedBy: rec.approvals, approvalId: rec.approvalId || null });
    await db.tx(async (q) => {
      const row = await q.get(`SELECT value FROM kv WHERE key = ?${db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`, pendingKey(changeId));
      const now0 = row ? pj(row.value, null) : null;
      if (now0 && now0.approvalId === rec.approvalId) await q.run('DELETE FROM kv WHERE key = ?', pendingKey(changeId));
      await q.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', decidedKey(changeId), j({ approvalId: rec.approvalId || null, version: rec.version, decision: 'approve', by: rec.approvals, at: now(), applied: true }));
    });
    return out;
  }
  r.post('/v1/admin/changes/:id/approve', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id); const body = await readJson(req).catch(() => ({}));
    publishGate(req, a, c);
    const need = approvalsNeeded(cfgFor(a.project));
    // policy.everyone.approvers "owners": a signed-in owner of the project, not an admin token or an admin role
    if (approversPolicy(cfgFor(a.project)) === 'owners' && !(a.owner && !a.admin)) throw new HttpError(403, 'Approvals here need a signed-in owner of the project (policy.everyone.approvers is "owners")');
    const out = await decide(a, c, body, async (rec, q) => {
      const me = who(a);
      if (me === rec.requestedBy) throw new HttpError(403, 'You asked for this change; another owner has to approve it');
      // approved already and being applied (or applying failed): this is a retry of applying it
      if (rec.state === 'applying') return { rec, ready: true, retry: true };
      // this approver again (a retried request): nothing new
      if (rec.approvals.includes(me)) return { rec, ready: false, already: true };
      rec.approvals.push(me);
      const ready = rec.approvals.length >= Math.max(1, need);
      if (ready) { rec.state = 'applying'; rec.decidedBy = rec.approvals.slice(); rec.applyingAt = now(); }
      await q.run('UPDATE kv SET value = ? WHERE key = ?', j(rec), pendingKey(c.id));
      return { rec, ready, retry: false };
    }, 'approve');
    if (out.already) return { ok: true, already: true, applied: !!(out.note && out.note.applied !== false), approvals: out.note ? out.note.by : out.rec.approvals, approvalsNeeded: need };
    const { rec, ready } = out;
    if (!out.retry) {
      await audit(a, 'change.approve', c.id, { version: rec.version, kind: rec.kind, approvals: rec.approvals, approvalsNeeded: need, applied: ready });
      hook(a.project, 'change.approved', a, { ...c, current_version: rec.version }, { version: rec.version, kind: rec.kind, approvals: rec.approvals, approvalsNeeded: need, applied: ready, requestedBy: rec.requestedBy });
    }
    if (ready) {
      try { await applyApproved(c.id, rec); }
      catch (e) {
        // applied meanwhile by another path (a concurrent approve, the cleanup pass): that stands
        const note = pj(await db.kvGet(decidedKey(c.id)).catch(() => null), null);
        if (note && note.applied && rec.approvalId && note.approvalId === rec.approvalId) return withWarnings({ ok: true, applied: true, approvals: rec.approvals, approvalsNeeded: need }, 'approvals');
        // not applied: the request waits, approved ("applying", marked): approving again retries, rejecting drops it
        await markApplyFailed(c.id, rec, e).catch(() => {});
        await audit(a, 'change.apply_failed', c.id, { version: rec.version, kind: rec.kind, error: String(e.message).slice(0, 300) });
        if (e instanceof HttpError && e.status === 503) throw e;
        const dbCode = typeof db.connectionError === 'function' ? db.connectionError(e) : null;
        if (dbCode) throw e; // (the database went away: 503, and the request is applied when it is back)
        throw new HttpError(409, `Approved, but it could not be applied: ${e.message}. Approve again to retry, or reject it.`, { code: 'apply-failed' });
      }
    }
    return withWarnings({ ok: true, applied: ready, approvals: rec.approvals, approvalsNeeded: need }, 'approvals');
  });
  // Requests left "applying" (the server stopped, or the database went away, between approving and applying) are
  // applied by one server a minute later.
  // The request is marked as failed only while it is still the one waiting, approved (never one another path has
  // applied and removed, or one replaced since).
  async function markApplyFailed(changeId, rec, e) {
    await db.tx(async (q) => {
      const row = await q.get(`SELECT value FROM kv WHERE key = ?${db.dialect === 'postgres' ? ' FOR UPDATE' : ''}`, pendingKey(changeId));
      const cur = row ? pj(row.value, null) : null;
      if (!cur || cur.approvalId !== rec.approvalId || cur.state !== 'applying') return;
      await q.run('UPDATE kv SET value = ? WHERE key = ?', j({ ...cur, applyFailed: String((e && e.message) || e).slice(0, 300), applyingAt: now() }), pendingKey(changeId));
    });
  }
  const applyWarned = new Map(); // approval id -> last warned
  async function reapplyApproved({ force = false } = {}) {
    if (!force && !(await db.claim(`approvals-applying:${Math.floor(now() / 60000)}`, cluster.id))) return;
    for (let after = ''; ;) {
      const rows = await db.all(`SELECT key, value FROM kv WHERE ${kvPrefixWhere} ORDER BY key LIMIT 500`, ...kvPrefixArgs('pending:', after));
      for (const r2 of rows) {
        const rec = pj(r2.value, null);
        if (!rec || rec.state !== 'applying' || (!force && !(Number(rec.applyingAt) < now() - 60000))) continue;
        try { await applyApproved(r2.key.slice(8), rec); log.log(`[liquid] applied an approved request that was left unapplied (change ${r2.key.slice(8)})`); }
        catch (e) {
          await markApplyFailed(r2.key.slice(8), rec, e).catch(() => {});
          // said once an hour per request (it is tried again every minute)
          const k = rec.approvalId || r2.key; const t1 = Date.now();
          if (!(applyWarned.get(k) > t1 - 3600000)) { applyWarned.set(k, t1); if (applyWarned.size > 1000) applyWarned.delete(applyWarned.keys().next().value); log.warn(`[liquid] an approved request for change ${r2.key.slice(8)} still can't be applied (${String(e.message).slice(0, 200)}); it is tried again every minute. Approve it again from the dashboard to see why, or reject it.`); }
        }
      }
      if (rows.length < 500) break;
      after = rows[rows.length - 1].key;
    }
  }
  cluster.every(60000, () => reapplyApproved(), 'approved requests');
  r.post('/v1/admin/changes/:id/reject', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id); const body = await readJson(req).catch(() => ({}));
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 1000) : '';
    const rec = await decide(a, c, body, async (r2, q) => {
      // approved and being applied: it can be dropped only once applying it failed
      if (r2.state === 'applying' && !r2.applyFailed) throw new HttpError(409, 'This request was approved and is being applied', { code: 'approval-decided' });
      await q.run('DELETE FROM kv WHERE key = ?', pendingKey(c.id));
      await q.run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', decidedKey(c.id), j({ approvalId: r2.approvalId || null, version: r2.version, decision: 'reject', by: [who(a)], at: now() }));
      return r2;
    }, 'reject');
    if (rec.already) return { ok: true, already: true };
    // an imported change that never went live goes with its request
    if (c.status === 'pending' && !c.current_version) { await changes.remove(c.id); pushChange(c); }
    await audit(a, 'change.reject', c.id, { version: rec.version, kind: rec.kind, requestedBy: rec.requestedBy, ...(reason ? { reason } : {}) });
    hook(a.project, 'change.rejected', a, { ...c, current_version: rec.version }, { version: rec.version, kind: rec.kind, requestedBy: rec.requestedBy, reason: reason || null });
    return { ok: true };
  });
  // ---------- emergency pause (routes) ----------
  // POST /v1/admin/pause { scope: "everyone" | "all", reason? } and DELETE /v1/admin/pause, for ?project= (or * for every
  // project). Admin role only. Browsers drop the paused changes at once and start without them until it is lifted.
  const pauseProjects = (p) => (p === '*' ? Array.from(new Set([cfg.project, ...Object.keys(cfg.projects || {})])) : [p]);
  r.get('/v1/admin/pause', async (req, res, { url }) => {
    const a = authAdmin(req, url, { allowAll: true });
    return { project: a.project, paused: a.project === '*' ? (paused.get('*') || {}).scope || null : pausedFor(a.project), state: paused.get(a.project) || null, fromEnvironment: envPaused.includes('*') || envPaused.includes(a.project) };
  });
  r.post('/v1/admin/pause', async (req, res, { url }) => {
    const a = authAdmin(req, url, { allowAll: true }); needAdminRole(a);
    const body = await readJson(req).catch(() => ({}));
    const scope = body.scope == null ? 'everyone' : body.scope;
    if (!PAUSE_RANK[scope]) throw new HttpError(400, 'scope must be "everyone" (changes for everyone) or "all" (every change)');
    const state = { scope, reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : null, at: now(), by: who(a) };
    await db.kvSet(`paused:${a.project}`, j(state));
    await cluster.publish('pause', { project: a.project, state });
    await audit(a, 'project.paused', a.project, { scope, reason: state.reason });
    for (const p of pauseProjects(a.project)) hook(p, 'project.paused', a, null, { project: a.project, scope, reason: state.reason });
    return withWarnings({ ok: true, project: a.project, paused: a.project === '*' ? scope : pausedFor(a.project), state }, 'pause');
  });
  r.delete('/v1/admin/pause', async (req, res, { url }) => {
    const a = authAdmin(req, url, { allowAll: true }); needAdminRole(a);
    await db.run('DELETE FROM kv WHERE key = ?', `paused:${a.project}`);
    await cluster.publish('pause', { project: a.project, state: null });
    await audit(a, 'project.resumed', a.project, {});
    for (const p of pauseProjects(a.project)) hook(p, 'project.resumed', a, null, { project: a.project });
    return { ok: true, project: a.project, paused: a.project === '*' ? null : pausedFor(a.project), ...(envPaused.length ? { note: 'LIQUID_PAUSED in the environment still applies' } : {}) };
  });

  // ---------- moving changes between installs (staging → production) ----------
  // Export: the project's changes for everyone, each at its current version. Import: idempotent; a change already
  // imported (same origin and id) gets a new version only when its content differs. An admin token or role (admin or
  // deployer), or an owner of the project who is not limited to one tenant (CI can use an owner's session).
  const wholeProject = (a, what) => { if (!a.admin && !a.adminRole && a.tenant) throw new HttpError(403, `${what} covers every tenant: it needs an owner for every tenant, or an admin token`); };
  r.get('/v1/admin/project/export', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    wholeProject(a, 'Exporting a project');
    const rows = await db.all("SELECT * FROM changes WHERE project = ? AND scope = 'global' AND status != 'draft' AND current_version IS NOT NULL ORDER BY created_at", a.project);
    const out = [];
    for (const c of rows) {
      const v = await changes.versionOf(c.id, c.current_version);
      if (!v) continue;
      out.push({ id: c.id, title: c.title, summary: c.summary, intent: c.intent, tenant: c.tenant, enabled: !!c.enabled, audience: pj(c.audience, null), version: { css: v.css, js: v.js, routes: v.routes, anchors: v.anchors, checks: v.checks, server: v.server } });
    }
    await audit(a, 'project.export', null, { changes: out.length });
    // a stable id for this install, so importing the same export twice (or a newer one) updates instead of duplicating
    const origin = `${await db.kvInit('install_id', uid('ins_'))}:${a.project}`;
    const at = Date.now();
    return { liquid: VERSION, project: a.project, origin, exportedAt: at, exportedAtIso: new Date(at).toISOString(), changes: out };
  });
  r.post('/v1/admin/project/import', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    wholeProject(a, 'Importing into a project');
    publishGate(req, a);
    const body = await readJson(req, 20 * 1024 * 1024);
    const list = Array.isArray(body.changes) ? body.changes : [];
    const origin = String(body.origin || body.project || 'import').slice(0, 100);
    const pc = cfgFor(a.project);
    // tenantMap { "<tenant there>": "<tenant here>" | null }: staging's tenant ids become production's; null drops the
    // tenant (the change is then for every tenant: only an admin, never a deployer). Unmapped tenants stay as they are.
    const tenantMap = body.tenantMap == null ? null : body.tenantMap;
    if (tenantMap != null) {
      if (typeof tenantMap !== 'object' || Array.isArray(tenantMap)) throw new HttpError(400, 'tenantMap is an object: { "<tenant in the export>": "<tenant here>" or null }', { code: 'bad-request' });
      for (const [k, v] of Object.entries(tenantMap)) if (!(v === null || (typeof v === 'string' && v.trim() && v.length <= 200))) throw new HttpError(400, `tenantMap["${k}"] must be a tenant id or null`, { code: 'bad-request' });
      if (Object.values(tenantMap).some((v) => v === null) && a.role !== 'admin' && !a.owner) throw new HttpError(403, 'Dropping a tenant (tenantMap: null) makes a change reach every tenant: it needs an admin', { code: 'forbidden' });
    }
    const multiTenant = !!(pc.identity && ((pc.identity.claims && pc.identity.claims.tenant) || pc.identity.tenantClaim));
    const mapTenant = (t) => (t != null && tenantMap && Object.prototype.hasOwnProperty.call(tenantMap, t) ? tenantMap[t] : t ?? null);
    const mapAudience = (au) => {
      if (!au || !Array.isArray(au.tenants) || !tenantMap) return au;
      const tenants = [...new Set(au.tenants.map(mapTenant).filter((x) => x != null))];
      const out = { ...au }; if (tenants.length) out.tenants = tenants; else delete out.tenants;
      return Object.keys(out).length ? out : null;
    };
    const result = { created: 0, updated: 0, unchanged: 0, pending: 0, audience: 0, conflicts: [], rejected: [] };
    // Exports since round 7 carry each change's audience (null: everyone it is for). Applied like a rollout: reaching
    // more people waits for approval under policy.everyone.approveRollouts (one request at a time per change: while a
    // new version waits, a wider audience is reported and applied by importing again once it is decided).
    const importAudience = async (item, c0, versionPending) => {
      if (!('audience' in item)) return; // older exports: the audience here stays
      let want;
      try { want = cleanAudience(mapAudience(item.audience), { tenant: null }); } catch (e) { result.conflicts.push({ id: item.id, title: item.title, changeId: c0.id, reason: `audience not applied: ${e.message}` }); return; }
      const c = await changes.get(c0.id) || c0; const have = pj(c.audience, null);
      if (JSON.stringify(want || null) === JSON.stringify(have)) return;
      const wider = approveRollouts(pc) && audienceWider(have, want);
      if (wider && versionPending) { result.conflicts.push({ id: item.id, title: item.title, changeId: c.id, reason: 'audience not applied yet: a new version waits for approval; import again once it is decided' }); return; }
      if (wider) { const r3 = await publish(c, c.current_version, a, { kind: 'audience', audience: want, audit: false }); if (r3.pending) { result.pending++; return; } }
      else await applyPublish(c, c.current_version, a, { kind: 'audience', audience: want });
      result.audience++;
    };
    // What was last imported is remembered (a hash of its content and the version it became): importing the same
    // export again changes nothing, and a change production has moved on from since (refined, repaired) is reported as
    // a conflict instead of being overwritten (body.force overwrites).
    const contentHash = (item, ch) => crypto.createHash('sha256').update(JSON.stringify([item.title || null, item.summary || null, ch.css, ch.js, ch.routes, ch.anchors, ch.checks, ch.server])).digest('hex');
    for (const item of list.slice(0, 2000)) {
      const { change, errors } = validateChange({ title: item.title, summary: item.summary, ...(item.version || {}) }, { allowServer: !!(pc.functions && pc.functions.enabled !== false), allowHosts: (pc.runtime && pc.runtime.allowHosts) || [], pageOrigin: null, liquidUrl: publicBase(req) });
      if (errors.length) { result.rejected.push({ id: item.id, title: item.title, errors: errors.slice(0, 5) }); continue; }
      await db.pause();
      const key = `import:${a.project}:${origin}:${String(item.id || item.title).slice(0, 120)}`;
      const raw = await db.kvGet(key);
      let last = null; try { last = raw && raw.startsWith('{') ? JSON.parse(raw) : raw ? { id: raw } : null; } catch (_) { last = null; }
      const cur = last && last.id ? await changes.get(last.id) : null;
      const hash = contentHash(item, change);
      if (cur) {
        const waiting = !!(await pendingOf(cur.id));
        if (last.hash && last.hash === hash) { result.unchanged++; await importAudience(item, cur, waiting); continue; }
        const v = await changes.versionOf(cur.id, cur.current_version);
        const same = v && JSON.stringify([v.css, v.js, v.routes, v.anchors, v.checks, v.server]) === JSON.stringify([change.css, change.js, change.routes, change.anchors, change.checks, change.server]);
        if (same) { await db.kvSet(key, j({ id: cur.id, hash, version: cur.current_version })); result.unchanged++; await importAudience(item, cur, waiting); continue; }
        // (pendingVersion: a version this import put up for approval; once approved it is the current one)
        if (last.version && cur.current_version !== last.version && cur.current_version !== last.pendingVersion && !body.force) { result.conflicts.push({ id: item.id, title: item.title, changeId: cur.id, reason: `changed here since the last import (now version ${cur.current_version})` }); continue; }
        const saved = await changes.saveProposal({ project: a.project, userId: cur.user_id, changeId: cur.id, change, reason: `imported from ${origin}`, runId: null, intent: item.intent || '' });
        // what everyone gets changes: through publish (it may wait for approvals; the import itself is audited once)
        const r2 = await publish(cur, saved.version, a, { kind: 'version', activate: { title: item.title || undefined }, audit: false });
        await db.kvSet(key, j({ id: cur.id, hash, version: r2.pending ? cur.current_version : saved.version, ...(r2.pending ? { pendingVersion: saved.version } : {}) }));
        if (r2.pending) result.pending++; else result.updated++;
        await importAudience(item, cur, !!r2.pending);
        await db.pause(); continue;
      }
      const tenant = a.tenant || mapTenant(item.tenant || null);
      // in an app with tenants, a change for every tenant comes from an admin or an owner, not a deployer (whether the
      // export had no tenant or tenantMap dropped it)
      if (!tenant && multiTenant && a.role === 'deployer' && !a.owner) { result.rejected.push({ id: item.id, title: item.title, errors: ['a change for every tenant: importing it needs an admin (give it a tenant with tenantMap)'] }); continue; }
      const saved = await changes.saveProposal({ project: a.project, userId: 'import', change, reason: `imported from ${origin}`, runId: null, intent: item.intent || '', tenant });
      // with approvals required, a new change waits as "pending" (for everyone, but with no live version yet)
      const need = approvalsNeeded(pc) > 0;
      await db.run(`UPDATE changes SET scope = 'global', tenant = ?${need ? ", status = 'pending'" : ''} WHERE id = ?`, tenant, saved.id);
      // a new change starts with the export's audience (narrower than everyone: no approval of its own; the change's
      // first version waits for approval when approvals apply)
      if ('audience' in item && item.audience) {
        try { const au = cleanAudience(mapAudience(item.audience), { tenant: null }); if (au) { await changes.update(saved.id, { audience: j(au) }); result.audience++; } }
        catch (e) { result.conflicts.push({ id: item.id, title: item.title, changeId: saved.id, reason: `audience not applied: ${e.message}` }); }
      }
      // switched off before it is published (an approval or an activation keeps a change for everyone's on/off state)
      if (item.enabled === false) await changes.update(saved.id, { enabled: 0 });
      const r2 = await publish(await changes.get(saved.id), saved.version, a, { kind: 'version', audit: false });
      await db.kvSet(key, j({ id: saved.id, hash, version: r2.pending ? null : saved.version, ...(r2.pending ? { pendingVersion: saved.version } : {}) }));
      if (r2.pending) result.pending++; else result.created++;
      await db.pause();
    }
    await functions.scheduleAll().catch(() => {});
    await audit(a, 'project.import', null, { origin, ...result, conflicts: result.conflicts.length, rejected: result.rejected.length, ...(tenantMap ? { tenantMap } : {}) });
    return result;
  });

  r.post('/v1/admin/changes/:id/activate', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id); const body = await readJson(req);
    const version = Number(body.version);
    if (!(await changes.versionOf(c.id, version))) throw new HttpError(404, 'No such version');
    // a version of a change for everyone goes live for everyone: through publish (approvals, audit, hooks)
    if (c.scope === 'global') { publishGate(req, a, c); const r2 = await publish(c, version, a, { kind: 'version' }); return r2.pending ? withWarnings({ ok: true, pending: true, approvalsNeeded: r2.approvalsNeeded, approvalId: r2.approvalId || null }, 'approvals') : { ok: true }; }
    await changes.activate(c.id, version);
    await db.run('DELETE FROM kv WHERE key = ?', `repair-held:${c.id}`);
    await functions.schedule(c.id);
    await audit(a, 'change.activate', c.id, { version });
    hook(a.project, 'change.updated', a, await changes.get(c.id), { version });
    pushChange(c);
    return { ok: true };
  });
  r.post('/v1/admin/changes/:id/promote', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    const out = await promoter.start(c.id);
    await audit(a, 'change.promote', c.id, { branch: out.branch });
    return out;
  });
  r.post('/v1/admin/changes/:id/repair', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const c = await adminChange(a, params.id);
    // a repair of a change for everyone that an owner asks for may go live at once: where it can be published from
    if (c.scope === 'global') publishGate(req, a, c);
    const snap = await db.get('SELECT * FROM snapshots WHERE change_id = ?', c.id);
    if (!snap) throw new HttpError(400, 'No page snapshot recorded for this change yet; it is captured when the change breaks in someone\'s browser');
    await changes.update(c.id, { repair_attempts: 0 });
    const context = pj(snap.context, {});
    const supplier = snapshotSupplier(snap, context);
    // trusted only when the page came from an owner (a person's own change included: its page text is theirs)
    const fromOwner = supplier.owner;
    delete context.suppliedBy; delete context.suppliedByOwner;
    // the owner asked, but the page the agent will read came from someone else: the repair runs with the limits of an
    // untrusted one (same routes and server functions; for everyone it waits for review)
    const run = await runs.startRepair({ change: await changes.get(c.id), reporter: (await userRow(c.project, c.user_id)) || { id: c.user_id, name: c.user_id }, context, reason: 'the owner asked for a repair', details: 'Re-check every selector against the current page and fix anything that no longer matches.', reporterOwner: fromOwner, requestedBy: who(a), liquidUrl: publicBase(req) });
    await audit(a, 'change.repair', c.id, { runId: run.id, snapshotFrom: supplier.by, trusted: fromOwner });
    return { ok: true, runId: run.id, trusted: fromOwner };
  });

  r.get('/v1/admin/promotions', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    const cf = url.searchParams.get('changeId');
    const lim = listLimit(url, 100); const [ac, aa] = afterClause(url, 'created_at', 'id');
    const rows = await db.all(`SELECT id, change_id, branch, status, summary, diffstat, error, pr_url, created_at, finished_at FROM promotions WHERE project = ?${cf ? ' AND change_id = ?' : ''}${ac} ORDER BY created_at DESC, id DESC LIMIT ?`, a.project, ...(cf ? [cf] : []), ...aa, lim + 1);
    const { items, nextAfter } = pageOf(rows, lim, 'created_at');
    return { promotions: items.map((x) => ({ ...promotionOut(x), changeId: x.change_id, finishedAt: num(x.finished_at) })), nextAfter };
  });
  r.get('/v1/admin/promotions/:id', async (req, res, { params, url }) => { const a = authAdmin(req, url); const p = await promoter.get(params.id); if (!p || p.project !== a.project) throw new HttpError(404, 'No such promotion', { code: 'not-found' }); return { ...promotionOut(p), project: p.project, changeId: p.change_id, finishedAt: num(p.finished_at), patch: p.patch || '', events: p.events }; });
  r.get('/v1/admin/promotions/:id/events', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const p = await promoter.get(params.id);
    if (!p || p.project !== a.project) throw new HttpError(404, 'No such promotion');
    const s = sse(req, res);
    for (const e of p.events) s.send(e.type, e.data);
    if (p.status !== 'running') { s.send('end', {}); s.close(); } else promoter.subscribe(params.id, s, p.events.length);
    return undefined;
  });

  r.get('/v1/admin/requests', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant');
    const f = []; const fa = [];
    if (url.searchParams.get('status')) { f.push(' AND q.status = ?'); fa.push(url.searchParams.get('status')); }
    if (url.searchParams.get('userId')) { f.push(' AND q.user_id = ?'); fa.push(url.searchParams.get('userId')); }
    const lim = listLimit(url, 300); const [ac, aa] = afterClause(url, 'q.created_at', 'q.id');
    const rows = await db.all(`SELECT q.*, u.name AS user_name FROM requests q LEFT JOIN users u ON u.project = q.project AND u.id = q.user_id WHERE q.project = ?${tu}${f.join('')}${ac} ORDER BY q.created_at DESC, q.id DESC LIMIT ?`, a.project, ...args, ...fa, ...aa, lim + 1);
    const { items, nextAfter } = pageOf(rows, lim, 'created_at');
    return { requests: items.map(requestOut), nextAfter };
  });
  r.patch('/v1/admin/requests/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    if (!['open', 'planned', 'done', 'declined', 'suggested'].includes(body.status)) throw new HttpError(400, 'Bad status');
    const [tu, args] = tq(a, 'tenant');
    await db.run(`UPDATE requests SET status = ? WHERE id = ? AND project = ?${a.tenant ? ` AND user_id IN (SELECT id FROM users WHERE project = requests.project${tu})` : ''}`, body.status, params.id, a.project, ...args);
    return { ok: true };
  });

  r.get('/v1/admin/runs', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant');
    const f = []; const fa = [];
    for (const [k, col] of [['userId', 'r.user_id'], ['kind', 'r.kind'], ['status', 'r.status'], ['changeId', 'r.change_id']]) if (url.searchParams.get(k)) { f.push(` AND ${col} = ?`); fa.push(url.searchParams.get(k)); }
    const lim = listLimit(url, 200); const [ac, aa] = afterClause(url, 'r.started_at', 'r.id');
    const rows = await db.all(`SELECT r.id, r.kind, r.status, r.prompt, r.error, r.cost_usd, r.turns, r.model, r.started_at, r.finished_at, r.change_id, r.user_id, u.name AS user_name, c.title AS change_title FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id LEFT JOIN changes c ON c.id = r.change_id WHERE r.project = ?${tu}${f.join('')}${ac} ORDER BY r.started_at DESC, r.id DESC LIMIT ?`, a.project, ...args, ...fa, ...aa, lim + 1);
    const { items, nextAfter } = pageOf(rows, lim, 'started_at');
    return { runs: items.map(runOut), nextAfter };
  });
  r.get('/v1/admin/runs/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const rec = await runs.record(params.id);
    if (!rec || rec.project !== a.project) throw new HttpError(404, 'No such run');
    const who = await userRow(rec.project, rec.user_id);
    if (a.tenant && (!who || who.tenant !== a.tenant)) throw new HttpError(404, 'No such run');
    const live = runs.get(params.id);
    return { ...runOut({ ...rec, user_name: who ? who.name : null }), project: rec.project, provider: rec.provider || null, inputTokens: num(rec.input_tokens), outputTokens: num(rec.output_tokens), requestId: rec.request_id || null, instanceId: rec.instance_id || null, events: live ? live.events : pj(rec.events, []) };
  });

  r.get('/v1/admin/functions', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tc, args] = tq(a, 'c.tenant');
    const fns = [];
    for (const c of await db.all(`SELECT c.id, c.title, c.user_id, c.scope, c.enabled, v.server FROM changes c JOIN versions v ON v.change_id = c.id AND v.version = c.current_version WHERE c.project = ? AND c.status != 'draft'${tc} AND v.server IS NOT NULL AND v.server != '[]' LIMIT 2000`, a.project, ...args)) {
      for (const f of pj(c.server, []) || []) fns.push({ changeId: c.id, changeTitle: c.title, userId: c.user_id, scope: c.scope, enabled: !!c.enabled, name: f.name, description: f.description, schedule: f.schedule || null });
    }
    const lim = listLimit(url, 100); const [ac, aa] = afterClause(url, 'f.at', 'f.id');
    const recent = await db.all(`SELECT f.*, c.title AS change_title FROM fn_runs f LEFT JOIN changes c ON c.id = f.change_id WHERE f.project = ?${tc}${ac} ORDER BY f.at DESC, f.id DESC LIMIT ?`, a.project, ...args, ...aa, lim + 1);
    const { items, nextAfter } = pageOf(recent, lim, 'at');
    return { functions: fns, schedules: functions.listSchedules(a.project), recent: items.map(fnRunOut), nextAfter };
  });
  r.post('/v1/admin/functions/run', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    const c = await adminChange(a, String(body.changeId || ''));
    await audit(a, 'function.run', c.id, { name: body.name });
    return functions.invoke({ project: a.project, userId: c.user_id, changeId: c.id, name: String(body.name || ''), input: body.input ?? null, trigger: 'owner' });
  });
  r.get('/v1/admin/outbox', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant');
    const uf = url.searchParams.get('userId');
    const lim = listLimit(url, 100); const [ac, aa] = afterClause(url, 'o.created_at', 'o.id');
    const rows = await db.all(`SELECT o.* FROM outbox o LEFT JOIN users u ON u.project = o.project AND u.id = o.user_id WHERE o.project = ?${tu}${uf ? ' AND o.user_id = ?' : ''}${ac} ORDER BY o.created_at DESC, o.id DESC LIMIT ?`, a.project, ...args, ...(uf ? [uf] : []), ...aa, lim + 1);
    const { items, nextAfter } = pageOf(rows, lim, 'created_at');
    return { emails: items.map(outboxOut), nextAfter };
  });
  // ---------- one person's data: export and erasure (access and deletion requests) ----------
  // Owners limited to a tenant reach only people of that tenant. Erasure removes the person, their own changes and
  // stored data, their requests, runs, notifications, emails and function logs; changes they applied for everyone
  // stay (they belong to the app) without their name, and the data-access log keeps its entries anonymised.
  // A person by id. With the admin token, someone whose users row is gone (erased while a tab stayed open, then
  // writing again) can still be found, so what they left can be exported and erased too.
  const personFor = async (a, id, { orphans = false } = {}) => {
    const u = await db.get('SELECT * FROM users WHERE project = ? AND id = ?', a.project, id);
    if (u && !(a.tenant && u.tenant !== a.tenant)) return u;
    if (!u && orphans && (a.admin || a.adminRole) && typeof id === 'string' && id) {
      for (const t of ['store', 'runs', 'requests', 'notifications', 'hidden']) if (await db.get(`SELECT 1 AS x FROM ${t} WHERE project = ? AND user_id = ? LIMIT 1`, a.project, id)) return { id, project: a.project, name: null, email: null, tenant: null, orphan: true };
      if (await db.get('SELECT 1 AS x FROM health WHERE user_id = ? LIMIT 1', id)) return { id, project: a.project, name: null, email: null, tenant: null, orphan: true };
    }
    throw new HttpError(404, 'No such person');
  };
  // the health reports a person sent (also for changes deleted since) and the page snapshots they supplied
  // (by the health_user index: a person's reports, then those of this project or of changes deleted since)
  const healthOf = async (project, uid) => {
    const rows = await db.all('SELECT h.change_id, h.version, h.status, h.details, h.url, h.at, c.project AS c_project FROM health h LEFT JOIN changes c ON c.id = h.change_id WHERE h.user_id IN (?, ?) ORDER BY h.at', uid, `check:${uid}`);
    return rows.filter((h) => h.c_project == null || h.c_project === project);
  };
  // Snapshots a person supplied: the supplied_by column (indexed); older rows kept it inside the context JSON, read
  // until the one-time move to the column has run (legacyKv).
  const snapshotsSuppliedBy = async (project, uid) => {
    const rows = (await db.all('SELECT s.change_id, s.url, s.context, s.at, s.supplied_by, s.supplied_by_owner FROM snapshots s JOIN changes c ON c.id = s.change_id WHERE s.supplied_by = ? AND c.project = ?', uid, project)).filter((x) => snapshotSupplier(x).by === uid);
    if (await legacyReads()) {
      for (const x of await db.all("SELECT s.change_id, s.url, s.context, s.at, s.supplied_by, s.supplied_by_owner FROM snapshots s JOIN changes c ON c.id = s.change_id WHERE c.project = ? AND s.context LIKE ? ESCAPE '\\'", project, `%"suppliedBy":${JSON.stringify(uid).replace(/[\\%_]/g, '\\$&')}%`)) if (snapshotSupplier(x).by === uid && !rows.some((r2) => r2.change_id === x.change_id)) rows.push(x);
    }
    return rows;
  };
  // Who supplied a page snapshot. This version writes it in the columns and the JSON; a 0.4.x server (during a rolling
  // upgrade) replaces the JSON, with its own suppliedBy, and leaves the columns. So the JSON says who, and an owner's
  // trust holds only when the columns agree.
  function snapshotSupplier(snap, ctx = pj(snap.context, {}) || {}) {
    const jb = typeof ctx.suppliedBy === 'string' ? ctx.suppliedBy : null;
    if (jb == null) return { by: snap.supplied_by || null, owner: false };
    return { by: jb, owner: !!ctx.suppliedByOwner && (snap.supplied_by == null || (snap.supplied_by === jb && !!snap.supplied_by_owner)) };
  }
  r.get('/v1/admin/users/:id/export', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const u = await personFor(a, params.id, { orphans: true });
    const own = await db.all("SELECT * FROM changes WHERE project = ? AND user_id = ? AND scope = 'user'", a.project, u.id);
    const out = {
      exportedAt: Date.now(), exportedAtIso: new Date().toISOString(), project: a.project,
      person: { id: u.id, name: u.name, email: u.email, owner: !!u.owner, anonymous: !!u.anonymous, timezone: u.timezone, tenant: u.tenant || null, claims: pj(u.claims, null), firstSeen: u.first_seen, lastSeen: u.last_seen },
      changes: await Promise.all(own.map(async (c) => ({ id: c.id, title: c.title, request: c.intent, summary: c.summary, status: c.status, enabled: !!c.enabled, createdAt: c.created_at, updatedAt: c.updated_at, versions: (await changes.allVersions(c.id)).map((v) => ({ version: v.version, routes: v.routes, css: v.css, js: v.js, summary: v.summary, reason: v.reason, createdAt: v.createdAt || v.created_at })) }))),
      pageSnapshots: (() => { const seen = new Set(); return []; })(),
      healthReports: (await healthOf(a.project, u.id)).map((x) => ({ changeId: x.change_id, version: x.version, status: x.status, details: pj(x.details, null), url: x.url, at: x.at })),
      hiddenChanges: (await db.all('SELECT change_id FROM hidden WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => x.change_id),
      storedData: (await db.all('SELECT change_id, key, value, updated_at FROM store WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ changeId: x.change_id, key: x.key, value: pj(x.value, x.value), updatedAt: x.updated_at })),
      requests: (await db.all('SELECT text, url, status, created_at FROM requests WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ text: x.text, url: x.url, status: x.status, createdAt: x.created_at })),
      runs: (await db.all('SELECT id, kind, prompt, status, error, cost_usd, started_at, finished_at FROM runs WHERE project = ? AND user_id = ? ORDER BY started_at', a.project, u.id)).map((x) => ({ id: x.id, kind: x.kind, request: x.prompt, status: x.status, error: x.error, costUsd: x.cost_usd, startedAt: x.started_at, finishedAt: x.finished_at })),
      notifications: (await db.all('SELECT title, body, source, read, created_at FROM notifications WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ title: x.title, body: x.body, source: x.source, read: !!x.read, createdAt: x.created_at })),
      emails: (await db.all('SELECT to_addr, subject, text, status, created_at FROM outbox WHERE project = ? AND user_id = ?', a.project, u.id)).map((x) => ({ to: x.to_addr, subject: x.subject, text: x.text, status: x.status, createdAt: x.created_at })),
      functionRuns: (await db.all('SELECT name, trigger, status, at FROM fn_runs WHERE project = ? AND user_id = ? ORDER BY at DESC LIMIT 5000', a.project, u.id)).map((x) => ({ name: x.name, trigger: x.trigger, status: x.status, at: x.at })),
      dataAccess: (await db.all('SELECT connector, op, tables, rows, at FROM data_log WHERE project = ? AND user_id = ? ORDER BY at DESC LIMIT 5000', a.project, u.id)).map((x) => ({ connector: x.connector, op: x.op, tables: x.tables, rows: x.rows, at: x.at })),
    };
    // page snapshots: of their own changes, and those they supplied for changes for everyone
    const snaps = new Map();
    for (const c of own) { const x = await db.get('SELECT change_id, url, context, at FROM snapshots WHERE change_id = ?', c.id); if (x) snaps.set(x.change_id, x); await db.pause(); }
    for (const x of await snapshotsSuppliedBy(a.project, u.id)) snaps.set(x.change_id, x);
    out.pageSnapshots = Array.from(snaps.values()).map((x) => { const ctx = pj(x.context, null); if (ctx) { delete ctx.suppliedBy; delete ctx.suppliedByOwner; } return { changeId: x.change_id, url: x.url, context: ctx, at: x.at }; });
    await audit(a, 'export person', u.id);
    res.setHeader('Content-Disposition', `attachment; filename="liquid-${a.project}-${u.id.replace(/[^\w.-]/g, '_')}.json"`);
    return out;
  });
  // Someone left or lost their role: their stored owner status and claims are dropped and their scheduled changes
  // switched off on every server (the next sign-in, if any, records them afresh). For SCIM or offboarding scripts.
  r.post('/v1/admin/users/:id/deprovision', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const u = await personFor(a, params.id);
    const r2 = await functions.deprovision(a.project, u.id);
    // their sessions (owner flag included) end everywhere now, not when they expire
    await revoke(a.project, u.id);
    await audit(a, 'person.deprovision', u.id);
    hook(a.project, 'person.deprovisioned', a, null, { person: u.id, tenant: u.tenant || null });
    return withWarnings({ ok: true, ...(r2 && typeof r2 === 'object' ? r2 : {}) }, 'deprovision');
  });
  r.delete('/v1/admin/users/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); const u = await personFor(a, params.id, { orphans: true });
    const out = await erasePerson(a, u);
    return { ok: true, erased: u.id, changes: out.changes };
  });
  // Erasing one person (also one by one for a tenant's offboarding).
  // scrub: false when the caller scrubs a batch of people at once afterwards (scrubPeople)
  async function erasePerson(a, u, { scrub = true } = {}) {
    // sessions still open in a tab end now, so nothing new is written under this id after the erase
    await revoke(a.project, u.id);
    for (const run of await db.all("SELECT id FROM runs WHERE project = ? AND user_id = ? AND status IN ('queued','running','waiting')", a.project, u.id)) await runs.cancel(run.id).catch(() => {});
    const own = await db.all("SELECT id FROM changes WHERE project = ? AND user_id = ? AND scope = 'user'", a.project, u.id);
    // Before anything is removed: the changes whose health this person reported (their page snapshots may hold what
    // was on their screen; a snapshot is only a repair aid and is taken again at the next report).
    const reported = Array.from(new Set((await healthOf(a.project, u.id)).map((x) => x.change_id)));
    const ownIds = own.map((c) => c.id);
    const supplied = (await snapshotsSuppliedBy(a.project, u.id)).map((x) => x.change_id);
    // (other requests get a turn between steps: an erasure of someone with years of data must not stall the server)
    for (const cid of new Set([...ownIds, ...reported, ...supplied])) { await db.run('DELETE FROM snapshots WHERE change_id = ?', cid); await db.pause(); }
    for (const cid of ownIds) { await db.run('DELETE FROM health WHERE change_id = ?', cid); await db.pause(); }
    // their reports everywhere, including for changes deleted since (in batches, by the health_user index)
    let lastHealthId = 0;
    for (let more = true; more;) {
      const rows = await db.all('SELECT h.id, c.project AS c_project FROM health h LEFT JOIN changes c ON c.id = h.change_id WHERE h.user_id IN (?, ?) AND h.id > ? ORDER BY h.id LIMIT 2000', u.id, `check:${u.id}`, lastHealthId);
      const ids = rows.filter((h) => h.c_project == null || h.c_project === a.project).map((h) => h.id);
      for (let i = 0; i < ids.length; i += 500) { const part = ids.slice(i, i + 500); await db.run(`DELETE FROM health WHERE id IN (${part.map(() => '?').join(', ')})`, ...part); await db.pause(); }
      if (rows.length) lastHealthId = rows[rows.length - 1].id;
      more = rows.length >= 2000;
    }
    for (const c of own) { await functions.unschedule(c.id).catch(() => {}); await changes.remove(c.id); await db.pause(); }
    // each table by the (project, user_id) indexes, in batches
    for (const t of ['store', 'hidden', 'runs', 'requests', 'notifications', 'outbox', 'fn_runs', 'presence']) { await db.run(`DELETE FROM ${t} WHERE project = ? AND user_id = ?`, a.project, u.id); await db.pause(); }
    await db.run("UPDATE data_log SET user_id = 'erased' WHERE project = ? AND user_id = ?", a.project, u.id); await db.pause();
    const authored = await db.all("SELECT id, project, tenant, scope, user_id FROM changes WHERE project = ? AND user_id = ? AND scope = 'global'", a.project, u.id);
    await db.tx(async (q) => {
      await q.run("UPDATE changes SET user_id = 'erased', updated_at = ? WHERE project = ? AND user_id = ? AND scope = 'global'", now(), a.project, u.id);
      await q.run('DELETE FROM users WHERE project = ? AND id = ?', a.project, u.id);
    });
    for (const c of authored) pushChange(c); // their name leaves the lists browsers hold
    // Their id leaves the audit log and the hook outbox too (as actor, target, in details and texts). The erasure is
    // recorded under a pseudonym (the first 16 hex digits of the id's SHA-256), so it can be checked by someone who
    // knows the id. The person.erased hook carries the id once, for receivers to erase it too.
    if (scrub) await scrubPeople(a.project, [u.id]);
    const pseudonym = crypto.createHash('sha256').update(String(u.id)).digest('hex').slice(0, 16);
    await audit(a, 'erase person', 'erased', { changes: own.length, person: pseudonym });
    hook(a.project, 'person.erased', a, null, { person: u.id, pseudonym, changes: own.length });
    return { changes: own.length };
  }
  // Replaces people's ids with "erased" wherever the audit log and the hook outbox keep them: one pass over the
  // project's entries (a page at a time, by the (project, at) index, the event loop getting a turn between pages)
  // however many people (a tenant's offboarding scrubs a batch at once instead of one scan per person).
  async function scrubPeople(project, ids) {
    ids = Array.from(new Set(ids.map(String).filter(Boolean))); if (!ids.length) return;
    const set = new Set(ids);
    const words = ids.map((id) => new RegExp(`(^|[^\\w@.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\w@.-])`, 'g'));
    const mentions = (txt) => !!txt && ids.some((id) => String(txt).includes(id));
    const scrub = (v) => (set.has(v) ? 'erased' : Array.isArray(v) ? v.map(scrub) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)])) : typeof v === 'string' && mentions(v) ? words.reduce((x, re) => x.replace(re, '$1erased'), v) : v);
    for (let at = -1, after = ''; ;) {
      const rows = await db.all('SELECT id, at, actor, target, detail FROM liquid_audit WHERE project = ? AND (at > ? OR (at = ? AND id > ?)) ORDER BY at, id LIMIT 1000', project, at, at, after);
      for (const r2 of rows) {
        if (!(set.has(r2.actor) || set.has(r2.target) || mentions(r2.detail))) continue;
        await db.run(`UPDATE liquid_audit SET actor = ?, target = ?, detail = ?${auditColumns && set.has(r2.actor) ? ', ip = NULL' : ''} WHERE id = ?`, set.has(r2.actor) ? 'erased' : r2.actor, set.has(r2.target) ? 'erased' : r2.target, j(scrub(pj(r2.detail, {}))), r2.id);
      }
      await db.pause();
      if (rows.length < 1000) break;
      at = rows[rows.length - 1].at; after = rows[rows.length - 1].id;
    }
    for (let after = ''; ;) {
      const rows = await db.all('SELECT id, body FROM hook_outbox WHERE project = ? AND id > ? ORDER BY id LIMIT 1000', project, after);
      for (const r2 of rows) { if (!mentions(r2.body)) continue; const b2 = pj(r2.body, null); if (b2) await db.run('UPDATE hook_outbox SET body = ? WHERE id = ?', JSON.stringify(scrub(b2)), r2.id); }
      await db.pause();
      if (rows.length < 1000) break;
      after = rows[rows.length - 1].id;
    }
  }
  // People: the most recently seen 500 (as before), or every one a page at a time by id: ?limit=&after=<id> answers
  // { users, nextAfter } (nextAfter null on the last page).
  r.get('/v1/admin/users', async (req, res, { url }) => {
    const a = authAdmin(req, url); let [tu, args] = tq(a, 'u.tenant');
    const cols = "u.*, (SELECT COUNT(*) FROM changes c WHERE c.project = u.project AND c.user_id = u.id AND c.status != 'draft' AND c.scope = 'user') AS changes";
    const lim = listLimit(url, 500);
    if (!a.tenant && url.searchParams.get('tenant')) { tu += ' AND u.tenant = ?'; args.push(url.searchParams.get('tenant')); }
    const raw = url.searchParams.get('after');
    // Most recently seen first, by default. lastSeen changes while you page, so a complete walk (an export, a sync) uses
    // ?order=id: by id, which never moves. (Round 6's ?after=<a person's id> or ?after= is id order too.)
    const byId = url.searchParams.get('order') === 'id';
    if (byId || (raw != null && !decCursor(raw))) {
      const c = raw ? decCursor(raw) : null; const from = c ? String(c[1]) : raw || '';
      const rows = await db.all(`SELECT ${cols} FROM users u WHERE u.project = ?${tu} AND u.id > ? ORDER BY u.id LIMIT ?`, a.project, ...args, from, lim + 1);
      const more = rows.length > lim; const items = rows.slice(0, lim); const last = items[items.length - 1];
      return { users: items.map(userOut), nextAfter: more && last ? (byId ? encCursor([last.id, last.id]) : last.id) : null };
    }
    const [ac, aa] = afterClause(url, 'COALESCE(u.last_seen, 0)', 'u.id');
    const rows = await db.all(`SELECT ${cols}, COALESCE(u.last_seen, 0) AS seen_key FROM users u WHERE u.project = ?${tu}${ac} ORDER BY COALESCE(u.last_seen, 0) DESC, u.id DESC LIMIT ?`, a.project, ...args, ...aa, lim + 1);
    const { items, nextAfter } = pageOf(rows, lim, 'seen_key');
    return { users: items.map(userOut), nextAfter };
  });

  // ---------- offboarding: a whole tenant, a whole project ----------
  // Background jobs (GET /v1/admin/jobs/:id says how far: { status, done, total, error }), admin role only, audited.
  // A tenant: every person of it is erased like one person, then the tenant's changes for everyone go.
  r.delete('/v1/admin/tenants/:tenant', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); needAdminRole(a);
    const tenant = String(params.tenant);
    if (a.tenant && a.tenant !== tenant) throw new HttpError(403, 'This credential is for another tenant');
    const job = await startJob(a, 'tenant.erase', { tenant }, async (progress) => {
      const count = async (t) => Number(((await db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE project = ? AND tenant = ?`, a.project, tenant)) || {}).n || 0);
      const total = (await count('users')) + (await count('changes'));
      let done = 0; let people = 0; let removed = 0;
      for (let after = ''; ;) {
        const batch = await db.all('SELECT * FROM users WHERE project = ? AND tenant = ? AND id > ? ORDER BY id LIMIT 100', a.project, tenant, after);
        for (const u of batch) { await erasePerson({ ...a, tenant }, u, { scrub: false }); people++; done++; await progress(done, total); }
        await scrubPeople(a.project, batch.map((u) => u.id));
        if (batch.length < 100) break;
        after = batch[batch.length - 1].id;
      }
      for (;;) {
        const batch = await db.all('SELECT id, project, tenant, scope, user_id FROM changes WHERE project = ? AND tenant = ? LIMIT 200', a.project, tenant);
        for (const c of batch) { await functions.unschedule(c.id).catch(() => {}); await changes.remove(c.id); pushChange(c); removed++; done++; await db.pause(); }
        await progress(done, total);
        if (batch.length < 200) break;
      }
      await audit(a, 'tenant.erase', tenant, { people, changes: removed });
      return { done, total, people, changes: removed };
    });
    await audit(a, 'tenant.erase.start', tenant, { job: job.jobId });
    res.statusCode = 202;
    return { job: job.jobId, ...job };
  });
  // A project: its changes, people, runs, reports, logs and bookkeeping keys (the audit log stays unless ?audit=delete).
  // ?confirm=<project id> must repeat it.
  r.delete('/v1/admin/projects/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url); needAdminRole(a);
    const project = String(params.id);
    if (url.searchParams.get('confirm') !== project) throw new HttpError(400, `Deleting a project is permanent: repeat its id as ?confirm=${project}`);
    if (a.projects && !a.projects.includes(project)) throw new HttpError(403, `This credential doesn't reach project "${project}"`);
    const dropAudit = url.searchParams.get('audit') === 'delete';
    const actor = { ...a, project };
    const job = await startJob(actor, 'project.delete', { project, audit: dropAudit ? 'delete' : 'keep' }, async (progress) => {
      const total = Number(((await db.get('SELECT COUNT(*) AS n FROM changes WHERE project = ?', project)) || {}).n || 0);
      let done = 0;
      for (;;) {
        const batch = await db.all('SELECT id FROM changes WHERE project = ? LIMIT 200', project);
        for (const c of batch) { await functions.unschedule(c.id).catch(() => {}); await changes.remove(c.id); done++; await db.pause(); }
        await progress(done, total);
        if (batch.length < 200) break;
      }
      // rows with an id go a batch at a time; the others in one statement each
      if (dropAudit) await auditKeepHigh();
      for (const t of ['runs', 'requests', 'notifications', 'outbox', 'fn_runs', 'data_log', 'promotions', 'hook_outbox', ...(dropAudit ? ['liquid_audit'] : [])]) {
        for (;;) { const r2 = await db.run(`DELETE FROM ${t} WHERE id IN (SELECT id FROM ${t} WHERE project = ? LIMIT 2000)`, project); await db.pause(); if (r2.changes < 2000) break; }
      }
      await db.run("DELETE FROM jobs WHERE project = ? AND status <> 'running'", project);
      for (const t of ['store', 'hidden', 'presence', 'users', 'liquid_revocations']) { await db.run(`DELETE FROM ${t} WHERE project = ?`, project); await db.pause(); }
      await db.run('DELETE FROM settings WHERE scope = ?', project).catch(() => {});
      await settings.reload().catch(() => {});
      // kv keys of this project only: another project's id may begin with "<this id>:" (import:<project>:… is
      // ambiguous there, so keys of such projects are left alone; audit:<project>:<time>:<id> parses exactly)
      const others = new Set([...Object.keys(cfg.projects || {}), cfg.project, ...(await db.all('SELECT DISTINCT project FROM users UNION SELECT DISTINCT project FROM changes')).map((x) => x.project)].filter((x) => x && x !== project && x.startsWith(`${project}:`)));
      for (const pre of [`import:${project}:`, ...(dropAudit ? [`audit:${project}:`] : [])]) {
        for (let after = ''; ;) {
          const rows = await db.all(`SELECT key FROM kv WHERE ${kvPrefixWhere} ORDER BY key LIMIT 1000`, ...kvPrefixArgs(pre, after));
          const mine = rows.map((x) => x.key).filter((k) => (pre.startsWith('audit:') ? (k.match(/^audit:(.*):(\d{15}):([^:]+)$/) || [])[1] === project : !Array.from(others).some((o) => k.startsWith(`import:${o}:`))));
          for (let i = 0; i < mine.length; i += 200) { const part = mine.slice(i, i + 200); await db.run(`DELETE FROM kv WHERE key IN (${part.map(() => '?').join(', ')})`, ...part); }
          await db.pause();
          if (rows.length < 1000) break;
          after = rows[rows.length - 1].key;
        }
      }
      await db.run('DELETE FROM kv WHERE key = ?', `paused:${project}`);
      await db.run('DELETE FROM kv WHERE key = ?', `environment:${project}`); // (hook-seq:<project> stays: hook seq never goes back)
      paused.delete(project); changes.forget(project); cfgCache.delete(project); merged.delete(project);
      await audit(actor, 'project.delete', project, { changes: done, audit: dropAudit ? 'deleted' : 'kept' });
      return { done: total, total, changes: done };
    });
    await audit(actor, 'project.delete.start', project, { job: job.jobId });
    res.statusCode = 202;
    return { job: job.jobId, ...job };
  });
  // The audit log, newest first, a page at a time (?limit=, then ?before=<nextBefore>, an opaque cursor); a tenant's
  // owners page through their own entries only (by the (project, tenant, at) index, however many other tenants' entries
  // there are). Entries older servers wrote into kv (audit:<project>:<time>:<id>) are merged in until they are moved.
  // ?after=<id>: oldest first, the entries after that one ({ entries, nextAfter }), for following the log (a SIEM).
  // ?project=*: every project (an admin token or admin role for every project).
  r.get('/v1/admin/audit', async (req, res, { url }) => {
    const a = authAdmin(req, url, { allowAll: true });
    const want = Math.min(Math.max(Number(url.searchParams.get('limit')) || 300, 1), 1000);
    const all = a.project === '*';
    const where = []; const args = [];
    if (!all) { where.push('project = ?'); args.push(a.project); }
    if (a.tenant) { where.push('tenant = ?'); args.push(a.tenant); }
    const cols = `id, project, tenant, at, action, target, actor, detail${auditColumns ? ', request_id, ip' : ''}`;
    const shape = (r2) => auditEntry(all ? { ...r2, project_all: true } : r2);
    const afterId = url.searchParams.get('after');
    if (afterId) {
      // In the order entries were written (SQLite's rowid, PostgreSQL's seq column when there is one; time and id
      // otherwise), and only up to the first one younger than 2 seconds: a write still being committed (or one from a
      // server whose clock is a little behind) can then not be skipped by a reader that saw a later one.
      // The cursor (nextAfter) is a position, not an entry: "s:<seq>" (or "t:<at>:<id>"), so it still works after the
      // entry it came from was pruned. after=start (or 0) begins at the first entry; an entry's id still works.
      const seqCol = db.dialect === 'sqlite' ? 'rowid' : auditSeq ? 'seq' : null;
      const settle = now() - 2000;
      const unknown = () => new HttpError(400, 'Unknown "after" cursor: pass a nextAfter, an entry id, or "start"', { code: 'bad-request' });
      const fromStart = afterId === 'start' || afterId === '0';
      let rows;
      if (seqCol) {
        let pos = null;
        if (fromStart) pos = 0;
        else if (/^s:\d+$/.test(afterId)) pos = Number(afterId.slice(2));
        else { const ref = await db.get(`SELECT ${seqCol} AS s FROM liquid_audit WHERE id = ?`, afterId); if (ref) pos = Number(ref.s); }
        if (pos == null) throw unknown();
        // past every entry ever written (a cursor from another database, or one restored from an older backup)
        if (pos > 0) {
          const top = db.dialect === 'sqlite' ? await auditHwm() : await pgAuditTop();
          if (pos > top) {
            throw new HttpError(409, 'This cursor is past the end of this audit log (another database, or one restored from an older backup): start again with after=start', { code: 'cursor-ahead' });
          }
        }
        rows = await db.all(`SELECT ${cols}, ${seqCol} AS s FROM liquid_audit WHERE ${[...where, `${seqCol} > ?`].join(' AND ')} ORDER BY ${seqCol} ASC LIMIT ?`, ...args, pos, want);
      } else {
        let ref = null;
        if (fromStart) ref = { at: -1, id: '' };
        else { const m = afterId.match(/^(?:t:)?(\d{1,15}):([\w-]+)$/); if (m) ref = { at: Number(m[1]), id: m[2] }; else ref = await db.get('SELECT at, id FROM liquid_audit WHERE id = ?', afterId); }
        if (!ref) throw unknown();
        rows = await db.all(`SELECT ${cols} FROM liquid_audit WHERE ${[...where, '(at > ? OR (at = ? AND id > ?))'].join(' AND ')} ORDER BY at ASC, id ASC LIMIT ?`, ...args, ref.at, ref.at, ref.id, want);
      }
      const young = rows.findIndex((r2) => Number(r2.at) > settle);
      const kept = young < 0 ? rows : rows.slice(0, young);
      const last = kept[kept.length - 1];
      const entries = kept.map(({ s: _s, ...r2 }) => shape(r2));
      return { entries, nextAfter: last ? (seqCol ? `s:${last.s}` : `t:${last.at}:${last.id}`) : afterId };
    }
    const raw = url.searchParams.get('before') || '';
    const m = raw.match(/^(?:audit:.*:)?(\d{1,15}):([\w-]+)$/);
    const before = m ? { at: Number(m[1]), id: m[2] } : null;
    const rows = await db.all(`SELECT ${cols} FROM liquid_audit${where.length || before ? ' WHERE ' : ''}${[...where, ...(before ? ['(at < ? OR (at = ? AND id < ?))'] : [])].join(' AND ')} ORDER BY at DESC, id DESC LIMIT ?`,
      ...args, ...(before ? [before.at, before.at, before.id] : []), want + 1);
    let entries = rows.map((r2) => ({ ...shape(r2), _id: r2.id }));
    if (!all && !(await legacyKvMoved())) {
      const inTable = new Set(entries.map((e) => e._id));
      const prefix = `audit:${a.project.replace(/[\\%_]/g, '\\$&')}:%`;
      const bound = before ? `audit:${a.project}:${String(before.at).padStart(15, '0')}:${before.id}` : null;
      for (let after = bound, scanned = 0, got = 0; got <= want && scanned < 20000;) {
        const kvRows = await db.all(`SELECT key, value FROM kv WHERE key LIKE ? ESCAPE '\\'${after ? ' AND key < ?' : ''} ORDER BY key DESC LIMIT 500`, prefix, ...(after ? [after] : []));
        // (an entry copied into the table while older servers are up is in both places: the table's copy is kept)
        for (const r2 of kvRows) { scanned++; const e = pj(r2.value); const kid = r2.key.split(':').pop(); if (e && (!a.tenant || e.tenant === a.tenant) && !inTable.has(kid)) { entries.push({ id: kid, requestId: null, ip: null, ...e, _id: kid }); got++; } }
        if (kvRows.length < 500) break;
        after = kvRows[kvRows.length - 1].key;
      }
      entries.sort((x, y) => y.at - x.at || (y._id < x._id ? -1 : y._id > x._id ? 1 : 0));
    }
    const more = entries.length > want;
    entries = entries.slice(0, want);
    const last = entries[entries.length - 1];
    return { entries: entries.map(({ _id, ...e }) => e), nextBefore: more && last ? `${last.at}:${last._id}` : null };
  });
  r.get('/v1/admin/status', async (req, res, { url }) => {
    const a = authAdmin(req, url);
    return { version: VERSION, project: a.project, storage: db.label, servers: (await cluster.servers()).map(serverOut), olderServers: await olderServers(), thisServer: cluster.id, instantMessages: db.shared ? cluster.listening : null, schedules: functions.countSchedules(a.project), scheduledTotal: scheduled, ...aiInfo(a.project, { problem: false }), paused: pausedFor(a.project), basePath: base || null, publicUrl: publicBase(req) };
  });

  // Owner and admin actions (and Liquid's own, for automatic steps), in the liquid_audit table.
  // Each entry has an id, who (admin:<name>, a person's id, or liquid), the request id and client address of the request
  // that did it, and the tenant. Hooks whose events include "audit" (or "audit.*", or "audit.<action>") get every entry,
  // for a SIEM. (request_id / ip columns when the database has them; inside the detail otherwise.)
  const auditColumns = await db.get('SELECT request_id, ip FROM liquid_audit LIMIT 1').then(() => true, () => false);
  const auditSeq = db.dialect === 'postgres' && await db.get('SELECT seq FROM liquid_audit LIMIT 1').then(() => true, () => false);
  const auditEntry = (r2) => {
    const d = pj(r2.detail, {}) || {}; const requestId = r2.request_id || d._requestId || null; const ip = r2.ip || d._ip || null;
    delete d._requestId; delete d._ip;
    return { id: r2.id, at: r2.at, action: r2.action, target: r2.target, by: r2.actor, tenant: r2.tenant || null, ...(r2.project_all ? { project: r2.project } : {}), requestId, ip, detail: d };
  };
  // SQLite: the follow cursor (s:<rowid>) must never be overtaken by a reused rowid. SQLite gives a new row the largest
  // rowid + 1, so once the newest rows are deleted (retention emptying the table, a project deleted with its audit log)
  // their rowids would come again. The audit log's rows get their rowid from a high-water mark instead: the largest ever
  // given, kept in kv audit-rowid-hwm whenever rows are deleted (auditKeepHigh, before each delete).
  let auditHwmP = null;
  // (a failed read is not kept: the next audit entry reads again, instead of every later one failing too)
  const auditHwm = () => (auditHwmP ??= (async () => Math.max(Number(((await db.get('SELECT MAX(rowid) AS m FROM liquid_audit')) || {}).m) || 0, Number(await db.kvGet('audit-rowid-hwm')) || 0))().catch((e) => { auditHwmP = null; throw e; }));
  const auditRowid = async () => { if (db.dialect !== 'sqlite') return null; const h = await auditHwm(); const next = h + 1; auditHwmP = Promise.resolve(next); return next; };
  // PostgreSQL: the seq column's sequence never gives a number twice; the largest given is its last_value
  const pgAuditTop = async () => {
    try { const sq = (await db.get("SELECT pg_get_serial_sequence('liquid_audit', 'seq') AS s")).s; if (sq) return Number((await db.get(`SELECT last_value AS v FROM ${sq}`)).v) || 0; } catch (_) {}
    return Number(((await db.get('SELECT MAX(seq) AS m FROM liquid_audit')) || {}).m) || 0;
  };
  const auditKeepHigh = async () => { if (db.dialect !== 'sqlite') return; const m = Number(((await db.get('SELECT MAX(rowid) AS m FROM liquid_audit')) || {}).m) || 0; const h = Math.max(await auditHwm(), m); auditHwmP = Promise.resolve(h); await db.kvSet('audit-rowid-hwm', String(h)); };
  async function audit(a, action, target, detail = {}, { hook: sendHook = true } = {}) {
    const entry = { id: uid('aud_'), at: now(), action, target: target == null ? null : String(target), by: who(a), tenant: a.tenant || null, requestId: a.requestId || null, ip: a.ip || null, detail: detail || {} };
    try {
      const rid = await auditRowid();
      if (rid != null) {
        if (auditColumns) await db.run('INSERT INTO liquid_audit (rowid, id, project, tenant, at, action, target, actor, detail, request_id, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', rid, entry.id, a.project, entry.tenant, entry.at, action, entry.target, entry.by, j(entry.detail), entry.requestId, entry.ip);
        else await db.run('INSERT INTO liquid_audit (rowid, id, project, tenant, at, action, target, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', rid, entry.id, a.project, entry.tenant, entry.at, action, entry.target, entry.by, j({ ...entry.detail, ...(entry.requestId ? { _requestId: entry.requestId } : {}), ...(entry.ip ? { _ip: entry.ip } : {}) }));
      } else if (auditColumns) await db.run('INSERT INTO liquid_audit (id, project, tenant, at, action, target, actor, detail, request_id, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', entry.id, a.project, entry.tenant, entry.at, action, entry.target, entry.by, j(entry.detail), entry.requestId, entry.ip);
      else await db.run('INSERT INTO liquid_audit (id, project, tenant, at, action, target, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', entry.id, a.project, entry.tenant, entry.at, action, entry.target, entry.by, j({ ...entry.detail, ...(entry.requestId ? { _requestId: entry.requestId } : {}), ...(entry.ip ? { _ip: entry.ip } : {}) }));
    } catch (e) { log.warn('[liquid] could not write the audit log:', e.message); }
    if (log.event) log.event('info', 'owner action', { project: a.project, action, target: entry.target, by: entry.by, tenant: entry.tenant, requestId: entry.requestId, ip: entry.ip, auditId: entry.id });
    if (sendHook) hook(a.project === '*' ? cfg.project : a.project, 'audit', a, null, { ...entry, project: a.project });
    return entry;
  }

  // ---------- older records ----------
  // Servers of 0.4.x kept the audit log and session revocations as kv keys (audit:…, revoked:…; reading them meant
  // scanning the whole kv table), and who supplied a page snapshot only inside its JSON. One server moves them into
  // their tables, in batches, in the background. During a rolling upgrade the older servers keep writing the old way,
  // so the move runs again every 10 minutes while it still finds anything (or an older server is up), and the old
  // places are read as well until a move finds nothing.
  let legacyMoved = !!legacyDone;
  let legacyFound = legacyFoundAtStart; let legacyCheckedAt = Date.now();
  let olderSeenAt = 0; let olderCheckedAt = 0; let olderList = []; let olderGovList = [];
  // servers below the version whose governance this one has (FEATURE_VERSION, or this server's own if it is older)
  const featureVersion = () => (older(VERSION, FEATURE_VERSION) ? VERSION : FEATURE_VERSION);
  const checkOlder = async () => {
    if (!cluster.shared || Date.now() - olderCheckedAt <= 30000) return;
    olderCheckedAt = Date.now();
    try {
      const all = (await cluster.servers()).filter((x) => x.id !== cluster.id);
      olderList = all.filter((x) => older(x.version, VERSION));
      olderGovList = all.filter((x) => older(x.version, featureVersion()));
      if (olderList.length) olderSeenAt = Date.now();
    } catch (_) {}
  };
  const olderAlive = async () => {
    if (!cluster.shared) return false;
    await checkOlder();
    return Date.now() - olderSeenAt < 120000;
  };
  // The live servers that ignore approvals, rollouts, pauses and deprovisioning (an older version): named in the status
  // view, and in a warning on the answers to those controls (never refused: an emergency control must work).
  const olderServers = async () => { if (!cluster.shared) return []; await checkOlder(); return olderGovList.map((x) => ({ id: x.id, host: x.host, version: x.version })); };
  const IGNORED = {
    approvals: 'approvals (an owner using them applies changes for everyone at once)',
    rollouts: 'rollouts (the browsers they serve get this change for everyone it is for)',
    pause: 'pauses (the browsers they serve keep getting changes)',
    deprovision: 'deprovisioning (this person\'s sessions keep working there until they expire)',
  };
  async function olderWarning(kind) {
    const list = await olderServers().catch(() => []);
    if (!list.length) return null;
    const vers = Array.from(new Set(list.map((x) => `${String(x.version || '?').split('.').slice(0, 2).join('.')}.x`))).join(', ');
    return `${list.length} server${list.length === 1 ? '' : 's'} on ${vers} ${list.length === 1 ? 'ignores' : 'ignore'} ${IGNORED[kind]}: finish the rollout to this version.`;
  }
  const withWarnings = async (out, ...kinds) => { const w = (await Promise.all(kinds.filter(Boolean).map((k) => olderWarning(k)))).filter(Boolean); return w.length ? { ...out, warnings: w } : out; };
  // Read the old places too? (shared state: another server may be the one moving)
  const legacyReads = async () => {
    if (Date.now() - legacyCheckedAt > 60000) {
      legacyCheckedAt = Date.now();
      try { legacyMoved = legacyMoved || !!(await db.kvGet('migrated:kv-v1')); legacyFound = (await db.kvGet('legacy:found')) === '1'; } catch (_) {}
    }
    return !legacyMoved || legacyFound || await olderAlive();
  };
  const legacyKvMoved = async () => !(await legacyReads());
  let lastMoveAt = 0;
  async function moveLegacy({ force = false } = {}) {
    if (!force && !(await db.claim(`migrate:kv-v1:${Math.floor(now() / 600000)}`, cluster.id))) return;
    lastMoveAt = Date.now();
    let found = 0;
    // While a server of an older version is up it still reads the old places (its audit log view, its revocations):
    // they are copied then, and deleted by a pass that finds no older server.
    const keepOld = await olderAlive();
    for (const prefix of ['audit:', 'revoked:']) {
      for (let after = ''; ;) {
        const rows = await db.all(`SELECT key, value FROM kv WHERE ${kvPrefixWhere} ORDER BY key LIMIT 500`, ...kvPrefixArgs(prefix, after));
        if (!rows.length) break;
        found += rows.length;
        // (SQLite: the rowids for this batch are taken before the transaction: nothing may wait on the database inside it)
        const rowids = prefix === 'audit:' && db.dialect === 'sqlite' ? await Promise.all(rows.map(() => auditRowid())) : [];
        await db.tx(async (q) => {
          for (const r2 of rows) {
            if (prefix === 'audit:') {
              const e = pj(r2.value, null); const m = r2.key.match(/^audit:(.*):(\d{15}):([^:]+)$/);
              if (e && m && db.dialect === 'sqlite') await q.run('INSERT INTO liquid_audit (rowid, id, project, tenant, at, action, target, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING', rowids[rows.indexOf(r2)], m[3], m[1], e.tenant || null, Number(e.at) || Number(m[2]), e.action || null, e.target == null ? null : String(e.target), e.by || null, j(e.detail || {}));
              else if (e && m) await q.run('INSERT INTO liquid_audit (id, project, tenant, at, action, target, actor, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING', m[3], m[1], e.tenant || null, Number(e.at) || Number(m[2]), e.action || null, e.target == null ? null : String(e.target), e.by || null, j(e.detail || {}));
            } else {
              let k = null; try { k = JSON.parse(r2.key.slice(8)); } catch (_) {}
              if (Array.isArray(k) && k.length === 2) await q.run('INSERT INTO liquid_revocations (project, user_id, at) VALUES (?, ?, ?) ON CONFLICT (project, user_id) DO UPDATE SET at = CASE WHEN excluded.at > liquid_revocations.at THEN excluded.at ELSE liquid_revocations.at END', String(k[0]), String(k[1]), Number(r2.value) || 0);
            }
            if (!keepOld) await q.run('DELETE FROM kv WHERE key = ?', r2.key);
          }
        });
        after = rows[rows.length - 1].key;
        await db.pause();
        if (rows.length < 500) break;
      }
    }
    // snapshots whose columns are unset (written by an older server) or disagree with the JSON (an older server
    // replaced the snapshot and left the columns): the JSON says who supplied it
    for (let after = ''; ;) {
      const rows = await db.all(`SELECT change_id, context, supplied_by, supplied_by_owner FROM snapshots WHERE change_id > ? AND (supplied_by IS NULL OR (supplied_by = '' AND context LIKE '%"suppliedBy":%') OR (supplied_by <> '' AND context NOT LIKE '%"suppliedBy":"' || supplied_by || '"%')) ORDER BY change_id LIMIT 200`, after);
      for (const r2 of rows) {
        const ctx = pj(r2.context, {}) || {}; const by = typeof ctx.suppliedBy === 'string' ? ctx.suppliedBy : ''; const own = ctx.suppliedByOwner ? 1 : 0;
        if (r2.supplied_by !== by || Number(r2.supplied_by_owner || 0) !== own) { await db.run('UPDATE snapshots SET supplied_by = ?, supplied_by_owner = ? WHERE change_id = ?', by, own, r2.change_id); if (r2.supplied_by != null) found++; else if (by) found++; }
      }
      await db.pause();
      if (rows.length < 200) break;
      after = rows[rows.length - 1].change_id;
    }
    // the 0.4 plain admin token: kept while 0.4 servers may still read it, deleted once a pass finds none of them
    const plain = await db.kvGet('admin_token').catch(() => null);
    if (plain) {
      const older = await olderAlive();
      if (!found && !older && generatedToken) {
        if (sha256(plain) === generatedToken.hash) writeTokenFile(plain);
        await db.run("DELETE FROM kv WHERE key = 'admin_token'").catch(() => {});
        legacyPlainToken = null;
        log.log(`[liquid] the generated admin token is no longer stored in the database (only its hash); it is in ${tokenFile}`);
      } else if (generatedToken && sha256(plain) !== generatedToken.hash) legacyPlainToken = plain;
    }
    await db.kvSet('legacy:found', found ? '1' : '0');
    await db.kvSet('migrated:kv-v1', String(now()));
    legacyMoved = true; legacyFound = !!found; legacyCheckedAt = Date.now();
  }
  // AI budgets can't be enforced for models Liquid has no prices for: said once, at start
  try {
    const unpriced = Array.from(new Set([cfg.project, ...Object.keys(cfg.projects || {})].flatMap((p) => unpricedModelsOf(cfgFor(p) || cfg))));
    const line = unpriced.length && typeof providersModule.unpricedWarning === 'function' ? providersModule.unpricedWarning(unpriced) : null;
    if (line) log.warn(String(line).startsWith('[liquid]') ? line : `[liquid] ${line}`);
  } catch (_) {}
  const legacyTimer = setTimeout(() => { moveLegacy().catch((e) => log.warn(`[liquid] could not move older records: ${e.message}`)); }, Number(process.env.LIQUID_MIGRATE_DELAY_MS ?? 2000));
  legacyTimer.unref?.();
  // Route patterns longer than 256 characters never match (the matcher's limit): changes saved before the limit with
  // such a pattern no longer run there, and are named once at start.
  const longRoutes = setTimeout(async () => {
    try {
      const rows = await db.all(`SELECT c.id, c.project, c.title, v.routes, v.anchors, v.checks FROM changes c JOIN versions v ON v.change_id = c.id AND v.version = c.current_version WHERE c.status IN ('active','broken','repairing','needs-attention') AND (LENGTH(v.routes) > ? OR LENGTH(v.anchors) > ? OR LENGTH(v.checks) > ?) LIMIT 20000`, MAX_ROUTE_CHARS, MAX_ROUTE_CHARS, MAX_ROUTE_CHARS);
      const long = (x) => String(x || '').length > MAX_ROUTE_CHARS;
      const bad = rows.filter((r0) => (pj(r0.routes, []) || []).some(long) || [...(pj(r0.anchors, []) || []), ...(pj(r0.checks, []) || [])].some((a) => a && long(a.route)));
      if (bad.length) log.warn(`[liquid] ${bad.length} change${bad.length === 1 ? ' has' : 's have'} a route pattern longer than ${MAX_ROUTE_CHARS} characters, which never matches: ${bad.slice(0, 10).map((r0) => `${r0.id} ("${String(r0.title).slice(0, 40)}", project ${r0.project})`).join(', ')}${bad.length > 10 ? ` and ${bad.length - 10} more` : ''}. They no longer run on those pages; shorten their routes (ask for the change again, or edit it in the dashboard).`);
    } catch (_) {}
  }, 3000);
  longRoutes.unref?.();
  // again every 10 minutes while older records still turn up (or an older server is up), otherwise hourly
  cluster.every(10 * 60000, async () => { if (!legacyMoved || legacyFound || await olderAlive() || Date.now() - lastMoveAt > 3600000) await moveLegacy(); }, 'moving older records');

  // ---------- rollout windows ----------
  // A change for everyone with audience.from / until starts or stops reaching people at that time: once a minute one
  // server looks for windows that opened or closed since the last look and tells the browsers.
  let windowsSeen = now();
  cluster.every(60000, async () => {
    const t = now(); const since = windowsSeen; windowsSeen = t;
    if (!(await db.claim(`windows:${Math.floor(t / 60000)}`, cluster.id))) return;
    for (const c of await db.all("SELECT id, project, tenant, scope, audience FROM changes WHERE scope = 'global' AND audience IS NOT NULL AND status IN ('active','broken','repairing','needs-attention')")) {
      const a = pj(c.audience, null);
      if (a && [a.from, a.until].some((x) => x != null && x > since - 60000 && x <= t)) pushChange(c, { force: true });
    }
  }, 'rollout windows');

  // ---------- AI provider settings (live; no restart or redeploy) ----------
  // Who may change them: the admin token always. An owner only for their own project, only when their identity is
  // verified (or Liquid is reachable from this machine alone), never in a multi-tenant app (that is the operator's
  // call), and never the endpoint or headers, which decide where prompts and keys are sent.
  // With settings locked (ai.locked, LIQUID_SETTINGS_LOCKED=1) the AI provider comes from configuration only, for
  // teams that manage it as code: the dashboard shows it and can test it, nobody can change it there.
  const settingsLocked = () => !!(cfg.ai && cfg.ai.locked);
  // An admin for every project: an admin token or admin role with no project list. Only they change settings for every
  // project (scope "server") or point a test at an address of their choosing.
  const allProjectsAdmin = (a) => !!((a.admin || a.adminRole) && a.role === 'admin' && !a.projects);
  const authSettings = (req, url, body = {}) => {
    if (settingsLocked()) throw new HttpError(403, 'AI settings are managed in configuration on this server (settings are locked)');
    const a = authAdmin(req, url);
    const serverWide = body.scope === 'server' || url.searchParams.get('scope') === 'server';
    if (serverWide && !allProjectsAdmin(a)) throw new HttpError(403, 'Settings for every project need an admin token (or admin role) for every project', { code: 'forbidden-scope' });
    if (a.admin || a.adminRole) return a; // (deployer and auditor roles never get here: roleAllows)
    if (a.tenant) throw new HttpError(403, 'In a multi-tenant app only the admin token can change the AI provider');
    if (cfgFor(a.project).identity.mode !== 'signed' && !isLoopback()) throw new HttpError(403, 'Changing the AI provider needs the admin token while identity is open and Liquid is reachable from other machines');
    for (const k of ['baseUrl', 'authHeader', 'headers', 'extraBody']) if (k in body && body[k] !== '' && body[k] != null) throw new HttpError(403, `Changing ${k} needs the admin token`, { code: 'admin-only-setting', fields: [k] });
    return a;
  };
  // What an owner (a session without an admin role) may change: the provider, its model and effort (and the provider's
  // key and cloud location, which come with choosing one). Prices, budgets, concurrency, queue, timeouts, token and turn
  // limits and the protocol details are an admin's: a field sent with the value already in effect (the dashboard's form
  // sends every field) is left as it is; a different one is refused (403 admin-only-setting, with the fields).
  const OWNER_AI_FIELDS = new Set(['provider', 'model', 'effort', 'apiKey', 'region', 'projectId', 'resource', 'apiVersion']);
  const sameSetting = (x, y) => JSON.stringify(x === '' || x === undefined ? null : x) === JSON.stringify(y === '' || y === undefined ? null : y)
    || (x != null && y != null && x !== '' && typeof x !== 'object' && Number(x) === Number(y) && Number.isFinite(Number(x)));
  const samePrices = (x, y) => (x === '' || x == null ? y == null || y === '' : !!y && Number(x.input) === Number(y.input) && Number(x.output) === Number(y.output));
  function ownerPatch(a, scope, patch) {
    if (a.admin || a.adminRole) return patch;
    const saved = settings.describeAi(scope) || {}; const effective = (cfgFor(a.project) || cfg).ai || {};
    const out = {}; const refused = [];
    for (const [k, v] of Object.entries(patch)) {
      if (OWNER_AI_FIELDS.has(k)) { out[k] = v; continue; }
      const same = k === 'prices' ? samePrices(v, saved.prices) || samePrices(v, effective.prices) : sameSetting(v, saved[k]) || sameSetting(v, effective[k]);
      if (!same) refused.push(k);
    }
    if (refused.length) throw new HttpError(403, `Only an admin can change ${refused.join(', ')}`, { code: 'admin-only-setting', fields: refused });
    return out;
  }
  // Audited in every configured project (and as project "*"), for a change of the settings for every project.
  const auditSettings = async (a, action, scope, detail) => {
    if (scope !== SERVER_SCOPE) { await audit(a, action, scope, detail); return; }
    await audit({ ...a, project: '*' }, action, scope, detail, { hook: false });
    for (const p of new Set([cfg.project, ...Object.keys(cfg.projects || {})])) await audit({ ...a, project: p }, action, scope, detail);
  };
  // A provider's error, as a test or a model list answers it: its HTTP status, a class, and Liquid's own words; never
  // the remote body (a test can be pointed at an address inside the network: its answer must not come back).
  const providerErrorClass = (msg, status) => (status === 401 || status === 403 ? 'auth' : status === 404 ? 'not-found' : status === 429 ? 'rate-limited' : status >= 500 ? 'server-error' : status >= 400 ? 'bad-request'
    : /timed? ?out|abort/i.test(msg) ? 'timeout' : /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|fetch failed|getaddrinfo|socket/i.test(msg) ? 'connection' : /JSON|Unexpected token|parse/i.test(msg) ? 'bad-response' : 'error');
  const CLASS_TEXT = { auth: 'the provider refused the key (check the API key and its permissions)', 'not-found': 'the address or model was not found', 'rate-limited': 'the provider is rate limiting these requests', 'server-error': 'the provider had a server error', 'bad-request': 'the provider refused the request (check the model and settings)', timeout: 'the provider did not answer in time', connection: 'Liquid could not reach the provider\'s address', 'bad-response': 'the answer was not what an AI provider sends', error: 'the request failed' };
  const maskSecrets = (t) => String(t || '').replace(/\b(sk|pk|rk|key|tok|ghp|xox[abp])[-_][A-Za-z0-9_-]{8,}/gi, '$1-…').replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer …').replace(/[A-Za-z0-9+/_-]{32,}/g, '…');
  function safeProviderError(raw) {
    if (!raw) return { error: null, status: null, errorClass: null };
    const msg = String(raw.message || raw);
    const m = /^(.{1,80}?) returned (\d{3})\b/.exec(msg); const lead = /^(\d{3})\s/.exec(msg);
    const status = m ? Number(m[2]) : lead ? Number(lead[1]) : Number(raw.status) || null;
    const cls = providerErrorClass(msg, status);
    // Liquid's own sentences (no key, no model, no tool call) carry nothing from the remote: kept, masked
    const own = !m && !lead && !/[{}<>]/.test(msg) && cls === 'error' && msg.length < 300;
    return { error: own ? maskSecrets(msg) : `${m ? `${m[1]} returned ${status}: ` : ''}${CLASS_TEXT[cls]}`, status, errorClass: cls };
  }
  // A test or model list pointed at an address of the caller's choosing: only an admin for every project
  const testTargetAllowed = (a, body) => {
    if (!('baseUrl' in body) || body.baseUrl === '' || body.baseUrl == null) return;
    if (!allProjectsAdmin(a)) throw new HttpError(403, 'Testing another address needs an admin token (or admin role) for every project; save the address first, then test it', { code: 'forbidden-scope' });
  };
  const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'none']);
  function cleanAi(body) {
    const out = {};
    const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
    if ('provider' in body) { const p = str(body.provider, 40); if (p && !presetFor(p)) throw new HttpError(400, `Unknown provider "${p}"`); out.provider = p; }
    if ('model' in body) out.model = str(body.model, 200);
    // cloud settings: AWS/Google region, Google project, Azure resource, Azure OpenAI api-version
    for (const [k, max, re] of [['region', 40, /^[a-z0-9-]*$/], ['projectId', 100, /^[a-z0-9-]*$/i], ['resource', 200, /^[a-z0-9.-]*$/i], ['apiVersion', 40, /^[a-z0-9.-]*$/i]]) {
      if (k in body) { const v = str(body[k], max); if (!re.test(v)) throw new HttpError(400, `${k} has characters it cannot contain`); out[k] = v; }
    }
    if ('effort' in body) { const e = str(body.effort, 10); if (e && !EFFORTS.has(e)) throw new HttpError(400, 'effort must be low, medium, high, xhigh, max or none'); out.effort = e; }
    if ('baseUrl' in body) { const u = str(body.baseUrl, 500); if (u) { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) throw new Error(); } catch (_) { throw new HttpError(400, 'Base URL must be an http(s) address'); } } out.baseUrl = u.replace(/\/+$/, ''); }
    if ('authHeader' in body) { const h = str(body.authHeader, 20); if (h && !['authorization', 'api-key', 'x-api-key'].includes(h)) throw new HttpError(400, 'authHeader must be authorization, api-key or x-api-key'); out.authHeader = h; }
    if ('headers' in body) {
      const h = body.headers;
      if (h != null && h !== '' && (typeof h !== 'object' || Array.isArray(h))) throw new HttpError(400, 'headers must be an object of name: value');
      const ok = {};
      for (const [k, v] of Object.entries(h || {}).slice(0, 12)) { if (!/^[A-Za-z0-9-]{1,64}$/.test(k)) throw new HttpError(400, `bad header name "${k}"`); ok[k] = String(v).slice(0, 500); }
      out.headers = Object.keys(ok).length ? ok : '';
    }
    if ('extraBody' in body) {
      const e = body.extraBody;
      if (e != null && e !== '' && (typeof e !== 'object' || Array.isArray(e))) throw new HttpError(400, 'extraBody must be a JSON object');
      const ok = { ...(e || {}) }; for (const k of ['model', 'messages', 'tools', 'stream']) delete ok[k];
      if (JSON.stringify(ok).length > 4000) throw new HttpError(400, 'extraBody is limited to 4 KB');
      out.extraBody = Object.keys(ok).length ? ok : '';
    }
    const numField = (k, lo, hi, msg, round = true) => {
      if (!(k in body)) return;
      const n = body[k] === '' || body[k] == null ? '' : (round ? Math.round(Number(body[k])) : Number(body[k]));
      if (n !== '' && !(n >= lo && n <= hi)) throw new HttpError(400, msg);
      out[k] = n;
    };
    numField('maxTokens', 256, 200000, 'maxTokens must be between 256 and 200000');
    numField('maxConcurrent', 1, 50, 'maxConcurrent must be 1 to 50');
    numField('budgetPerUserPerDayUsd', 0, 10000, 'the daily limit must be 0 to 10000 dollars', false);
    numField('budgetPerProjectPerDayUsd', 0, 1000000, 'the daily app limit must be 0 to 1000000 dollars', false);
    numField('requestTimeoutMs', 5000, 900000, 'requestTimeoutMs must be 5000 to 900000');
    numField('contextTokens', 2048, 10000000, 'the context window must be 2048 to 10000000 tokens');
    numField('maxTurns', 3, 200, 'maxTurns must be 3 to 200');
    numField('streamIdleMs', 5000, 900000, 'streamIdleMs must be 5000 to 900000');
    // choices: '' means the provider's default
    const choice = (k, allowed) => { if (!(k in body)) return; const v = body[k] === true ? 'true' : body[k] === false ? 'false' : str(body[k], 30); if (v && !allowed.includes(v)) throw new HttpError(400, `${k} must be one of: ${allowed.join(', ')}`); out[k] = v === 'true' ? true : v === 'false' ? false : v; };
    choice('stream', ['true', 'false']); choice('strictSchema', ['true', 'false']); choice('toolMessageName', ['true', 'false']); choice('eagerInputStreaming', ['true', 'false']);
    choice('systemRole', ['system', 'developer', 'user']); choice('maxTokensParam', ['max_tokens', 'max_completion_tokens']);
    if ('prices' in body) {
      const pr = body.prices;
      if (pr == null || pr === '' || (pr.input === '' && pr.output === '') || (pr.input == null && pr.output == null)) out.prices = '';
      else {
        const i = Number(pr.input); const o = Number(pr.output); if (!(i >= 0 && i <= 1000 && o >= 0 && o <= 1000)) throw new HttpError(400, 'prices are dollars per million tokens, 0 to 1000');
        out.prices = { input: i, output: o };
        // cache prices: as sent (empty clears), else kept from what was set (PUT /v1/admin/ai merges them)
        for (const k of ['cacheRead', 'cacheWrite']) if (k in pr && pr[k] !== '' && pr[k] != null) { const n = Number(pr[k]); if (!(n >= 0 && n <= 1000)) throw new HttpError(400, `prices.${k} is dollars per million tokens, 0 to 1000`); out.prices[k] = n; } else if (k in pr) out.prices[k] = null;
      }
    }
    if ('apiKey' in body && body.apiKey !== undefined) { if (body.apiKey !== null && typeof body.apiKey !== 'string') throw new HttpError(400, 'apiKey must be a string'); out.apiKey = body.apiKey === null ? '' : body.apiKey.trim().slice(0, 4000); }
    return out;
  }
  function describeAiState(project) {
    const pc = cfgFor(project); const pcBase = baseCfgFor(project);
    const ai = resolveAi(pc.ai);
    const preset = presetFor(ai.provider);
    const savedKey = !!(settings.ai(project) || {}).apiKey;
    const keySource = savedKey ? 'dashboard' : (pcBase.ai.apiKey ? 'config file' : (preset && preset.keyEnv && process.env[preset.keyEnv] ? `environment (${preset.keyEnv})` : null));
    return {
      project,
      providers: PROVIDERS, claudePrices: CLAUDE_PRICES,
      effective: { provider: ai.provider, label: preset ? preset.label : ai.provider, model: ai.model || '', effort: pc.ai.effort || null, baseUrl: ai.baseUrl || '', authHeader: pc.ai.authHeader || '', maxConcurrent: pc.ai.maxConcurrent, budgetPerUserPerDayUsd: pc.ai.budgetPerUserPerDayUsd, budgetPerProjectPerDayUsd: pc.ai.budgetPerProjectPerDayUsd || null, requestTimeoutMs: pc.ai.requestTimeoutMs || null, prices: pc.ai.prices || null, maxTokens: pc.ai.maxTokens || null, headers: pc.ai.headers ? Object.keys(pc.ai.headers) : [], keySet: !!ai.apiKey, keySource, source: pc.ai.aiSource === 'dashboard' ? 'dashboard' : 'config file', problem: providerOverride ? null : aiSetupProblemOf(pc) },
      saved: { project: settings.describeAi(project), server: settings.describeAi(SERVER_SCOPE) },
      configFile: { provider: pcBase.ai.provider || 'auto', model: pcBase.ai.model || '', effort: pcBase.ai.effort || null },
      settingsKeyFromEnv: !!(process.env.LIQUID_SETTINGS_KEY || process.env.LIQUID_SETTINGS_KEYS),
      locked: settingsLocked(),
    };
  }
  // A draft (unsaved form) on top of what is in effect; a key is only reused for the same provider and endpoint.
  function draftAi(project, body) {
    const cur = cfgFor(project).ai;
    const curR = resolveAi(cur);
    const d = cleanAi(body);
    const ai = { ...cur };
    for (const [k, v] of Object.entries(d)) { if (k === 'apiKey') continue; if (v === '' || v == null) delete ai[k]; else ai[k] = v; }
    const newProvider = d.provider && d.provider !== curR.provider;
    const newEndpoint = 'baseUrl' in d && (d.baseUrl || '') !== (cur.baseUrl || '');
    if (d.apiKey) ai.apiKey = d.apiKey;
    else if (newProvider || newEndpoint) delete ai.apiKey;
    if (newProvider && !('baseUrl' in d && d.baseUrl)) delete ai.baseUrl;
    return ai;
  }
  r.get('/v1/admin/ai', (req, res, { url }) => { const a = authAdmin(req, url); return describeAiState(a.project); });
  r.put('/v1/admin/ai', async (req, res, { url }) => {
    const body = await readJson(req, 64 * 1024); const a = authSettings(req, url, body);
    const scope = body.scope === 'server' ? SERVER_SCOPE : a.project;
    const patch = ownerPatch(a, scope, cleanAi(body));
    if (patch.provider === 'custom' && !patch.baseUrl) throw new HttpError(400, 'A custom provider needs a base URL');
    // prices sent without their cache prices (the dashboard's form has input and output): the cache prices set before stay
    if (patch.prices && typeof patch.prices === 'object') {
      const prev = ((settings.ai(scope) || {}).prices) || (scope === SERVER_SCOPE ? (baseCfgFor(cfg.project).ai || {}).prices : (baseCfgFor(a.project).ai || {}).prices) || null;
      for (const k of ['cacheRead', 'cacheWrite']) { if (!(k in patch.prices) && prev && prev[k] != null) patch.prices[k] = prev[k]; if (patch.prices[k] === null) delete patch.prices[k]; }
    }
    await settings.setAi(scope, patch);
    // (header and extra field values can hold a gateway's credentials: the log keeps their names only)
    await auditSettings(a, 'ai.update', scope, { ...patch, ...(patch.headers && typeof patch.headers === 'object' ? { headers: Object.keys(patch.headers) } : {}), ...(patch.extraBody && typeof patch.extraBody === 'object' ? { extraBody: Object.keys(patch.extraBody) } : {}), apiKey: patch.apiKey === undefined ? undefined : patch.apiKey ? 'set' : 'removed' });
    log.log(`[liquid] AI provider for ${scope === SERVER_SCOPE ? 'every project' : a.project} set to ${patch.provider || 'the config file default'} from the dashboard`);
    return describeAiState(a.project);
  });
  r.delete('/v1/admin/ai', async (req, res, { url }) => {
    const a = authSettings(req, url);
    const scope = url.searchParams.get('scope') === 'server' ? SERVER_SCOPE : a.project;
    await settings.clearAi(scope);
    await auditSettings(a, 'ai.clear', scope, {});
    return describeAiState(a.project);
  });
  r.post('/v1/admin/ai/test', async (req, res, { url }) => {
    const body = await readJson(req, 64 * 1024); const a = authSettings(req, url, body); testTargetAllowed(a, body);
    if (providerOverride) return { ok: true, toolCalled: true, ms: 0, provider: providerOverride.name, model: '', error: null, reply: 'test provider' };
    const r2 = await testProvider(draftAi(a.project, body)).catch((e) => ({ ok: false, toolCalled: false, ms: 0, error: e }));
    const err = safeProviderError(r2.error);
    // (the model's reply only when the test passed: a real model called the tool)
    return { ok: !!r2.ok, toolCalled: !!r2.toolCalled, ms: r2.ms || 0, model: r2.model, provider: r2.provider, error: err.error, ...(err.status ? { status: err.status } : {}), ...(err.errorClass ? { errorClass: err.errorClass } : {}), ...(r2.ok ? { reply: String(r2.reply || '').slice(0, 200) } : {}), ...(r2.usage ? { usage: r2.usage } : {}), ...(r2.costUsd != null ? { costUsd: r2.costUsd } : {}) };
  });
  r.post('/v1/admin/ai/models', async (req, res, { url }) => {
    const body = await readJson(req, 64 * 1024); const a = authSettings(req, url, body); testTargetAllowed(a, body);
    try { return await listModels(draftAi(a.project, body)); } catch (e) { const err = safeProviderError(e); throw new HttpError(502, err.error, { code: 'bad-gateway', ...(err.status ? { providerStatus: err.status } : {}), errorClass: err.errorClass }); }
  });

  r.get('/v1/admin/config', (req, res, { url }) => {
    const a = authAdmin(req, url); const pc = cfgFor(a.project);
    const idc = pc.identity || {};
    return { project: a.project, tenant: a.tenant, port: cfg.port, publicUrl: publicBase(req), basePath: base || null, storage: db.label, provider: aiInfo(a.project).provider, aiProblem: aiInfo(a.project).aiProblem, ai: { model: aiInfo(a.project).model, effort: pc.ai.effort, maxConcurrent: pc.ai.maxConcurrent, budgetPerUserPerDayUsd: pc.ai.budgetPerUserPerDayUsd, budgetPerProjectPerDayUsd: pc.ai.budgetPerProjectPerDayUsd || null }, identity: { mode: idc.mode, signed: !!(idc.secret || (idc.secrets || []).length || idc.publicKey || idc.jwksUrl), methods: [idc.secret || (idc.secrets || []).length ? 'shared secret' : null, idc.publicKey ? 'public key' : null, idc.jwksUrl ? 'JWKS' : null].filter(Boolean), owners: idc.owners, ownerRules: (idc.ownerRules || []).length, tenantClaim: (idc.claims || {}).tenant || idc.tenantClaim || null, anonymous: !!idc.anonymous }, source: pc.source && pc.source.root ? { root: pc.source.root } : null, functions: { enabled: pc.functions.enabled !== false, allowHosts: pc.functions.allowHosts, secrets: Object.keys(pc.functions.secrets || {}), defaultTimezone: pc.functions.defaultTimezone }, capabilities: (pc.capabilities || []).map((c) => ({ name: c.name, method: c.method || 'GET', description: c.description, agent: !!c.agent })), brand: brandOf(pc), policy: { ask: pc.policy && pc.policy.ask ? { who: pc.policy.ask.who === 'owners' ? 'owners' : Array.isArray(pc.policy.ask.who) ? pc.policy.ask.who.length : pc.policy.ask.who ? 1 : 0, routes: pc.policy.ask.routes || [] } : null, approvals: approvalsNeeded(pc), budgets: ((pc.policy && pc.policy.budgets) || []).length }, hooks: (pc.hooks || []).map((h) => ({ id: h.id || null, events: h.events && h.events.length ? h.events : 'all', signed: !!h.secret })), context: { rules: ((pc.context && pc.context.rules) || []).length, capability: (pc.context && pc.context.capability) || null }, email: { provider: pc.email.provider, from: pc.email.from }, repair: pc.repair, promote: { enabled: pc.promote.enabled !== false, branchPrefix: pc.promote.branchPrefix }, origins: pc.origins || cfg.origins, retention: cfg.retention, dataDir: db.dialect === 'sqlite' ? cfg.dataDir : null, data: (() => { const d = data.configsFor(a.project); return { mode: d.mode, connectors: d.list.map((c) => ({ name: c.name, type: c.type, description: c.description, who: c.who, readOnly: c.readOnly, sql: c.sql, maxRows: c.maxRows })) }; })() };
  });
  // recent lifecycle hook deliveries (status, attempts, last error), for the dashboard and for checking a receiver
  // Hook deliveries, newest first: ?limit= (default 50), ?after=, ?status=, ?event=, ?hook=<label>.
  const hooksScope = (a) => { if (a.tenant) throw new HttpError(403, 'Hook deliveries cover every tenant; ask an owner for every tenant', { code: 'forbidden' }); };
  r.get('/v1/admin/hooks', async (req, res, { url }) => {
    const a = authAdmin(req, url); hooksScope(a);
    const f = []; const fa = [];
    for (const [k, col] of [['status', 'status'], ['event', 'event']]) if (url.searchParams.get(k)) { f.push(` AND ${col} = ?`); fa.push(url.searchParams.get(k)); }
    if (url.searchParams.get('hook')) { const keys = hooks.keysForLabel(a.project, url.searchParams.get('hook')); f.push(` AND hook IN (${keys.map(() => '?').join(', ')})`); fa.push(...keys); }
    const lim = listLimit(url, 50); const [ac, aa] = afterClause(url, 'created_at', 'id');
    const rows = await db.all(`SELECT id, project, hook, event, status, attempts, last_error, created_at, sent_at, next_at, body FROM hook_outbox WHERE project = ?${f.join('')}${ac} ORDER BY created_at DESC, id DESC LIMIT ?`, a.project, ...fa, ...aa, lim + 1);
    const { items, nextAfter } = pageOf(rows, lim, 'created_at');
    // receivers: each hook's backlog (pending, oldest, next try) and whether it is failing (fails in a row, last error)
    return { deliveries: items.map(hooks.shape), nextAfter, hooks: hooks.labels(a.project), receivers: await hooks.receivers(a.project) };
  });
  // A "ping" to the project's hooks now (outside the queue), or to one: { hook: "<id or url reference>" }.
  r.post('/v1/admin/hooks/test', async (req, res, { url }) => {
    const a = authAdmin(req, url); hooksScope(a); const body = await readJson(req).catch(() => ({}));
    if (body.hook != null && typeof body.hook !== 'string') throw new HttpError(400, 'hook is the id (or url reference) of a hook', { code: 'bad-request' });
    limit(`hooktest:${a.project}`, 30);
    const results = await hooks.ping(a.project, body.hook ?? null);
    if (!results) throw new HttpError(404, `No hook "${body.hook}" in this project`, { code: 'not-found' });
    if (!results.length) throw new HttpError(404, 'This project has no hooks', { code: 'not-found' });
    await audit(a, 'hooks.test', null, { hooks: results.map((x) => x.hook), ok: results.every((x) => x.ok) });
    return { ok: results.every((x) => x.ok), results };
  });
  // Deliveries back in the queue (same event id): { ids: [...] } or { status: "failed" | "dropped", since?: ms }.
  r.post('/v1/admin/hooks/redeliver', async (req, res, { url }) => {
    const a = authAdmin(req, url); hooksScope(a); const body = await readJson(req).catch(() => ({}));
    const ids = body.ids; const status = body.status; const since = body.since;
    if (ids != null && (!Array.isArray(ids) || !ids.length || ids.length > 1000 || ids.some((x) => typeof x !== 'string'))) throw new HttpError(400, 'ids is a list of 1-1000 delivery ids', { code: 'bad-request' });
    if (ids == null && !['failed', 'dropped'].includes(status)) throw new HttpError(400, 'Say which deliveries: ids, or status "failed" or "dropped" (and since)', { code: 'bad-request' });
    if (since != null && !Number.isFinite(Number(since))) throw new HttpError(400, 'since is a time in milliseconds', { code: 'bad-request' });
    const out = await hooks.redeliver(a.project, { ids: ids || null, status: ids ? null : status, since: since == null ? null : Number(since) });
    await audit(a, 'hooks.redeliver', null, { count: out.redelivered, ...(ids ? { ids: out.ids.slice(0, 50) } : { status, since: since ?? null }) });
    return { ok: true, redelivered: out.redelivered };
  });
  r.get('/v1/admin/data', async (req, res, { url }) => { const a = authAdmin(req, url); return data.status(a.project); });
  r.get('/v1/admin/data/log', async (req, res, { url }) => {
    const a = authAdmin(req, url); const [tu, args] = tq(a, 'u.tenant');
    const uf = url.searchParams.get('userId');
    const lim = listLimit(url, 200); const [ac, aa] = afterClause(url, 'l.at', 'l.id');
    const rows0 = await db.all(`SELECT l.*, u.name AS user_name, c.title AS change_title FROM data_log l LEFT JOIN users u ON u.project = l.project AND u.id = l.user_id LEFT JOIN changes c ON c.id = l.change_id WHERE l.project = ?${tu}${uf ? ' AND l.user_id = ?' : ''}${ac} ORDER BY l.at DESC, l.id DESC LIMIT ?`, a.project, ...args, ...(uf ? [uf] : []), ...aa, lim + 1);
    const { items: rows, nextAfter } = pageOf(rows0, lim, 'at');
    return { nextAfter, log: rows.map((x) => ({ id: x.id, connector: x.connector, op: x.op, tables: x.tables ? x.tables.split(',') : [], rows: x.rows, ms: x.ms, userId: x.user_id, userName: x.user_name, changeId: x.change_id, changeTitle: x.change_title, source: x.source, dryRun: !!x.dry_run, ok: !!x.ok, error: x.error, at: x.at })) };
  });
  // ---------- background jobs ----------
  // Owner requests that can take minutes (Insights, a check run on this server) answer at once with a job id when
  // asked to ({ "async": true } or "Prefer: respond-async"), so no proxy timeout cuts them off; any server then
  // answers GET /v1/admin/jobs/:id from the database until the result is in.
  const runningJobs = new Map();
  // A write that must land (how a job ended): tried again, 1 s doubling to 30 s apart, while this server runs (the
  // database can be away for a failover; the job's row must not stay "running" for good).
  let closing = false;
  const mustWrite = (fn, what) => new Promise((resolve) => {
    let delay = 1000; let warned = false;
    const attempt = async () => {
      try { await fn(); resolve(true); } catch (e) {
        if (closing) { resolve(false); return; }
        if (!warned) { warned = true; log.warn(`[liquid] could not record ${what} (${e.message}); trying again until the database answers`); }
        const tm = setTimeout(attempt, delay); tm.unref?.(); delay = Math.min(30000, delay * 2);
      }
    };
    attempt();
  });
  async function startJob(a, kind, input, fn) {
    const id = uid('job_');
    await db.run('INSERT INTO jobs (id, project, tenant, kind, status, input, created_by, instance_id, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, a.project, a.tenant || null, kind, 'running', JSON.stringify(input || {}).slice(0, 20000), who(a) || 'admin', cluster.id, now());
    // the job tells how far it got ({ done, total } in its result while it runs)
    const progress = async (done, total) => { await db.run("UPDATE jobs SET result = ? WHERE id = ? AND status = 'running'", JSON.stringify({ done, total }), id).catch(() => {}); };
    const p = (async () => {
      try {
        const result = await fn(progress);
        // A job marked interrupted by another server during a database outage still records its real result.
        const at = now();
        await mustWrite(() => db.run("UPDATE jobs SET status = 'done', result = ?, error = NULL, finished_at = ? WHERE id = ? AND (status = 'running' OR (status = 'error' AND error LIKE 'Interrupted%'))", JSON.stringify(result ?? null), at, id), `the end of job ${id}`);
      } catch (e) {
        const at = now();
        await mustWrite(() => db.run("UPDATE jobs SET status = 'error', error = ?, finished_at = ? WHERE id = ? AND status = 'running'", String((e && e.message) || e).slice(0, 2000), at, id), `the end of job ${id}`);
      }
    })();
    runningJobs.set(id, p); p.finally(() => runningJobs.delete(id));
    return { jobId: id, status: 'running' };
  }
  const wantsJob = (req, body) => !!(body && body.async === true) || /respond-async/i.test(String(req.headers.prefer || ''));
  r.get('/v1/admin/jobs/:id', async (req, res, { params, url }) => {
    const a = authAdmin(req, url);
    const row = await db.get('SELECT * FROM jobs WHERE id = ? AND project = ?', params.id, a.project);
    if (!row || (a.tenant && row.tenant !== a.tenant)) throw new HttpError(404, 'No such job');
    const result = pj(row.result, null);
    return { id: row.id, kind: row.kind, status: row.status, result, done: result && result.done != null ? result.done : null, total: result && result.total != null ? result.total : null, error: row.error || null, startedAt: row.started_at, finishedAt: row.finished_at || null };
  });

  r.post('/v1/admin/insights', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req).catch(() => ({}));
    // a paid run too: the owner's, the app's and the server's daily limits
    if (typeof runs.spendCheck === 'function') { const s2 = await runs.spendCheck({ cfg: cfgFor(a.project), project: a.project, userId: who(a), tenant: a.tenant || null, owner: true, scopes: ['owner', 'tenant', 'app', 'server'] }); if (s2 && s2.ok === false) throw spendRefusal(s2); }
    if (wantsJob(req, body)) { res.statusCode = 202; return startJob(a, 'insights', {}, () => insights(a)); }
    return insights(a);
  });
  async function insights(a) { const [tc, tcArgs] = tq(a, 'c.tenant'); const [tu, tuArgs] = tq(a, 'u.tenant');
    const kept = await db.all(`SELECT c.title, c.intent, c.summary, c.scope FROM changes c WHERE c.project = ? AND c.status != 'draft'${tc} ORDER BY c.created_at DESC LIMIT 150`, a.project, ...tcArgs);
    const reqs = await db.all(`SELECT q.text, q.status FROM requests q LEFT JOIN users u ON u.project = q.project AND u.id = q.user_id WHERE q.project = ?${tu} ORDER BY q.created_at DESC LIMIT 150`, a.project, ...tuArgs);
    const asked = await db.all(`SELECT r.prompt, r.status FROM runs r LEFT JOIN users u ON u.project = r.project AND u.id = r.user_id WHERE r.project = ? AND r.kind = 'generate' AND r.prompt != ''${tu} ORDER BY r.started_at DESC LIMIT 200`, a.project, ...tuArgs);
    if (!kept.length && !reqs.length && !asked.length) return { text: 'Nobody has asked for a change yet, so there is nothing to summarise.' };
    const pc = cfgFor(a.project);
    const result = await providerFor(a.project).run({
      system: 'You help a software owner understand what their users change about their app with Liquid (a tool that lets each user reshape the app for themselves). Write a short, concrete brief in Markdown: 3-6 themes (each: what people want, how many, example requests), then "Build next": the 3 changes most worth building into the product for everyone, and "Fix": anything that suggests a bug or confusing UI. Count carefully, quote real requests, and do not invent numbers.',
      prompt: `Kept changes (title | request | summary | scope):\n${kept.map((k) => `- ${k.title} | ${k.intent || ''} | ${k.summary || ''} | ${k.scope}`).join('\n')}\n\nRequests sent to the developer:\n${reqs.map((q) => `- [${q.status}] ${q.text}`).join('\n')}\n\nEverything people asked for (with outcome):\n${asked.map((x) => `- [${x.status}] ${x.prompt}`).join('\n')}`,
      tools: [], model: (pc.ai.models && pc.ai.models.insights) || resolveAi(pc.ai).model, effort: 'medium', maxTurns: 2,
    });
    if (result.error) throw new HttpError(502, result.error);
    if (result.costUsd) await db.run('INSERT INTO runs (id, project, user_id, kind, prompt, status, events, cost_usd, turns, started_at, finished_at, model, instance_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', uid('run_'), a.project, a.userId || 'admin', 'insights', '', 'answered', '[]', result.costUsd, result.turns || 1, now(), now(), resolveAi(pc.ai).model, cluster.id).catch(() => {});
    return { text: result.finalText };
  }
  // ---------- liquid check ----------
  // Short sessions for the people whose changes a check loads pages as.
  const mintCheckSession = async (project, userId) => { const u = (await userRow(project, userId)) || {}; return signJwt({ p: project, u: userId, o: u.owner ? 1 : 0, ...(u.tenant ? { t: u.tenant } : {}) }, sessionSecretFor({ admin: !!u.owner }), { expiresIn: 3600 }); };
  const checkRepair = async (c, userId, context, reason, details, liquidUrl = null) => runs.startRepair({ change: await changes.get(c.id), reporter: (await userRow(c.project, userId)) || { id: userId, name: userId }, context, reason, details, liquidUrl });
  let checksRunning = 0;
  // (req: the repairs a check starts know Liquid's own address, which their code must never reach)
  const checkDeps = (a, req = null) => ({ project: a.project, db, changes, mintSession: mintCheckSession, startRepair: (c, userId, context, reason, details) => checkRepair(c, userId, context, reason, details, req ? publicBase(req) : null), tenant: a.tenant || null });
  // The CLI runs the browser itself (in CI, where Playwright is): it asks for the plan, loads the pages, and sends
  // the results back. A plan holds sessions for other people: an admin token or role (admin or deployer), or an owner
  // of the project (for the people they can see: a tenant's owner gets their tenant's).
  r.post('/v1/admin/check/plan', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req).catch(() => ({}));
    const { planCheck } = await import('./check.js');
    return planCheck({ ...checkDeps(a, req), users: Array.isArray(body.users) ? body.users.map(String) : null });
  });
  r.post('/v1/admin/check/results', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req, 16 * 1024 * 1024);
    const { recordCheck } = await import('./check.js');
    audit(a, 'check', `${(body.results || []).length} results${body.repair ? ', with repairs' : ''}`);
    return recordCheck({ ...checkDeps(a, req), results: Array.isArray(body.results) ? body.results.slice(0, 5000) : [] });
  });
  // Or everything here, on the Liquid server (needs Playwright installed next to it), as a job when asked.
  r.post('/v1/admin/check', async (req, res, { url }) => {
    const a = authAdmin(req, url); const body = await readJson(req);
    const { runCheck, loadPlaywright } = await import('./check.js');
    await loadPlaywright();
    const server = `http://${req.socket.localAddress && req.socket.localAddress.includes(':') ? `[${req.socket.localAddress}]` : req.socket.localAddress || '127.0.0.1'}:${req.socket.localPort}${base}`;
    if (!body.url) throw new HttpError(400, 'Pass the URL of the running app to check, e.g. --url http://localhost:3000');
    // One browser-driven check at a time on each server (they start Chromium); CI runs its own browser instead.
    if (checksRunning >= 1) throw new HttpError(429, 'A check is already running on this server; try again when it finishes, or run liquid check with Playwright installed where it runs');
    const go = async () => {
      checksRunning++;
      try { return await runCheck({ ...checkDeps(a, req), server, baseUrl: body.url, users: Array.isArray(body.users) ? body.users.map(String) : null, repair: !!body.repair, headless: body.headless !== false }); }
      finally { checksRunning--; }
    };
    if (wantsJob(req, body)) { res.statusCode = 202; return startJob(a, 'check', { url: body.url, repair: !!body.repair }, go); }
    return go();
  });

  // ---------- static ----------
  let integrityOf = {};
  // The panel's integrity hash and the tag of its address (the first 16 characters of its sha384, base64url: what
  // scripts/build.mjs puts in liquid.js), from the file served.
  let panelOf = {};
  const panelAsset = () => {
    const a = asset(path.join(ROOT, 'dist', 'liquid.panel.js'));
    if (!a) return null;
    if (panelOf.etag !== a.etag) { const d = crypto.createHash('sha384').update(a.body).digest(); panelOf = { etag: a.etag, integrity: `sha384-${d.toString('base64')}`, tag: d.toString('base64url').slice(0, 16) }; }
    return panelOf;
  };
  const serveAsset = (req, res, file, { headers = {}, immutable = false } = {}) => {
    const a = asset(file);
    if (!a) return false;
    addVary(res, 'Accept-Encoding');
    const h = { 'Content-Type': MIME[a.ext] || 'application/octet-stream', 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache', ETag: a.etag, Vary: res.getHeader('Vary'), ...headers };
    if (String(req.headers['if-none-match'] || '').split(/\s*,\s*/).includes(a.etag)) { res.writeHead(304, h); res.end(); return true; }
    const ae = String(req.headers['accept-encoding'] || '');
    let body = a.body;
    if (a.br && /\bbr\b/.test(ae)) { body = a.br; h['Content-Encoding'] = 'br'; } else if (a.gzip && /\bgzip\b/.test(ae)) { body = a.gzip; h['Content-Encoding'] = 'gzip'; }
    h['Content-Length'] = body.length;
    res.writeHead(200, h);
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  };
  // The dashboard page, with the base path filled in so it works under a prefix.
  // With brand set, the page title and liquid-brand-name / liquid-brand-icon meta tags carry it (the dashboard shows the
  // name, and the icon only as an <img src>); dashboard.signInUrl comes as liquid-signin-url, for signed-out owners.
  const escAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const dashboardHtml = () => {
    const a = asset(path.join(ROOT, 'dashboard/index.html'));
    if (!a) return null;
    const brand = brandOf(cfg); const signIn = cfg.dashboard && cfg.dashboard.signInUrl;
    const metas = [`<meta name="liquid-base" content="${escAttr(base)}">`, `<meta name="liquid-version" content="${escAttr(VERSION)}">`, brand && brand.name ? `<meta name="liquid-brand-name" content="${escAttr(brand.name)}">` : '', brand && brand.icon ? `<meta name="liquid-brand-icon" content="${escAttr(brand.icon)}">` : '', signIn ? `<meta name="liquid-signin-url" content="${escAttr(signIn)}">` : ''].filter(Boolean).join('\n  ');
    let html = a.body.toString('utf8').replace(/(href|src)="\/dashboard\//g, `$1="${base}/dashboard/`).replace('<head>', `<head>\n  ${metas}`);
    if (brand && brand.name) html = html.replace(/<title>[^<]*<\/title>/, `<title>${escAttr(brand.name)}</title>`);
    return html;
  };
  // Framing: nobody by default; dashboard.frameAncestors lists the origins that may embed it (an admin portal). The
  // brand icon's origin may be shown as an image.
  const dashboardHeaders = () => {
    const fa = cfg.dashboard && Array.isArray(cfg.dashboard.frameAncestors) && cfg.dashboard.frameAncestors.length ? cfg.dashboard.frameAncestors : null;
    const icon = brandOf(cfg) && brandOf(cfg).icon; let iconOrigin = '';
    try { if (icon && /^https?:/i.test(icon)) iconOrigin = ` ${new URL(icon).origin}`; } catch (_) {}
    return { 'Content-Security-Policy': `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:${iconOrigin}; connect-src 'self'; script-src 'self'; frame-ancestors ${fa ? fa.join(' ') : "'none'"}`, ...(fa ? {} : { 'X-Frame-Options': 'DENY' }) };
  };

  // The dashboard is served by Liquid itself, and browsers send Origin on its module script and on its writes. Those
  // requests are same-origin and never need to be in "origins" (which lists the apps that embed Liquid). Behind a
  // proxy that rewrites Host, X-Forwarded-Host carries the public host; browsers cannot set it cross-origin.
  const sameOrigin = (req) => {
    const o = req.headers.origin; if (!o || o === 'null') return false;
    let host; try { host = new URL(o).host; } catch (_) { return false; }
    const fwd = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return host === req.headers.host || (!!fwd && host === fwd) || (!!cfg.publicUrl && host === new URL(cfg.publicUrl).host);
  };
  // A request from the dashboard: same-origin (sameOrigin above). X-Forwarded-Host counts there, which is safe against
  // pages on other origins only because the CORS answer never lets a browser send it from another origin (the
  // handler takes x-forwarded-* and forwarded out of Access-Control-Allow-Headers).
  const dashboardOrigin = (req) => sameOrigin(req);
  // Every project's origins together: the browser asks before it says which project it belongs to.
  const allOrigins = Array.from(new Set([...(cfg.origins || []), ...Object.values(cfg.projects || {}).flatMap((p) => (p && p.origins) || [])]));
  // admin.origins: the origins a browser may call /v1/admin/* from (default: "origins", as before)
  const corsOpts = { credentials: !!(cfg.cors && cfg.cors.credentials), adminOrigins: adminOriginsOf(cfg) };

  // A request id from the proxy in front (X-Request-Id) or a new one: echoed back, and in error logs and replies.
  const ridOf = (req) => { const h = String(req.headers['x-request-id'] || req.headers['x-correlation-id'] || ''); return /^[\w.:@/+=-]{1,128}$/.test(h) ? h : crypto.randomUUID(); };
  const accessLog = /^(1|true|yes|on)$/i.test(process.env.LIQUID_ACCESS_LOG || '');
  const metricsOpen = () => !!(cfg.metrics && cfg.metrics.public);
  const metricsToken = process.env.LIQUID_METRICS_TOKEN || (cfg.metrics && cfg.metrics.token) || null;
  async function serveMetrics(req, res) {
    // metrics.from: only these addresses (CIDRs), whatever the token
    const mFrom = cfg.metrics && Array.isArray(cfg.metrics.from) && cfg.metrics.from.length ? cfg.metrics.from : null;
    if (!fromAllowed(mFrom, clientIp(req))) { send(res, 403, { error: 'Metrics are not available from this address (metrics.from)', code: 'forbidden' }); return; }
    const t = bearer(req); const ip = clientIp(req);
    // (the same throttle as the admin routes: a wrong token here is a guess at one too)
    try { authBlocked(ip, t); } catch (e) { send(res, 429, { error: e.message, code: 'rate-limited' }, e.data && e.data.headers); return; }
    if (!metricsOpen() && !isAdminToken(t) && !(metricsToken && t && safeEqual(t, metricsToken))) { if (t && tokenShaped(t)) authFailed(req, ip); send(res, 401, { error: 'Metrics need the admin token, LIQUID_METRICS_TOKEN, or metrics.public', code: 'unauthorized' }); return; }
    if (t) authWorked(ip, t);
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(await metrics.render());
  }
  const signinWarned = new Map();
  const refusedOrigins = new Map(); // origin -> last logged
  const brokenSeen = new Map();
  const shortcutSeen = new Map();
  // Browsers say which Liquid they run (X-Liquid-Client); a cached or bundled copy can be older than this server.
  const semver = (v) => String(v || '').split(/[.+-]/).slice(0, 3).map((x) => Number(x) || 0);
  const older = (v, than) => {
    if (!v || !/^\d+\.\d+/.test(String(v)) || /^0\.0\.0/.test(String(v))) return false; // 0.0.0-dev: built from source, current
    const a = semver(v); const b = semver(than);
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
    return false;
  };
  const clientVersion = (req, body) => (req && req.headers && req.headers['x-liquid-client']) || (body && typeof body.client === 'string' ? body.client : null);
  // Copies of liquid.js up to 0.4.1 send no version at all: a browser request without one counts as older than any
  // minimum (with a minimum set), and its crash reports never start repairs.
  const browserish = (req) => !!(req && req.headers && (req.headers.origin || req.headers.authorization));
  const olderClient = (req, body) => { const v = clientVersion(req, body); return v ? older(v, VERSION) : browserish(req) && !!minClient; };
  // An operator can retire old browser copies (a release that changes what changes expect): LIQUID_MIN_CLIENT_VERSION.
  // Those browsers are told to reload (426), which they do when it can't interrupt anyone.
  const minClient = process.env.LIQUID_MIN_CLIENT_VERSION || (cfg.client && cfg.client.minVersion) || null;
  let dbErrorLoggedAt = 0;
  const handler = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    // Served under a prefix (/liquid…) by the app's own proxy, or at the root; both work.
    let pathname = url.pathname;
    if (base && (pathname === base || pathname.startsWith(`${base}/`))) pathname = pathname.slice(base.length) || '/';
    const rid = ridOf(req); res.setHeader('X-Request-Id', rid); req.liquidRequestId = rid;
    res.setHeader('X-Liquid-Server', VERSION);
    res.setHeader('Access-Control-Expose-Headers', 'X-Liquid-Server, X-Request-Id, Retry-After'); // readable by browsers on other origins
    const t0 = performance.now(); let route = 'other';
    let counted = false;
    const count = () => {
      if (counted) return; counted = true;
      const status = res.writableFinished || res.headersSent ? res.statusCode : 499; const secs = (performance.now() - t0) / 1000;
      mHttp.inc({ method: req.method, route, status: String(status) }); mHttpTime.observe({ route }, secs);
      if (accessLog && log.event) log.event('info', 'request', { method: req.method, path: pathname, route, status, ms: Math.round(secs * 1000), requestId: rid, ip: clientIp(req), ...(req.liquidWho ? { project: req.liquidWho.project, user: req.liquidWho.user } : {}), ...traceFields(req.headers) });
    };
    // "finish" when the response went out; "close" also covers event streams and requests the client gave up on (499)
    res.once('finish', count); res.once('close', count);
    try {
      if (pathname === '/metrics' && (req.method === 'GET' || req.method === 'HEAD')) { route = '/metrics'; await serveMetrics(req, res); return; }
      const isPublicAsset = /^\/(liquid(\.min|\.panel)?\.m?js(\.map)?|liquid\.js\.json)$/.test(pathname) || pathname.startsWith('/v1/code/') || pathname.startsWith('/fonts/') || pathname === '/health' || pathname === '/ready';
      route = isPublicAsset ? (pathname.startsWith('/v1/code/') ? '/v1/code/:id' : pathname === '/health' || pathname === '/ready' ? pathname : 'asset') : pathname.startsWith('/dashboard') || pathname === '/' ? 'dashboard' : 'not_found';
      if (isPublicAsset) res.setHeader('Access-Control-Allow-Origin', '*');
      else if (!sameOrigin(req) && !cors(req, res, allOrigins, corsOpts)) {
        // said in the log too (once per origin every 10 minutes): in the browser it only looks like "could not reach"
        const o = String(req.headers.origin).slice(0, 200); const t = Date.now();
        const adminRefused = Array.isArray(corsOpts.adminOrigins) && isAdminPath(req.url);
        const which = adminRefused ? '"admin.origins"' : '"origins"';
        if (!(refusedOrigins.get(o) > t - 10 * 60000)) { refusedOrigins.set(o, t); if (refusedOrigins.size > 500) refusedOrigins.delete(refusedOrigins.keys().next().value); log.warn(adminRefused ? `[liquid] refused an admin API request from ${o}: it is not in "admin.origins". If that page should call /v1/admin from a browser, add it to admin.origins in liquid.config.` : `[liquid] refused a request from ${o}: it is not in "origins". If that page should use Liquid, add it to "origins" in liquid.config (or LIQUID_ORIGINS).`); }
        send(res, 403, { error: adminRefused ? `Origin ${req.headers.origin} may not call the admin API. Add it to "admin.origins" in liquid.config.` : `Origin ${req.headers.origin} is not allowed. Add it to "origins" in liquid.config (or LIQUID_ORIGINS).`, code: 'origin-not-allowed' }); return;
      }
      // A browser on another origin may never send X-Forwarded-* or Forwarded (Liquid reads them as its proxy's: the
      // dashboard's same-origin check among others), whatever its preflight asks for.
      const allowH = res.getHeader('Access-Control-Allow-Headers');
      if (allowH) res.setHeader('Access-Control-Allow-Headers', String(allowH).split(',').map((x) => x.trim()).filter((h) => h && !/^(x-forwarded-|forwarded$|x-real-ip$)/i.test(h)).join(', '));
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      // The API's answers depend on who asks (the Authorization header): caches (a service worker's included) must keep
      // them apart, and keep nothing unless an endpoint says otherwise (the change list revalidates with its ETag).
      if (pathname.startsWith('/v1/') && !pathname.startsWith('/v1/code/')) { addVary(res, 'Authorization'); res.setHeader('Cache-Control', 'private, no-store'); }
      // (the dashboard is served by this server, so its own same-origin requests are never outdated)
      if (minClient && pathname.startsWith('/v1/') && !pathname.startsWith('/v1/admin') && !pathname.startsWith('/v1/code/') && !sameOrigin(req) && (req.headers['x-liquid-client'] ? older(req.headers['x-liquid-client'], minClient) : browserish(req))) { route = 'outdated'; send(res, 426, { error: 'Liquid has been updated. Reload the page to keep using it.', code: 'client-outdated', minClient }); return; }
      // The script tag's Subresource Integrity hash for this server's liquid.js: { version, integrity, url }. Computed from
      // the file served (it equals dist/liquid.integrity.json, which the build writes, when the two agree).
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/liquid.js.json') {
        const a = asset(path.join(ROOT, 'dist', 'liquid.js'));
        if (!a) { send(res, 404, { error: 'Browser bundle missing: run `npm run build` in the Liquid folder.', code: 'not-found' }); return; }
        if (!integrityOf.etag || integrityOf.etag !== a.etag) integrityOf = { etag: a.etag, value: `sha384-${crypto.createHash('sha384').update(a.body).digest('base64')}` };
        res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('X-Liquid-Version', VERSION);
        // (and the widget's panel, which liquid.js loads on first open and carries the hash of: pinning liquid.js pins it)
        const p = panelAsset();
        send(res, 200, { version: VERSION, integrity: integrityOf.value, url: `${base}/liquid.js?v=${encodeURIComponent(VERSION)}`, ...(p ? { panel: { integrity: p.integrity, url: `${base}/liquid.panel.js?v=${p.tag}` } } : {}) });
        return;
      }
      // The widget's panel (dist/liquid.panel.js), loaded by liquid.js the first time it opens, at ?v=<its hash>, which
      // liquid.js carries: cached forever at that address; any other (or none) revalidates. liquid.js pins it by its
      // integrity hash, so a panel from another version is refused by the browser, never run.
      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/liquid.panel.js' || pathname === '/liquid.panel.js.map')) {
        const p = panelAsset();
        const immutable = !!p && url.searchParams.get('v') === p.tag;
        if (serveAsset(req, res, path.join(ROOT, 'dist', pathname.slice(1)), { immutable, headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Liquid-Version': VERSION } })) return;
        send(res, 404, 'Browser bundle missing: run `npm run build` in the Liquid folder.'); return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && /^\/liquid(\.min)?\.m?js(\.map)?$/.test(pathname)) {
        const name = pathname.replace('.min', '').slice(1);
        // liquid.js?v=<version> may be cached forever when it is this server's version; the bare URL and any other
        // version revalidate (cheaply, with an ETag): the file is always this server's, so it must never be cached
        // under another version's name. X-Liquid-Version says which it is.
        const immutable = !!url.searchParams.get('v') && url.searchParams.get('v') === VERSION;
        if (serveAsset(req, res, path.join(ROOT, 'dist', name), { immutable, headers: { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Liquid-Version': VERSION } })) return;
        send(res, 404, 'Browser bundle missing: run `npm run build` in the Liquid folder.'); return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/fonts/')) {
        const FONTS = { 'geist.woff2': 'dist/fonts/geist.woff2', 'geist-mono.woff2': 'dist/fonts/geist-mono.woff2' };
        const rel = FONTS[pathname.slice('/fonts/'.length)];
        if (rel && serveAsset(req, res, path.join(ROOT, rel), { immutable: true, headers: { 'Content-Type': 'font/woff2', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' } })) return;
        send(res, 404, 'font not found'); return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard/')) {
        if (pathname === '/') { res.writeHead(302, { Location: `${base}/dashboard` }); res.end(); return; }
        const html = dashboardHtml();
        if (html) { send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...dashboardHeaders(), 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }); return; }
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/dashboard/bundle.js' || pathname === '/dashboard/bundle.js.map')) {
        if (serveAsset(req, res, path.join(ROOT, 'dist', pathname.endsWith('.map') ? 'dashboard.js.map' : 'dashboard.js'))) return;
        send(res, 404, 'Dashboard bundle missing: run `npm run build` in the Liquid folder.'); return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/dashboard/')) {
        const rel = path.normalize(pathname.slice('/dashboard/'.length)).replace(/^(\.\.[/\\])+/, '');
        const file = path.join(ROOT, 'dashboard', rel);
        if (file.startsWith(path.join(ROOT, 'dashboard') + path.sep) && path.extname(file) && serveAsset(req, res, file)) return;
        const html = dashboardHtml();
        if (html) { send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...dashboardHeaders(), 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }); return; }
      }
      const m = r.match(req.method, pathname);
      if (m && m.pattern) route = m.pattern;
      if (!m) { send(res, 404, { error: 'Not found', code: 'not-found' }); return; }
      if (m.methodNotAllowed) { send(res, 405, { error: 'Method not allowed', code: 'method-not-allowed' }); return; }
      const out = await m.handler(req, res, { params: m.params, url });
      if (out !== undefined && !res.headersSent) send(res, res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, out);
    } catch (e0) {
      let e = e0;
      // The database is away, read-only or full: 503 with Retry-After (not a 500 "server error"), logged once a minute
      const dbCode = !(e instanceof HttpError) && typeof db.connectionError === 'function' ? db.connectionError(e) : null;
      if (dbCode) {
        const t1 = Date.now();
        if (!(dbErrorLoggedAt > t1 - 60000)) { dbErrorLoggedAt = t1; log.warn(`[liquid] ${DB_ERRORS[dbCode] ? DB_ERRORS[dbCode].degraded : dbCode}: answering 503 (${String((e && e.message) || e).slice(0, 200)})`); }
        e = new HttpError(503, (DB_ERRORS[dbCode] || DB_ERRORS['database-unavailable']).message, { code: dbCode, expected: true, headers: { 'Retry-After': '5' } });
      }
      const status = e.status || 500;
      // Rejected sign-ins are worth seeing on the server (a wrong issuer, audience or key), at most once a minute per reason.
      if (status === 401 && route === '/v1/session' && e instanceof HttpError) {
        const why = String(e.message).slice(0, 300); const t0 = Date.now();
        if (!(signinWarned.get(why) > t0 - 60000)) { signinWarned.set(why, t0); if (signinWarned.size > 200) signinWarned.delete(signinWarned.keys().next().value); log.warn(`[liquid] sign-in rejected: ${why}`); }
      }
      if (e instanceof HttpError && e.data && e.data.headers) for (const [k, v] of Object.entries(e.data.headers)) res.setHeader(k, v);
      if (status >= 500 && !(e instanceof HttpError && e.data && e.data.expected)) { if (log.json && log.event) log.event('error', 'request failed', { method: req.method, path: pathname, requestId: rid, ...traceFields(req.headers), error: String((e && e.stack) || e) }); else log.error('[liquid]', req.method, pathname, `(request ${rid})`, e); }
      // (code, translation key, and what a code carries: the run already going, the stored value a stale write met)
      // every error body has a code: the specific one, or the status's
      if (status === 429 && !res.headersSent && !res.getHeader('Retry-After')) res.setHeader('Retry-After', '60');
      const extra = e instanceof HttpError && e.data ? { ...(e.data.code ? { code: e.data.code } : {}), ...(e.data.messageKey ? { messageKey: e.data.messageKey, ...(e.data.messageVars ? { messageVars: e.data.messageVars } : {}) } : {}), ...('runId' in e.data ? { runId: e.data.runId } : {}), ...('current' in e.data ? { current: e.data.current } : {}), ...('fields' in e.data ? { fields: e.data.fields } : {}), ...('url' in e.data ? { url: e.data.url } : {}), ...('errorClass' in e.data ? { errorClass: e.data.errorClass } : {}), ...('providerStatus' in e.data ? { providerStatus: e.data.providerStatus } : {}) } : {};
      if (!extra.code) extra.code = STATUS_CODES[status] || (status >= 500 ? 'server-error' : 'bad-request');
      if (!res.headersSent) send(res, status, { error: status >= 500 && !(e instanceof HttpError) ? 'Server error' : e.message || 'Server error', ...extra, ...(status >= 500 ? { requestId: rid } : {}) });
      else try { res.end(); } catch (_) {}
    }
  };

  let metricsServer = null;
  const server = http.createServer(handler);
  // Longer than the idle timeouts of common load balancers (AWS ALB 60 s), so they never reuse a connection Node closed.
  server.keepAliveTimeout = Number(process.env.LIQUID_KEEPALIVE_MS) || 65000;
  server.headersTimeout = server.keepAliveTimeout + 5000;
  // Receiving a request (headers and body) has a deadline (limits.requestTimeoutMs, LIQUID_REQUEST_TIMEOUT_MS): a
  // client trickling a body byte by byte can't hold a connection forever. Event streams are unaffected (this covers
  // receiving the request, not the response). limits.maxConnections caps open connections (0: no cap).
  const lim = cfg.limits || {};
  const rt = Number(lim.requestTimeoutMs);
  server.requestTimeout = rt > 0 ? Math.max(server.headersTimeout, rt) : 0;
  if (Number(lim.maxConnections) > 0) server.maxConnections = Number(lim.maxConnections);
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return {
    server, handler, db, cluster, runs, changes, functions, promoter, adminToken, cfgFor, pushUser, data, settings, providerFor, retention, sourcesReady, hooks,
    moveOlderRecords: (opts) => moveLegacy(opts),
    // (what the background passes do, now: approved requests left unapplied; the key choice in a fleet)
    reapplyApproved: (opts = { force: true }) => reapplyApproved(opts), refreshKeys: () => chooseKeys(),
    get provider() { return providerFor(cfg.project); },
    get accepting() { return accepting; },
    listen(port = cfg.port, host = cfg.host) {
      boundHost = host;
      // Metrics on a port of their own (LIQUID_METRICS_PORT), open to whoever can reach it: for scrapers inside the
      // cluster, kept off the public ingress.
      const mPort = Number(process.env.LIQUID_METRICS_PORT || (cfg.metrics && cfg.metrics.port)) || 0;
      if (mPort && !metricsServer) {
        metricsServer = http.createServer(async (req, res) => {
          if (new URL(req.url, 'http://x').pathname !== '/metrics') { res.writeHead(404); res.end(); return; }
          res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(await metrics.render());
        });
        metricsServer.on('error', (e) => { log.warn(`[liquid] metrics port ${mPort} unavailable: ${e.message}`); metricsServer = null; });
        metricsServer.listen(mPort, host);
      }
      // Open identity (anyone can say who they are, owners included) on every interface: worth saying, once.
      const fromLimits = (cfg.admin && Array.isArray(cfg.admin.from) && cfg.admin.from.length) || (cfg.metrics && Array.isArray(cfg.metrics.from) && cfg.metrics.from.length) || adminTokens.some((x) => x.from);
      const warnFrom = (h0) => { if (fromLimits && !proxyHops && !['127.0.0.1', 'localhost', '::1'].includes(String(h0))) log.warn(`[liquid] admin.from / metrics.from / a token's "from" limit by the client's address, but trustProxy is off: behind a load balancer every request has the balancer's address (and passes or fails as one). Set trustProxy (and trustProxyFrom to the balancer's addresses), or remove the limits.`); };
      const warnOpen = (h0) => { warnFrom(h0); if (cfg.identity && cfg.identity.mode !== 'signed' && !['127.0.0.1', 'localhost', '::1'].includes(String(h0))) log.warn(`[liquid] identity is open and Liquid listens on every interface (${h0}): anyone who can reach it can say they are an owner. Set LIQUID_IDENTITY=signed with LIQUID_SECRET or LIQUID_JWKS_URL, or LIQUID_HOST=127.0.0.1.`); };
      const attempt = (h0) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, h0, () => { server.off('error', reject); boundHost = h0; warnOpen(h0); const h = h0 === '0.0.0.0' || h0 === '::' ? 'localhost' : h0.includes(':') ? `[${h0}]` : h0; resolve(`http://${h}:${server.address().port}${base}`); }); });
      // "::" (both IPv6 and IPv4) on a host without IPv6 falls back to every IPv4 address
      return attempt(host).catch((e) => { if (host === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(e && e.code)) { log.warn('[liquid] IPv6 is unavailable here; listening on 0.0.0.0 instead of ::'); return attempt('0.0.0.0'); } throw e; });
    },
    // Graceful: report not-ready, give the load balancer a moment to notice (LIQUID_SHUTDOWN_DELAY_MS), let requests
    // in flight finish (up to LIQUID_SHUTDOWN_TIMEOUT_MS), stop runs and record why, then close everything.
    // The steps fit the platform's grace period (or LIQUID_SHUTDOWN_GRACE_MS) unless set explicitly (shutdownPlan).
    async close({ delayMs, timeoutMs, runDrainMs } = {}) {
      const plan = shutdownPlan({ shared: !!db.shared });
      delayMs = delayMs ?? plan.delayMs; timeoutMs = timeoutMs ?? plan.timeoutMs; runDrainMs = runDrainMs ?? plan.runDrainMs;
      if (!accepting) return;
      accepting = false; closing = true;
      if (delayMs) await new Promise((r2) => setTimeout(r2, delayMs));
      functions.stopAll();
      // Every browser hears it first, with a window to come back in (random within spreadMs), so a restart doesn't
      // bring all of them back to the next server in the same instant.
      let open = 0; for (const users of streams.values()) for (const set of users.values()) open += set.size;
      const spreadMs = Math.min(10000, 2 * open);
      for (const users of streams.values()) for (const set of users.values()) for (const s of set) { try { s.send('reconnect', { spreadMs }); } catch (_) {} s.close(); }
      const closed = new Promise((r2) => server.close(() => r2()));
      if (server.closeIdleConnections) server.closeIdleConnections();
      // Requests already running get time to finish (their browsers follow them from another server); only what is
      // still going after LIQUID_RUN_DRAIN_MS is stopped. A single server (SQLite) has no one to hand over to.
      await runs.drain(runDrainMs);
      await runs.stopAll();
      if (runningJobs.size) await db.run("UPDATE jobs SET status = 'error', error = 'Interrupted: the Liquid server restarted', finished_at = ? WHERE status = 'running' AND instance_id = ?", now(), cluster.id).catch(() => {});
      let timer; await Promise.race([closed, new Promise((r2) => { timer = setTimeout(r2, timeoutMs); timer.unref(); })]); clearTimeout(timer);
      for (const s of sockets) s.destroy();
      if (metricsServer) { metricsServer.close(); metricsServer = null; }
      metrics.close();
      clearTimeout(legacyTimer); clearTimeout(longRoutes);
      await cluster.close();
      await data.closeAll();
      await db.close();
    },
  };
}
